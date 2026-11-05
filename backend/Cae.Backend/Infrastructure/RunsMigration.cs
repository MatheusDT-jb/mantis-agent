using Cae.Data;
using Microsoft.EntityFrameworkCore;

namespace Cae.Backend.Infrastructure;

/// <summary>
/// Moves data from before runs owned documents (planning/13 §3). Idempotent: only rows not linked yet are touched, so
/// it runs at every start and after the first sign-up (when rows waiting for an owner can be assigned).
/// <list type="number">
/// <item>Every execution without a run becomes a run with one execution, with the same id (old links keep working).</item>
/// <item>Its documents move into that run; a document used by several runs is copied (same blob).</item>
/// <item>Documents no execution used go to an "Earlier documents" run.</item>
/// <item>Owners: the account whose email or linked GitHub login wrote the row; <c>seed</c>, <c>demo</c>, <c>anonymous</c> and
/// unknown writers go to the first account (D4 of planning/12). Without any account the rows wait.</item>
/// </list>
/// </summary>
public sealed class RunsMigration(CaeDbContext db, Audit audit, ILogger<RunsMigration> log)
{
    public const string EarlierDocumentsName = "Earlier documents";

    public async Task RunAsync(CancellationToken ct = default)
    {
        var owners = await OwnerResolver.LoadAsync(db, ct);
        int runs = 0, copies = 0, earlier = 0;

        foreach (var exec in await db.Executions.IgnoreQueryFilters().Include(e => e.Documents)
                     .Where(e => e.RunId == null).OrderBy(e => e.CreatedAt).ToListAsync(ct))
        {
            var run = new Run
            {
                Id = exec.Id, Name = $"Run {exec.ShortId} · {exec.CreatedAt:yyyy-MM-dd HH:mm}", ShortId = exec.ShortId,
                OwnerId = owners.Resolve(exec.StartedBy), GoldenSetId = exec.GoldenSetId, CreatedAt = exec.CreatedAt,
                UpdatedAt = exec.FinishedAt ?? exec.CreatedAt, LastExecutionId = exec.Id,
            };
            db.Runs.Add(run);
            exec.RunId = run.Id;
            exec.Number = 1;
            exec.OwnerId = run.OwnerId;
            runs++;
            foreach (var ed in exec.Documents)
            {
                var doc = await db.Documents.IgnoreQueryFilters().FirstOrDefaultAsync(d => d.Id == ed.DocumentId, ct)
                          ?? db.Documents.Local.FirstOrDefault(d => d.Id == ed.DocumentId);
                if (doc is null) continue;
                if (doc.RunId is null || doc.RunId == run.Id)
                {
                    doc.RunId = run.Id;
                    doc.OwnerId = run.OwnerId;
                    continue;
                }
                var copy = CopyInto(doc, run);
                db.Documents.Add(copy);
                ed.DocumentId = copy.Id;
                copies++;
            }
            await db.SaveChangesAsync(ct);
        }

        // Documents no execution used: one "Earlier documents" run per owner.
        foreach (var group in (await db.Documents.IgnoreQueryFilters().Where(d => d.RunId == null).ToListAsync(ct))
                     .GroupBy(d => owners.Resolve(d.UploadedBy)))
        {
            var run = new Run { Name = EarlierDocumentsName, ShortId = NewShortId(), OwnerId = group.Key };
            run.GoldenSetId = await DefaultGoldenAsync(group.Key, ct);
            db.Runs.Add(run);
            foreach (var d in group) { d.RunId = run.Id; d.OwnerId = group.Key; earlier++; }
            await db.SaveChangesAsync(ct);
        }

        await AssignOwnersAsync(owners, ct);
        if (runs + copies + earlier > 0)
        {
            audit.Add("system", "migration.runs", "Run", null, new { runs, copies, earlier });
            await db.SaveChangesAsync(ct);
            log.LogInformation("Runs migration (planning/13): {Runs} run(s) from executions, {Copies} document copies, {Earlier} earlier document(s)",
                runs, copies, earlier);
        }
    }

    /// <summary>Rows still waiting for an owner (no account existed when they were migrated).</summary>
    private async Task AssignOwnersAsync(OwnerResolver owners, CancellationToken ct)
    {
        if (owners.First is null) return;
        var assigned = 0;
        foreach (var set in await db.GoldenSets.IgnoreQueryFilters().Where(g => g.OwnerId == null).ToListAsync(ct))
        {
            set.OwnerId = owners.Resolve(set.UploadedBy);
            assigned++;
        }
        await db.SaveChangesAsync(ct);
        foreach (var run in await db.Runs.IgnoreQueryFilters().Where(r => r.OwnerId == null).ToListAsync(ct))
        {
            var writer = await db.Executions.IgnoreQueryFilters().Where(e => e.RunId == run.Id).Select(e => e.StartedBy).FirstOrDefaultAsync(ct)
                         ?? await db.Documents.IgnoreQueryFilters().Where(d => d.RunId == run.Id).Select(d => d.UploadedBy).FirstOrDefaultAsync(ct);
            run.OwnerId = owners.Resolve(writer);
            assigned++;
        }
        await db.SaveChangesAsync(ct);
        foreach (var e in await db.Executions.IgnoreQueryFilters().Where(e => e.OwnerId == null && e.RunId != null).ToListAsync(ct))
            e.OwnerId = await db.Runs.IgnoreQueryFilters().Where(r => r.Id == e.RunId).Select(r => r.OwnerId).FirstAsync(ct);
        foreach (var d in await db.Documents.IgnoreQueryFilters().Where(d => d.OwnerId == null && d.RunId != null).ToListAsync(ct))
            d.OwnerId = await db.Runs.IgnoreQueryFilters().Where(r => r.Id == d.RunId).Select(r => r.OwnerId).FirstAsync(ct);
        await db.SaveChangesAsync(ct);
        await OwnGoldenSetsOfRunsAsync(ct);
        await EnsureOneDefaultPerOwnerAsync(ct);
        if (assigned > 0) log.LogInformation("Runs migration: {Count} row(s) assigned to their owner", assigned);
    }

    /// <summary>A run must use a set of its own owner's library: other owners' sets are copied into it (planning/13 E1).</summary>
    private async Task OwnGoldenSetsOfRunsAsync(CancellationToken ct)
    {
        var runs = await db.Runs.IgnoreQueryFilters().Where(r => r.OwnerId != null && r.GoldenSetId != null).ToListAsync(ct);
        foreach (var run in runs)
        {
            var set = await db.GoldenSets.IgnoreQueryFilters().Include(g => g.Records).FirstAsync(g => g.Id == run.GoldenSetId, ct);
            if (set.OwnerId == run.OwnerId) continue;
            var own = await db.GoldenSets.IgnoreQueryFilters()
                .FirstOrDefaultAsync(g => g.OwnerId == run.OwnerId && g.Name == set.Name && g.Sha256 == set.Sha256, ct);
            if (own is null)
            {
                own = new GoldenSet
                {
                    OwnerId = run.OwnerId, Name = set.Name, Version = set.Version, Sha256 = set.Sha256, CsvContent = set.CsvContent,
                    IsDefault = set.IsDefault, UploadedBy = set.UploadedBy, CreatedAt = set.CreatedAt,
                    Records = set.Records.Select(r => new GoldenRecord
                    {
                        Emissor = r.Emissor, Cnpj = r.Cnpj, Isin = r.Isin, Ticker = r.Ticker, Classe = r.Classe,
                        SegmentoListagem = r.SegmentoListagem, Status = r.Status,
                    }).ToList(),
                };
                db.GoldenSets.Add(own);
                await db.SaveChangesAsync(ct); // the executions below point at it with a direct UPDATE (foreign key)
            }
            var oldId = run.GoldenSetId;
            run.GoldenSetId = own.Id;
            await db.Executions.IgnoreQueryFilters().Where(e => e.RunId == run.Id && e.GoldenSetId == oldId)
                .ExecuteUpdateAsync(s => s.SetProperty(e => e.GoldenSetId, own.Id), ct);
            await db.SaveChangesAsync(ct);
        }
    }

    private async Task EnsureOneDefaultPerOwnerAsync(CancellationToken ct)
    {
        var sets = await db.GoldenSets.IgnoreQueryFilters().Where(g => g.OwnerId != null).ToListAsync(ct);
        foreach (var owner in sets.GroupBy(g => g.OwnerId))
        {
            var defaults = owner.Where(g => g.IsActive).OrderByDescending(g => g.CreatedAt).ToList();
            if (defaults.Count == 1) continue;
            var keep = defaults.FirstOrDefault() ?? owner.OrderByDescending(g => g.CreatedAt).First();
            foreach (var g in owner) g.IsActive = g.Id == keep.Id;
        }
        await db.SaveChangesAsync(ct);
    }

    private async Task<Guid?> DefaultGoldenAsync(Guid? owner, CancellationToken ct) =>
        await db.GoldenSets.IgnoreQueryFilters().Where(g => g.IsActive && (owner == null || g.OwnerId == owner || g.OwnerId == null))
            .OrderByDescending(g => g.CreatedAt).Select(g => (Guid?)g.Id).FirstOrDefaultAsync(ct);

    /// <summary>The same file in another run: a new document row sharing the blob (planning/13 E8).</summary>
    public static Document CopyInto(Document doc, Run run) => new()
    {
        RunId = run.Id, OwnerId = run.OwnerId, FileName = doc.FileName, Sha256 = doc.Sha256, ContentHmac = doc.ContentHmac,
        ContentType = doc.ContentType, SizeBytes = doc.SizeBytes, BlobKey = doc.BlobKey, UploadedBy = doc.UploadedBy,
        CreatedAt = doc.CreatedAt, Deleted = doc.Deleted,
    };

    public static string NewShortId() => Guid.NewGuid().ToString("N")[..10];

    /// <summary>Maps the text owner of old rows (email, GitHub login, seed/demo/anonymous) to an account.</summary>
    private sealed class OwnerResolver(Dictionary<string, Guid> byName, Guid? first)
    {
        public Guid? First => first;

        public Guid? Resolve(string? writer) =>
            writer is not null && byName.TryGetValue(writer.Trim(), out var id) ? id : first;

        public static async Task<OwnerResolver> LoadAsync(CaeDbContext db, CancellationToken ct)
        {
            var users = await db.Users.Where(u => u.PasswordHash != null).OrderBy(u => u.CreatedAt)
                .Select(u => new { u.Id, u.Email, u.GitHubLogin }).ToListAsync(ct);
            var map = new Dictionary<string, Guid>(StringComparer.OrdinalIgnoreCase);
            foreach (var u in users)
            {
                if (u.Email is { } e) map.TryAdd(e, u.Id);
                if (u.GitHubLogin is { } g) map.TryAdd(g, u.Id);
            }
            return new OwnerResolver(map, users.FirstOrDefault()?.Id);
        }
    }
}
