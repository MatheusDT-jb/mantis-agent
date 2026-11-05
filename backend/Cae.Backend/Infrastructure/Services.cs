using System.Security.Claims;
using System.Text.Json;
using Cae.Data;
using Microsoft.AspNetCore.SignalR;
using Microsoft.EntityFrameworkCore;
using Microsoft.Extensions.Options;

namespace Cae.Backend.Infrastructure;

/// <summary>Live run updates. Clients join the group of the run they are watching.</summary>
public sealed class RunHub(CaeDbContext db) : Hub
{
    /// <summary>Live updates of an execution (or a run): only for the account that owns it (planning/13 §4.6).</summary>
    public async Task Watch(string runId)
    {
        if (!Guid.TryParse(runId, out var id)) throw new HubException("Unknown run");
        var me = UserClaims.UserId(Context.User);
        // explicit owner check (the hub connection outlives the request the owner filter reads)
        var owned = me is { } uid && (
            await db.Executions.IgnoreQueryFilters().AnyAsync(e => e.Id == id && e.OwnerId == uid)
            || await db.Runs.IgnoreQueryFilters().AnyAsync(r => r.Id == id && r.OwnerId == uid));
        if (!owned) throw new HubException("Unknown run");
        await Groups.AddToGroupAsync(Context.ConnectionId, $"run:{runId}");
    }

    public Task Unwatch(string runId) => Groups.RemoveFromGroupAsync(Context.ConnectionId, $"run:{runId}");
}

public sealed class Audit(CaeDbContext db)
{
    public void Add(string actor, string action, string? entityType = null, string? entityId = null, object? data = null) =>
        db.AuditEvents.Add(new AuditEvent
        {
            Actor = actor, Action = action, EntityType = entityType, EntityId = entityId,
            DataJson = data is null ? null : JsonSerializer.Serialize(data),
        });
}

/// <summary>The signed-in account (cookie, OAuth or personal token) and its linked GitHub token (null when not linked).</summary>
public sealed class CurrentUser(IHttpContextAccessor accessor, CaeDbContext db, TokenProtector protector)
{
    public Guid? UserId => UserClaims.UserId(accessor.HttpContext?.User);

    public string Login => UserClaims.Name(accessor.HttpContext?.User) ?? "anonymous";

    public async Task<string?> GetTokenAsync(CancellationToken ct)
    {
        if (UserId is not { } id) return null;
        var cred = await db.Credentials.Where(c => c.UserId == id && c.RevokedAt == null)
            .OrderByDescending(c => c.CreatedAt).FirstOrDefaultAsync(ct);
        if (cred is null) return null;
        try { return protector.Unprotect(cred.TokenEncrypted); }
        catch { return null; }
    }
}

/// <summary>
/// Sample data of a new account (planning/13 §4.7, D5 of planning/12), in the Initial data profile: the default golden
/// records as the account's default set, and an "Example notices" run with the sample notices.
/// </summary>
public static class AccountSamples
{
    public const string ExampleRunName = "Example notices";
    public const string DefaultGoldenName = "default (golden records.csv)";

    /// <summary>Creates what the account doesn't have yet. Runs as <paramref name="userId"/> (the caller may be signed out).</summary>
    public static async Task EnsureAsync(IServiceProvider sp, Guid userId, string actor, CancellationToken ct = default)
    {
        var db = sp.GetRequiredService<CaeDbContext>();
        var opts = sp.GetRequiredService<IOptions<CaeOptions>>().Value;
        var env = sp.GetRequiredService<IWebHostEnvironment>();
        var log = sp.GetRequiredService<ILoggerFactory>().CreateLogger("AccountSamples");
        using var _ = sp.GetRequiredService<HttpOwnerScope>().ActAs(userId);

        if (opts.SeedGoldenRecords && !await db.GoldenSets.AnyAsync(ct))
        {
            var path = Path.GetFullPath(Path.Combine(env.ContentRootPath, opts.GoldenSeedPath));
            var parsed = File.Exists(path) ? GoldenCsv.Parse(await File.ReadAllBytesAsync(path, ct)) : null;
            if (parsed is null) log.LogWarning("Golden records seed not found at {Path}", path);
            else if (parsed.Errors.Count > 0) log.LogWarning("Seed golden CSV invalid: {Errors}", parsed.Errors);
            else
            {
                db.GoldenSets.Add(new GoldenSet
                {
                    OwnerId = userId, Name = DefaultGoldenName, Sha256 = parsed.Sha256, CsvContent = parsed.Csv, IsDefault = true,
                    IsActive = true, Records = parsed.Records, UploadedBy = "seed",
                });
                await db.SaveChangesAsync(ct);
            }
        }

        if (!opts.SeedSampleDocuments || await db.Runs.IgnoreQueryFilters().AnyAsync(r => r.OwnerId == userId, ct)) return;
        var dir = Path.GetFullPath(Path.Combine(env.ContentRootPath, opts.SampleDocumentsPath));
        if (!Directory.Exists(dir)) { log.LogWarning("Sample documents folder not found at {Path}", dir); return; }
        var run = new Run
        {
            OwnerId = userId, Name = ExampleRunName, ShortId = RunsMigration.NewShortId(),
            GoldenSetId = await db.GoldenSets.Where(g => g.IsActive).Select(g => (Guid?)g.Id).FirstOrDefaultAsync(ct),
        };
        db.Runs.Add(run);
        var docs = sp.GetRequiredService<DocumentService>();
        foreach (var path in Directory.EnumerateFiles(dir).Order())
        {
            var name = Path.GetFileName(path);
            if (!Endpoints.DocumentEndpoints.AllowedExtensions.Contains(Path.GetExtension(name))) continue;
            var size = new FileInfo(path).Length;
            if (size == 0 || size > opts.MaxDocumentBytes) continue;
            await using var fs = File.OpenRead(path);
            await docs.StoreAsync(fs, name, null, actor, run, ct);
        }
        await db.SaveChangesAsync(ct);
        log.LogInformation("Account {User}: sample run with {Count} notices", userId, run.Documents.Count);
    }
}