using System.Text.Json.Nodes;
using Cae.Backend.Infrastructure;
using Cae.Backend.Infrastructure.Security;
using Cae.Data;
using Microsoft.EntityFrameworkCore;
using Microsoft.Extensions.Options;

namespace Cae.Backend.Endpoints;

/// <summary>Operational metrics: documents, data quality, AI usage/cost, timing (planning/06-telemetry.md).</summary>
public static class TelemetryEndpoints
{
    public static void MapTelemetry(this IEndpointRouteBuilder app)
    {
        var g = app.MapGroup("/api/telemetry").WithTags("Telemetry").RequireScope(Scopes.TelemetryRead);

        g.MapGet("/summary", async (DateTime? from, DateTime? to, Guid? runId, Guid? executionId, string? source, CaeDbContext db,
            IOptions<TelemetryOptions> rates, CancellationToken ct) =>
            Results.Ok(TelemetryCalculator.Summary(await LoadAsync(db, from, to, runId, ct, source, executionId), rates.Value)));

        g.MapGet("/documents", async (DateTime? from, DateTime? to, Guid? runId, Guid? executionId, string? source, CaeDbContext db,
            IOptions<TelemetryOptions> rates, CancellationToken ct) =>
            Results.Ok(TelemetryCalculator.Documents(await LoadAsync(db, from, to, runId, ct, source, executionId), rates.Value)
                .OrderByDescending(d => d.RunCreatedAt).ThenBy(d => d.DocumentName)));

        // The caller's executions (the mantis CLI's `-tel`); mine=true: only those the signed-in user started.
        g.MapGet("/runs", async (bool? mine, Guid? runId, CurrentUser cu, CaeDbContext db, CancellationToken ct) =>
        {
            var q = db.Executions.AsQueryable();
            if (runId is { } rid) q = q.Where(r => r.RunId == rid || r.Id == rid);
            if (mine == true)
            {
                if (cu.UserId is null) return Results.Unauthorized();
                var login = cu.Login;
                q = q.Where(r => r.StartedBy == login);
            }
            return Results.Ok(await q.OrderByDescending(r => r.CreatedAt)
                .Select(r => new
                {
                    r.Id, r.ShortId, r.CreatedAt, r.Status, documents = r.Documents.Count, r.StartedBy, r.PipelineMode, r.Source,
                    r.RunId, r.Number, runName = r.Run == null ? null : r.Run.Name,
                })
                .Take(200).ToListAsync(ct));
        });
    }

    /// <summary>Documents/records/reviews/steps are scoped by execution creation time; AI usage by call time.
    /// <paramref name="runId"/> keeps one run's executions (an old run id is also its execution's id);
    /// <paramref name="source"/> (ui | mcp | mcp-local | cli) keeps only the executions started from that interface.
    /// Archived runs are left out unless asked for by id (planning/13 §5).</summary>
    public static async Task<TelemetryInput> LoadAsync(CaeDbContext db, DateTime? from, DateTime? to, Guid? runId, CancellationToken ct,
        string? source = null, Guid? executionId = null)
    {
        var fromUtc = from is { } f ? DateTime.SpecifyKind(f, DateTimeKind.Utc) : (DateTime?)null;
        var toUtc = to is { } t ? DateTime.SpecifyKind(t, DateTimeKind.Utc) : (DateTime?)null;

        var runsQ = db.Executions.AsNoTracking();
        if (runId is { } rid) runsQ = runsQ.Where(r => r.RunId == rid || r.Id == rid);
        if (executionId is { } eid) runsQ = runsQ.Where(r => r.Id == eid);
        if (runId is null && executionId is null) runsQ = runsQ.Where(r => r.Run == null || r.Run.ArchivedAt == null);
        if (!string.IsNullOrEmpty(source)) runsQ = runsQ.Where(r => r.Source == source);
        if (fromUtc is { } a) runsQ = runsQ.Where(r => r.CreatedAt >= a);
        if (toUtc is { } b) runsQ = runsQ.Where(r => r.CreatedAt < b);
        var runs = await runsQ.Select(r => new { r.Id, r.ShortId, r.CreatedAt, r.StartedAt, r.Source }).ToListAsync(ct);
        var ids = runs.Select(r => r.Id).ToList();
        var runById = runs.ToDictionary(r => r.Id);

        var docs = (await db.ExecutionDocuments.AsNoTracking().Where(d => ids.Contains(d.ExecutionId)).ToListAsync(ct))
            .Select(d =>
            {
                var r = runById[d.ExecutionId];
                return new TDoc(d.ExecutionId, r.ShortId, r.CreatedAt, r.StartedAt, d.FileName, d.Status, d.StartedAt, d.FinishedAt, r.Source);
            }).ToList();
        var records = await db.Records.AsNoTracking().Where(r => ids.Contains(r.ExecutionId))
            .Select(r => new TRecord(r.ExecutionId, r.DocumentName, r.RecordId, r.EventType, r.Decision, r.ReviewState,
                r.FieldsTotal, r.FieldsConfident, r.FieldsUncertain)).ToListAsync(ct);
        var reviews = (await db.ReviewTasks.AsNoTracking().Include(t => t.Corrections).Where(t => ids.Contains(t.ExecutionId)).ToListAsync(ct))
            .Select(t => new TReview(t.ExecutionId, t.RecordId, t.DocumentName, t.Status, t.Resolution, t.CreatedAt, t.ResolvedAt,
                t.Corrections.Select(c => c.Field).Distinct().Count())).ToList();
        var steps = await db.ExecutionSteps.AsNoTracking().Where(s => ids.Contains(s.ExecutionId))
            .Select(s => new TStep(s.Stage, s.Status, s.DurationMs)).ToListAsync(ct);

        var usageQ = db.AiUsages.AsNoTracking();
        if (runId is not null || executionId is not null || !string.IsNullOrEmpty(source))
            usageQ = usageQ.Where(u => u.ExecutionId != null && ids.Contains(u.ExecutionId.Value));
        else
            usageQ = usageQ.Where(u => u.ExecutionId == null || !db.Executions.Any(e => e.Id == u.ExecutionId && e.Run != null && e.Run.ArchivedAt != null));
        if (fromUtc is { } ua) usageQ = usageQ.Where(u => u.At >= ua);
        if (toUtc is { } ub) usageQ = usageQ.Where(u => u.At < ub);
        var usage = await usageQ.Select(u => new TUsage(u.ExecutionId, u.DocumentName, u.Purpose, u.Provider, u.Model, u.InputTokens,
            u.OutputTokens, u.CacheReadTokens, u.CacheWriteTokens, u.PremiumRequests, u.NanoAiu, u.DurationMs, u.At)).ToListAsync(ct);

        return new TelemetryInput(docs, records, reviews, usage, steps);
    }
}

/// <summary>Fills the telemetry columns added after data already existed (field counts, document timings). Idempotent.</summary>
public static class TelemetryBackfill
{
    public static async Task RunAsync(IServiceProvider sp, CancellationToken ct = default)
    {
        using var scope = sp.CreateScope();
        var db = scope.ServiceProvider.GetRequiredService<CaeDbContext>();
        var log = scope.ServiceProvider.GetRequiredService<ILoggerFactory>().CreateLogger("TelemetryBackfill");

        var records = await db.Records.Where(r => r.FieldsTotal == 0).ToListAsync(ct);
        var counted = 0;
        foreach (var r in records)
        {
            if (JsonNode.Parse(r.PayloadJson) is not JsonObject payload) continue;
            (r.FieldsTotal, r.FieldsConfident, r.FieldsUncertain) = RunService.CountFields(payload);
            if (r.FieldsTotal > 0) counted++;
        }

        var docs = await db.ExecutionDocuments.Where(d => d.Status == "done" && (d.StartedAt == null || d.FinishedAt == null)).ToListAsync(ct);
        var timed = 0;
        foreach (var d in docs)
        {
            var steps = await db.ExecutionSteps.Where(s => s.ExecutionId == d.ExecutionId && s.DocumentName == d.FileName).ToListAsync(ct);
            d.StartedAt ??= steps.Where(s => s.StartedAt != null).Select(s => s.StartedAt).Min();
            d.FinishedAt ??= steps.Where(s => s.FinishedAt != null).Select(s => s.FinishedAt).Max();
            if (d.StartedAt is not null && d.FinishedAt is not null) timed++;
        }
        if (counted + timed > 0)
        {
            await db.SaveChangesAsync(ct);
            log.LogInformation("Telemetry backfill: field counts for {Records} record(s), timings for {Docs} document(s)", counted, timed);
        }
    }
}
