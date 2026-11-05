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

    /// <summary>What an execution is started with, whatever the interface (web UI, REST, MCP, CLI).</summary>
    public sealed record RunSpec(
        Run Run, IReadOnlyList<Document> Documents, GoldenSet Golden, string PolicyProfile, string Mode, bool UseCopilot,
        Dictionary<string, string> Models, string? StartedBy, string Source = "ui", string? Investigator = null,
        string? ClientInfoJson = null, string? ClientModel = null);

    /// <summary>Statuses during which a run can't be executed again (planning/13 §5).</summary>
    public static readonly string[] ActiveStatuses = [RunStatus.Queued, RunStatus.Running, RunStatus.Finalizing, RunStatus.AwaitingClient];

    public sealed class ExecutionInProgressException(Guid executionId)
        : InvalidOperationException("An execution of this run is still in progress: wait for it or cancel it first")
    {
        public Guid ExecutionId { get; } = executionId;
    }

    /// <summary>
    /// Creates execution #n of a run (documents, step grid) and dispatches it to the worker. Shared by REST, MCP and
    /// the CLI. Open reviews of older executions for the documents executed again are superseded (planning/13 E10).
    /// </summary>
    public async Task<Execution> StartAsync(RunSpec spec, string? githubToken, string callbackUrl, Audit audit, CancellationToken ct)
    {
        var run = await CreateAsync(spec, audit, ct);
        var needsToken = spec.UseCopilot || spec.Mode == "copilot" || spec.Investigator == "copilot";
        try
        {
            await worker.StartRunAsync(new
            {
                run_id = run.Id.ToString(),
                documents = DocumentRefs(spec),
                golden_csv = spec.Golden.CsvContent,
                golden_name = spec.Golden.Name,
                policy_profile = run.PolicyProfile,
                callback_url = callbackUrl,
                use_copilot = spec.UseCopilot,
                pipeline_mode = spec.Mode,
                models = spec.Models,
                investigator = spec.Investigator,
                client_model = spec.ClientModel,
            }, needsToken ? githubToken : null, ct);
            run.Status = RunStatus.Running;
            run.StartedAt = DateTime.UtcNow;
        }
        catch (Exception e)
        {
            run.Status = RunStatus.Failed;
            run.Message = $"AI worker unavailable: {e.Message}";
        }
        // Only an execution that really runs supersedes the open reviews of older ones (planning/13 E10).
        if (run.Status == RunStatus.Running) await SupersedeOlderReviewsAsync(spec, run, ct);
        await db.SaveChangesAsync(ct);
        return run;
    }

    /// <summary>
    /// MCP local execution (planning/13 §8.3): execution #n holds the results an MCP client produced with its own model,
    /// as verified by the worker's <c>POST /v1/records/verify</c> (deterministic pipeline on the stored files). Synchronous:
    /// the verified records, reviews and outputs are stored like any execution's. Returns the worker's per-document
    /// verification report (what was confirmed or changed, and why), or null when verification failed.
    /// </summary>
    public async Task<(Execution Execution, JsonArray? Verification)> VerifyLocalAsync(RunSpec spec, Dictionary<string, JsonObject> results,
        string callbackUrl, Audit audit, CancellationToken ct)
    {
        var run = await CreateAsync(spec, audit, ct);
        run.Status = RunStatus.Running;
        run.StartedAt = DateTime.UtcNow;
        await db.SaveChangesAsync(ct);
        JsonObject? res;
        string? error;
        try
        {
            (res, error) = await worker.VerifyAsync(new
            {
                run_id = run.Id.ToString(), documents = DocumentRefs(spec), results, golden_csv = spec.Golden.CsvContent,
                golden_name = spec.Golden.Name, policy_profile = run.PolicyProfile, callback_url = callbackUrl, client_model = spec.ClientModel,
            }, ct);
        }
        catch (HttpRequestException e) { (res, error) = (null, $"AI worker unavailable: {e.Message}"); }
        if (res is null)
        {
            run.Status = RunStatus.Failed;
            run.Message = $"Verification failed: {error}";
            run.FinishedAt = DateTime.UtcNow;
            await db.SaveChangesAsync(ct);
            return (run, null);
        }
        if (res["events"] is JsonArray events) await ApplyEventsAsync(run, events, ct);
        foreach (var rec in (res["records"] as JsonArray ?? []).OfType<JsonObject>())
            await UpsertRecordAsync(run, rec, ct);
        foreach (var f in (res["files"] as JsonArray ?? []).OfType<JsonObject>())
            await SaveArtifactAsync(run.Id, f["name"]!.GetValue<string>(), Encoding.UTF8.GetBytes(f["content"]?.GetValue<string>() ?? ""), ct);
        await ApplyEventsAsync(run, [new JsonObject { ["type"] = "run", ["status"] = "artifacts_ready" }], ct);
        await SupersedeOlderReviewsAsync(spec, run, ct);
        await db.SaveChangesAsync(ct);
        return (run, res["verification"]?.DeepClone() as JsonArray);
    }

    private static IEnumerable<object> DocumentRefs(RunSpec spec) =>
        spec.Documents.Select(d => new { id = d.Id.ToString(), file_name = d.FileName, url = $"/internal/documents/{d.Id}/content" });

    /// <summary>Execution #n of the run with its document and step rows (queued), saved. One execution at a time.</summary>
    private async Task<Execution> CreateAsync(RunSpec spec, Audit audit, CancellationToken ct)
    {
        var container = spec.Run;
        var active = await db.Executions.Where(e => e.RunId == container.Id && ActiveStatuses.Contains(e.Status))
            .Select(e => (Guid?)e.Id).FirstOrDefaultAsync(ct);
        if (active is { } busy) throw new ExecutionInProgressException(busy);
        var number = (await db.Executions.Where(e => e.RunId == container.Id).MaxAsync(e => (int?)e.Number, ct) ?? 0) + 1;
        var run = new Execution
        {
            ShortId = Guid.NewGuid().ToString("N")[..10], GoldenSetId = spec.Golden.Id, StartedBy = spec.StartedBy,
            RunId = container.Id, Number = number, OwnerId = container.OwnerId,
            UseCopilot = spec.UseCopilot, PolicyProfile = spec.PolicyProfile, PipelineMode = spec.Mode,
            ModelsJson = spec.Models.Count > 0 ? JsonSerializer.Serialize(spec.Models) : null,
            Source = spec.Source, Investigator = spec.Investigator, ClientInfoJson = spec.ClientInfoJson,
        };
        foreach (var d in spec.Documents)
        {
            run.Documents.Add(new ExecutionDocument { DocumentId = d.Id, FileName = d.FileName });
            for (var i = 0; i < Stages.Length; i++)
                run.Steps.Add(new ExecutionStep { DocumentName = d.FileName, Stage = Stages[i], Order = i });
        }
        db.Executions.Add(run);
        container.LastExecutionId = run.Id;
        container.UpdatedAt = DateTime.UtcNow;
        audit.Add(spec.StartedBy ?? "anonymous", "execution.start", "Execution", run.Id.ToString(), new
        {
            run = container.Id, number, documents = spec.Documents.Count, golden = spec.Golden.Name, useCopilot = spec.UseCopilot, mode = spec.Mode,
            models = spec.Models, source = spec.Source, investigator = spec.Investigator,
        });
        await db.SaveChangesAsync(ct);
        return run;
    }

    private Task SupersedeOlderReviewsAsync(RunSpec spec, Execution run, CancellationToken ct) =>
        SupersedeOlderReviewsAsync(spec.Run.Id, run.Id, spec.Documents.Select(d => d.FileName).ToList(), ct);

    /// <summary>
    /// Open reviews of the run's older executions for documents <paramref name="newExecutionId"/> processed again become
    /// superseded (planning/13 E10), and their records leave those executions' review queues.
    /// </summary>
    public async Task SupersedeOlderReviewsAsync(Guid runId, Guid newExecutionId, List<string> names, CancellationToken ct)
    {
        var olderExecutions = db.Executions.Where(e => e.RunId == runId && e.Id != newExecutionId).Select(e => e.Id);
        var open = db.ReviewTasks.Where(t => t.Status == ReviewStatus.Open && names.Contains(t.DocumentName) && olderExecutions.Contains(t.ExecutionId));
        // their records leave the older execution's review queue (the dashboard counts pending records)
        var recordIds = open.Select(t => t.RecordRowId);
        await db.Records.Where(r => recordIds.Contains(r.Id) && r.ReviewState == "pending")
            .ExecuteUpdateAsync(s => s.SetProperty(r => r.ReviewState, "superseded"), ct);
        await open.ExecuteUpdateAsync(s => s.SetProperty(t => t.Status, ReviewStatus.Superseded), ct);
    }

    public async Task ApplyEventsAsync(Execution run, JsonArray events, CancellationToken ct)
    {
        foreach (var node in events)
        {
            if (node is not JsonObject e) continue;
            var type = e["type"]?.GetValue<string>();
            if (type == "step") await ApplyStep(run, e, ct);
            else if (type == "run") await ApplyRunEvent(run, e, ct);
            else if (type == "usage") { await AddUsageAsync(run.Id, e, null, ct); continue; } // telemetry only, not broadcast
            else if (type == "document")
            {
                var name = e["document"]?.GetValue<string>();
                var rd = run.Documents.FirstOrDefault(d => d.FileName == name);
                if (rd is not null)
                {
                    rd.Status = "done";
                    rd.Decision = e["decision"]?.GetValue<string>();
                    rd.FinishedAt = ParseAt(e) ?? DateTime.UtcNow;
                    rd.StartedAt ??= run.StartedAt;
                }
            }
            await Broadcast(run.Id, "runEvent", e);
        }
        await db.SaveChangesAsync(ct);
    }

    private static DateTime? ParseAt(JsonObject e) =>
        DateTime.TryParse(e["at"]?.GetValue<string>(), out var t) ? t.ToUniversalTime() : null;

    /// <summary>Stores one LLM call (worker `usage` event or chat SSE `usage` item). Idempotent on the worker event id.</summary>
    public async Task AddUsageAsync(Guid? runId, JsonObject e, string? user, CancellationToken ct)
    {
        var eventId = e["event_id"]?.GetValue<string>();
        if (eventId is not null && (db.AiUsages.Local.Any(u => u.EventId == eventId)
                                    || await db.AiUsages.AnyAsync(u => u.EventId == eventId, ct)))
            return;
        db.AiUsages.Add(new AiUsage
        {
            ExecutionId = runId,
            DocumentName = e["document"]?.GetValue<string>(),
            Purpose = e["purpose"]?.GetValue<string>() ?? "investigate",
            Provider = e["provider"]?.GetValue<string>() ?? "copilot",
            Model = e["model"]?.GetValue<string>(),
            InputTokens = Num<long>(e["input_tokens"]),
            OutputTokens = Num<long>(e["output_tokens"]),
            CacheReadTokens = Num<long>(e["cache_read_tokens"]),
            CacheWriteTokens = Num<long>(e["cache_write_tokens"]),
            PremiumRequests = Num<double>(e["premium_requests"]),
            NanoAiu = Num<double>(e["nano_aiu"]),
            DurationMs = (int)Num<long>(e["duration_ms"]),
            User = user,
            EventId = eventId,
            At = ParseAt(e) ?? DateTime.UtcNow,
        });
    }

    private static T Num<T>(JsonNode? n) where T : struct
    {
        if (n is not JsonValue v) return default;
        if (v.TryGetValue<T>(out var x)) return x;
        return v.TryGetValue<double>(out var d) ? (T)Convert.ChangeType(d, typeof(T)) : default;
    }

    private async Task ApplyStep(Execution run, JsonObject e, CancellationToken ct)
    {
        var docName = e["document"]?.GetValue<string>() ?? "";
        var stage = e["stage"]?.GetValue<string>() ?? "";
        var status = e["status"]?.GetValue<string>() ?? "";
        var step = run.Steps.FirstOrDefault(s => s.DocumentName == docName && s.Stage == stage)
                   ?? await db.ExecutionSteps.FirstOrDefaultAsync(s => s.ExecutionId == run.Id && s.DocumentName == docName && s.Stage == stage, ct);
        if (step is null)
        {
            step = new ExecutionStep { ExecutionId = run.Id, DocumentName = docName, Stage = stage, Order = Array.IndexOf(Stages, stage) };
            db.ExecutionSteps.Add(step);
            run.Steps.Add(step);
        }
        var at = DateTime.TryParse(e["at"]?.GetValue<string>(), out var t) ? t.ToUniversalTime() : DateTime.UtcNow;
        var msg = e["message"]?.GetValue<string>();
        step.Log += $"[{at:HH:mm:ss}] {status}{(string.IsNullOrEmpty(msg) ? "" : " — " + msg)}\n";
        var rd = run.Documents.FirstOrDefault(d => d.FileName == docName);
        if (status == "running")
        {
            step.StartedAt ??= at;
            if (!Terminal.Contains(step.Status)) step.Status = "running";
            if (rd is not null) rd.StartedAt ??= at;
            return;
        }
        if (status == "queued") { if (step.Status == "queued") step.Message = msg; return; }
        step.Status = status;
        step.Message = msg;
        step.FinishedAt = at;
        step.DurationMs = e["duration_ms"]?.GetValue<int>();
        if (rd is not null && rd.Status == "queued") rd.Status = "running";
    }

    private async Task ApplyRunEvent(Execution run, JsonObject e, CancellationToken ct)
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
                // investigate step never ran for docs that didn't need it; a cancel interrupts running steps
                foreach (var s in run.Steps.Where(s => s.Status == "queued" || (status == "cancelled" && s.Status == "running"))) s.Status = "skipped";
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

    public async Task<Record> UpsertRecordAsync(Execution run, JsonObject payload, CancellationToken ct)
    {
        var recordId = payload["record_id"]!.GetValue<string>();
        var rec = await db.Records.FirstOrDefaultAsync(r => r.ExecutionId == run.Id && r.RecordId == recordId, ct);
        if (rec is null) { rec = new Record { ExecutionId = run.Id, RecordId = recordId }; db.Records.Add(rec); }
        else rec.Version++;
        FillSummary(rec, payload);
        if (rec.Decision == "HUMAN_REVIEW" && rec.ReviewState == "none")
        {
            rec.ReviewState = "pending";
            db.ReviewTasks.Add(new ReviewTask
            {
                ExecutionId = run.Id, RecordRowId = rec.Id, RecordId = recordId, DocumentName = rec.DocumentName,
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
        (rec.FieldsTotal, rec.FieldsConfident, rec.FieldsUncertain) = CountFields(payload);
        rec.PayloadJson = payload.ToJsonString();
        rec.UpdatedAt = DateTime.UtcNow;
    }

    /// <summary>Field-level quality buckets (planning/06-telemetry.md §2). NOT_APPLICABLE fields are excluded.</summary>
    public static (int Total, int Confident, int Uncertain) CountFields(JsonObject payload)
    {
        int total = 0, confident = 0, uncertain = 0;
        if (payload["fields"] is not JsonObject fields) return (0, 0, 0);
        foreach (var (_, node) in fields)
        {
            if (node is not JsonObject f) continue;
            var status = f["status"]?.GetValue<string>() ?? "MISSING";
            if (status == "NOT_APPLICABLE") continue;
            total++;
            var needsReview = f["needs_review"]?.GetValue<bool>() ?? false;
            var required = f["required"]?.GetValue<bool>() ?? false;
            if (needsReview || (required && status is "MISSING" or "ILLEGIBLE")) uncertain++;
            else if (status is "EXTRACTED" or "INFERRED") confident++;
        }
        return (total, confident, uncertain);
    }

    public async Task<Artifact> SaveArtifactAsync(Guid runId, string name, byte[] bytes, CancellationToken ct)
    {
        var version = await db.Artifacts.CountAsync(a => a.ExecutionId == runId && a.Name == name, ct) + 1;
        var kind = name.StartsWith("exceptions_report") ? "exceptions" : name == "run_manifest.json" ? "manifest"
            : name.EndsWith(".json") ? "record" : "other";
        var art = new Artifact
        {
            ExecutionId = runId, Name = name, Kind = kind, Version = version, SizeBytes = bytes.Length,
            Sha256 = Hashing.Sha256Hex(bytes), BlobKey = $"runs/{runId:N}/artifacts/v{version}/{name}",
        };
        await blobs.PutAsync(art.BlobKey, new MemoryStream(bytes), name.EndsWith(".json") ? "application/json" : "text/plain", ct);
        db.Artifacts.Add(art);
        await db.SaveChangesAsync(ct);
        return art;
    }

    public async Task<List<Artifact>> LatestArtifactsAsync(Guid runId, CancellationToken ct) =>
        (await db.Artifacts.Where(a => a.ExecutionId == runId).ToListAsync(ct))
            .GroupBy(a => a.Name).Select(g => g.OrderByDescending(a => a.Version).First()).OrderBy(a => a.Name).ToList();

    public async Task<string> ReadArtifactTextAsync(Artifact a, CancellationToken ct)
    {
        await using var s = await blobs.OpenReadAsync(a.BlobKey, ct);
        using var r = new StreamReader(s, Encoding.UTF8);
        return await r.ReadToEndAsync(ct);
    }

    /// <summary>After a human correction/decision: store the new record JSON and regenerate the exceptions report.</summary>
    public async Task RegenerateOutputsAsync(Execution run, Record rec, CancellationToken ct)
    {
        var fileName = rec.RecordId.EndsWith("#1") ? rec.RecordId[..^2] + ".json" : rec.RecordId.Replace("#", "__") + ".json";
        await SaveArtifactAsync(run.Id, fileName, Encoding.UTF8.GetBytes(JsonNode.Parse(rec.PayloadJson)!.ToJsonString(new JsonSerializerOptions { WriteIndented = true })), ct);
        var records = await db.Records.Where(r => r.ExecutionId == run.Id).OrderBy(r => r.DocumentName).Select(r => r.PayloadJson).ToListAsync(ct);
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
        await RefreshManifestAsync(run, ct);
    }

    /// <summary>
    /// A new version of run_manifest.json listing the current outputs and their SHA-256, so clients can still check
    /// the files after a review changed some of them (inputs and run metadata are kept as written by the worker).
    /// </summary>
    private async Task RefreshManifestAsync(Execution run, CancellationToken ct)
    {
        var latest = await LatestArtifactsAsync(run.Id, ct);
        var current = latest.FirstOrDefault(a => a.Name == "run_manifest.json");
        if (current is null) return; // outputs not written yet: the worker writes the manifest at the end
        JsonObject manifest;
        try { manifest = JsonNode.Parse(await ReadArtifactTextAsync(current, ct)) as JsonObject ?? []; }
        catch (JsonException) { manifest = []; }
        manifest["outputs"] = new JsonArray(latest.Where(a => a.Name != "run_manifest.json")
            .Select(a => (JsonNode)new JsonObject { ["file"] = a.Name, ["sha256"] = a.Sha256 }).ToArray());
        manifest["updated_at"] = DateTime.UtcNow.ToString("O");
        manifest["updated_by"] = "human review";
        await SaveArtifactAsync(run.Id, "run_manifest.json",
            Encoding.UTF8.GetBytes(manifest.ToJsonString(new JsonSerializerOptions { WriteIndented = true, Encoder = System.Text.Encodings.Web.JavaScriptEncoder.UnsafeRelaxedJsonEscaping })), ct);
    }

    public async Task<object> SummaryAsync(Guid runId, CancellationToken ct)
    {
        var records = await db.Records.Where(r => r.ExecutionId == runId).ToListAsync(ct);
        var openReviews = await db.ReviewTasks.CountAsync(t => t.ExecutionId == runId && t.Status == ReviewStatus.Open, ct);
        return new
        {
            runId,
            counts = records.GroupBy(r => r.Decision).ToDictionary(g => g.Key, g => g.Count()),
            openReviews,
            artifacts = (await LatestArtifactsAsync(runId, ct)).Select(a => new { a.Name, a.Kind, a.Version, a.SizeBytes }),
        };
    }

    /// <summary>Deterministic end-of-run chat message: what is missing/uncertain and where to download everything.</summary>
    public async Task PostCompletionMessageAsync(Execution run, CancellationToken ct)
    {
        var records = await db.Records.Where(r => r.ExecutionId == run.Id).OrderBy(r => r.DocumentName).ToListAsync(ct);
        var sb = new StringBuilder();
        sb.AppendLine($"**Execution #{run.Number} (`{run.ShortId}`) finished** — {records.Count} record(s).");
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
        sb.AppendLine().AppendLine($"Download everything: [all outputs (.zip)](/api/executions/{run.Id}/artifacts.zip) · [exceptions report](/api/executions/{run.Id}/artifacts/exceptions_report.md)");
        sb.AppendLine().AppendLine("Ask me anything about these documents, or tell me what to correct.");
        db.ChatMessages.Add(new ChatMessage { ExecutionId = run.Id, Role = "assistant", Content = sb.ToString(), Author = "system", MetaJson = "{\"kind\":\"completion\"}" });
    }

    private static string Escape(string? s)
    {
        var t = (s ?? "").Replace("|", "\\|").Replace("\n", " ");
        return t.Length > 180 ? t[..177] + "…" : t;
    }
}
