using System.Collections.Concurrent;
using Cae.Backend.Infrastructure;
using Cae.Backend.Infrastructure.Security;
using Cae.Data;
using Microsoft.EntityFrameworkCore;
using Microsoft.Extensions.Caching.Memory;

namespace Cae.Backend.Endpoints;

/// <summary>
/// The GitHub account linked to a Mantis account (planning/12 §2.1, §2.3): its token gives Copilot to the pipeline,
/// chat and review assistant, and its photo is shown at the top right. GitHub is never used to sign in (D1).
/// </summary>
public static class GitHubEndpoints
{
    private record DeviceFlowState(Guid UserId, string DeviceCode, DateTime ExpiresAt, int Interval);
    private static readonly ConcurrentDictionary<string, DeviceFlowState> Flows = new();

    public record PollRequest(string FlowId);
    public record PatRequest(string Token);
    public record CopilotStatus(bool Ok, string Detail, string[] Models, DateTime CheckedAt);

    public static string CopilotKey(Guid userId) => $"copilot:{userId}";

    public static void MapGitHub(this IEndpointRouteBuilder app)
    {
        var g = app.MapGroup("/api/github").WithTags("GitHub link");
        // Linking stores a GitHub credential on the account: the browser session only, never a CLI or MCP token.
        var link = g.MapGroup("").RequireAuthorization(AccessTokenSetup.CookieOnlyPolicy);

        link.MapGet("/config", (GitHubClient gh) => Results.Ok(new { deviceFlowEnabled = gh.DeviceFlowEnabled, patEnabled = true }));

        link.MapPost("/device/start", async (CurrentUser cu, GitHubClient gh, CancellationToken ct) =>
        {
            if (cu.UserId is not { } id) return Results.Unauthorized();
            if (!gh.DeviceFlowEnabled)
                return AuthEndpoints.Error(400, "GitHub sign-in is not configured (GitHub OAuth App client id missing). Use a fine-grained token.", "device_flow_disabled");
            var r = await gh.StartDeviceFlowAsync(ct);
            var flowId = Guid.NewGuid().ToString("N");
            Flows[flowId] = new DeviceFlowState(id, r.DeviceCode, DateTime.UtcNow.AddSeconds(r.ExpiresIn), r.Interval);
            return Results.Ok(new { flowId, userCode = r.UserCode, verificationUri = r.VerificationUri, expiresIn = r.ExpiresIn, interval = r.Interval });
        });

        link.MapPost("/device/poll", async (PollRequest req, CurrentUser cu, GitHubClient gh, IServiceProvider sp, CancellationToken ct) =>
        {
            if (!Flows.TryGetValue(req.FlowId, out var flow) || flow.UserId != cu.UserId)
                return Results.Ok(new { status = "expired", error = "Unknown or finished flow" });
            if (DateTime.UtcNow > flow.ExpiresAt) { Flows.TryRemove(req.FlowId, out _); return Results.Ok(new { status = "expired", error = "The code expired. Start again." }); }
            var res = await gh.PollAsync(flow.DeviceCode, ct);
            if (res.Status == "slow_down") Flows[req.FlowId] = flow with { Interval = res.Interval ?? flow.Interval + 5 };
            if (res.Status != "authorized") return Results.Ok(new { status = res.Status, interval = res.Interval, error = res.Error });
            Flows.TryRemove(req.FlowId, out _);
            return await LinkAsync(flow.UserId, res.AccessToken!, "DEVICE", sp, ct);
        });

        link.MapPost("/pat", async (PatRequest req, CurrentUser cu, IServiceProvider sp, CancellationToken ct) =>
        {
            if (cu.UserId is not { } id) return Results.Unauthorized();
            var token = (req.Token ?? "").Trim();
            if (token.Length == 0) return AuthEndpoints.Error(400, "Token is required", "invalid_token");
            if (token.StartsWith("ghp_", StringComparison.Ordinal))
                return AuthEndpoints.Error(400, "Classic personal access tokens (ghp_…) are rejected by the Copilot API. Create a fine-grained token (github_pat_…) with the 'Copilot Requests' permission, or use Link GitHub.", "classic_pat");
            return await LinkAsync(id, token, "PAT", sp, ct);
        });

        link.MapPost("/unlink", async (CurrentUser cu, CaeDbContext db, IMemoryCache cache, Audit audit, CancellationToken ct) =>
        {
            if (cu.UserId is not { } id || await db.Users.FindAsync([id], ct) is not { } user) return Results.Unauthorized();
            await db.Credentials.Where(c => c.UserId == id && c.RevokedAt == null)
                .ExecuteUpdateAsync(s => s.SetProperty(c => c.RevokedAt, DateTime.UtcNow), ct);
            audit.Add(UserClaims.Actor(user), "github.unlink", "User", id.ToString(), new { login = user.GitHubLogin });
            user.GitHubId = null;
            user.GitHubLogin = null;
            user.AvatarUrl = null;
            await db.SaveChangesAsync(ct);
            cache.Remove(CopilotKey(id));
            return Results.Ok(new { ok = true });
        });

        // Any signed-in client (the CLI checks Copilot before a run).
        g.MapPost("/recheck", async (CurrentUser cu, WorkerClient worker, IMemoryCache cache, CancellationToken ct) =>
        {
            if (cu.UserId is not { } id) return Results.Unauthorized();
            var token = await cu.GetTokenAsync(ct);
            if (token is null) return AuthEndpoints.Error(409, "No GitHub account is linked. Link one in Account → GitHub & Copilot.", "github_not_linked");
            var (ok, detail, models) = await worker.CopilotCheckAsync(token, ct);
            var st = new CopilotStatus(ok, detail, models, DateTime.UtcNow);
            cache.Set(CopilotKey(id), st, TimeSpan.FromHours(12));
            return Results.Ok(st);
        });
    }

    /// <summary>
    /// Links a GitHub account to <paramref name="userId"/>. A GitHub account linked to another Mantis account is refused
    /// (409). A user row from before accounts (GitHub only, no password) is taken over: its settings and personal tokens
    /// move to this account and the old row is removed (planning/12 §2.4).
    /// </summary>
    private static async Task<IResult> LinkAsync(Guid userId, string token, string kind, IServiceProvider sp, CancellationToken ct)
    {
        var gh = sp.GetRequiredService<GitHubClient>();
        var db = sp.GetRequiredService<CaeDbContext>();
        var worker = sp.GetRequiredService<WorkerClient>();
        var protector = sp.GetRequiredService<TokenProtector>();
        var cache = sp.GetRequiredService<IMemoryCache>();
        var audit = sp.GetRequiredService<Audit>();

        if (await db.Users.FindAsync([userId], ct) is not { } user) return Results.Unauthorized();
        var ghUser = await gh.GetUserAsync(token, ct);
        if (ghUser is null) return AuthEndpoints.Error(400, "GitHub rejected the token (invalid or expired).", "github_rejected");

        var other = await db.Users.FirstOrDefaultAsync(u => u.GitHubId == ghUser.Id && u.Id != userId, ct);
        if (other is not null)
        {
            if (other.PasswordHash is not null)
                return AuthEndpoints.Error(409, "This GitHub account is linked to another Mantis account. Unlink it there first.", "github_taken");
            user.SettingsJson ??= other.SettingsJson;
            await db.AccessTokens.Where(t => t.UserId == other.Id).ExecuteUpdateAsync(s => s.SetProperty(t => t.UserId, userId), ct);
            db.Users.Remove(other);
            audit.Add(UserClaims.Actor(user), "account.github_claimed", "User", userId.ToString(), new { legacyUserId = other.Id, login = ghUser.Login });
            await db.SaveChangesAsync(ct);
        }

        (bool ok, string detail, string[] models) copilot;
        try { copilot = await worker.CopilotCheckAsync(token, ct); }
        catch (Exception e) { copilot = (false, $"AI worker unavailable: {e.Message}", []); }

        user.GitHubId = ghUser.Id;
        user.GitHubLogin = ghUser.Login;
        user.AvatarUrl = ghUser.AvatarUrl;
        if (string.IsNullOrWhiteSpace(user.Name)) user.Name = ghUser.Name ?? ghUser.Login;
        await db.Credentials.Where(c => c.UserId == userId && c.RevokedAt == null)
            .ExecuteUpdateAsync(s => s.SetProperty(c => c.RevokedAt, DateTime.UtcNow), ct);
        db.Credentials.Add(new Credential { UserId = userId, Kind = kind, TokenEncrypted = protector.Protect(token) });
        audit.Add(UserClaims.Actor(user), "github.link", "User", userId.ToString(), new { kind, login = ghUser.Login, copilot = copilot.ok });
        await db.SaveChangesAsync(ct);

        cache.Set(CopilotKey(userId), new CopilotStatus(copilot.ok, copilot.detail, copilot.models, DateTime.UtcNow), TimeSpan.FromHours(12));
        return Results.Ok(new { status = "authorized", me = AuthEndpoints.Me(user, cache) });
    }
}
