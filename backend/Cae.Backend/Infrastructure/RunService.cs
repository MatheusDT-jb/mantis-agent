using System.Collections.Concurrent;
using System.Text;
using System.Text.Json;
using System.Text.Json.Nodes;
using Cae.Data;
using Microsoft.AspNetCore.SignalR;
using Microsoft.EntityFrameworkCore;

namespace Cae.Backend.Infrastructure;

/// <summary>Run lifecycle shared by the public API and the worker callbacks.</summary>
public sealed class RunService(CaeDbContext db, IBlobStore blobs, IHubContext<RunHub> hub, WorkerClient worker, ILogger<RunService> log)
{
    public static readonly string[] Stages = ["parse", "classify", "extract", "validate", "investigate", "route"];
    private static readonly ConcurrentDictionary<Guid, SemaphoreSlim> Locks = new();
    private static readonly HashSet<string> Terminal = ["success", "warning", "failed", "skipped", "needs_human"];
    public static readonly JsonSerializerOptions Json = new(JsonSerializerDefaults.Web);

    public static SemaphoreSlim LockFor(Guid runId) => Locks.GetOrAdd(runId, _ => new SemaphoreSlim(1, 1));

    public Task Broadcast(Guid runId, string method, object payload) =>
        hub.Clients.Group($"run:{runId}").SendAsync(method, payload);

    public async Task ApplyEventsAsync(Run run, JsonArray events, CancellationToken ct)
    {
        foreach (var node in events)
        {
            if (node is not JsonObject e) continue;
            var type = e["type"]?.GetValue<string>();
            if (type == "step") await ApplyStep(run, e, ct);
            else if (type == "run") await ApplyRunEvent(run, e, ct);
            else if (type == "document")
            {
                var name = e["document"]?.GetValue<string>();
                var rd = run.Documents.FirstOrDefault(d => d.FileName == name);
                if (rd is not null) { rd.Status = "done"; rd.Decision = e["decision"]?.GetValue<string>(); }
            }
            await Broadcast(run.Id, "runEvent", e);
        }
        await db.SaveChangesAsync(ct);
    }

    private async Task ApplyStep(Run run, JsonObject e, CancellationToken ct)
    {
        var docName = e["document"]?.GetValue<string>() ?? "";
        var stage = e["stage"]?.GetValue<string>() ?? "";
        var status = e["status"]?.GetValue<string>() ?? "";
        var step = run.Steps.FirstOrDefault(s => s.DocumentName == docName && s.Stage == stage)
                   ?? await db.RunSteps.FirstOrDefaultAsync(s => s.RunId == run.Id && s.DocumentName == docName && s.Stage == stage, ct);
        if (step is null)
        {
            step = new RunStep { RunId = run.Id, DocumentName = docName, Stage = stage, Order = Array.IndexOf(Stages, stage) };
            db.RunSteps.Add(step);
            run.Steps.Add(step);
        }
        var at = DateTime.TryParse(e["at"]?.GetValue<string>(), out var t) ? t.ToUniversalTime() : DateTime.UtcNow;
        var msg = e["message"]?.GetValue<string>();
        step.Log += $"[{at:HH:mm:ss}] {status}{(string.IsNullOrEmpty(msg) ? "" : " — " + msg)}\n";
        if (status == "running") { step.StartedAt ??= at; if (!Terminal.Contains(step.Status)) step.Status = "running"; return; }
        if (status == "queued") { if (step.Status == "queued") step.Message = msg; return; }
        step.Status = status;
        step.Message = msg;
        step.FinishedAt = at;
        step.DurationMs = e["duration_ms"]?.GetValue<int>();
        var rd = run.Documents.FirstOrDefault(d => d.FileName == docName);
        if (rd is not null && rd.Status == "queued") rd.Status = "running";
    }

    private async Task ApplyRunEvent(Run run, JsonObject e, CancellationToken ct)
    {
        var status = e["status"]?.GetValue<string>();
        switch (status)
        {
            case "running":
                run.Status = RunStatus.Running;
                run.StartedAt ??= DateTime.UtcNow;
                break;
            case "completed":
            case "cancelled":
                run.Status = status == "cancelled" ? RunStatus.Cancelled : RunStatus.Finalizing;
                run.SummaryJson = e["summary"]?.ToJsonString();
                // investigate step never ran for docs that didn't need it
                foreach (var s in run.Steps.Where(s => s.Status == "queued")) s.Status = "skipped";
                break;
            case "artifacts_ready":
                if (run.Status != RunStatus.Cancelled) run.Status = RunStatus.Completed;
                run.FinishedAt = DateTime.UtcNow;
                await PostCompletionMessageAsync(run, ct);
                await db.SaveChangesAsync(ct);
                await Broadcast(run.Id, "runCompleted", await SummaryAsync(run.Id, ct));
                break;
            case "failed":
                run.Status = RunStatus.Failed;
                run.Message = e["message"]?.GetValue<string>();
                run.FinishedAt = DateTime.UtcNow;
                break;
        }
    }

    public async Task<Record> UpsertRecordAsync(Run run, JsonObject payload, CancellationToken ct)
    {
        var recordId = payload["record_id"]!.GetValue<string>();
        var rec = await db.Records.FirstOrDefaultAsync(r => r.RunId == run.Id && r.RecordId == recordId, ct);
        if (rec is null) { rec = new Record { RunId = run.Id, RecordId = recordId }; db.Records.Add(rec); }
        else rec.Version++;
        FillSummary(rec, payload);
        if (rec.Decision == "HUMAN_REVIEW" && rec.ReviewState == "none")
        {
            rec.ReviewState = "pending";
            db.ReviewTasks.Add(new ReviewTask
            {
                RunId = run.Id, RecordRowId = rec.Id, RecordId = recordId, DocumentName = rec.DocumentName,
                Priority = rec.Priority ?? "MEDIUM", ReasonsJson = payload["routing"]?["reasons"]?.ToJsonString() ?? "[]",
            });
        }
        await db.SaveChangesAsync(ct);
        await Broadcast(run.Id, "recordUpdated", new { recordId, rec.Decision, rec.Priority, rec.DocumentConfidence, rec.ReviewState });
        return rec;
    }

    public static void FillSummary(Record rec, JsonObject payload)
    {
        rec.DocumentName = payload["document"]?["file_name"]?.GetValue<string>() ?? rec.DocumentName;
        rec.EventType = payload["classification"]?["event_type"]?.GetValue<string>();
        rec.Decision = payload["routing"]?["decision"]?.GetValue<string>() ?? "";
        rec.Priority = payload["routing"]?["priority"]?.GetValue<string>();
        rec.DocumentConfidence = payload["routing"]?["document_confidence"]?.GetValue<double>() ?? 0;
        rec.PayloadJson = payload.ToJsonString();
        rec.UpdatedAt = DateTime.UtcNow;
    }

    public async Task<Artifact> SaveArtifactAsync(Guid runId, string name, byte[] bytes, CancellationToken ct)
    {
        var version = await db.Artifacts.CountAsync(a => a.RunId == runId && a.Name == name, ct) + 1;
        var kind = name.StartsWith("exceptions_report") ? "exceptions" : name == "run_manifest.json" ? "manifest"
            : name.EndsWith(".json") ? "record" : "other";
        var art = new Artifact
        {
            RunId = runId, Name = name, Kind = kind, Version = version, SizeBytes = bytes.Length,
            Sha256 = Hashing.Sha256Hex(bytes), BlobKey = $"runs/{runId:N}/artifacts/v{version}/{name}",
        };
        await blobs.PutAsync(art.BlobKey, new MemoryStream(bytes), name.EndsWith(".json") ? "application/json" : "text/plain", ct);
        db.Artifacts.Add(art);
        await db.SaveChangesAsync(ct);
        return art;
    }

    public async Task<List<Artifact>> LatestArtifactsAsync(Guid runId, CancellationToken ct) =>
        (await db.Artifacts.Where(a => a.RunId == runId).ToListAsync(ct))
            .GroupBy(a => a.Name).Select(g => g.OrderByDescending(a => a.Version).First()).OrderBy(a => a.Name).ToList();

    public async Task<string> ReadArtifactTextAsync(Artifact a, CancellationToken ct)
    {
        await using var s = await blobs.OpenReadAsync(a.BlobKey, ct);
        using var r = new StreamReader(s, Encoding.UTF8);
        return await r.ReadToEndAsync(ct);
    }

    /// <summary>After a human correction/decision: store the new record JSON and regenerate the exceptions report.</summary>
    public async Task RegenerateOutputsAsync(Run run, Record rec, CancellationToken ct)
    {
        var fileName = rec.RecordId.EndsWith("#1") ? rec.RecordId[..^2] + ".json" : rec.RecordId.Replace("#", "__") + ".json";
        await SaveArtifactAsync(run.Id, fileName, Encoding.UTF8.GetBytes(JsonNode.Parse(rec.PayloadJson)!.ToJsonString(new JsonSerializerOptions { WriteIndented = true })), ct);
        var records = await db.Records.Where(r => r.RunId == run.Id).OrderBy(r => r.DocumentName).Select(r => r.PayloadJson).ToListAsync(ct);
        var golden = await db.GoldenSets.FindAsync([run.GoldenSetId], ct);
        var goldenRows = await db.GoldenRecords.CountAsync(r => r.GoldenSetId == run.GoldenSetId, ct);
        try
        {
            var reports = await worker.ReportsAsync(new
            {
                run_id = run.ShortId,
                records = records.Select(p => JsonNode.Parse(p)).ToList(),
                golden_summary = new { source = golden?.Name, sha256 = golden?.Sha256, rows = goldenRows },
            }, ct);
            if (reports is not null)
            {
                await SaveArtifactAsync(run.Id, "exceptions_report.md", Encoding.UTF8.GetBytes(reports["md"]!.GetValue<string>()), ct);
                await SaveArtifactAsync(run.Id, "exceptions_report.csv", Encoding.UTF8.GetBytes(reports["csv"]!.GetValue<string>()), ct);
            }
        }
        catch (Exception e) { log.LogWarning(e, "Could not regenerate exceptions report"); }
    }

    public async Task<object> SummaryAsync(Guid runId, CancellationToken ct)
    {
        var records = await db.Records.Where(r => r.RunId == runId).ToListAsync(ct);
        var openReviews = await db.ReviewTasks.CountAsync(t => t.RunId == runId && t.Status == ReviewStatus.Open, ct);
        return new
        {
            runId,
            counts = records.GroupBy(r => r.Decision).ToDictionary(g => g.Key, g => g.Count()),
            openReviews,
            artifacts = (await LatestArtifactsAsync(runId, ct)).Select(a => new { a.Name, a.Kind, a.Version, a.SizeBytes }),
        };
    }

    /// <summary>Deterministic end-of-run chat message: what is missing/uncertain and where to download everything.</summary>
    private async Task PostCompletionMessageAsync(Run run, CancellationToken ct)
    {
        var records = await db.Records.Where(r => r.RunId == run.Id).OrderBy(r => r.DocumentName).ToListAsync(ct);
        var sb = new StringBuilder();
        sb.AppendLine($"**Run `{run.ShortId}` finished** — {records.Count} record(s).");
        sb.AppendLine();
        foreach (var g in records.GroupBy(r => r.Decision)) sb.AppendLine($"- **{g.Key}**: {g.Count()}");
        var review = records.Where(r => r.Decision == "HUMAN_REVIEW").ToList();
        if (review.Count > 0)
        {
            sb.AppendLine().AppendLine("### Needs your review").AppendLine().AppendLine("| Document | Priority | Field | Why |").AppendLine("|---|---|---|---|");
            foreach (var r in review)
            {
                var reasons = JsonNode.Parse(r.PayloadJson)?["routing"]?["reasons"]?.AsArray() ?? [];
                foreach (var reason in reasons.Take(4))
                    sb.AppendLine($"| {r.DocumentName} | {reason?["priority"]} | {reason?["field"] ?? "—"} | {Escape(reason?["message"]?.GetValue<string>())} |");
            }
        }
        var withNotes = records.Where(r => r.Decision == "APPROVED_WITH_NOTES").Select(r => r.DocumentName).ToList();
        if (withNotes.Count > 0) sb.AppendLine().AppendLine($"Resolved by the investigation (approved with notes): {string.Join(", ", withNotes)}.");
        sb.AppendLine().AppendLine($"Download everything: [all outputs (.zip)](/api/runs/{run.Id}/artifacts.zip) · [exceptions report](/api/runs/{run.Id}/artifacts/exceptions_report.md)");
        sb.AppendLine().AppendLine("Ask me anything about these documents, or tell me what to correct.");
        db.ChatMessages.Add(new ChatMessage { RunId = run.Id, Role = "assistant", Content = sb.ToString(), Author = "system", MetaJson = "{\"kind\":\"completion\"}" });
    }

    private static string Escape(string? s)
    {
        var t = (s ?? "").Replace("|", "\\|").Replace("\n", " ");
        return t.Length > 180 ? t[..177] + "…" : t;
    }
}
