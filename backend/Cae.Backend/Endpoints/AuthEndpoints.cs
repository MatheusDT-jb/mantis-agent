using System.Collections.Concurrent;
using System.Security.Claims;
using Cae.Backend.Infrastructure;
using Cae.Data;
using Microsoft.AspNetCore.Authentication;
using Microsoft.AspNetCore.Authentication.Cookies;
using Microsoft.EntityFrameworkCore;
using Microsoft.Extensions.Caching.Memory;

namespace Cae.Backend.Endpoints;

public static class AuthEndpoints
{
    private record DeviceFlowState(string DeviceCode, DateTime ExpiresAt, int Interval);
    private static readonly ConcurrentDictionary<string, DeviceFlowState> Flows = new();

    public record PollRequest(string FlowId);
    public record PatRequest(string Token);
    public record CopilotStatus(bool Ok, string Detail, string[] Models, DateTime CheckedAt);

    public static void MapAuth(this IEndpointRouteBuilder app)
    {
        var g = app.MapGroup("/api/auth").WithTags("Auth");

        g.MapGet("/config", (GitHubClient gh) => Results.Ok(new { deviceFlowEnabled = gh.DeviceFlowEnabled, patEnabled = true })).AllowAnonymous();

        g.MapPost("/device/start", async (GitHubClient gh, CancellationToken ct) =>
        {
            if (!gh.DeviceFlowEnabled)
                return Results.Problem("Device Flow is not configured (GitHub OAuth App client id missing). Use a PAT.", statusCode: 400);
            var r = await gh.StartDeviceFlowAsync(ct);
            var flowId = Guid.NewGuid().ToString("N");
            Flows[flowId] = new DeviceFlowState(r.DeviceCode, DateTime.UtcNow.AddSeconds(r.ExpiresIn), r.Interval);
            return Results.Ok(new { flowId, userCode = r.UserCode, verificationUri = r.VerificationUri, expiresIn = r.ExpiresIn, interval = r.Interval });
        }).AllowAnonymous();

        g.MapPost("/device/poll", async (PollRequest req, GitHubClient gh, HttpContext http, IServiceProvider sp, CancellationToken ct) =>
        {
            if (!Flows.TryGetValue(req.FlowId, out var flow)) return Results.Ok(new { status = "expired", error = "Unknown or finished flow" });
            if (DateTime.UtcNow > flow.ExpiresAt) { Flows.TryRemove(req.FlowId, out _); return Results.Ok(new { status = "expired", error = "The code expired. Start again." }); }
            var res = await gh.PollAsync(flow.DeviceCode, ct);
            if (res.Status == "slow_down") Flows[req.FlowId] = flow with { Interval = res.Interval ?? flow.Interval + 5 };
            if (res.Status != "authorized") return Results.Ok(new { status = res.Status, interval = res.Interval, error = res.Error });
            Flows.TryRemove(req.FlowId, out _);
            return await CompleteLoginAsync(res.AccessToken!, "DEVICE", http, sp, ct);
        }).AllowAnonymous();

        g.MapPost("/pat", async (PatRequest req, HttpContext http, IServiceProvider sp, CancellationToken ct) =>
        {
            if (string.IsNullOrWhiteSpace(req.Token)) return Results.BadRequest(new { error = "Token is required" });
            if (req.Token.Trim().StartsWith("ghp_", StringComparison.Ordinal))
                return Results.BadRequest(new { error = "Classic personal access tokens (ghp_…) are rejected by the Copilot API. Create a fine-grained PAT (github_pat_…) with the 'Copilot Requests' permission, or use Sign in with GitHub." });
            return await CompleteLoginAsync(req.Token.Trim(), "PAT", http, sp, ct);
        }).AllowAnonymous();

        g.MapGet("/me", async (CurrentUser cu, CaeDbContext db, IMemoryCache cache, CancellationToken ct) =>
        {
            if (cu.UserId is not { } id) return Results.Ok(new { authenticated = false });
            var user = await db.Users.FindAsync([id], ct);
            if (user is null) return Results.Ok(new { authenticated = false });
            var hasToken = await cu.GetTokenAsync(ct) is not null;
            var copilot = cache.Get<CopilotStatus>($"copilot:{id}");
            return Results.Ok(new { authenticated = hasToken, login = user.GitHubLogin, name = user.Name, avatarUrl = user.AvatarUrl, copilot });
        }).AllowAnonymous();

        g.MapPost("/copilot/recheck", async (CurrentUser cu, WorkerClient worker, IMemoryCache cache, CancellationToken ct) =>
        {
            var token = await cu.GetTokenAsync(ct);
            if (token is null || cu.UserId is not { } id) return Results.Unauthorized();
            var (ok, detail, models) = await worker.CopilotCheckAsync(token, ct);
            var st = new CopilotStatus(ok, detail, models, DateTime.UtcNow);
            cache.Set($"copilot:{id}", st, TimeSpan.FromHours(12));
            return Results.Ok(st);
        });

        g.MapPost("/logout", async (HttpContext http, CurrentUser cu, CaeDbContext db, Audit audit, CancellationToken ct) =>
        {
            if (cu.UserId is { } id)
            {
                await db.Credentials.Where(c => c.UserId == id && c.RevokedAt == null)
                    .ExecuteUpdateAsync(s => s.SetProperty(c => c.RevokedAt, DateTime.UtcNow), ct);
                audit.Add(cu.Login, "auth.logout", "User", id.ToString());
                await db.SaveChangesAsync(ct);
            }
            await http.SignOutAsync(CookieAuthenticationDefaults.AuthenticationScheme);
            return Results.Ok(new { ok = true });
        }).AllowAnonymous();
    }

    private static async Task<IResult> CompleteLoginAsync(string token, string kind, HttpContext http, IServiceProvider sp, CancellationToken ct)
    {
        var gh = sp.GetRequiredService<GitHubClient>();
        var db = sp.GetRequiredService<CaeDbContext>();
        var worker = sp.GetRequiredService<WorkerClient>();
        var protector = sp.GetRequiredService<TokenProtector>();
        var cache = sp.GetRequiredService<IMemoryCache>();
        var audit = sp.GetRequiredService<Audit>();

        var ghUser = await gh.GetUserAsync(token, ct);
        if (ghUser is null) return Results.BadRequest(new { status = "error", error = "GitHub rejected the token (invalid or expired)." });

        (bool ok, string detail, string[] models) copilot;
        try { copilot = await worker.CopilotCheckAsync(token, ct); }
        catch (Exception e) { copilot = (false, $"AI worker unavailable: {e.Message}", []); }

        var user = await db.Users.FirstOrDefaultAsync(u => u.GitHubId == ghUser.Id, ct);
        if (user is null) { user = new User { GitHubId = ghUser.Id }; db.Users.Add(user); }
        user.GitHubLogin = ghUser.Login;
        user.Name = ghUser.Name;
        user.AvatarUrl = ghUser.AvatarUrl;
        user.LastLoginAt = DateTime.UtcNow;
        await db.Credentials.Where(c => c.UserId == user.Id && c.RevokedAt == null)
            .ExecuteUpdateAsync(s => s.SetProperty(c => c.RevokedAt, DateTime.UtcNow), ct);
        db.Credentials.Add(new Credential { UserId = user.Id, Kind = kind, TokenEncrypted = protector.Protect(token) });
        audit.Add(ghUser.Login, "auth.login", "User", user.Id.ToString(), new { kind, copilot = copilot.ok });
        await db.SaveChangesAsync(ct);

        var status = new CopilotStatus(copilot.ok, copilot.detail, copilot.models, DateTime.UtcNow);
        cache.Set($"copilot:{user.Id}", status, TimeSpan.FromHours(12));

        var identity = new ClaimsIdentity(
            [new Claim(ClaimTypes.NameIdentifier, user.Id.ToString()), new Claim(ClaimTypes.Name, user.GitHubLogin)],
            CookieAuthenticationDefaults.AuthenticationScheme);
        await http.SignInAsync(CookieAuthenticationDefaults.AuthenticationScheme, new ClaimsPrincipal(identity),
            new AuthenticationProperties { IsPersistent = true, ExpiresUtc = DateTimeOffset.UtcNow.AddDays(7) });
        return Results.Ok(new { status = "authorized", login = user.GitHubLogin, name = user.Name, avatarUrl = user.AvatarUrl, copilot = status });
    }
}
