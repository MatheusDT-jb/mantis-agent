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

        var verify = app.MapGroup("/api/oauth").WithTags("OAuth").RequireAuthorization(AccessTokenSetup.CookieOnlyPolicy);
        verify.MapGet("/verify", Describe).RequireRateLimiting(CodeRateLimitPolicy);
        verify.MapPost("/verify", Decide).RequireRateLimiting(CodeRateLimitPolicy);
        verify.MapGet("/verify/done", () => Results.Ok(new { ok = true }));

        var devices = app.MapGroup("/api/me/devices").WithTags("OAuth").RequireAuthorization(AccessTokenSetup.CookieOnlyPolicy);
        devices.MapGet("/", ListDevices);
        devices.MapDelete("/{id}", RevokeDevice);
    }

    private static async Task<IResult> Token(HttpContext http, UserManager<User> users, IOpenIddictAuthorizationManager authorizations)
    {
        var request = http.GetOpenIddictServerRequest();
        if (request is null || !(request.IsDeviceCodeGrantType() || request.IsRefreshTokenGrantType()))
            return Reject(Errors.UnsupportedGrantType, "Only the device code and refresh token grants are supported.");

        var result = await http.AuthenticateAsync(OpenIddictServerAspNetCoreDefaults.AuthenticationScheme);
        var subject = result.Principal?.GetClaim(Claims.Subject);
        var user = subject is null ? null : await users.FindByIdAsync(subject);
        if (result.Principal is null || user?.PasswordHash is null)
            return Reject(Errors.InvalidGrant, "The account no longer exists. Sign in again with mantis -auth.");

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
            scopes = pending.Principal.GetScopes(),
            requestedAt = pending.Principal.GetCreationDate(),
            requestedFromIp = (string?)null,
        });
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
        var scopes = pending.Principal.GetScopes();

        if (!approve)
        {
            audit.Add(UserClaims.Actor(user), "oauth.device_denied", "OAuthClient", pending.ClientId, new { scopes });
            await db.SaveChangesAsync(ct);
            return Results.Forbid(properties, Scheme);
        }

        var identity = new ClaimsIdentity(TokenValidationParameters.DefaultAuthenticationType, Claims.Name, Claims.Role);
        identity.SetClaim(Claims.Subject, user.Id.ToString()).SetClaim(Claims.Name, UserClaims.Actor(user));
        identity.SetScopes(scopes);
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
