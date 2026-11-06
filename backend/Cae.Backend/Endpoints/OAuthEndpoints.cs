using System.Collections.Immutable;
using System.Security.Claims;
using System.Text.Json;
using Cae.Backend.Infrastructure;
using Cae.Backend.Infrastructure.Security;
using Cae.Data;
using Microsoft.AspNetCore;
using Microsoft.AspNetCore.Authentication;
using Microsoft.AspNetCore.Identity;
using Microsoft.IdentityModel.Tokens;
using OpenIddict.Abstractions;
using OpenIddict.Server.AspNetCore;
using static OpenIddict.Abstractions.OpenIddictConstants;
using MantisScopes = Cae.Backend.Infrastructure.Security.Scopes;

namespace Cae.Backend.Endpoints;

/// <summary>
/// The parts of the OAuth server that need the application (planning/12 §4.2, §4.6): issuing tokens for an approved
/// device, the approval API behind the web UI's /device page, and the account's connected devices.
/// </summary>
public static class OAuthEndpoints
{
    public const string CodeRateLimitPolicy = "device-code";
    private const string ApprovedIp = "mantis_approved_ip";
    private const string LastUsedAt = "mantis_last_used_at";
    private const string LastIp = "mantis_last_ip";
    private static readonly string[] Scheme = [OpenIddictServerAspNetCoreDefaults.AuthenticationScheme];

    public static void MapOAuth(this IEndpointRouteBuilder app)
    {
        // OpenIddict validates the request (client, grant, device code or refresh token) before this runs.
        app.MapPost("/oauth/token", Token).AllowAnonymous().ExcludeFromDescription();

        // Authorization code + PKCE for MCP clients (planning/12 §4.3). OpenIddict validates the request (client,
        // redirect URI, PKCE, resource) first; the browser then goes to the web UI's consent page, which signs the user
        // in if needed and calls the same endpoint under /api (the session cookie and the CSRF header apply).
        app.MapMethods("/" + MantisOAuth.AuthorizePath, ["GET", "POST"], ToConsentPage).AllowAnonymous().ExcludeFromDescription();
        var consent = app.MapGroup("/" + MantisOAuth.AuthorizeApiPath).WithTags("OAuth").RequireAuthorization(AuthSetup.CookieOnlyPolicy);
        consent.MapGet("/", DescribeAuthorization);
        consent.MapPost("/", DecideAuthorization);

        var verify = app.MapGroup("/api/oauth").WithTags("OAuth").RequireAuthorization(AuthSetup.CookieOnlyPolicy);
        verify.MapGet("/verify", Describe).RequireRateLimiting(CodeRateLimitPolicy);
        verify.MapPost("/verify", Decide).RequireRateLimiting(CodeRateLimitPolicy);
        verify.MapGet("/verify/done", () => Results.Ok(new { ok = true }));

        var devices = app.MapGroup("/api/me/devices").WithTags("OAuth").RequireAuthorization(AuthSetup.CookieOnlyPolicy);
        devices.MapGet("/", ListDevices);
        devices.MapDelete("/{id}", RevokeDevice);
    }

    private static async Task<IResult> Token(HttpContext http, UserManager<User> users, IOpenIddictAuthorizationManager authorizations)
    {
        var request = http.GetOpenIddictServerRequest();
        if (request is null || !(request.IsDeviceCodeGrantType() || request.IsRefreshTokenGrantType() || request.IsAuthorizationCodeGrantType()))
            return Reject(Errors.UnsupportedGrantType, "Only the device code, authorization code and refresh token grants are supported.");

        var result = await http.AuthenticateAsync(OpenIddictServerAspNetCoreDefaults.AuthenticationScheme);
        var subject = result.Principal?.GetClaim(Claims.Subject);
        var user = subject is null ? null : await users.FindByIdAsync(subject);
        if (result.Principal is null || user?.PasswordHash is null)
            return Reject(Errors.InvalidGrant, "The account no longer exists. Sign in again.");

        var identity = new ClaimsIdentity(result.Principal.Claims, TokenValidationParameters.DefaultAuthenticationType, Claims.Name, Claims.Role);
        identity.SetClaim(Claims.Name, UserClaims.Actor(user));
        identity.SetDestinations(_ => [Destinations.AccessToken]);

        if (result.Principal.GetAuthorizationId() is { } authorizationId && await authorizations.FindByIdAsync(authorizationId) is { } authorization)
            await SetPropertiesAsync(authorizations, authorization, new() { [LastUsedAt] = DateTime.UtcNow.ToString("O"), [LastIp] = Ip(http) });

        return Results.SignIn(new ClaimsPrincipal(identity), properties: null, OpenIddictServerAspNetCoreDefaults.AuthenticationScheme);
    }

    /// <summary>What the code asks for: the client and the scopes, shown before the user approves.</summary>
    private static async Task<IResult> Describe(HttpContext http, IOpenIddictApplicationManager apps)
    {
        if (await PendingAsync(http) is not { } pending) return InvalidCode();
        var request = http.GetOpenIddictServerRequest();
        return Results.Ok(new
        {
            userCode = request?.UserCode,
            clientName = await ClientNameAsync(apps, pending.App),
            scopes = DeviceScopes(pending),
            mcpOnly = pending.ClientId == MantisOAuth.McpDeviceClientId,
            requestedAt = pending.Principal.GetCreationDate(),
            requestedFromIp = (string?)null,
        });
    }

    /// <summary>
    /// The scopes a device code grants: what was asked. An MCP client without a browser (<see cref="MantisOAuth.McpDeviceClientId"/>)
    /// that asks for no resource scope gets the MCP workflow, and always a refresh token, like the browser sign-in.
    /// </summary>
    private static string[] DeviceScopes(Pending pending)
    {
        var asked = pending.Principal.GetScopes().ToArray();
        if (pending.ClientId != MantisOAuth.McpDeviceClientId) return asked;
        var resource = asked.Where(MantisScopes.All.Contains).ToArray();
        return [.. resource.Length > 0 ? resource : MantisScopes.McpWorkflow, OpenIddictConstants.Scopes.OfflineAccess];
    }

    /// <summary>Approve or deny (form post: <c>user_code</c>, <c>approve=true|false</c>). Both end with a redirect to <see cref="MantisOAuth.VerifyDonePath"/>.</summary>
    private static async Task<IResult> Decide(HttpContext http, CurrentUser cu, CaeDbContext db, IOpenIddictApplicationManager apps,
        IOpenIddictAuthorizationManager authorizations, Audit audit, CancellationToken ct)
    {
        if (await PendingAsync(http) is not { } pending) return InvalidCode();
        if (cu.UserId is not { } userId || await db.Users.FindAsync([userId], ct) is not { } user) return Results.Unauthorized();
        var form = await http.Request.ReadFormAsync(ct);
        var approve = string.Equals(form["approve"], "true", StringComparison.OrdinalIgnoreCase);
        var properties = new AuthenticationProperties { RedirectUri = MantisOAuth.VerifyDonePath };
        var scopes = DeviceScopes(pending);

        if (!approve)
        {
            audit.Add(UserClaims.Actor(user), "oauth.device_denied", "OAuthClient", pending.ClientId, new { scopes });
            await db.SaveChangesAsync(ct);
            return Results.Forbid(properties, Scheme);
        }

        var identity = new ClaimsIdentity(TokenValidationParameters.DefaultAuthenticationType, Claims.Name, Claims.Role);
        identity.SetClaim(Claims.Subject, user.Id.ToString()).SetClaim(Claims.Name, UserClaims.Actor(user));
        identity.SetScopes(scopes);
        // A code sign-in for MCP: the tokens are bound to the MCP resource (RFC 8707), refused by /api.
        if (pending.ClientId == MantisOAuth.McpDeviceClientId)
            identity.SetResources(MantisOAuth.McpResource(http.RequestServices.GetRequiredService<Microsoft.Extensions.Options.IOptions<CaeOptions>>().Value));
        var principal = new ClaimsPrincipal(identity);

        // OpenIddict ties the device code (and every token it leads to) to an ad-hoc authorization created with the
        // request, before anyone signed in. Approving gives it its owner, so it shows up and can be revoked in
        // Connected devices; without one (not expected), a new authorization is created.
        var descriptor = new OpenIddictAuthorizationDescriptor();
        var authorization = pending.Principal.GetAuthorizationId() is { } existingId ? await authorizations.FindByIdAsync(existingId, ct) : null;
        if (authorization is not null) await authorizations.PopulateAsync(descriptor, authorization, ct);
        descriptor.ApplicationId ??= await apps.GetIdAsync(pending.App, ct);
        descriptor.CreationDate = DateTimeOffset.UtcNow;
        descriptor.Principal = principal;
        descriptor.Status = Statuses.Valid;
        descriptor.Subject = user.Id.ToString();
        descriptor.Type = AuthorizationTypes.Permanent;
        descriptor.Scopes.UnionWith(scopes);
        descriptor.Properties[ApprovedIp] = JsonSerializer.SerializeToElement(Ip(http));
        if (authorization is null) authorization = await authorizations.CreateAsync(descriptor, ct);
        else await authorizations.UpdateAsync(authorization, descriptor, ct);
        identity.SetAuthorizationId(await authorizations.GetIdAsync(authorization, ct));
        identity.SetDestinations(_ => [Destinations.AccessToken]);

        audit.Add(UserClaims.Actor(user), "oauth.device_approved", "OAuthClient", pending.ClientId, new { scopes });
        await db.SaveChangesAsync(ct);
        return Results.SignIn(principal, properties, OpenIddictServerAspNetCoreDefaults.AuthenticationScheme);
    }

    /// <summary>The MCP client sent the browser here: on to the consent page of the web UI, with the same parameters.</summary>
    private static IResult ToConsentPage(HttpContext http, Microsoft.Extensions.Options.IOptions<CaeOptions> o)
    {
        var request = http.GetOpenIddictServerRequest()!;
        var query = request.GetParameters().Where(p => !string.IsNullOrEmpty((string?)p.Value)).Select(p => KeyValuePair.Create(p.Key, (string?)p.Value));
        return Results.Redirect(Microsoft.AspNetCore.WebUtilities.QueryHelpers.AddQueryString($"{o.Value.PublicBase}/authorize", query));
    }

    /// <summary>The scopes asked for (the MCP workflow when none), limited to the resource scopes.</summary>
    private static string[] RequestedScopes(OpenIddictRequest request)
    {
        var asked = request.GetScopes().Where(MantisScopes.All.Contains).ToArray();
        return asked.Length > 0 ? asked : Cae.Backend.Mcp.McpAuthorization.DefaultScopes;
    }

    /// <summary>What the consent page shows: who asks (name and, for a metadata document, its host), where the browser goes back, the scopes.</summary>
    private static async Task<IResult> DescribeAuthorization(HttpContext http, IOpenIddictApplicationManager apps, Microsoft.Extensions.Options.IOptions<CaeOptions> o)
    {
        var request = http.GetOpenIddictServerRequest()!;
        var app = await apps.FindByClientIdAsync(request.ClientId!);
        if (app is null) return AuthEndpoints.Error(400, "Unknown client", "invalid_client");
        var props = await apps.GetPropertiesAsync(app);
        var scopes = RequestedScopes(request);
        return Results.Ok(new
        {
            clientId = request.ClientId,
            clientName = await ClientNameAsync(apps, app),
            clientHost = Uri.TryCreate(request.ClientId, UriKind.Absolute, out var cid) ? cid.Host : null,
            source = Prop(props, MantisOAuth.SourceProperty),
            redirectUri = request.RedirectUri,
            scopes,
            copilotOffered = !scopes.Contains(MantisScopes.Copilot),
            resource = MantisOAuth.McpResource(o.Value),
        });
    }

    /// <summary>
    /// Approve or deny (form: the authorization request's parameters + <c>approve=true|false</c>, <c>copilot=true</c> to
    /// also allow server-side Copilot). OpenIddict answers with the client's redirect (code or access_denied), as JSON
    /// for this path (<see cref="AuthorizeApiResponseAsJson"/>).
    /// </summary>
    private static async Task<IResult> DecideAuthorization(HttpContext http, CurrentUser cu, CaeDbContext db, IOpenIddictApplicationManager apps,
        IOpenIddictAuthorizationManager authorizations, Audit audit, Microsoft.Extensions.Options.IOptions<CaeOptions> o, CancellationToken ct)
    {
        var request = http.GetOpenIddictServerRequest()!;
        if (cu.UserId is not { } userId || await db.Users.FindAsync([userId], ct) is not { } user) return Results.Unauthorized();
        var app = await apps.FindByClientIdAsync(request.ClientId!, ct);
        if (app is null) return AuthEndpoints.Error(400, "Unknown client", "invalid_client");
        var form = await http.Request.ReadFormAsync(ct);
        var scopes = RequestedScopes(request).ToList();
        if (string.Equals(form["copilot"], "true", StringComparison.OrdinalIgnoreCase) && !scopes.Contains(MantisScopes.Copilot)) scopes.Add(MantisScopes.Copilot);

        if (!string.Equals(form["approve"], "true", StringComparison.OrdinalIgnoreCase))
        {
            audit.Add(UserClaims.Actor(user), "oauth.authorization_denied", "OAuthClient", request.ClientId, new { scopes });
            await db.SaveChangesAsync(ct);
            return Results.Forbid(new AuthenticationProperties(new Dictionary<string, string?>
            {
                [OpenIddictServerAspNetCoreConstants.Properties.Error] = Errors.AccessDenied,
                [OpenIddictServerAspNetCoreConstants.Properties.ErrorDescription] = "The user denied the access.",
            }), Scheme);
        }

        var identity = new ClaimsIdentity(TokenValidationParameters.DefaultAuthenticationType, Claims.Name, Claims.Role);
        identity.SetClaim(Claims.Subject, user.Id.ToString()).SetClaim(Claims.Name, UserClaims.Actor(user));
        // Refresh tokens (offline_access) so the client stays signed in; the tokens only work on /mcp (RFC 8707).
        identity.SetScopes([.. scopes, Scopes_OfflineAccess]);
        identity.SetResources(MantisOAuth.McpResource(o.Value));

        // One permanent grant per account and client: it shows in Connected devices and revoking it ends its tokens.
        var appId = await apps.GetIdAsync(app, ct);
        object? authorization = null;
        await foreach (var a in authorizations.FindBySubjectAsync(user.Id.ToString(), ct))
            if (await authorizations.GetApplicationIdAsync(a, ct) == appId && await authorizations.GetStatusAsync(a, ct) == Statuses.Valid
                && await authorizations.GetTypeAsync(a, ct) == AuthorizationTypes.Permanent) { authorization = a; break; }
        var descriptor = new OpenIddictAuthorizationDescriptor();
        if (authorization is not null) await authorizations.PopulateAsync(descriptor, authorization, ct);
        descriptor.ApplicationId = appId;
        descriptor.CreationDate ??= DateTimeOffset.UtcNow;
        descriptor.Principal = new ClaimsPrincipal(identity);
        descriptor.Status = Statuses.Valid;
        descriptor.Subject = user.Id.ToString();
        descriptor.Type = AuthorizationTypes.Permanent;
        descriptor.Scopes.Clear();
        descriptor.Scopes.UnionWith(identity.GetScopes());
        descriptor.Properties[ApprovedIp] = JsonSerializer.SerializeToElement(Ip(http));
        if (authorization is null) authorization = await authorizations.CreateAsync(descriptor, ct);
        else await authorizations.UpdateAsync(authorization, descriptor, ct);
        identity.SetAuthorizationId(await authorizations.GetIdAsync(authorization, ct));
        identity.SetDestinations(_ => [Destinations.AccessToken]);

        audit.Add(UserClaims.Actor(user), "oauth.authorization_approved", "OAuthClient", request.ClientId, new { scopes });
        await db.SaveChangesAsync(ct);
        return Results.SignIn(new ClaimsPrincipal(identity), properties: null, OpenIddictServerAspNetCoreDefaults.AuthenticationScheme);
    }

    private const string Scopes_OfflineAccess = OpenIddictConstants.Scopes.OfflineAccess;

    private static async Task<IResult> ListDevices(CurrentUser cu, IOpenIddictAuthorizationManager authorizations, IOpenIddictApplicationManager apps,
        CancellationToken ct)
    {
        if (cu.UserId is not { } userId) return Results.Unauthorized();
        var list = new List<object>();
        await foreach (var a in authorizations.FindBySubjectAsync(userId.ToString(), ct))
        {
            if (await authorizations.GetStatusAsync(a, ct) != Statuses.Valid) continue;
            var appId = await authorizations.GetApplicationIdAsync(a, ct);
            var app = appId is null ? null : await apps.FindByIdAsync(appId, ct);
            var props = await authorizations.GetPropertiesAsync(a, ct);
            list.Add(new
            {
                id = await authorizations.GetIdAsync(a, ct),
                client = app is null ? null : await apps.GetClientIdAsync(app, ct),
                clientName = app is null ? "Unknown client" : await ClientNameAsync(apps, app),
                scopes = await authorizations.GetScopesAsync(a, ct),
                approvedAt = await authorizations.GetCreationDateAsync(a, ct),
                lastUsedAt = Prop(props, LastUsedAt),
                lastIp = Prop(props, LastIp) ?? Prop(props, ApprovedIp),
            });
        }
        return Results.Ok(list);
    }

    private static async Task<IResult> RevokeDevice(string id, CurrentUser cu, CaeDbContext db, IOpenIddictAuthorizationManager authorizations,
        IOpenIddictTokenManager tokens, Audit audit, CancellationToken ct)
    {
        if (cu.UserId is not { } userId) return Results.Unauthorized();
        var authorization = await authorizations.FindByIdAsync(id, ct);
        if (authorization is null || await authorizations.GetSubjectAsync(authorization, ct) != userId.ToString()) return Results.NotFound();
        await authorizations.TryRevokeAsync(authorization, ct);
        await tokens.RevokeByAuthorizationIdAsync(id, ct);
        audit.Add(cu.Login, "oauth.device_revoked", "OAuthAuthorization", id);
        await db.SaveChangesAsync(ct);
        return Results.Ok(new { id, revoked = true });
    }

    private sealed record Pending(ClaimsPrincipal Principal, object App, string ClientId);

    /// <summary>The device request behind the user code of this request, or null when the code is unknown, used or expired.</summary>
    private static async Task<Pending?> PendingAsync(HttpContext http)
    {
        var result = await http.AuthenticateAsync(OpenIddictServerAspNetCoreDefaults.AuthenticationScheme);
        if (!result.Succeeded || result.Principal?.GetClaim(Claims.ClientId) is not { } clientId) return null;
        var apps = http.RequestServices.GetRequiredService<IOpenIddictApplicationManager>();
        var app = await apps.FindByClientIdAsync(clientId);
        return app is null ? null : new Pending(result.Principal, app, clientId);
    }

    private static async Task<string> ClientNameAsync(IOpenIddictApplicationManager apps, object app) =>
        await apps.GetDisplayNameAsync(app) ?? await apps.GetClientIdAsync(app) ?? "Unknown client";

    private static async Task SetPropertiesAsync(IOpenIddictAuthorizationManager manager, object authorization, Dictionary<string, string?> values)
    {
        var descriptor = new OpenIddictAuthorizationDescriptor();
        await manager.PopulateAsync(descriptor, authorization);
        foreach (var (k, v) in values) descriptor.Properties[k] = JsonSerializer.SerializeToElement(v);
        await manager.UpdateAsync(authorization, descriptor);
    }

    private static string? Prop(ImmutableDictionary<string, JsonElement> props, string key) =>
        props.TryGetValue(key, out var v) && v.ValueKind == JsonValueKind.String ? v.GetString() : null;

    private static string? Ip(HttpContext http) => http.Connection.RemoteIpAddress?.ToString();

    private static IResult InvalidCode() => AuthEndpoints.Error(400,
        "This code is not valid, was already used or has expired. Check it, or start again on the device.", "invalid_code");

    private static IResult Reject(string error, string description) => Results.Forbid(new AuthenticationProperties(new Dictionary<string, string?>
    {
        [OpenIddictServerAspNetCoreConstants.Properties.Error] = error,
        [OpenIddictServerAspNetCoreConstants.Properties.ErrorDescription] = description,
    }), Scheme);
}
