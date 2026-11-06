using System.Security.Cryptography;
using System.Text.Json;
using Microsoft.AspNetCore.DataProtection;
using Microsoft.IdentityModel.Tokens;
using OpenIddict.Abstractions;
using OpenIddict.Server;
using static OpenIddict.Abstractions.OpenIddictConstants;

namespace Cae.Backend.Infrastructure.Security;

/// <summary>
/// Mantis as an OAuth server (planning/12 §4): device flow for the mantis CLI, authorization code + PKCE for MCP clients
/// (§4.3, §6), 1-day reference access tokens, rotating 30-day refresh tokens, revocation.
/// </summary>
public static class MantisOAuth
{
    public const string CliClientId = "mantis-cli";
    /// <summary>
    /// MCP clients without a browser (scripts, CI, harnesses): the device flow, like the CLI, but the tokens are bound to
    /// the MCP resource, so they work on /mcp only (planning/12 §6, U6).
    /// </summary>
    public const string McpDeviceClientId = "mantis-mcp";
    /// <summary>The SPA's approve/deny calls (OpenIddict end-user verification endpoint, JSON + form).</summary>
    public const string VerifyPath = "api/oauth/verify";
    public const string VerifyDonePath = "/api/oauth/verify/done";
    /// <summary>Where MCP clients send the browser; it redirects to the web UI's consent page.</summary>
    public const string AuthorizePath = "oauth/authorize";
    /// <summary>The consent page's calls (the same OpenIddict authorization endpoint): describe (GET) and decide (POST).</summary>
    public const string AuthorizeApiPath = "api/oauth/authorize";
    public const string DevelopmentIssuer = "https://mantis.localhost/";
    public const string UserCodeAlphabet = "BCDFGHJKLMNPQRSTVWXZ";
    /// <summary>Marks the clients registered from a Client ID Metadata Document (vs. seeded here).</summary>
    public const string SourceProperty = "mantis_source";

    public static readonly TimeSpan AccessTokenLifetime = TimeSpan.FromDays(1);
    public static readonly TimeSpan RefreshTokenLifetime = TimeSpan.FromDays(30);
    public static readonly TimeSpan DeviceCodeLifetime = TimeSpan.FromMinutes(10);

    /// <summary>
    /// VS Code identifies itself with a Client ID Metadata Document (its client_id is the document's URL). Both editions
    /// are registered from a copy of their documents, so VS Code signs in without the server fetching anything.
    /// </summary>
    public static readonly (string ClientId, string Name, string[] RedirectUris)[] KnownMcpClients =
    [
        ("https://vscode.dev/oauth/client-metadata.json", "Visual Studio Code", ["http://127.0.0.1:33418/", "https://vscode.dev/redirect"]),
        ("https://insiders.vscode.dev/oauth/client-metadata.json", "Visual Studio Code - Insiders", ["http://127.0.0.1:33418/", "https://insiders.vscode.dev/redirect"]),
    ];

    public static string Issuer(CaeOptions o, bool development) =>
        !string.IsNullOrWhiteSpace(o.OAuthIssuer) ? o.OAuthIssuer!
        : Uri.TryCreate(o.Mcp.Url, UriKind.Absolute, out var mcp) ? mcp.GetLeftPart(UriPartial.Authority) + "/"
        : development ? DevelopmentIssuer : o.PublicBase + "/";

    /// <summary>The MCP endpoint as an OAuth resource (RFC 8707, RFC 9728): what MCP access tokens are bound to.</summary>
    public static string McpResource(CaeOptions o) => o.Mcp.Url ?? o.PublicBase + Cae.Backend.Mcp.McpSetup.Path;

    public static IServiceCollection AddMantisOAuth(this IServiceCollection services, CaeOptions cae, bool development, string dataDir)
    {
        services.AddOpenIddict()
            .AddCore(o => o.UseEntityFrameworkCore().UseDbContext<Cae.Data.CaeDbContext>())
            .AddServer(o =>
            {
                o.SetIssuer(new Uri(Issuer(cae, development)));
                o.SetDeviceAuthorizationEndpointUris("oauth/device")
                    .SetAuthorizationEndpointUris(AuthorizePath, AuthorizeApiPath)
                    .SetTokenEndpointUris("oauth/token")
                    .SetRevocationEndpointUris("oauth/revoke")
                    // The first URI is what the CLI shows (verification_uri): the web UI's /device page. The second is
                    // where that page sends the code to look it up and to approve or deny it.
                    .SetEndUserVerificationEndpointUris(new Uri($"{cae.PublicBase}/device"), new Uri(VerifyPath, UriKind.Relative));
                o.AllowDeviceAuthorizationFlow().AllowAuthorizationCodeFlow().AllowRefreshTokenFlow();
                // MCP clients are public (no secret): PKCE with S256 is mandatory (MCP authorization spec, OAuth 2.1).
                o.RequireProofKeyForCodeExchange();
                o.RegisterResources(new Uri(McpResource(cae)));
                o.AddEventHandler(RevokeGrantOnTokenRevocation.Descriptor);
                o.AddEventHandler(AdvertiseClientMetadataDocuments.Descriptor);
                o.AddEventHandler(AuthorizeApiResponseAsJson.Descriptor);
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
                    // PKCE with S256 only (OAuth 2.1): "plain" would let an intercepted challenge be used as the verifier.
                    options.CodeChallengeMethods.Remove(CodeChallengeMethods.Plain);
                    options.UserCodeCharset.Clear();
                    foreach (var c in UserCodeAlphabet) options.UserCodeCharset.Add(c.ToString());
                    options.UserCodeLength = 8;
                    options.UserCodeDisplayFormat = "{0}{1}{2}{3}-{4}{5}{6}{7}";
                });
                var aspnet = o.UseAspNetCore().EnableTokenEndpointPassthrough().EnableEndUserVerificationEndpointPassthrough()
                    .EnableAuthorizationEndpointPassthrough();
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

        var resource = McpResource(scope.ServiceProvider.GetRequiredService<Microsoft.Extensions.Options.IOptions<CaeOptions>>().Value);
        var mcpDevice = new OpenIddictApplicationDescriptor
        {
            ClientId = McpDeviceClientId,
            ClientType = ClientTypes.Public,
            ConsentType = ConsentTypes.Explicit,
            DisplayName = "MCP client (code sign-in)",
        };
        mcpDevice.Permissions.UnionWith(
        [
            Permissions.Endpoints.DeviceAuthorization, Permissions.Endpoints.Token, Permissions.Endpoints.Revocation,
            Permissions.GrantTypes.DeviceCode, Permissions.GrantTypes.RefreshToken,
            Permissions.Prefixes.Resource + resource,
            .. Scopes.All.Select(s => Permissions.Prefixes.Scope + s),
        ]);
        if (await apps.FindByClientIdAsync(McpDeviceClientId, ct) is { } dev) await apps.UpdateAsync(dev, mcpDevice, ct);
        else await apps.CreateAsync(mcpDevice, ct);

        foreach (var (clientId, name, redirectUris) in KnownMcpClients)
        {
            var descriptor = McpClientDescriptor(clientId, name, redirectUris, resource, "seeded");
            if (await apps.FindByClientIdAsync(clientId, ct) is { } app) await apps.UpdateAsync(app, descriptor, ct);
            else await apps.CreateAsync(descriptor, ct);
        }
    }

    /// <summary>A public MCP client: authorization code + PKCE, refresh tokens, the resource scopes and the MCP resource.</summary>
    public static OpenIddictApplicationDescriptor McpClientDescriptor(string clientId, string name, IEnumerable<string> redirectUris,
        string mcpResource, string source)
    {
        var d = new OpenIddictApplicationDescriptor
        {
            ClientId = clientId,
            ClientType = ClientTypes.Public,
            ConsentType = ConsentTypes.Explicit,
            DisplayName = name,
        };
        foreach (var uri in redirectUris) d.RedirectUris.Add(new Uri(uri));
        d.Permissions.UnionWith(
        [
            Permissions.Endpoints.Authorization, Permissions.Endpoints.Token, Permissions.Endpoints.Revocation,
            Permissions.GrantTypes.AuthorizationCode, Permissions.GrantTypes.RefreshToken, Permissions.ResponseTypes.Code,
            Permissions.Prefixes.Resource + mcpResource,
            .. Scopes.All.Select(s => Permissions.Prefixes.Scope + s),
        ]);
        d.Requirements.Add(Requirements.Features.ProofKeyForCodeExchange);
        d.Properties[SourceProperty] = JsonSerializer.SerializeToElement(source);
        d.Properties[RegisteredAtProperty] = JsonSerializer.SerializeToElement(DateTime.UtcNow.ToString("O"));
        return d;
    }

    public const string RegisteredAtProperty = "mantis_registered_at";
}

/// <summary>
/// Authorization server metadata (RFC 8414) also says that a client may use its Client ID Metadata Document URL as
/// client_id (draft-ietf-oauth-client-id-metadata-document): that's how VS Code registers without DCR.
/// </summary>
public sealed class AdvertiseClientMetadataDocuments : IOpenIddictServerHandler<OpenIddictServerEvents.HandleConfigurationRequestContext>
{
    public static OpenIddictServerHandlerDescriptor Descriptor { get; } =
        OpenIddictServerHandlerDescriptor.CreateBuilder<OpenIddictServerEvents.HandleConfigurationRequestContext>()
            .UseSingletonHandler<AdvertiseClientMetadataDocuments>()
            .SetOrder(int.MaxValue - 100_000)
            .SetType(OpenIddictServerHandlerType.Custom)
            .Build();

    public ValueTask HandleAsync(OpenIddictServerEvents.HandleConfigurationRequestContext context)
    {
        context.Metadata["client_id_metadata_document_supported"] = true;
        return ValueTask.CompletedTask;
    }
}

/// <summary>
/// The consent page approves with fetch (it sends the CSRF header like every other UI call), and fetch can't follow a
/// redirect to the client's loopback address. On <see cref="MantisOAuth.AuthorizeApiPath"/> the authorization response
/// (code or error) is returned as <c>{"redirect": "&lt;redirect_uri&gt;?code=…&amp;state=…&amp;iss=…"}</c> and the page navigates.
/// </summary>
public sealed class AuthorizeApiResponseAsJson : IOpenIddictServerHandler<OpenIddictServerEvents.ApplyAuthorizationResponseContext>
{
    public static OpenIddictServerHandlerDescriptor Descriptor { get; } =
        OpenIddictServerHandlerDescriptor.CreateBuilder<OpenIddictServerEvents.ApplyAuthorizationResponseContext>()
            .UseSingletonHandler<AuthorizeApiResponseAsJson>()
            .SetOrder(OpenIddict.Server.AspNetCore.OpenIddictServerAspNetCoreHandlers.Authentication.ProcessFormPostResponse.Descriptor.Order - 500)
            .SetType(OpenIddictServerHandlerType.Custom)
            .Build();

    public async ValueTask HandleAsync(OpenIddictServerEvents.ApplyAuthorizationResponseContext context)
    {
        var http = Microsoft.AspNetCore.OpenIddictServerAspNetCoreHelpers.GetHttpRequest(context.Transaction)?.HttpContext;
        if (http is null || !http.Request.Path.StartsWithSegments("/" + MantisOAuth.AuthorizeApiPath)
            || context.RedirectUri is not { Length: > 0 } redirectUri || context.ResponseMode != ResponseModes.Query) return;
        var parameters = context.Response.GetParameters()
            .Where(p => !string.IsNullOrEmpty((string?)p.Value))
            .Select(p => KeyValuePair.Create(p.Key, (string?)p.Value));
        var location = Microsoft.AspNetCore.WebUtilities.QueryHelpers.AddQueryString(redirectUri, parameters);
        http.Response.StatusCode = StatusCodes.Status200OK;
        http.Response.Headers.CacheControl = "no-store";
        await http.Response.WriteAsJsonAsync(new { redirect = location, error = context.Response.Error });
        context.HandleRequest();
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
