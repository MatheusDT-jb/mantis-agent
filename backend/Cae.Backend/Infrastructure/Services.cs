using System.Security.Claims;
using System.Text.Json;
using Cae.Data;
using Microsoft.AspNetCore.SignalR;
using Microsoft.EntityFrameworkCore;
using Microsoft.Extensions.Options;

namespace Cae.Backend.Infrastructure;

/// <summary>Live run updates. Clients join the group of the run they are watching.</summary>
public sealed class RunHub : Hub
{
    public Task Watch(string runId) => Groups.AddToGroupAsync(Context.ConnectionId, $"run:{runId}");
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

/// <summary>Resolves the signed-in GitHub user and their decrypted token (null when anonymous).</summary>
public sealed class CurrentUser(IHttpContextAccessor accessor, CaeDbContext db, TokenProtector protector)
{
    public Guid? UserId =>
        Guid.TryParse(accessor.HttpContext?.User.FindFirstValue(ClaimTypes.NameIdentifier), out var id) ? id : null;

    public string Login => accessor.HttpContext?.User.FindFirstValue(ClaimTypes.Name) ?? "anonymous";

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

public static class Seeder
{
    public static async Task SeedAsync(IServiceProvider sp, CancellationToken ct = default)
    {
        using var scope = sp.CreateScope();
        var db = scope.ServiceProvider.GetRequiredService<CaeDbContext>();
        var opts = scope.ServiceProvider.GetRequiredService<IOptions<CaeOptions>>().Value;
        var env = scope.ServiceProvider.GetRequiredService<IWebHostEnvironment>();
        var log = scope.ServiceProvider.GetRequiredService<ILoggerFactory>().CreateLogger("Seeder");
        if (opts.SeedGoldenRecords) await SeedGoldenAsync(db, opts, env, log, ct);
        else log.LogInformation("Golden records seed disabled (no-data environment)");
        if (opts.SeedSampleDocuments)
            await SeedDocumentsAsync(db, scope.ServiceProvider.GetRequiredService<IBlobStore>(), opts, env, log, ct);
    }

    private static async Task SeedGoldenAsync(CaeDbContext db, CaeOptions opts, IWebHostEnvironment env, ILogger log, CancellationToken ct)
    {
        if (await db.GoldenSets.AnyAsync(ct)) return;
        var path = Path.GetFullPath(Path.Combine(env.ContentRootPath, opts.GoldenSeedPath));
        if (!File.Exists(path)) { log.LogWarning("Golden records seed not found at {Path}", path); return; }
        var parsed = GoldenCsv.Parse(await File.ReadAllBytesAsync(path, ct));
        if (parsed.Errors.Count > 0) { log.LogWarning("Seed golden CSV invalid: {Errors}", parsed.Errors); return; }
        db.GoldenSets.Add(new GoldenSet
        {
            Name = "default (golden records.csv)", Sha256 = parsed.Sha256, CsvContent = parsed.Csv, IsDefault = true,
            IsActive = true, Records = parsed.Records, UploadedBy = "seed",
        });
        await db.SaveChangesAsync(ct);
        log.LogInformation("Seeded default golden set with {Count} records", parsed.Records.Count);
    }

    /// <summary>Uploads the sample notices once. Deleted documents count too, so removing them in the UI is permanent.</summary>
    private static async Task SeedDocumentsAsync(CaeDbContext db, IBlobStore blobs, CaeOptions opts, IWebHostEnvironment env,
        ILogger log, CancellationToken ct)
    {
        if (await db.Documents.AnyAsync(ct)) return;
        var dir = Path.GetFullPath(Path.Combine(env.ContentRootPath, opts.SampleDocumentsPath));
        if (!Directory.Exists(dir)) { log.LogWarning("Sample documents folder not found at {Path}", dir); return; }
        var types = new Microsoft.AspNetCore.StaticFiles.FileExtensionContentTypeProvider();
        var count = 0;
        foreach (var path in Directory.EnumerateFiles(dir).Order())
        {
            var name = Path.GetFileName(path);
            var ext = Path.GetExtension(name);
            if (!Endpoints.DocumentEndpoints.AllowedExtensions.Contains(ext)) continue;
            var bytes = await File.ReadAllBytesAsync(path, ct);
            if (bytes.Length == 0 || bytes.Length > opts.MaxUploadBytes) continue;
            var sha = Hashing.Sha256Hex(bytes);
            var doc = new Document
            {
                FileName = name, Sha256 = sha, SizeBytes = bytes.Length, UploadedBy = "seed",
                ContentType = types.TryGetContentType(name, out var ctype) ? ctype : "application/octet-stream",
            };
            doc.BlobKey = $"documents/{doc.Id:N}/{sha}{ext.ToLowerInvariant()}";
            await blobs.PutAsync(doc.BlobKey, new MemoryStream(bytes), doc.ContentType, ct);
            db.Documents.Add(doc);
            count++;
        }
        await db.SaveChangesAsync(ct);
        log.LogInformation("Seeded {Count} sample documents from {Path}", count, dir);
    }
}
