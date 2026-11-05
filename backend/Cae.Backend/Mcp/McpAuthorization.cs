using System.Security.Claims;
using Cae.Backend.Infrastructure;
using Cae.Backend.Infrastructure.Security;
using Microsoft.AspNetCore.Authentication.Cookies;
using Microsoft.AspNetCore.Authorization;
using Microsoft.Extensions.Options;
using OpenIddict.Abstractions;
using OpenIddict.Validation.AspNetCore;

namespace Cae.Backend.Mcp;

/// <summary>
/// MCP authorization (planning/12 §6): OAuth first. /mcp answers an anonymous call with 401 and a pointer to its
/// Protected Resource Metadata (RFC 9728), which names this server as the authorization server, so a client such as
/// VS Code signs the user in step by step (authorization code + PKCE, consent in the web UI). Tokens are bound to the
/// MCP resource (RFC 8707): an MCP token is refused by /api and a CLI token by /mcp. Personal access tokens stay as a
/// fallback while <see cref="McpOptions.AllowPersonalTokens"/>.
/// </summary>
public static class McpAuthorization
{
    public const string Policy = "mcp";
    public const string MetadataPrefix = "/.well-known/oauth-protected-resource";

    /// <summary>What a client asks for by default: the MCP workflow (Copilot on the server is opt-in on the consent page).</summary>
    public static string[] DefaultScopes => Scopes.Presets["mcp-workflow"];

    /// <summary>RFC 9728 §3.1: the well-known prefix inserted between the resource's origin and path.</summary>
    public static string MetadataUrl(CaeOptions o)
    {
        var resource = new Uri(MantisOAuth.McpResource(o));
        return resource.GetLeftPart(UriPartial.Authority) + MetadataPrefix + resource.AbsolutePath.TrimEnd('/');
    }

    public static bool IsMcpToken(ClaimsPrincipal user, CaeOptions o) =>
        user.Identity?.AuthenticationType is { } t && t != CookieAuthenticationDefaults.AuthenticationScheme && t != AccessTokenDefaults.Scheme
        && (user.GetAudiences().Contains(MantisOAuth.McpResource(o)) || user.GetResources().Contains(MantisOAuth.McpResource(o)));

    public static void AddPolicy(AuthorizationOptions o) =>
        o.AddPolicy(Policy, p => p.AddAuthenticationSchemes(AccessTokenDefaults.Smart).RequireAuthenticatedUser().AddRequirements(new McpAccessRequirement()));

    public static void MapProtectedResourceMetadata(this WebApplication app, CaeOptions cae)
    {
        var path = new Uri(MetadataUrl(cae)).AbsolutePath;
        app.MapGet(path, (IOptions<CaeOptions> o, IWebHostEnvironment env) =>
        {
            var c = o.Value;
            return Results.Json(new
            {
                resource = MantisOAuth.McpResource(c),
                authorization_servers = new[] { MantisOAuth.Issuer(c, env.IsDevelopment()) },
                scopes_supported = Scopes.All,
                bearer_methods_supported = new[] { "header" },
                resource_name = "Mantis",
                resource_documentation = c.PublicBase,
            });
        }).AllowAnonymous().ExcludeFromDescription();
    }

    /// <summary>An MCP token used on /api (or the hub) authenticates nobody there: audience binding, both ways.</summary>
    public static IApplicationBuilder UseMcpTokenAudience(this IApplicationBuilder app, CaeOptions cae) => app.Use(async (ctx, next) =>
    {
        if (!ctx.Request.Path.StartsWithSegments(McpSetup.Path) && IsMcpToken(ctx.User, cae))
            ctx.User = new ClaimsPrincipal(new ClaimsIdentity());
        await next();
    });
}

/// <summary>/mcp accepts an OAuth token issued for the MCP resource, or a personal token while allowed; never the browser session.</summary>
public sealed class McpAccessRequirement : IAuthorizationRequirement;

public sealed class McpAccessHandler(IOptions<CaeOptions> options) : AuthorizationHandler<McpAccessRequirement>
{
    protected override Task HandleRequirementAsync(AuthorizationHandlerContext context, McpAccessRequirement requirement)
    {
        var user = context.User;
        var ok = user.Identity?.AuthenticationType switch
        {
            null or CookieAuthenticationDefaults.AuthenticationScheme => false,
            AccessTokenDefaults.Scheme => options.Value.Mcp.AllowPersonalTokens,
            _ => McpAuthorization.IsMcpToken(user, options.Value),
        };
        if (ok) context.Succeed(requirement);
        else context.Fail(new AuthorizationFailureReason(this, "This token can't be used on /mcp"));
        return Task.CompletedTask;
    }
}
