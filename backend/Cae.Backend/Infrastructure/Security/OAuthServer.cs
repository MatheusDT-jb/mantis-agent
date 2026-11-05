using System.Security.Cryptography;
using System.Text.Json;
using Microsoft.AspNetCore.DataProtection;
using Microsoft.IdentityModel.Tokens;
using OpenIddict.Abstractions;
using OpenIddict.Server;
using static OpenIddict.Abstractions.OpenIddictConstants;

namespace Cae.Backend.Infrastructure.Security;

/// <summary>
/// Mantis as an OAuth server (planning/12 §4): device flow for the mantis CLI, 1-day reference access tokens,
/// rotating 30-day refresh tokens, revocation. The browser flow for MCP clients (§4.3) comes with U4.
/// </summary>
public static class MantisOAuth
{
    public const string CliClientId = "mantis-cli";
    /// <summary>The SPA's approve/deny calls (OpenIddict end-user verification endpoint, JSON + form).</summary>
    public const string VerifyPath = "api/oauth/verify";
    public const string VerifyDonePath = "/api/oauth/verify/done";
    public const string DevelopmentIssuer = "https://mantis.localhost/";
    public const string UserCodeAlphabet = "BCDFGHJKLMNPQRSTVWXZ";

    public static readonly TimeSpan AccessTokenLifetime = TimeSpan.FromDays(1);
    public static readonly TimeSpan RefreshTokenLifetime = TimeSpan.FromDays(30);
    public static readonly TimeSpan DeviceCodeLifetime = TimeSpan.FromMinutes(10);

    public static string Issuer(CaeOptions o, bool development) =>
        !string.IsNullOrWhiteSpace(o.OAuthIssuer) ? o.OAuthIssuer! : development ? DevelopmentIssuer : o.PublicBase + "/";

    public static IServiceCollection AddMantisOAuth(this IServiceCollection services, CaeOptions cae, bool development, string dataDir)
    {
        services.AddOpenIddict()
            .AddCore(o => o.UseEntityFrameworkCore().UseDbContext<Cae.Data.CaeDbContext>())
            .AddServer(o =>
            {
                o.SetIssuer(new Uri(Issuer(cae, development)));
                o.SetDeviceAuthorizationEndpointUris("oauth/device")
                    .SetTokenEndpointUris("oauth/token")
                    .SetRevocationEndpointUris("oauth/revoke")
                    // The first URI is what the CLI shows (verification_uri): the web UI's /device page. The second is
                    // where that page sends the code to look it up and to approve or deny it.
                    .SetEndUserVerificationEndpointUris(new Uri($"{cae.PublicBase}/device"), new Uri(VerifyPath, UriKind.Relative));
                o.AllowDeviceAuthorizationFlow().AllowRefreshTokenFlow();
                o.AddEventHandler(RevokeGrantOnTokenRevocation.Descriptor);
                o.RegisterScopes([.. Scopes.All, OpenIddictConstants.Scopes.OfflineAccess]);
                o.UseReferenceAccessTokens().UseReferenceRefreshTokens();
                o.SetAccessTokenLifetime(AccessTokenLifetime)
                    .SetRefreshTokenLifetime(RefreshTokenLifetime)
                    .SetDeviceCodeLifetime(DeviceCodeLifetime)
                    .SetUserCodeLifetime(DeviceCodeLifetime);
                // RFC 8628 §6.1 user codes: 8 consonants shown as WDJB-MJHT (easy to read and type, no words). The
                // /device page only accepts this alphabet; guessing is bounded by the lifetime and the rate limits.
                o.Configure(options =>
                {
                    options.UserCodeCharset.Clear();
                    foreach (var c in UserCodeAlphabet) options.UserCodeCharset.Add(c.ToString());
                    options.UserCodeLength = 8;
                    options.UserCodeDisplayFormat = "{0}{1}{2}{3}-{4}{5}{6}{7}";
                });
                var aspnet = o.UseAspNetCore().EnableTokenEndpointPassthrough().EnableEndUserVerificationEndpointPassthrough();
                // Local environments are plain HTTP; TLS environments (AWS) set Cae:SecureCookies and keep the requirement.
                if (!cae.SecureCookies) aspnet.DisableTransportSecurityRequirement();
            })
            .AddValidation(o =>
            {
                o.UseLocalServer();
                o.UseAspNetCore();
                // Revoking a device (its authorization) stops its tokens on the next request.
                o.EnableAuthorizationEntryValidation();
            });

        // Signing and encryption keys survive restarts (stored tokens stay readable), protected by Data Protection,
        // whose key ring is encrypted with the master key (planning/10 §1).
        var keyFile = Path.Combine(dataDir, "oauth", "keys.bin");
        services.AddOptions<OpenIddictServerOptions>().Configure<IDataProtectionProvider, ILoggerFactory>((o, dp, logs) =>
        {
            var keys = OAuthKeys.LoadOrCreate(keyFile, dp.CreateProtector("Mantis.OAuth.Keys.v1"), logs.CreateLogger("OAuth"));
            o.SigningCredentials.Add(new SigningCredentials(keys.Signing, SecurityAlgorithms.RsaSha256));
            o.EncryptionCredentials.Add(new EncryptingCredentials(keys.Encryption, SecurityAlgorithms.Aes256KW, SecurityAlgorithms.Aes256CbcHmacSha512));
        });
        return services;
    }

    /// <summary>Registers (or updates) the pre-registered public clients of §4.4.</summary>
    public static async Task SeedClientsAsync(IServiceProvider services, CancellationToken ct = default)
    {
        using var scope = services.CreateScope();
        var apps = scope.ServiceProvider.GetRequiredService<IOpenIddictApplicationManager>();
        var cli = new OpenIddictApplicationDescriptor
        {
            ClientId = CliClientId,
            ClientType = ClientTypes.Public,
            ConsentType = ConsentTypes.Explicit,
            DisplayName = "Mantis CLI",
        };
        cli.Permissions.UnionWith(
        [
            Permissions.Endpoints.DeviceAuthorization, Permissions.Endpoints.Token, Permissions.Endpoints.Revocation,
            Permissions.GrantTypes.DeviceCode, Permissions.GrantTypes.RefreshToken,
            .. Scopes.All.Select(s => Permissions.Prefixes.Scope + s),
        ]);
        if (await apps.FindByClientIdAsync(CliClientId, ct) is { } existing) await apps.UpdateAsync(existing, cli, ct);
        else await apps.CreateAsync(cli, ct);
    }
}

/// <summary>
/// RFC 7009 revocation by a device (<c>mantis -logout</c>) signs that device out: the grant and every token of it are
/// revoked, not only the token sent, so the access token stops working too and Connected devices no longer lists it.
/// </summary>
public sealed class RevokeGrantOnTokenRevocation(IOpenIddictAuthorizationManager authorizations, IOpenIddictTokenManager tokens)
    : IOpenIddictServerHandler<OpenIddictServerEvents.HandleRevocationRequestContext>
{
    public static OpenIddictServerHandlerDescriptor Descriptor { get; } =
        OpenIddictServerHandlerDescriptor.CreateBuilder<OpenIddictServerEvents.HandleRevocationRequestContext>()
            .UseScopedHandler<RevokeGrantOnTokenRevocation>()
            .SetOrder(OpenIddictServerHandlers.Revocation.RevokeToken.Descriptor.Order + 1_000)
            .SetType(OpenIddictServerHandlerType.Custom)
            .Build();

    public async ValueTask HandleAsync(OpenIddictServerEvents.HandleRevocationRequestContext context)
    {
        if (context.IsRejected || context.GenericTokenPrincipal?.GetAuthorizationId() is not { } id) return;
        if (await authorizations.FindByIdAsync(id, context.CancellationToken) is { } authorization)
            await authorizations.TryRevokeAsync(authorization, context.CancellationToken);
        await tokens.RevokeByAuthorizationIdAsync(id, context.CancellationToken);
    }
}

/// <summary>The OAuth server's RSA signing key and AES encryption key, in one file protected by Data Protection.</summary>
public static class OAuthKeys
{
    public sealed record Keys(RsaSecurityKey Signing, SymmetricSecurityKey Encryption);

    private sealed record Stored(string Rsa, string Aes, DateTime CreatedAt);

    public static Keys LoadOrCreate(string path, IDataProtector protector, ILogger log)
    {
        if (File.Exists(path))
        {
            try
            {
                var stored = JsonSerializer.Deserialize<Stored>(protector.Unprotect(File.ReadAllText(path)))!;
                return ToKeys(stored);
            }
            catch (Exception e) when (e is CryptographicException or JsonException or FormatException)
            {
                // The Data Protection keys were replaced (e.g. a new master key): signed-in devices must sign in again.
                log.LogWarning("The OAuth keys at {Path} can't be read anymore ({Error}): new keys are created, devices sign in again", path, e.Message);
            }
        }
        using var rsa = RSA.Create(2048);
        var created = new Stored(Convert.ToBase64String(rsa.ExportPkcs8PrivateKey()), Convert.ToBase64String(RandomNumberGenerator.GetBytes(32)), DateTime.UtcNow);
        Directory.CreateDirectory(Path.GetDirectoryName(path)!);
        var tmp = path + ".tmp";
        File.WriteAllText(tmp, protector.Protect(JsonSerializer.Serialize(created)));
        File.Move(tmp, path, overwrite: true);
        return ToKeys(created);
    }

    private static Keys ToKeys(Stored s)
    {
        var rsa = RSA.Create(); // lives as long as the server options
        rsa.ImportPkcs8PrivateKey(Convert.FromBase64String(s.Rsa), out _);
        var kid = Convert.ToHexStringLower(SHA256.HashData(rsa.ExportSubjectPublicKeyInfo()))[..16];
        var aes = Convert.FromBase64String(s.Aes);
        return new Keys(new RsaSecurityKey(rsa) { KeyId = kid },
            new SymmetricSecurityKey(aes) { KeyId = Convert.ToHexStringLower(SHA256.HashData(aes))[..16] });
    }
}
