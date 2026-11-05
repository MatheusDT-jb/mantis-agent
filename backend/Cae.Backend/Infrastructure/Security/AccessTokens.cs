using System.Security.Claims;
using System.Security.Cryptography;
using System.Text;
using System.Text.Encodings.Web;
using System.Text.Json;
using Cae.Data;
using Microsoft.AspNetCore.Authentication;
using Microsoft.AspNetCore.Authentication.Cookies;
using Microsoft.AspNetCore.Authorization;
using Microsoft.AspNetCore.Authorization.Policy;
using Microsoft.EntityFrameworkCore;
using Microsoft.Extensions.Options;
using OpenIddict.Abstractions;
using OpenIddict.Validation.AspNetCore;

namespace Cae.Backend.Infrastructure.Security;

/// <summary>Token scopes (planning/10 §2.2). The browser session (cookie) has every scope of its user.</summary>
public static class Scopes
{
    public const string DocumentsRead = "documents:read";
    public const string DocumentsWrite = "documents:write";
    public const string GoldenRead = "golden:read";
    public const string GoldenWrite = "golden:write";
    public const string RunsRead = "runs:read";
    public const string RunsWrite = "runs:write";
    public const string ReviewsWrite = "reviews:write";
    public const string Chat = "chat";
    public const string TelemetryRead = "telemetry:read";
    /// <summary>Server-side Copilot with the owner's stored GitHub credential (planning/10 D11): off unless granted.</summary>
    public const string Copilot = "copilot";

    public static readonly string[] All =
        [DocumentsRead, DocumentsWrite, GoldenRead, GoldenWrite, RunsRead, RunsWrite, ReviewsWrite, Chat, TelemetryRead, Copilot];

    /// <summary>Presets offered by the UI.</summary>
    public static readonly Dictionary<string, string[]> Presets = new()
    {
        ["mcp-workflow"] = [DocumentsRead, DocumentsWrite, GoldenRead, GoldenWrite, RunsRead, RunsWrite, ReviewsWrite, TelemetryRead],
        ["read-only"] = [DocumentsRead, GoldenRead, RunsRead, TelemetryRead],
        ["full"] = All,
    };

    public static string Policy(string scope) => $"scope:{scope}";

    /// <summary>True for the browser session or a token (personal or OAuth) that has the scope.</summary>
    public static bool Has(ClaimsPrincipal user, string scope) =>
        user.Identity is { IsAuthenticated: true } id
        && (id.AuthenticationType == CookieAuthenticationDefaults.AuthenticationScheme
            || user.HasClaim(AccessTokenDefaults.ScopeClaim, scope) || user.HasScope(scope));

    public static bool IsToken(ClaimsPrincipal user) => user.Identity?.AuthenticationType == AccessTokenDefaults.Scheme;
}

public static class AccessTokenDefaults
{
    public const string Scheme = "CaePat";
    /// <summary>Policy scheme: bearer tokens go to <see cref="Scheme"/>, everything else to the cookie.</summary>
    public const string Smart = "Mantis";
    public const string Prefix = "cae_pat_";
    public const string ScopeClaim = "scope";
    public const string TokenIdClaim = "cae:token_id";
    public const int MaxActivePerUser = 10;
    public const int DefaultDays = 30;
    public const int MaxDays = 365;
}

/// <summary><c>cae_pat_&lt;32 random bytes, base62&gt;&lt;6-char CRC32 checksum&gt;</c>; secret scanners can match the prefix.</summary>
public static class AccessTokenFormat
{
    private const string Alphabet = "0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz";

    public static string Generate()
    {
        var body = Base62(RandomNumberGenerator.GetBytes(32));
        return AccessTokenDefaults.Prefix + body + Checksum(body);
    }

    /// <summary>Cheap syntactic check (prefix, alphabet, checksum) before any database lookup.</summary>
    public static bool IsWellFormed(string token)
    {
        if (!token.StartsWith(AccessTokenDefaults.Prefix, StringComparison.Ordinal) || token.Length < AccessTokenDefaults.Prefix.Length + 30)
            return false;
        var rest = token[AccessTokenDefaults.Prefix.Length..];
        if (rest.Any(c => !Alphabet.Contains(c))) return false;
        return rest[^6..] == Checksum(rest[..^6]);
    }

    public static string Hash(string token) => Convert.ToHexStringLower(SHA256.HashData(Encoding.UTF8.GetBytes(token)));

    public static string DisplayPrefix(string token) => token[..Math.Min(12, token.Length)];

    private static string Base62(byte[] data)
    {
        var n = new System.Numerics.BigInteger(data, isUnsigned: true, isBigEndian: true);
        var sb = new StringBuilder();
        while (n > 0) { sb.Insert(0, Alphabet[(int)(n % 62)]); n /= 62; }
        return sb.ToString().PadLeft(43, '0');
    }

    private static string Checksum(string body)
    {
        var crc = Crc32(Encoding.ASCII.GetBytes(body));
        var sb = new StringBuilder();
        for (var i = 0; i < 6; i++) { sb.Insert(0, Alphabet[(int)(crc % 62)]); crc /= 62; }
        return sb.ToString();
    }

    private static uint Crc32(ReadOnlySpan<byte> data)
    {
        var crc = 0xFFFFFFFFu;
        foreach (var b in data)
        {
            crc ^= b;
            for (var k = 0; k < 8; k++) crc = (crc & 1) != 0 ? (crc >> 1) ^ 0xEDB88320u : crc >> 1;
        }
        return ~crc;
    }
}

/// <summary>Bearer authentication with <c>cae_pat_</c> tokens: same user claims as the cookie session, plus scopes.</summary>
public sealed class AccessTokenHandler(IOptionsMonitor<AuthenticationSchemeOptions> options, ILoggerFactory logger, UrlEncoder encoder)
    : AuthenticationHandler<AuthenticationSchemeOptions>(options, logger, encoder)
{
    public const string ErrorItem = "cae:auth_error";

    protected override async Task<AuthenticateResult> HandleAuthenticateAsync()
    {
        var header = Request.Headers.Authorization.ToString();
        if (!header.StartsWith("Bearer ", StringComparison.OrdinalIgnoreCase)) return AuthenticateResult.NoResult();
        var token = header[7..].Trim();
        if (!AccessTokenFormat.IsWellFormed(token)) return Fail("The token is not a Mantis access token (cae_pat_...)");

        var db = Context.RequestServices.GetRequiredService<CaeDbContext>();
        var hash = AccessTokenFormat.Hash(token);
        var t = await db.AccessTokens.AsNoTracking().Include(x => x.User).FirstOrDefaultAsync(x => x.SecretHash == hash, Context.RequestAborted);
        if (t is null || t.User is null
            || !CryptographicOperations.FixedTimeEquals(Encoding.ASCII.GetBytes(t.SecretHash), Encoding.ASCII.GetBytes(hash)))
            return Fail("Unknown token");
        if (t.RevokedAt is not null) return Fail("The token was revoked");
        if (t.ExpiresAt <= DateTime.UtcNow) return Fail("The token expired");

        var now = DateTime.UtcNow;
        if (t.LastUsedAt is null || now - t.LastUsedAt > TimeSpan.FromMinutes(5))
            await db.AccessTokens.Where(x => x.Id == t.Id).ExecuteUpdateAsync(s => s.SetProperty(x => x.LastUsedAt, now), Context.RequestAborted);

        var claims = new List<Claim>
        {
            new(ClaimTypes.NameIdentifier, t.UserId.ToString()),
            new(ClaimTypes.Name, UserClaims.Actor(t.User)),
            new(AccessTokenDefaults.TokenIdClaim, t.Id.ToString()),
        };
        claims.AddRange(t.Scopes.Split(' ', StringSplitOptions.RemoveEmptyEntries).Select(s => new Claim(AccessTokenDefaults.ScopeClaim, s)));
        var principal = new ClaimsPrincipal(new ClaimsIdentity(claims, AccessTokenDefaults.Scheme));
        return AuthenticateResult.Success(new AuthenticationTicket(principal, Scheme.Name));
    }

    private AuthenticateResult Fail(string message)
    {
        Context.Items[ErrorItem] = message;
        return AuthenticateResult.Fail(message);
    }
}

public sealed class ScopeRequirement(string scope) : IAuthorizationRequirement
{
    public string Scope { get; } = scope;
}

public sealed class ScopeHandler : AuthorizationHandler<ScopeRequirement>
{
    protected override Task HandleRequirementAsync(AuthorizationHandlerContext context, ScopeRequirement requirement)
    {
        if (Scopes.Has(context.User, requirement.Scope)) context.Succeed(requirement);
        return Task.CompletedTask;
    }
}

/// <summary>
/// JSON 401/403 for every protected endpoint, with RFC 6750 <c>WWW-Authenticate</c> headers so scripts and MCP clients
/// can tell a missing/invalid token from a missing scope.
/// </summary>
public sealed class ApiAuthorizationResultHandler : IAuthorizationMiddlewareResultHandler
{
    private readonly AuthorizationMiddlewareResultHandler _default = new();

    /// <summary>Header values must be printable ASCII: anything else would fail the whole response (HTTP 500).</summary>
    private static string HeaderText(string s) =>
        new(s.Select(c => c is >= ' ' and <= '~' && c != '"' && c != '\\' ? c : c == '…' ? '.' : '?').ToArray());

    public async Task HandleAsync(RequestDelegate next, HttpContext context, AuthorizationPolicy policy, PolicyAuthorizationResult result)
    {
        // Every refusal on /mcp comes from its policy (scopes are checked per tool): always the MCP challenge, never 403.
        if (context.Request.Path.StartsWithSegments(Cae.Backend.Mcp.McpSetup.Path) && (result.Challenged || result.Forbidden))
        {
            await McpChallengeAsync(context);
            return;
        }
        if (result.Challenged)
        {
            var error = context.Items[AccessTokenHandler.ErrorItem] as string;
            context.Response.StatusCode = StatusCodes.Status401Unauthorized;
            context.Response.Headers.WWWAuthenticate = error is null
                ? "Bearer realm=\"mantis\""
                : $"Bearer realm=\"mantis\", error=\"invalid_token\", error_description=\"{HeaderText(error)}\"";
            await context.Response.WriteAsJsonAsync(new
            {
                error = error is null ? "unauthorized" : "invalid_token",
                message = error ?? "Sign in, or send Authorization: Bearer <access token>",
            });
            return;
        }
        if (result.Forbidden)
        {
            var missing = result.AuthorizationFailure?.FailedRequirements.OfType<ScopeRequirement>().Select(r => r.Scope).ToArray() ?? [];
            context.Response.StatusCode = StatusCodes.Status403Forbidden;
            if (missing.Length > 0)
                context.Response.Headers.WWWAuthenticate = $"Bearer realm=\"mantis\", error=\"insufficient_scope\", scope=\"{string.Join(' ', missing)}\"";
            await context.Response.WriteAsJsonAsync(new
            {
                error = missing.Length > 0 ? "insufficient_scope" : "forbidden",
                required = missing.Length > 0 ? string.Join(' ', missing) : null,
            });
            return;
        }
        await _default.HandleAsync(next, context, policy, result);
    }

    /// <summary>
    /// MCP authorization spec: 401 with the Protected Resource Metadata URL and the scopes to ask for, so the client
    /// starts the OAuth sign-in. Also for a token of the wrong audience (a CLI token) or the browser session.
    /// </summary>
    private static async Task McpChallengeAsync(HttpContext context)
    {
        var cae = context.RequestServices.GetRequiredService<IOptions<CaeOptions>>().Value;
        var error = context.Items[AccessTokenHandler.ErrorItem] as string
            ?? (context.User.Identity?.IsAuthenticated == true ? "This token is not for the MCP endpoint: sign in again from the MCP client" : null);
        var header = "Bearer resource_metadata=\"" + Cae.Backend.Mcp.McpAuthorization.MetadataUrl(cae) + "\", scope=\"" + string.Join(' ', Cae.Backend.Mcp.McpAuthorization.DefaultScopes) + "\"";
        if (error is not null) header += ", error=\"invalid_token\", error_description=\"" + HeaderText(error) + "\"";
        context.Response.StatusCode = StatusCodes.Status401Unauthorized;
        context.Response.Headers.WWWAuthenticate = header;
        await context.Response.WriteAsJsonAsync(new
        {
            error = error is null ? "unauthorized" : "invalid_token",
            message = error ?? "Sign in with OAuth (the MCP client opens the browser), or send a Mantis access token as a Bearer token",
            resource_metadata = Cae.Backend.Mcp.McpAuthorization.MetadataUrl(cae),
        });
    }
}

public static class AccessTokenSetup
{
    public static IServiceCollection AddMantisAuthentication(this IServiceCollection services)
    {
        services.AddAuthentication(AccessTokenDefaults.Smart)
            .AddPolicyScheme(AccessTokenDefaults.Smart, "Cookie, OAuth or personal access token", o => o.ForwardDefaultSelector = ctx =>
            {
                var header = ctx.Request.Headers.Authorization.ToString();
                if (!header.StartsWith("Bearer ", StringComparison.OrdinalIgnoreCase)) return CookieAuthenticationDefaults.AuthenticationScheme;
                // Personal tokens are temporary (planning/12 §5); every other bearer token is a Mantis OAuth token.
                return header[7..].TrimStart().StartsWith(AccessTokenDefaults.Prefix, StringComparison.Ordinal)
                    ? AccessTokenDefaults.Scheme : OpenIddictValidationAspNetCoreDefaults.AuthenticationScheme;
            })
            .AddScheme<AuthenticationSchemeOptions, AccessTokenHandler>(AccessTokenDefaults.Scheme, null)
            .AddCookie(o =>
            {
                o.Cookie.Name = "cae.session";
                o.Cookie.HttpOnly = true;
                o.Cookie.SameSite = SameSiteMode.Strict;
                o.Events.OnValidatePrincipal = AccountSession.ValidateAsync;
                o.Events.OnRedirectToLogin = ctx => { ctx.Response.StatusCode = 401; return Task.CompletedTask; };
                o.Events.OnRedirectToAccessDenied = ctx => { ctx.Response.StatusCode = 403; return Task.CompletedTask; };
            });
        services.AddSingleton<IAuthorizationHandler, ScopeHandler>();
        services.AddSingleton<IAuthorizationHandler, Cae.Backend.Mcp.McpAccessHandler>();
        services.AddSingleton<IAuthorizationMiddlewareResultHandler, ApiAuthorizationResultHandler>();
        services.AddAuthorization(o =>
        {
            // Every endpoint needs a signed-in user unless it opts out (planning/10 §2.1, finding F1).
            o.FallbackPolicy = new AuthorizationPolicyBuilder().RequireAuthenticatedUser().Build();
            foreach (var s in Scopes.All)
                o.AddPolicy(Scopes.Policy(s), p => p.RequireAuthenticatedUser().AddRequirements(new ScopeRequirement(s)));
            o.AddPolicy(CookieOnlyPolicy, p => p.AddAuthenticationSchemes(CookieAuthenticationDefaults.AuthenticationScheme).RequireAuthenticatedUser());
            o.AddPolicy(TokenOnlyPolicy, p => p.AddAuthenticationSchemes(AccessTokenDefaults.Scheme).RequireAuthenticatedUser());
            Cae.Backend.Mcp.McpAuthorization.AddPolicy(o);
        });
        return services;
    }

    /// <summary>Token management accepts the browser session only: a token can't create other tokens.</summary>
    public const string CookieOnlyPolicy = "cookie-only";

    /// <summary>The MCP endpoint accepts access tokens only (planning/11 §8): no ambient browser credentials.</summary>
    public const string TokenOnlyPolicy = "token-only";

    public static TBuilder RequireScope<TBuilder>(this TBuilder builder, string scope) where TBuilder : IEndpointConventionBuilder =>
        builder.RequireAuthorization(Scopes.Policy(scope));
}
