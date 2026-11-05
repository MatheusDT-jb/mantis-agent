using System.ComponentModel;
using System.IO.Compression;
using System.Text;
using System.Text.Json;
using System.Text.Json.Nodes;
using System.Text.Json.Serialization;
using Cae.Backend.Endpoints;
using Cae.Backend.Infrastructure;
using Cae.Backend.Infrastructure.Mcp;
using Cae.Backend.Infrastructure.Security;
using Cae.Data;
using Microsoft.AspNetCore.Http.HttpResults;
using Microsoft.EntityFrameworkCore;
using Microsoft.Extensions.Options;
using ModelContextProtocol;
using ModelContextProtocol.Protocol;
using ModelContextProtocol.Server;

namespace Cae.Backend.Mcp;

public sealed class DocumentInput
{
    [JsonPropertyName("name"), Description("File name with extension, e.g. 01_notice.pdf or aviso.md")]
    public string Name { get; set; } = "";
    [JsonPropertyName("content_base64"), Description("Binary files (PDF, scans, images, Office, e-mail, ZIP) as base64")]
    public string? ContentBase64 { get; set; }
    [JsonPropertyName("text"), Description("Text formats (md, txt, csv, html, xml, json, eml) as plain text")]
    public string? Text { get; set; }
    [JsonPropertyName("document_id"), Description("A document already stored in Mantis (web UI, REST or an earlier call)")]
    public string? DocumentId { get; set; }
}

public sealed class GoldenInput
{
    [JsonPropertyName("csv"), Description("Golden records CSV text (columns emissor, cnpj, isin, ticker, classe, status, ...)")]
    public string? Csv { get; set; }
    [JsonPropertyName("name"), Description("Name for a CSV set (default mcp_golden_records); same name + content is reused")]
    public string? Name { get; set; }
    [JsonPropertyName("golden_set_id"), Description("An existing golden set (see list-golden-sets)")]
    public string? GoldenSetId { get; set; }
}

public sealed class WorkflowOptions
{
    [JsonPropertyName("policy_profile"), Description("case (default) | production")]
    public string? PolicyProfile { get; set; }
    [JsonPropertyName("investigation"), Description("Who double-checks uncertain documents: client (default: you, via tasks) | copilot (server-side, needs the 'copilot' scope and a Copilot sign-in) | none (straight to human review)")]
    public string? Investigation { get; set; }
    [JsonPropertyName("classification"), Description("auto (default: local models if this environment has them, else client) | local | client (you classify and extract, via tasks) | copilot")]
    public string? Classification { get; set; }
    [JsonPropertyName("wait_seconds"), Description("How long to wait for the run to finish or pause before returning (default 120, max 600)")]
    public int? WaitSeconds { get; set; }
    [JsonPropertyName("include_outputs"), Description("Include the output files when the run completes within the wait (default true)")]
    public bool? IncludeOutputs { get; set; }
}

public sealed class ClientInfo
{
    [JsonPropertyName("model"), Description("Model your AI provider uses (kept in the audit trail and telemetry)")]
    public string? Model { get; set; }
    [JsonPropertyName("label"), Description("Free label for this client, e.g. nightly-harness")]
    public string? Label { get; set; }
}

public sealed class UsageInput
{
    [JsonPropertyName("model")] public string? Model { get; set; }
    [JsonPropertyName("input_tokens")] public long? InputTokens { get; set; }
    [JsonPropertyName("output_tokens")] public long? OutputTokens { get; set; }
    [JsonPropertyName("duration_ms")] public long? DurationMs { get; set; }
}

public sealed class CorrectionInputMcp
{
    [JsonPropertyName("field")] public string Field { get; set; } = "";
    [JsonPropertyName("value")] public string? Value { get; set; }
    [JsonPropertyName("justification")] public string? Justification { get; set; }
}

[McpServerToolType]
public sealed class WorkflowTools
{
    private static readonly string[] Final = [RunStatus.Completed, RunStatus.Cancelled, RunStatus.Failed];

    [McpServerTool(Name = "execute-workflow", Title = "Run the corporate-actions workflow", Destructive = false, OpenWorld = false)]
    [Description("One-call shortcut: creates a run, adds the documents and golden records, executes it (stored like a web-UI run), waits (bounded) and return its status, " +
                 "per-document results and the tasks your AI provider must answer. Steps that need an AI are handed to you as " +
                 "task packets: answer them with submit-task-result. When completed, call get-run-outputs.")]
    public static async Task<CallToolResult> ExecuteWorkflow(
        McpCall call, CaeDbContext db, DocumentService docService, RunService runs, DelegationService delegations, Audit audit,
        IProgress<ProgressNotificationValue> progress,
        [Description("1..50 documents")] List<DocumentInput> documents,
        [Description("Golden records: { csv } | { golden_set_id } | omit for your default set")] GoldenInput? golden_records = null,
        WorkflowOptions? options = null, ClientInfo? client = null, CancellationToken ct = default)
    {
        var o = call.Options;
        options ??= new WorkflowOptions();
        var extra = new List<string> { Scopes.DocumentsWrite };
        if (golden_records?.Csv is not null) extra.Add(Scopes.GoldenWrite);
        var (plan, planError) = await PlanAsync(call, options, extra, ct);
        if (planError is not null) return planError;

        // ---- documents (size checked before decoding, planning/10 §3.5)
        var (total, sizeError) = CheckSizes(call, documents);
        if (sizeError is not null) return sizeError;

        // ---- golden records first: an invalid CSV starts nothing
        var (golden, goldenError) = await ResolveGoldenAsync(call, db, audit, golden_records, ct);
        if (goldenError is not null) return goldenError;

        // ---- the run this call creates (planning/13 §8.1: execute-workflow = create-run + add-documents + execute-run)
        var runName = client?.Label is { Length: > 0 } label ? $"{label} {DateTime.UtcNow:yyyy-MM-dd HH:mm}" : null;
        Run container;
        try { container = await RunCatalog.CreateAsync(db, audit, call.Login, runName ?? $"MCP {DateTime.UtcNow:yyyy-MM-dd HH:mm}", golden!.Id, ct); }
        catch (RunCatalog.RunRuleException e) { return McpCall.Error(e); }

        var (stored, rejected) = await StoreDocumentsAsync(call, db, docService, container, documents, ct);
        if (stored.Count == 0)
        {
            db.Runs.Remove(container);
            await db.SaveChangesAsync(ct);
            return McpCall.Error("no_documents", "No document could be stored; nothing was started", new { rejected });
        }

        // ---- start (same path as the web UI)
        var (mode, investigator, token) = plan!;
        var clientInfo = client is null ? null : JsonSerializer.Serialize(new { model = client.Model, label = client.Label }, McpCall.Json);
        var callback = o.InternalBaseUrl ?? "http://localhost";
        var run = await runs.StartAsync(new RunService.RunSpec(container, stored, golden!, options.PolicyProfile ?? o.DefaultPolicyProfile, mode,
            UseCopilot: investigator == "copilot", Models: [], StartedBy: call.Login, Source: "mcp", Investigator: investigator,
            ClientInfoJson: clientInfo, ClientModel: client?.Model), token, callback, audit, ct);
        await call.AuditAsync("execute-workflow", new
        {
            run = container.Id, execution = run.Id, documents = stored.Count, rejected = rejected.Count, bytes = total, golden = golden!.Id, mode,
            investigator, client = client?.Label,
        }, ct);

        var view = await WaitAndViewAsync(db, runs, delegations, call, progress, run.Id, stored.Count, options, ct);
        if (rejected.Count > 0) view["rejected_documents"] = JsonSerializer.SerializeToNode(rejected, McpCall.Json);
        return McpCall.Ok(view, RunView.Summary(view));
    }

    /// <summary>How an execution runs for an MCP client: pipeline mode, who investigates, and the Copilot token when needed.</summary>
    internal sealed record ExecPlan(string Mode, string Investigator, string? Token);

    internal static async Task<(ExecPlan?, CallToolResult?)> PlanAsync(McpCall call, WorkflowOptions options, IEnumerable<string> extraScopes,
        CancellationToken ct)
    {
        var investigation = (options.Investigation ?? "client").ToLowerInvariant();
        var classification = (options.Classification ?? "auto").ToLowerInvariant();
        if (investigation is not ("client" or "copilot" or "none"))
            return (null, McpCall.Error("invalid_argument", "options.investigation must be client | copilot | none"));
        if (classification is not ("auto" or "local" or "client" or "copilot"))
            return (null, McpCall.Error("invalid_argument", "options.classification must be auto | local | client | copilot"));
        var scopes = new List<string> { Scopes.RunsWrite, Scopes.RunsRead };
        scopes.AddRange(extraScopes);
        if (investigation == "copilot" || classification == "copilot") scopes.Add(Scopes.Copilot);
        if (call.Require([.. scopes]) is { } denied) return (null, denied);

        var noLocalModels = call.Options.ModelsProfile.Equals("Copilot", StringComparison.OrdinalIgnoreCase);
        var mode = classification switch
        {
            "client" => "client",
            "copilot" => "copilot",
            "local" => "hybrid",
            _ => noLocalModels ? "client" : "hybrid",
        };
        if (mode == "hybrid" && noLocalModels)
            return (null, McpCall.Error("invalid_argument", "This environment runs without local models: use classification auto, client or copilot"));
        string? token = null;
        if (investigation == "copilot" || mode == "copilot")
        {
            token = await call.Current.GetTokenAsync(ct);
            if (token is null) return (null, McpCall.Error("copilot_unavailable", "The token owner has no Copilot sign-in: sign in to Copilot in the web UI, or use investigation 'client'"));
        }
        return (new ExecPlan(mode, investigation, token), null);
    }

    /// <summary>Document count and sizes of one call, checked before anything is decoded (planning/10 §3.5).</summary>
    internal static (long, CallToolResult?) CheckSizes(McpCall call, List<DocumentInput>? documents)
    {
        var o = call.Options;
        if (documents is not { Count: > 0 }) return (0, McpCall.Error("invalid_argument", "documents must contain at least one document"));
        if (documents.Count > o.Mcp.MaxDocumentsPerCall)
            return (0, McpCall.Error("too_many_documents", $"At most {o.Mcp.MaxDocumentsPerCall} documents per call"));
        long total = 0;
        foreach (var d in documents)
        {
            var size = d.ContentBase64 is { } b ? DocumentService.DecodedLength(b) : d.Text is { } t ? Encoding.UTF8.GetByteCount(t) : 0;
            if (size > o.MaxDocumentBytes)
                return (0, McpCall.Error("document_too_large", $"{d.Name} is larger than the {FileTooLargeException.SizeText(o.MaxDocumentBytes)} limit per document"));
            total += size;
        }
        if (total > o.Mcp.MaxCallBytes)
            return (0, McpCall.Error("call_too_large", $"The documents add up to more than {FileTooLargeException.SizeText(o.Mcp.MaxCallBytes)}: split them across several add-documents calls"));
        return (total, null);
    }

    /// <summary>
    /// Stores documents in a run: content (base64 or text), or <c>document_id</c> of a document of another run of the
    /// caller, copied into this one (same blob, planning/13 E8). Duplicates within the run are reused.
    /// </summary>
    internal static async Task<(List<Document> Stored, List<object> Rejected)> StoreDocumentsAsync(McpCall call, CaeDbContext db,
        DocumentService docService, Run run, List<DocumentInput> documents, CancellationToken ct)
    {
        var stored = new List<Document>();
        var rejected = new List<object>();
        foreach (var d in documents)
        {
            try
            {
                if (d.DocumentId is { Length: > 0 } did)
                {
                    var existing = Guid.TryParse(did, out var gid) ? await db.Documents.FirstOrDefaultAsync(x => x.Id == gid && !x.Deleted, ct) : null;
                    if (existing is null) { rejected.Add(new { name = d.Name, error = "DOCUMENT_NOT_FOUND", message = $"document_id {did} not found" }); continue; }
                    var inRun = existing.RunId == run.Id ? existing
                        : await db.Documents.FirstOrDefaultAsync(x => x.RunId == run.Id && x.ContentHmac == existing.ContentHmac && !x.Deleted, ct);
                    if (inRun is null)
                    {
                        if (await db.Documents.CountAsync(x => x.RunId == run.Id && !x.Deleted, ct) >= call.Options.MaxDocumentsPerRun)
                            throw new DocumentRejectedException("RUN_FULL", $"A run holds at most {call.Options.MaxDocumentsPerRun} documents");
                        if (await db.Documents.AnyAsync(x => x.RunId == run.Id && !x.Deleted && x.FileName == existing.FileName, ct))
                            throw new DocumentRejectedException("NAME_EXISTS", $"Another document named {existing.FileName} is already in this run");
                        inRun = RunsMigration.CopyInto(existing, run);
                        db.Documents.Add(inRun);
                        await db.SaveChangesAsync(ct);
                    }
                    if (stored.All(x => x.Id != inRun.Id)) stored.Add(inRun);
                    continue;
                }
                byte[] bytes;
                if (d.ContentBase64 is { } b64)
                {
                    try { bytes = Convert.FromBase64String(b64); }
                    catch (FormatException) { rejected.Add(new { name = d.Name, error = "INVALID_BASE64", message = "content_base64 is not valid base64" }); continue; }
                }
                else if (d.Text is { } text) bytes = Encoding.UTF8.GetBytes(text);
                else { rejected.Add(new { name = d.Name, error = "NO_CONTENT", message = "Give content_base64, text or document_id" }); continue; }
                var res = await docService.StoreAsync(new MemoryStream(bytes), d.Name, null, call.Login, run, ct);
                await db.SaveChangesAsync(ct);
                if (stored.All(x => x.Id != res.Document.Id)) stored.Add(res.Document);
            }
            catch (DocumentRejectedException e) { rejected.Add(new { name = d.Name, error = e.Code, message = e.Message }); }
            catch (FileTooLargeException e) { rejected.Add(new { name = d.Name, error = "TOO_LARGE", message = e.Message }); }
        }
        if (stored.Count > 0)
        {
            run.UpdatedAt = DateTime.UtcNow;
            await db.SaveChangesAsync(ct);
        }
        return (stored, rejected);
    }

    /// <summary>Golden records of a workflow call: a CSV (validated, stored as a new version, not the default), a set id, or the default.</summary>
    internal static async Task<(GoldenSet?, CallToolResult?)> ResolveGoldenAsync(McpCall call, CaeDbContext db, Audit audit, GoldenInput? input,
        CancellationToken ct)
    {
        var o = call.Options;
        if (input?.Csv is { } csv)
        {
            var bytes = Encoding.UTF8.GetBytes(csv);
            if (bytes.Length > o.MaxGoldenBytes)
                return (null, McpCall.Error("golden_too_large", $"Golden records CSV larger than the {FileTooLargeException.SizeText(o.MaxGoldenBytes)} limit"));
            var parsed = GoldenEndpoints.Parse(bytes, o);
            if (parsed.Errors.Count > 0)
                return (null, McpCall.Error("golden_invalid", "The golden records CSV is invalid; nothing was started", new { errors = parsed.Errors.Take(50) }));
            return (await GoldenService.AddAsync(db, audit, parsed, input.Name is { Length: > 0 } n ? n : "mcp_golden_records", call.Login, activate: false, ct), null);
        }
        if (input?.GoldenSetId is { Length: > 0 } gsid)
        {
            var set = Guid.TryParse(gsid, out var g) ? await db.GoldenSets.FirstOrDefaultAsync(s => s.Id == g, ct) : null;
            return set is null ? (null, McpCall.Error("golden_not_found", $"golden_set_id {gsid} not found (see list-golden-sets)")) : (set, null);
        }
        var def = await RunCatalog.DefaultGoldenAsync(db, ct);
        return def is null ? (null, McpCall.Error("golden_missing", "No default golden set in your library: send golden_records.csv")) : (def, null);
    }

    /// <summary>Waits (bounded) for an execution to finish or pause, streaming progress from the events that feed the dashboard.</summary>
    internal static async Task<JsonObject> WaitAndViewAsync(CaeDbContext db, RunService runs, DelegationService delegations, McpCall call,
        IProgress<ProgressNotificationValue> progress, Guid executionId, int documents, WorkflowOptions options, CancellationToken ct)
    {
        var wait = TimeSpan.FromSeconds(Math.Clamp(options.WaitSeconds ?? 120, 0, 600));
        var until = DateTime.UtcNow + wait;
        var lastProgress = -1;
        while (DateTime.UtcNow < until && !ct.IsCancellationRequested)
        {
            var now = await db.Executions.AsNoTracking().Where(r => r.Id == executionId)
                .Select(r => new { r.Status, done = r.Documents.Count(d => d.Status == "done") }).FirstAsync(ct);
            if (now.done != lastProgress)
            {
                lastProgress = now.done;
                progress.Report(new ProgressNotificationValue { Progress = now.done, Total = documents, Message = $"{now.done}/{documents} documents finished ({now.Status})" });
            }
            if (now.Status == RunStatus.AwaitingClient || Final.Contains(now.Status)) break;
            await Task.Delay(1000, ct);
        }
        return await RunView.BuildAsync(db, runs, delegations, call, executionId, fullPackets: true, includeOutputs: options.IncludeOutputs ?? true, ct);
    }

    [McpServerTool(Name = "get-run-status", Title = "Run status", ReadOnly = true, OpenWorld = false)]
    [Description("Status of a run's execution (latest by default): per-document stage/decision, pending task ids and what to do next.")]
    public static async Task<CallToolResult> GetRunStatus(McpCall call, CaeDbContext db, RunService runs, DelegationService delegations,
        [Description("Run id (from create-run, list-runs or execute-workflow)")] string run_id,
        [Description("A given execution of the run (default: the latest)")] string? execution_id = null, CancellationToken ct = default)
    {
        if (call.Require(Scopes.RunsRead) is { } denied) return denied;
        var (id, bad) = await call.ExecutionAsync(run_id, execution_id, ct);
        if (bad is not null) return bad;
        await call.AuditAsync("get-run-status", new { run = run_id, execution = id }, ct);
        var view = await RunView.BuildAsync(db, runs, delegations, call, id, fullPackets: false, includeOutputs: false, ct);
        return McpCall.Ok(view, RunView.Summary(view));
    }

    [McpServerTool(Name = "get-pending-tasks", Title = "Pending tasks", ReadOnly = true, OpenWorld = false)]
    [Description("Full packets (instructions, prompt, context, document text, result_schema) of the tasks waiting for your answer.")]
    public static async Task<CallToolResult> GetPendingTasks(McpCall call, DelegationService delegations,
        string run_id, [Description("Only this task")] string? task_id = null,
        [Description("A given execution of the run (default: the latest)")] string? execution_id = null, CancellationToken ct = default)
    {
        if (call.Require(Scopes.RunsRead) is { } denied) return denied;
        var (id, bad) = await call.ExecutionAsync(run_id, execution_id, ct);
        if (bad is not null) return bad;
        var tasks = (await delegations.PendingAsync(id, ct)).Where(t => task_id is null || t.Id.ToString() == task_id).ToList();
        await call.AuditAsync("get-pending-tasks", new { run = run_id, execution = id, tasks = tasks.Count }, ct);
        return McpCall.Ok(new { run_id, execution_id = id, pending_tasks = tasks.Select(t => delegations.Packet(t)) },
            tasks.Count == 0 ? "No pending tasks." : $"{tasks.Count} pending task(s).");
    }

    [McpServerTool(Name = "submit-task-result", Title = "Answer a task", Destructive = false, OpenWorld = false)]
    [Description("Answer one task with a JSON object matching its packet.result_schema. Schema errors come back without consuming " +
                 "the task. The server applies the answer exactly like a Copilot answer (quotes are re-found in the document, " +
                 "failed blocking rules can't be overridden) and returns the next tasks or the final status.")]
    public static async Task<CallToolResult> SubmitTaskResult(McpCall call, CaeDbContext db, RunService runs, DelegationService delegations,
        string run_id, string task_id,
        [Description("Your answer: a JSON object matching result_schema")] JsonElement result,
        [Description("Optional usage of your provider for this task (feeds telemetry)")] UsageInput? usage = null,
        CancellationToken ct = default)
    {
        if (call.Require(Scopes.RunsWrite) is { } denied) return denied;
        if (!Guid.TryParse(task_id, out var tid)) return McpCall.Error("invalid_argument", "task_id is not a task id");
        var (id, bad) = await TaskExecutionAsync(call, db, run_id, tid, ct);
        if (bad is not null) return bad;
        JsonNode? answer = result.ValueKind == JsonValueKind.String
            ? TryParse(result.GetString())  // some clients send the JSON as a string
            : JsonNode.Parse(result.GetRawText());
        if (answer is not JsonObject) return McpCall.Error("invalid_result", "result must be a JSON object matching packet.result_schema");
        var usageObj = usage is null ? null : JsonSerializer.SerializeToNode(new
        {
            model = usage.Model, input_tokens = usage.InputTokens, output_tokens = usage.OutputTokens, duration_ms = usage.DurationMs,
        }, McpCall.Json)!.AsObject();
        var token = await call.Current.GetTokenAsync(ct);
        var r = await delegations.SubmitAsync(id, tid, answer, usageObj, call.Login, token, null, DelegatedTaskStatus.Skipped, ct);
        await call.AuditAsync("submit-task-result", new { run = id, task = tid, outcome = r.Outcome.ToString(), bytes = answer.ToJsonString().Length }, ct);
        return await TaskOutcome(r, db, runs, delegations, call, id, tid, ct);
    }

    [McpServerTool(Name = "skip-task", Title = "Give up on a task", Destructive = false, OpenWorld = false)]
    [Description("Give up on a task (e.g. you can't read the scan). The step resolves as unavailable and the document goes to human review.")]
    public static async Task<CallToolResult> SkipTask(McpCall call, CaeDbContext db, RunService runs, DelegationService delegations,
        string run_id, string task_id, [Description("Why (kept in the audit trail)")] string? reason = null, CancellationToken ct = default)
    {
        if (call.Require(Scopes.RunsWrite) is { } denied) return denied;
        if (!Guid.TryParse(task_id, out var tid)) return McpCall.Error("invalid_argument", "task_id is not a task id");
        var (id, bad) = await TaskExecutionAsync(call, db, run_id, tid, ct);
        if (bad is not null) return bad;
        var why = $"the MCP client skipped the task{(string.IsNullOrWhiteSpace(reason) ? "" : $": {reason.Trim()[..Math.Min(reason.Trim().Length, 300)]}")}";
        var r = await delegations.SubmitAsync(id, tid, null, null, call.Login, null, why, DelegatedTaskStatus.Skipped, ct);
        await call.AuditAsync("skip-task", new { run = id, task = tid, outcome = r.Outcome.ToString() }, ct);
        return await TaskOutcome(r, db, runs, delegations, call, id, tid, ct);
    }

    /// <summary>A task belongs to one execution: run_id may be the run or that execution.</summary>
    private static async Task<(Guid, CallToolResult?)> TaskExecutionAsync(McpCall call, CaeDbContext db, string runId, Guid taskId, CancellationToken ct)
    {
        if (!McpCall.TryRunId(runId, out var rid)) return (default, McpCall.BadRunId(runId));
        var owner = await (from t in db.DelegatedTasks join e in db.Executions on t.ExecutionId equals e.Id
                           where t.Id == taskId select new { e.Id, e.RunId }).FirstOrDefaultAsync(ct);
        if (owner is not null && (owner.Id == rid || owner.RunId == rid)) return (owner.Id, null);
        return await call.ExecutionAsync(runId, null, ct); // unknown task: reported by the delegation service
    }

    private static async Task<CallToolResult> TaskOutcome(DelegationService.SubmitResult r, CaeDbContext db, RunService runs,
        DelegationService delegations, McpCall call, Guid runId, Guid taskId, CancellationToken ct)
    {
        switch (r.Outcome)
        {
            case DelegationService.Outcome.NotFound: return McpCall.Error("not_found", r.Error!);
            case DelegationService.Outcome.Conflict: return McpCall.Error("already_resolved", r.Error!, new { status = r.TaskStatus });
            case DelegationService.Outcome.Invalid: return McpCall.Error("schema_mismatch", r.Error!, new { errors = r.Errors, task_still_pending = true });
            case DelegationService.Outcome.WorkerError: return McpCall.Error("worker_error", r.Error!, new { task_still_pending = true });
        }
        var view = await RunView.BuildAsync(db, runs, delegations, call, runId, fullPackets: false, includeOutputs: false, ct);
        var outcome = new JsonObject
        {
            ["task_id"] = taskId.ToString(), ["task_status"] = r.TaskStatus, ["record_id"] = r.RecordId, ["decision"] = r.Decision,
        };
        if (r.NextTaskId is { } next && (await delegations.PendingAsync(runId, ct)).FirstOrDefault(t => t.Id == next) is { } nt)
            outcome["next_task"] = delegations.Packet(nt);
        view["task_outcome"] = outcome;
        return McpCall.Ok(view, RunView.Summary(view));
    }

    [McpServerTool(Name = "get-run-outputs", Title = "Run outputs", ReadOnly = true, OpenWorld = false)]
    [Description("The run's files (one JSON per record, exceptions_report.md/.csv, run_manifest.json) with suggested paths and " +
                 "SHA-256, or artifacts.zip as an embedded resource. Write them under ./output/.")]
    public static async Task<CallToolResult> GetRunOutputs(McpCall call, CaeDbContext db, RunService runs, IBlobStore blobs,
        string run_id, [Description("files (default) | zip")] string format = "files",
        [Description("A given execution of the run (default: the latest)")] string? execution_id = null, CancellationToken ct = default)
    {
        if (call.Require(Scopes.RunsRead) is { } denied) return denied;
        var (id, bad) = await call.ExecutionAsync(run_id, execution_id, ct);
        if (bad is not null) return bad;
        var run = await db.Executions.AsNoTracking().FirstOrDefaultAsync(r => r.Id == id, ct);
        if (run is null) return McpCall.Error("not_found", "Run not found");
        var arts = await runs.LatestArtifactsAsync(id, ct);
        if (arts.Count == 0)
            return McpCall.Error("not_ready", $"No outputs yet (run status: {run.Status}). Outputs are written when the run completes.");
        await call.AuditAsync("get-run-outputs", new { run = id, format, files = arts.Count }, ct);
        if (format == "zip")
        {
            var ms = new MemoryStream();
            using (var zip = new ZipArchive(ms, ZipArchiveMode.Create, leaveOpen: true))
                foreach (var a in arts)
                {
                    var entry = zip.CreateEntry(a.Name, CompressionLevel.Optimal);
                    await using var es = entry.Open();
                    await using var bs = await blobs.OpenReadAsync(a.BlobKey, ct);
                    await bs.CopyToAsync(es, ct);
                }
            var block = new EmbeddedResourceBlock
            {
                Resource = BlobResourceContents.FromBytes(ms.ToArray(), $"cae://runs/{id}/artifacts.zip", "application/zip"),
            };
            return McpCall.Ok(new { run_id = id, status = run.Status, file = $"output/run_{run.ShortId}_outputs.zip", size = ms.Length },
                "artifacts.zip is attached as an embedded resource (base64).", [block]);
        }
        var files = new JsonArray();
        foreach (var a in arts)
            files.Add(new JsonObject
            {
                ["path"] = $"output/{a.Name}", ["media_type"] = MediaType(a.Name), ["sha256"] = a.Sha256, ["version"] = a.Version,
                ["content"] = await runs.ReadArtifactTextAsync(a, ct),
            });
        return McpCall.Ok(new JsonObject { ["run_id"] = id.ToString(), ["status"] = run.Status, ["files"] = files },
            $"{arts.Count} file(s). Write each 'content' to its 'path' and check sha256 against run_manifest.json.");
    }

    private static string MediaType(string name) =>
        name.EndsWith(".json") ? "application/json" : name.EndsWith(".csv") ? "text/csv" : name.EndsWith(".md") ? "text/markdown" : "text/plain";

    [McpServerTool(Name = "get-record", Title = "One record", ReadOnly = true, OpenWorld = false)]
    [Description("One record JSON (fields with evidence and confidence, rules, investigation, routing decision).")]
    public static async Task<CallToolResult> GetRecord(McpCall call, CaeDbContext db, string run_id,
        [Description("Record id, e.g. 03_siderurgica#1 (see get-run-status)")] string record_id,
        [Description("A given execution of the run (default: the latest)")] string? execution_id = null, CancellationToken ct = default)
    {
        if (call.Require(Scopes.RunsRead) is { } denied) return denied;
        var (id, bad) = await call.ExecutionAsync(run_id, execution_id, ct);
        if (bad is not null) return bad;
        var rec = await db.Records.AsNoTracking().FirstOrDefaultAsync(r => r.ExecutionId == id && r.RecordId == record_id, ct);
        if (rec is null) return McpCall.Error("not_found", "Record not found (the document may still be waiting for a task)");
        await call.AuditAsync("get-record", new { run = id, record = record_id }, ct);
        return McpCall.Ok(JsonNode.Parse(rec.PayloadJson)!, $"{rec.RecordId}: {rec.Decision} ({rec.DocumentConfidence:0.00})");
    }

    [McpServerTool(Name = "cancel-run", Title = "Cancel a run", Destructive = true, OpenWorld = false)]
    [Description("Cancel the run's execution in progress (same as the web UI). Pending tasks are cancelled; finished documents keep their outputs.")]
    public static async Task<CallToolResult> CancelRun(McpCall call, CaeDbContext db, WorkerClient worker, DelegationService delegations,
        string run_id, [Description("A given execution of the run (default: the latest)")] string? execution_id = null, CancellationToken ct = default)
    {
        if (call.Require(Scopes.RunsWrite) is { } denied) return denied;
        var (id, bad) = await call.ExecutionAsync(run_id, execution_id, ct);
        if (bad is not null) return bad;
        var run = await db.Executions.FindAsync([id], ct);
        if (run is null) return McpCall.Error("not_found", "Run not found");
        if (Final.Contains(run.Status)) return McpCall.Error("already_finished", $"The run is already {run.Status}");
        await worker.CancelRunAsync(id.ToString(), ct);
        var closed = await delegations.CancelAsync(run, call.Login, ct);
        await call.AuditAsync("cancel-run", new { run = id }, ct);
        return McpCall.Ok(new { run_id = id, status = closed ? run.Status : "cancelling" });
    }

    [McpServerTool(Name = "list-runs", Title = "Your runs", ReadOnly = true, OpenWorld = false)]
    [Description("Your runs, most recently changed first: name, document count and the latest execution (status, source). " +
                 "Filter by the latest execution's source (mcp | ui | cli) and status; archived runs only with include_archived.")]
    public static async Task<CallToolResult> ListRuns(McpCall call, CaeDbContext db, string? source = null, string? status = null,
        [Description("1..100 (default 20)")] int limit = 20, [Description("Also list archived runs")] bool include_archived = false,
        CancellationToken ct = default)
    {
        if (call.Require(Scopes.RunsRead) is { } denied) return denied;
        var q = db.Runs.AsNoTracking();
        if (!include_archived) q = q.Where(r => r.ArchivedAt == null);
        var list = (await q.OrderByDescending(r => r.UpdatedAt).Take(500)
            .Select(r => new
            {
                run_id = r.Id, r.ShortId, r.Name, r.CreatedAt, r.UpdatedAt, archived = r.ArchivedAt != null, golden_set_id = r.GoldenSetId,
                documents = db.Documents.Count(d => d.RunId == r.Id && !d.Deleted),
                latest_execution = db.Executions.Where(e => e.RunId == r.Id).OrderByDescending(e => e.Number)
                    .Select(e => new
                    {
                        execution_id = e.Id, e.Number, e.Status, e.Source, e.PipelineMode, e.Investigator, e.StartedBy, e.CreatedAt, e.FinishedAt,
                        documents = e.Documents.Count,
                    }).FirstOrDefault(),
            }).ToListAsync(ct))
            .Where(r => string.IsNullOrEmpty(source) || r.latest_execution?.Source == source)
            .Where(r => string.IsNullOrEmpty(status) || r.latest_execution?.Status == status)
            .Take(Math.Clamp(limit, 1, 100)).ToList();
        await call.AuditAsync("list-runs", new { source, status, include_archived, count = list.Count }, ct);
        return McpCall.Ok(new { runs = list });
    }

    [McpServerTool(Name = "list-golden-sets", Title = "Golden record library", ReadOnly = true, OpenWorld = false)]
    [Description("Your golden-record library: id, name, version, rows, whether it is the default for new runs, and how many runs use it.")]
    public static async Task<CallToolResult> ListGoldenSets(McpCall call, CaeDbContext db, CancellationToken ct = default)
    {
        if (call.Require(Scopes.GoldenRead) is { } denied) return denied;
        var sets = await db.GoldenSets.AsNoTracking().OrderByDescending(s => s.CreatedAt)
            .Select(s => new
            {
                golden_set_id = s.Id, s.Name, s.Version, default_for_new_runs = s.IsActive, s.IsActive, s.IsDefault, s.UploadedBy, s.CreatedAt,
                rows = s.Records.Count, runs_using_it = db.Runs.Count(r => r.GoldenSetId == s.Id && r.ArchivedAt == null),
            })
            .ToListAsync(ct);
        await call.AuditAsync("list-golden-sets", new { count = sets.Count }, ct);
        return McpCall.Ok(new { golden_sets = sets });
    }

    [McpServerTool(Name = "get-telemetry", Title = "Telemetry", ReadOnly = true, OpenWorld = false)]
    [Description("Telemetry (same numbers as the web UI's Telemetry page): summary | documents | runs, filtered by date range, run, execution or source.")]
    public static async Task<CallToolResult> GetTelemetry(McpCall call, CaeDbContext db, IOptions<TelemetryOptions> rates,
        [Description("summary (default) | documents | runs")] string view = "summary",
        [Description("ISO date/time (UTC), inclusive")] DateTime? from = null, [Description("ISO date/time (UTC), exclusive")] DateTime? to = null,
        [Description("Only this run's executions")] string? run_id = null, [Description("ui | mcp | cli")] string? source = null,
        [Description("Only this execution")] string? execution_id = null, CancellationToken ct = default)
    {
        if (call.Require(Scopes.TelemetryRead) is { } denied) return denied;
        Guid? rid = null, eid = null;
        if (run_id is not null)
        {
            if (!McpCall.TryRunId(run_id, out var g)) return McpCall.BadRunId(run_id);
            rid = g;
        }
        if (execution_id is not null)
        {
            if (!Guid.TryParse(execution_id, out var e)) return McpCall.Error("invalid_argument", $"execution_id '{execution_id}' is not an execution id (GUID)");
            eid = e;
        }
        await call.AuditAsync("get-telemetry", new { view, from, to, run = rid, execution = eid, source }, ct);
        switch (view)
        {
            case "runs":
                var q = db.Executions.AsNoTracking();
                if (!string.IsNullOrEmpty(source)) q = q.Where(r => r.Source == source);
                if (rid is { } r0) q = q.Where(r => r.RunId == r0 || r.Id == r0);
                return McpCall.Ok(new
                {
                    executions = await q.OrderByDescending(r => r.CreatedAt)
                        .Select(r => new
                        {
                            execution_id = r.Id, r.ShortId, run_id = r.RunId, run_name = r.Run == null ? null : r.Run.Name, r.Number, r.CreatedAt,
                            r.Status, r.Source, documents = r.Documents.Count,
                        }).Take(200).ToListAsync(ct),
                });
            case "documents":
                var input = await TelemetryEndpoints.LoadAsync(db, from, to, rid, ct, source, eid);
                return McpCall.Ok(new { documents = TelemetryCalculator.Documents(input, rates.Value).OrderByDescending(d => d.RunCreatedAt).ThenBy(d => d.DocumentName) });
            case "summary":
                return McpCall.Ok(TelemetryCalculator.Summary(await TelemetryEndpoints.LoadAsync(db, from, to, rid, ct, source, eid), rates.Value));
            default:
                return McpCall.Error("invalid_argument", "view must be summary | documents | runs");
        }
    }

    [McpServerTool(Name = "resolve-review", Title = "Resolve a human review", Destructive = false, OpenWorld = false)]
    [Description("Approve, correct or reject a HUMAN_REVIEW record with a justification (same rules as the web UI: corrections " +
                 "are re-validated and the exceptions report is regenerated).")]
    public static async Task<CallToolResult> ResolveReview(McpCall call, CaeDbContext db, WorkerClient worker, RunService runs, Audit audit,
        string run_id, string record_id, [Description("approve | correct | reject")] string action,
        [Description("Why (required, kept in the audit trail)")] string justification,
        [Description("For action=correct: field + value (+ justification)")] List<CorrectionInputMcp>? corrections = null,
        CancellationToken ct = default)
    {
        if (call.Require(Scopes.ReviewsWrite) is { } denied) return denied;
        if (!McpCall.TryRunId(run_id, out var id)) return McpCall.BadRunId(run_id);
        var executions = db.Executions.Where(e => e.Id == id || e.RunId == id).Select(e => e.Id);
        var task = await db.ReviewTasks.Where(t => executions.Contains(t.ExecutionId) && t.RecordId == record_id)
            .OrderBy(t => t.Status == ReviewStatus.Open ? 0 : 1).ThenByDescending(t => t.CreatedAt).FirstOrDefaultAsync(ct);
        if (task is null) return McpCall.Error("not_found", "No review task for this record");
        var req = new RunEndpoints.ResolveRequest(action,
            corrections?.Select(c => new RunEndpoints.CorrectionInput(c.Field, c.Value, c.Justification)).ToList(), justification);
        var result = await RunEndpoints.ResolveReviewAsync(task.Id, req, db, worker, runs, call.Login, audit, ct);
        await call.AuditAsync("resolve-review", new { run = id, record = record_id, action }, ct);
        var status = (result as IStatusCodeHttpResult)?.StatusCode ?? 200;
        var value = (result as IValueHttpResult)?.Value;
        return status is >= 200 and < 300
            ? McpCall.Ok(value ?? new { ok = true })
            : McpCall.Error(status == 404 ? "not_found" : "invalid_request", value is null ? $"HTTP {status}" : JsonSerializer.Serialize(value, McpCall.Json));
    }

    private static JsonNode? TryParse(string? s)
    {
        try { return s is null ? null : JsonNode.Parse(s); }
        catch (JsonException) { return null; }
    }
}

/// <summary>The run as an MCP client sees it: status, per-document state, pending tasks, next steps, outputs.</summary>
public static class RunView
{
    public static async Task<JsonObject> BuildAsync(CaeDbContext db, RunService runs, DelegationService delegations, McpCall call,
        Guid runId, bool fullPackets, bool includeOutputs, CancellationToken ct)
    {
        var run = await db.Executions.AsNoTracking().Include(r => r.Documents).Include(r => r.Steps).AsSplitQuery().FirstAsync(r => r.Id == runId, ct);
        var pending = await delegations.PendingAsync(runId, ct);
        var records = await db.Records.AsNoTracking().Where(r => r.ExecutionId == runId).ToListAsync(ct);
        var docs = new JsonArray();
        foreach (var d in run.Documents.OrderBy(d => d.FileName))
        {
            var steps = run.Steps.Where(s => s.DocumentName == d.FileName).OrderBy(s => s.Order).ToList();
            var current = steps.LastOrDefault(s => s.Status is not ("queued" or "skipped"));
            var task = pending.FirstOrDefault(t => t.DocumentName == d.FileName);
            var rec = records.FirstOrDefault(r => r.DocumentName == d.FileName);
            docs.Add(new JsonObject
            {
                ["name"] = d.FileName,
                ["status"] = task is not null ? "awaiting_client" : d.Status,
                ["stage"] = current?.Stage, ["stage_status"] = current?.Status,
                ["record_id"] = rec?.RecordId, ["decision"] = rec?.Decision ?? d.Decision,
                ["confidence"] = rec?.DocumentConfidence, ["task_id"] = task?.Id.ToString(), ["task_kind"] = task?.Kind,
            });
        }
        var container = run.RunId is { } cid ? await db.Runs.AsNoTracking().FirstOrDefaultAsync(r => r.Id == cid, ct) : null;
        var view = new JsonObject
        {
            ["run_id"] = (run.RunId ?? run.Id).ToString(), ["run_name"] = container?.Name, ["execution_id"] = run.Id.ToString(),
            ["execution_number"] = run.Number, ["short_id"] = run.ShortId, ["status"] = run.Status, ["message"] = run.Message,
            ["source"] = run.Source, ["pipeline_mode"] = run.PipelineMode, ["investigator"] = run.Investigator,
            ["counts"] = JsonSerializer.SerializeToNode(records.GroupBy(r => r.Decision).ToDictionary(g => g.Key, g => g.Count())),
            ["documents"] = docs,
            ["records"] = new JsonArray(records.OrderBy(r => r.DocumentName).Select(r => (JsonNode)new JsonObject
            {
                ["record_id"] = r.RecordId, ["document"] = r.DocumentName, ["event_type"] = r.EventType, ["decision"] = r.Decision,
                ["priority"] = r.Priority, ["confidence"] = r.DocumentConfidence, ["review_state"] = r.ReviewState,
            }).ToArray()),
            ["pending_tasks"] = new JsonArray(pending.Select(t => (JsonNode)delegations.Packet(t, fullPackets)).ToArray()),
            ["ui_url"] = call.UiUrl(run.RunId ?? run.Id),
        };
        var (instructions, next) = Next(run.Status, pending.Count);
        view["instructions"] = instructions;
        view["next_tools"] = new JsonArray(next.Select(n => (JsonNode)n).ToArray());
        if (includeOutputs && run.Status == RunStatus.Completed)
        {
            var files = new JsonArray();
            foreach (var a in await runs.LatestArtifactsAsync(runId, ct))
                files.Add(new JsonObject { ["path"] = $"output/{a.Name}", ["sha256"] = a.Sha256, ["content"] = await runs.ReadArtifactTextAsync(a, ct) });
            view["outputs"] = files;
        }
        return view;
    }

    private static (string, string[]) Next(string status, int pending) => status switch
    {
        RunStatus.AwaitingClient =>
            ($"{pending} task(s) need your AI provider. For each pending task: read packet.instructions and packet.prompt, check the " +
             "document with the investigation tools (pass run_id and document), then answer with a JSON object matching " +
             "packet.result_schema via submit-task-result (or skip-task if you can't). When status is completed, call " +
             "get-run-outputs and save each file under ./output/.",
             ["get-pending-tasks", "submit-task-result", "skip-task", "get-run-outputs"]),
        RunStatus.Completed =>
            ("The run is complete. Call get-run-outputs and write each file to its path (check sha256 against run_manifest.json). " +
             "Records in HUMAN_REVIEW can be resolved with resolve-review or in the web UI.",
             ["get-run-outputs", "get-record", "resolve-review"]),
        RunStatus.Cancelled => ("The run was cancelled; finished documents keep their outputs (get-run-outputs).", ["get-run-outputs"]),
        RunStatus.Failed => ("The run failed (see message).", ["list-runs"]),
        _ => ("The run is still processing. Call get-run-status again in a few seconds: pending tasks appear as soon as documents pause.",
              ["get-run-status"]),
    };

    public static string Summary(JsonObject view)
    {
        var status = view["status"]?.GetValue<string>();
        var pending = (view["pending_tasks"] as JsonArray)?.Count ?? 0;
        var counts = view["counts"]?.ToJsonString() ?? "{}";
        return $"Run {view["run_name"] ?? view["short_id"]} · execution #{view["execution_number"]} is {status}; decisions {counts}; {pending} pending task(s). {view["instructions"]}";
    }
}
