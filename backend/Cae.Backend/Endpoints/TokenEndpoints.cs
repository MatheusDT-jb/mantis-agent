using System.Security.Claims;
using Cae.Backend.Infrastructure;
using Cae.Backend.Infrastructure.Security;
using Cae.Data;
using Microsoft.EntityFrameworkCore;

namespace Cae.Backend.Endpoints;

/// <summary>Personal access tokens of the signed-in user (planning/10 §2.5). Browser session only.</summary>
public static class TokenEndpoints
{
    public record CreateTokenRequest(string Name, List<string>? Scopes, int? ExpiresInDays);

    public static void MapTokens(this IEndpointRouteBuilder app)
    {
        var g = app.MapGroup("/api/me/tokens").WithTags("Access tokens").RequireAuthorization(AccessTokenSetup.CookieOnlyPolicy);

        g.MapGet("/", async (ClaimsPrincipal user, CaeDbContext db, CancellationToken ct) =>
        {
            var uid = UserId(user);
            var now = DateTime.UtcNow;
            var list = await db.AccessTokens.Where(t => t.UserId == uid).OrderByDescending(t => t.CreatedAt).ToListAsync(ct);
            return Results.Ok(new
            {
                scopes = Scopes.All,
                presets = Scopes.Presets,
                defaultDays = AccessTokenDefaults.DefaultDays,
                maxDays = AccessTokenDefaults.MaxDays,
                tokens = list.Select(t => new
                {
                    t.Id, t.Name, t.Prefix, scopes = t.Scopes.Split(' ', StringSplitOptions.RemoveEmptyEntries), t.CreatedAt, t.ExpiresAt,
                    t.LastUsedAt, t.RevokedAt,
                    status = t.RevokedAt is not null ? "revoked" : t.ExpiresAt <= now ? "expired" : "active",
                }),
            });
        });

        g.MapPost("/", async (CreateTokenRequest req, ClaimsPrincipal user, CaeDbContext db, Audit audit, CancellationToken ct) =>
        {
            var uid = UserId(user);
            var name = (req.Name ?? "").Trim();
            if (name.Length is 0 or > 100) return Results.BadRequest(new { error = "A name of 1 to 100 characters is required" });
            var scopes = (req.Scopes ?? []).Select(s => s.Trim()).Where(s => s.Length > 0).Distinct().ToList();
            if (scopes.Count == 0) return Results.BadRequest(new { error = "Choose at least one scope" });
            var unknown = scopes.Except(Scopes.All).ToList();
            if (unknown.Count > 0) return Results.BadRequest(new { error = $"Unknown scope(s): {string.Join(", ", unknown)}" });
            var days = req.ExpiresInDays ?? AccessTokenDefaults.DefaultDays;
            if (days is < 1 or > AccessTokenDefaults.MaxDays)
                return Results.BadRequest(new { error = $"Expiry must be between 1 and {AccessTokenDefaults.MaxDays} days" });
            var now = DateTime.UtcNow;
            var active = await db.AccessTokens.CountAsync(t => t.UserId == uid && t.RevokedAt == null && t.ExpiresAt > now, ct);
            if (active >= AccessTokenDefaults.MaxActivePerUser)
                return Results.BadRequest(new { error = $"You already have {AccessTokenDefaults.MaxActivePerUser} active tokens: revoke one first" });

            var token = AccessTokenFormat.Generate();
            var entity = new AccessToken
            {
                UserId = uid, Name = name, Prefix = AccessTokenFormat.DisplayPrefix(token), SecretHash = AccessTokenFormat.Hash(token),
                Scopes = string.Join(' ', scopes), ExpiresAt = now.AddDays(days),
            };
            db.AccessTokens.Add(entity);
            audit.Add(user.Identity?.Name ?? "", "token.create", "AccessToken", entity.Id.ToString(), new { name, scopes, days });
            await db.SaveChangesAsync(ct);
            // The only time the token is returned: it can't be shown again.
            return Results.Ok(new { entity.Id, entity.Name, entity.Prefix, scopes, entity.ExpiresAt, token });
        });

        g.MapDelete("/{id:guid}", async (Guid id, ClaimsPrincipal user, CaeDbContext db, Audit audit, CancellationToken ct) =>
        {
            var uid = UserId(user);
            var t = await db.AccessTokens.FirstOrDefaultAsync(x => x.Id == id && x.UserId == uid, ct);
            if (t is null) return Results.NotFound();
            t.RevokedAt ??= DateTime.UtcNow;
            audit.Add(user.Identity?.Name ?? "", "token.revoke", "AccessToken", id.ToString(), new { t.Name });
            await db.SaveChangesAsync(ct);
            return Results.Ok(new { id, revoked = true });
        });
    }

    private static Guid UserId(ClaimsPrincipal user) => Guid.Parse(user.FindFirstValue(ClaimTypes.NameIdentifier)!);
}
