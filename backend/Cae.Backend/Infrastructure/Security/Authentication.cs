using System.Security.Claims;
using Microsoft.AspNetCore.Authentication.Cookies;
using Microsoft.AspNetCore.Authorization;
using Microsoft.AspNetCore.Authorization.Policy;
using Microsoft.Extensions.Options;
using OpenIddict.Abstractions;
using OpenIddict.Validation.AspNetCore;

namespace Cae.Backend.Infrastructure.Security;

/// <summary>OAuth scopes (planning/10 §2.2, planning/12 §4.4). The browser session (cookie) has every scope of its user.</summary>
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

    /// <summary>What an MCP client gets when it asks for nothing specific: the whole workflow, without server-side Copilot.</summary>
    public static readonly string[] McpWorkflow = [DocumentsRead, DocumentsWrite, GoldenRead, GoldenWrite, RunsRead, RunsWrite, ReviewsWrite, TelemetryRead];

    public static string Policy(string scope) => $"scope:{scope}";

    /// <summary>True for the browser session, or an OAuth token that was granted the scope.</summary>
    public static bool Has(ClaimsPrincipal user, string scope) =>
        user.Identity is { IsAuthenticated: true } id
        && (id.AuthenticationType == CookieAuthenticationDefaults.AuthenticationScheme || user.HasScope(scope));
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

    /// <summary>A bearer token was sent but authenticated nobody: unknown, expired, revoked, or not a Mantis token.</summary>
    private static string? InvalidTokenError(HttpContext context) =>
        context.Request.Headers.Authorization.ToString().StartsWith("Bearer ", StringComparison.OrdinalIgnoreCase)
        && context.User.Identity?.IsAuthenticated != true
            ? "The access token is invalid, expired or revoked: sign in again" : null;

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
            var error = InvalidTokenError(context);
            context.Response.StatusCode = StatusCodes.Status401Unauthorized;
            context.Response.Headers.WWWAuthenticate = error is null
                ? "Bearer realm=\"mantis\""
                : $"Bearer realm=\"mantis\", error=\"invalid_token\", error_description=\"{HeaderText(error)}\"";
            await context.Response.WriteAsJsonAsync(new
            {
                error = error is null ? "unauthorized" : "invalid_token",
                message = error ?? "Sign in (the web app, mantis -auth, or the OAuth sign-in of an MCP client)",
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
        var error = InvalidTokenError(context)
            ?? (context.User.Identity?.IsAuthenticated == true ? "This token is not for the MCP endpoint: sign in again from the MCP client" : null);
        var metadata = Cae.Backend.Mcp.McpAuthorization.MetadataUrl(cae);
        var header = $"Bearer resource_metadata=\"{metadata}\", scope=\"{string.Join(' ', Scopes.McpWorkflow)}\"";
        if (error is not null) header += $", error=\"invalid_token\", error_description=\"{HeaderText(error)}\"";
        context.Response.StatusCode = StatusCodes.Status401Unauthorized;
        context.Response.Headers.WWWAuthenticate = header;
        await context.Response.WriteAsJsonAsync(new
        {
            error = error is null ? "unauthorized" : "invalid_token",
            message = error ?? "Sign in with OAuth: the MCP client opens the browser (or, without a browser, shows a link and a code)",
            resource_metadata = metadata,
        });
    }
}

/// <summary>
/// Authentication: the browser session (cookie) or a Mantis OAuth access token (planning/12 §4). Personal access tokens
/// were removed once every client signed in with OAuth (U6).
/// </summary>
public static class AuthSetup
{
    /// <summary>Policy scheme: a bearer token goes to OpenIddict validation, everything else to the cookie.</summary>
    public const string Scheme = "Mantis";

    /// <summary>Browser-session only (approving devices, linking GitHub, the account itself): a token can't do it.</summary>
    public const string CookieOnlyPolicy = "cookie-only";

    public static IServiceCollection AddMantisAuthentication(this IServiceCollection services)
    {
        services.AddAuthentication(Scheme)
            .AddPolicyScheme(Scheme, "Cookie or OAuth token", o => o.ForwardDefaultSelector = ctx =>
                ctx.Request.Headers.Authorization.ToString().StartsWith("Bearer ", StringComparison.OrdinalIgnoreCase)
                    ? OpenIddictValidationAspNetCoreDefaults.AuthenticationScheme
                    : CookieAuthenticationDefaults.AuthenticationScheme)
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
            Cae.Backend.Mcp.McpAuthorization.AddPolicy(o);
        });
        return services;
    }

    public static TBuilder RequireScope<TBuilder>(this TBuilder builder, string scope) where TBuilder : IEndpointConventionBuilder =>
        builder.RequireAuthorization(Scopes.Policy(scope));
}
