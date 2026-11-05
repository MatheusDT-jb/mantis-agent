using Cae.Data;
using Microsoft.EntityFrameworkCore;

namespace Cae.Backend.Infrastructure;

/// <summary>
/// Runs as containers (planning/13 §1, §5): creating, listing, archiving, their documents and choosing what an execution
/// processes. Shared by the REST API, the MCP tools and the mantis CLI, so every interface follows the same rules.
/// Queries go through the owner filters: another account's run is simply not found.
/// </summary>
public static class RunCatalog
{
    public sealed class RunRuleException(string code, string message, int status = StatusCodes.Status409Conflict) : Exception(message)
    {
        public string Code { get; } = code;
        public int Status { get; } = status;
    }

    public static async Task<Run> CreateAsync(CaeDbContext db, Audit audit, string actor, string? name, Guid? goldenSetId, CancellationToken ct)
    {
        var trimmed = (name ?? "").Trim();
        if (trimmed.Length > 200) throw new RunRuleException("invalid_name", "A run name has at most 200 characters", 400);
        GoldenSet? golden = null;
        if (goldenSetId is { } gid && (golden = await db.GoldenSets.FirstOrDefaultAsync(g => g.Id == gid, ct)) is null)
            throw new RunRuleException("golden_not_found", "Golden set not found in your library", 404);
        golden ??= await DefaultGoldenAsync(db, ct);
        var run = new Run
        {
            Name = trimmed.Length > 0 ? trimmed : $"Run {DateTime.UtcNow:yyyy-MM-dd HH:mm}",
            ShortId = RunsMigration.NewShortId(), GoldenSetId = golden?.Id,
        };
        db.Runs.Add(run);
        audit.Add(actor, "run.create", "Run", run.Id.ToString(), new { run.Name, golden = golden?.Id });
        await db.SaveChangesAsync(ct);
        return run;
    }

    public static Task<GoldenSet?> DefaultGoldenAsync(CaeDbContext db, CancellationToken ct) =>
        db.GoldenSets.Where(g => g.IsActive).OrderByDescending(g => g.CreatedAt).FirstOrDefaultAsync(ct);

    /// <summary>A run of the caller (archived ones too), or null.</summary>
    public static Task<Run?> FindAsync(CaeDbContext db, Guid id, CancellationToken ct) =>
        db.Runs.Include(r => r.GoldenSet).FirstOrDefaultAsync(r => r.Id == id, ct);

    /// <summary>
    /// The execution an id designates: a run id means its latest execution (old run ids are both, planning/13 §2.2);
    /// otherwise an execution id. <paramref name="executionId"/>, when given, wins.
    /// </summary>
    public static async Task<Guid?> ResolveExecutionAsync(CaeDbContext db, Guid id, Guid? executionId, CancellationToken ct)
    {
        if (executionId is { } eid)
            return await db.Executions.AnyAsync(e => e.Id == eid && (e.RunId == id || e.Id == id || eid == id), ct) ? eid : null;
        if (await db.Runs.AnyAsync(r => r.Id == id, ct))
            return await db.Executions.Where(e => e.RunId == id).OrderByDescending(e => e.Number).Select(e => (Guid?)e.Id).FirstOrDefaultAsync(ct);
        return await db.Executions.AnyAsync(e => e.Id == id, ct) ? id : null;
    }

    public static async Task<List<object>> ListAsync(CaeDbContext db, bool archived, string? source, CancellationToken ct)
    {
        var runs = await db.Runs.AsNoTracking().Where(r => archived ? r.ArchivedAt != null : r.ArchivedAt == null)
            .OrderByDescending(r => r.UpdatedAt).Take(200)
            .Select(r => new
            {
                r.Id, r.ShortId, r.Name, r.CreatedAt, r.UpdatedAt, r.ArchivedAt, r.GoldenSetId,
                documents = db.Documents.Count(d => d.RunId == r.Id && !d.Deleted),
                last = db.Executions.Where(e => e.RunId == r.Id).OrderByDescending(e => e.Number)
                    .Select(e => new { e.Id, e.ShortId, e.Number, e.Status, e.Source, e.CreatedAt, e.FinishedAt, documents = e.Documents.Count })
                    .FirstOrDefault(),
            }).ToListAsync(ct);
        if (!string.IsNullOrEmpty(source)) runs = runs.Where(r => r.last?.Source == source).ToList();
        return runs.Select(r => (object)new
        {
            r.Id, r.ShortId, r.Name, r.CreatedAt, r.UpdatedAt, r.ArchivedAt, r.GoldenSetId, r.documents, lastExecution = r.last,
        }).ToList();
    }

    public sealed record DocumentView(Guid Id, string FileName, string Sha256, string ContentType, long SizeBytes, DateTime CreatedAt,
        string? UploadedBy, LatestResult? Latest, bool Stale);

    /// <summary>The result of the latest execution that processed a document (planning/13 §5).</summary>
    public sealed record LatestResult(Guid ExecutionId, int Number, string ExecutionStatus, string Status, string? Decision, Guid? GoldenSetId);

    public static async Task<List<DocumentView>> DocumentsAsync(CaeDbContext db, Run run, CancellationToken ct)
    {
        var docs = await db.Documents.AsNoTracking().Where(d => d.RunId == run.Id && !d.Deleted).OrderBy(d => d.FileName).ToListAsync(ct);
        var processed = await (from ed in db.ExecutionDocuments
                               join e in db.Executions on ed.ExecutionId equals e.Id
                               where e.RunId == run.Id
                               select new { ed.DocumentId, e.Id, e.Number, e.Status, DocStatus = ed.Status, ed.Decision, e.GoldenSetId })
            .AsNoTracking().ToListAsync(ct);
        var latest = processed.GroupBy(p => p.DocumentId).ToDictionary(g => g.Key, g => g.MaxBy(p => p.Number)!);
        return docs.Select(d =>
        {
            var l = latest.GetValueOrDefault(d.Id);
            var result = l is null ? null : new LatestResult(l.Id, l.Number, l.Status, l.DocStatus, l.Decision, l.GoldenSetId);
            return new DocumentView(d.Id, d.FileName, d.Sha256, d.ContentType, d.SizeBytes, d.CreatedAt, d.UploadedBy, result,
                result is not null && result.GoldenSetId != run.GoldenSetId);
        }).ToList();
    }

    public static async Task<List<object>> ExecutionsAsync(CaeDbContext db, Run run, CancellationToken ct) =>
        (await db.Executions.AsNoTracking().Where(e => e.RunId == run.Id).OrderByDescending(e => e.Number)
            .Select(e => new
            {
                e.Id, e.ShortId, e.Number, e.Status, e.Source, e.PipelineMode, e.StartedBy, e.CreatedAt, e.StartedAt, e.FinishedAt,
                e.GoldenSetId, documents = e.Documents.Count,
            }).ToListAsync(ct)).Cast<object>().ToList();

    public static async Task<object> DetailAsync(CaeDbContext db, Run run, CancellationToken ct)
    {
        var executions = await ExecutionsAsync(db, run, ct);
        return new
        {
            run.Id, run.ShortId, run.Name, run.CreatedAt, run.UpdatedAt, run.ArchivedAt, run.LastExecutionId,
            golden = run.GoldenSet is null ? null : new { run.GoldenSet.Id, run.GoldenSet.Name, run.GoldenSet.Version },
            documents = await DocumentsAsync(db, run, ct),
            executions,
        };
    }

    public static void EnsureActive(Run run)
    {
        if (run.ArchivedAt is not null)
            throw new RunRuleException("run_archived", "This run is archived: restore it first");
    }

    public static async Task EnsureIdleAsync(CaeDbContext db, Run run, CancellationToken ct)
    {
        if (await db.Executions.AnyAsync(e => e.RunId == run.Id && RunService.ActiveStatuses.Contains(e.Status), ct))
            throw new RunRuleException("execution_in_progress", "An execution of this run is still in progress: wait for it or cancel it first");
    }

    /// <summary>
    /// The documents an execution processes (planning/13 E7): <c>all</c> (default), <c>new</c> (not executed yet) or the
    /// given ids. Throws when nothing is left to process.
    /// </summary>
    public static async Task<List<Document>> SelectDocumentsAsync(CaeDbContext db, Run run, string? mode, IReadOnlyCollection<Guid>? ids, CancellationToken ct)
    {
        var docs = await db.Documents.Where(d => d.RunId == run.Id && !d.Deleted).OrderBy(d => d.FileName).ToListAsync(ct);
        var which = (mode ?? (ids is { Count: > 0 } ? "selected" : "all")).ToLowerInvariant();
        switch (which)
        {
            case "all":
                break;
            case "new":
                var executed = await (from ed in db.ExecutionDocuments join e in db.Executions on ed.ExecutionId equals e.Id
                                      where e.RunId == run.Id select ed.DocumentId).Distinct().ToListAsync(ct);
                docs = docs.Where(d => !executed.Contains(d.Id)).ToList();
                break;
            case "selected":
                var wanted = ids ?? [];
                var unknown = wanted.Where(id => docs.All(d => d.Id != id)).ToList();
                if (unknown.Count > 0) throw new RunRuleException("document_not_found", $"Not documents of this run: {string.Join(", ", unknown)}", 404);
                docs = docs.Where(d => wanted.Contains(d.Id)).ToList();
                break;
            default:
                throw new RunRuleException("invalid_argument", "documents must be all | new | selected", 400);
        }
        if (docs.Count == 0)
            throw new RunRuleException("no_documents", which == "new" ? "Every document of this run was already executed" : "This run has no documents to execute", 400);
        // e.g. an "Earlier documents" run migrated from the old global list may hold two versions of one file
        var twice = docs.GroupBy(d => d.FileName).Where(g => g.Count() > 1).Select(g => g.Key).ToList();
        if (twice.Count > 0)
            throw new RunRuleException("duplicate_names", $"Two documents share a name ({string.Join(", ", twice)}): remove one, or select which to execute");
        return docs;
    }

    /// <summary>The run's golden set; a run without one gets the owner's default (and keeps it).</summary>
    public static async Task<GoldenSet> GoldenForAsync(CaeDbContext db, Run run, CancellationToken ct)
    {
        var golden = run.GoldenSetId is { } gid ? await db.GoldenSets.FirstOrDefaultAsync(g => g.Id == gid, ct) : null;
        if (golden is null && (golden = await DefaultGoldenAsync(db, ct)) is not null) run.GoldenSetId = golden.Id;
        return golden ?? throw new RunRuleException("golden_missing", "No golden records: upload a golden records CSV to your library first", 400);
    }

    public static async Task SetGoldenAsync(CaeDbContext db, Audit audit, string actor, Run run, Guid goldenSetId, CancellationToken ct)
    {
        EnsureActive(run);
        if (!await db.GoldenSets.AnyAsync(g => g.Id == goldenSetId, ct))
            throw new RunRuleException("golden_not_found", "Golden set not found in your library", 404);
        run.GoldenSetId = goldenSetId;
        run.UpdatedAt = DateTime.UtcNow;
        audit.Add(actor, "run.golden", "Run", run.Id.ToString(), new { golden = goldenSetId });
        await db.SaveChangesAsync(ct);
    }

    public static async Task RenameAsync(CaeDbContext db, Audit audit, string actor, Run run, string name, CancellationToken ct)
    {
        var trimmed = (name ?? "").Trim();
        if (trimmed.Length is 0 or > 200) throw new RunRuleException("invalid_name", "Give a name of 1 to 200 characters", 400);
        run.Name = trimmed;
        run.UpdatedAt = DateTime.UtcNow;
        audit.Add(actor, "run.rename", "Run", run.Id.ToString(), new { name = trimmed });
        await db.SaveChangesAsync(ct);
    }

    /// <summary>Archive (E9): hidden, restorable with everything in it. Refused while an execution is in progress.</summary>
    public static async Task ArchiveAsync(CaeDbContext db, Audit audit, string actor, Run run, bool archive, CancellationToken ct)
    {
        if (archive) await EnsureIdleAsync(db, run, ct);
        run.ArchivedAt = archive ? DateTime.UtcNow : null;
        run.UpdatedAt = DateTime.UtcNow;
        audit.Add(actor, archive ? "run.archive" : "run.restore", "Run", run.Id.ToString());
        await db.SaveChangesAsync(ct);
    }

    /// <summary>
    /// Deletes everything an account owns (planning/13 §4.9, 12 §3.3): executions and their children, documents, runs,
    /// golden sets, and the blobs no other account's document shares. Called when the account is deleted.
    /// </summary>
    public static async Task DeleteOwnedDataAsync(CaeDbContext db, IBlobStore blobs, Guid ownerId, CancellationToken ct)
    {
        // explicit owner predicates: this runs for the account being deleted, whatever the request's filter says
        var executions = db.Executions.IgnoreQueryFilters().Where(e => e.OwnerId == ownerId).Select(e => e.Id);
        var artifactKeys = await db.Artifacts.IgnoreQueryFilters().Where(a => executions.Contains(a.ExecutionId)).Select(a => a.BlobKey).ToListAsync(ct);
        var documentKeys = await db.Documents.IgnoreQueryFilters().Where(d => d.OwnerId == ownerId).Select(d => d.BlobKey).Distinct().ToListAsync(ct);
        await db.ReviewTasks.IgnoreQueryFilters().Where(t => executions.Contains(t.ExecutionId)).ExecuteDeleteAsync(ct);
        await db.ChatMessages.IgnoreQueryFilters().Where(m => executions.Contains(m.ExecutionId)).ExecuteDeleteAsync(ct);
        await db.AiUsages.IgnoreQueryFilters().Where(u => u.ExecutionId != null && executions.Contains(u.ExecutionId.Value)).ExecuteDeleteAsync(ct);
        await db.DelegatedTasks.IgnoreQueryFilters().Where(t => executions.Contains(t.ExecutionId)).ExecuteDeleteAsync(ct);
        await db.Executions.IgnoreQueryFilters().Where(e => e.OwnerId == ownerId).ExecuteDeleteAsync(ct);
        await db.Documents.IgnoreQueryFilters().Where(d => d.OwnerId == ownerId).ExecuteDeleteAsync(ct);
        await db.Runs.IgnoreQueryFilters().Where(r => r.OwnerId == ownerId).ExecuteDeleteAsync(ct);
        await db.GoldenSets.IgnoreQueryFilters().Where(g => g.OwnerId == ownerId).ExecuteDeleteAsync(ct);
        var stillUsed = await db.Documents.IgnoreQueryFilters().Where(d => documentKeys.Contains(d.BlobKey)).Select(d => d.BlobKey).ToListAsync(ct);
        foreach (var key in artifactKeys.Concat(documentKeys.Except(stillUsed)))
            try { await blobs.DeleteAsync(key, ct); } catch { /* the rows are gone; an orphan blob is unreachable */ }
    }

    /// <summary>
    /// Removes a document from its run: deleted for good when no execution refers to it (and its blob when no other
    /// document shares it), otherwise hidden and kept for that history (planning/13 §5).
    /// </summary>
    public static async Task RemoveDocumentAsync(CaeDbContext db, IBlobStore blobs, Audit audit, string actor, Run run, Guid documentId, CancellationToken ct)
    {
        EnsureActive(run);
        var doc = await db.Documents.FirstOrDefaultAsync(d => d.Id == documentId && d.RunId == run.Id && !d.Deleted, ct)
                  ?? throw new RunRuleException("document_not_found", "Document not found in this run", 404);
        var referenced = await db.ExecutionDocuments.IgnoreQueryFilters().AnyAsync(ed => ed.DocumentId == doc.Id, ct);
        audit.Add(actor, "document.delete", "Document", doc.Id.ToString(), new { run = run.Id, doc.FileName, kept = referenced });
        if (referenced) doc.Deleted = true;
        else
        {
            db.Documents.Remove(doc);
            var shared = await db.Documents.IgnoreQueryFilters().AnyAsync(d => d.BlobKey == doc.BlobKey && d.Id != doc.Id, ct);
            if (!shared)
                try { await blobs.DeleteAsync(doc.BlobKey, ct); } catch { /* the row is what matters; the blob is unreachable */ }
        }
        run.UpdatedAt = DateTime.UtcNow;
        await db.SaveChangesAsync(ct);
    }
}
