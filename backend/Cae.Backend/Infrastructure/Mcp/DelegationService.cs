using System.Text;
using System.Text.Json;
using System.Text.Json.Nodes;
using Cae.Data;
using Microsoft.EntityFrameworkCore;
using Microsoft.Extensions.Options;

namespace Cae.Backend.Infrastructure.Mcp;

/// <summary>
/// Steps handed to the MCP client (planning/11 §3): stores the worker's task packets and paused-document snapshots, applies
/// the client's answers through the worker (same code as a Copilot answer), and writes the run outputs when the last
/// document is finished.
/// </summary>
public sealed class DelegationService(CaeDbContext db, RunService runs, WorkerClient worker, IOptions<CaeOptions> opts,
    ILogger<DelegationService> log)
{
    public enum Outcome { Ok, NotFound, Conflict, Invalid, WorkerError }

    public sealed record SubmitResult(Outcome Outcome, string? Error = null, IReadOnlyList<string>? Errors = null,
        string? TaskStatus = null, string? RecordId = null, string? Decision = null, Guid? NextTaskId = null);

    /// <summary>Worker → backend: documents paused at the end of the batch.</summary>
    public async Task RegisterAsync(Execution run, JsonObject body, CancellationToken ct)
    {
        run.WorkerStateJson = new JsonObject
        {
            ["inputs"] = body["inputs"]?.DeepClone() ?? new JsonArray(),
            ["meta"] = body["meta"]?.DeepClone() ?? new JsonObject(),
            ["golden_summary"] = body["golden_summary"]?.DeepClone() ?? new JsonObject(),
        }.ToJsonString();
        var n = 0;
        foreach (var t in (body["tasks"] as JsonArray ?? []).OfType<JsonObject>())
        {
            AddTask(run.Id, t);
            n++;
        }
        if (run.Status is not (RunStatus.Cancelled or RunStatus.Failed)) run.Status = RunStatus.AwaitingClient;
        await db.SaveChangesAsync(ct);
        await runs.Broadcast(run.Id, "runEvent", new { type = "run", run_id = run.Id, status = RunStatus.AwaitingClient, pending = n });
    }

    private DelegatedTask AddTask(Guid runId, JsonObject t)
    {
        var task = new DelegatedTask
        {
            ExecutionId = runId,
            RecordId = t["record_id"]?.GetValue<string>() ?? "",
            DocumentName = t["document"]?.GetValue<string>() ?? "",
            Kind = t["kind"]?.GetValue<string>() ?? "",
            Stage = t["stage"]?.GetValue<string>() ?? "",
            PacketJson = t["packet"]?.ToJsonString() ?? "{}",
            SnapshotJson = t["snapshot"]?.ToJsonString() ?? "{}",
            ExpiresAt = DateTime.UtcNow + opts.Value.Mcp.TaskTtl,
        };
        db.DelegatedTasks.Add(task);
        return task;
    }

    public Task<List<DelegatedTask>> PendingAsync(Guid runId, CancellationToken ct) =>
        db.DelegatedTasks.Where(t => t.ExecutionId == runId && t.Status == DelegatedTaskStatus.Pending)
            .OrderBy(t => t.DocumentName).ThenBy(t => t.CreatedAt).ToListAsync(ct);

    /// <summary>The packet as the client sees it (task id, run id and expiry first).</summary>
    public JsonObject Packet(DelegatedTask t, bool full = true)
    {
        var p = new JsonObject
        {
            ["task_id"] = t.Id.ToString(), ["run_id"] = t.ExecutionId.ToString(), ["kind"] = t.Kind, ["document"] = t.DocumentName,
            ["record_id"] = t.RecordId, ["status"] = t.Status, ["expires_at"] = t.ExpiresAt.ToString("O"),
        };
        if (!full) return p;
        var packet = JsonNode.Parse(t.PacketJson) as JsonObject ?? [];
        foreach (var (k, v) in packet)
            if (!p.ContainsKey(k)) p[k] = v?.DeepClone();
        return p;
    }

    /// <summary>
    /// Applies the client's answer (<paramref name="result"/>) or gives up on the task (null: skipped / expired). Schema
    /// errors don't consume the task; a worker failure leaves it pending (retryable).
    /// </summary>
    public async Task<SubmitResult> SubmitAsync(Guid runId, Guid taskId, JsonNode? result, JsonObject? usage, string actor,
        string? githubToken, string? giveUpReason, string giveUpStatus, CancellationToken ct)
    {
        var gate = RunService.LockFor(runId);
        await gate.WaitAsync(ct);
        try
        {
            var task = await db.DelegatedTasks.FirstOrDefaultAsync(t => t.Id == taskId && t.ExecutionId == runId, ct);
            if (task is null) return new(Outcome.NotFound, "Task not found in this run");
            if (task.Status != DelegatedTaskStatus.Pending)
                return new(Outcome.Conflict, $"Task already resolved ({task.Status})", TaskStatus: task.Status);
            if (result is not null)
            {
                var schema = (JsonNode.Parse(task.PacketJson) as JsonObject)?["result_schema"];
                var errors = JsonSchemaLite.Validate(result, schema);
                if (errors.Count > 0) return new(Outcome.Invalid, "The result does not match result_schema", errors, task.Status);
            }
            var run = await db.Executions.Include(r => r.Steps).Include(r => r.Documents).AsSplitQuery().FirstAsync(r => r.Id == runId, ct);
            var golden = await db.GoldenSets.FindAsync([run.GoldenSetId], ct);
            var clientModel = ClientModel(run);
            var (res, err) = await worker.ResumeAsync(run.Id, new
            {
                record_id = task.RecordId,
                kind = task.Kind,
                stage = task.Stage,
                snapshot = JsonNode.Parse(task.SnapshotJson),
                answer = result,
                skipped_reason = giveUpReason,
                usage = usage is null ? null : new JsonObject
                {
                    ["model"] = usage["model"]?.DeepClone() ?? clientModel, ["input_tokens"] = usage["input_tokens"]?.DeepClone(),
                    ["output_tokens"] = usage["output_tokens"]?.DeepClone(), ["duration_ms"] = usage["duration_ms"]?.DeepClone(),
                },
                tool_calls = JsonNode.Parse(task.ToolCallsJson ?? "[]"),
                golden_csv = golden?.CsvContent ?? "",
                golden_name = golden?.Name ?? "golden_records.csv",
                policy_profile = run.PolicyProfile,
                pipeline_mode = run.PipelineMode,
                investigator = run.Investigator ?? "client",
                models = run.ModelsJson is null ? new JsonObject() : JsonNode.Parse(run.ModelsJson),
                client_model = clientModel,
            }, run.Investigator == "copilot" ? githubToken : null, ct);
            if (res is null)
            {
                task.Error = err;
                await db.SaveChangesAsync(ct);
                log.LogWarning("Resume of {Task} failed: {Error}", task.Id, err);
                return new(Outcome.WorkerError, $"The worker could not apply the answer: {err}", TaskStatus: task.Status);
            }
            task.Status = result is null ? giveUpStatus : DelegatedTaskStatus.Applied;
            task.AnswerJson = result?.ToJsonString();
            task.UsageJson = usage?.ToJsonString();
            task.Error = result is null ? giveUpReason : null;
            task.ResolvedAt = DateTime.UtcNow;
            task.ResolvedBy = actor;
            if (run.Status == RunStatus.AwaitingClient) run.Status = RunStatus.Running;
            await runs.ApplyEventsAsync(run, res["events"] as JsonArray ?? [], ct);

            string? recordId = null, decision = null;
            Guid? next = null;
            if (res["status"]?.GetValue<string>() == "done" && res["record"] is JsonObject record)
            {
                var rec = await runs.UpsertRecordAsync(run, record, ct);
                recordId = rec.RecordId;
                decision = rec.Decision;
                var rd = run.Documents.FirstOrDefault(d => d.FileName == task.DocumentName);
                if (rd is not null)
                {
                    rd.Status = "done";
                    rd.Decision = rec.Decision;
                    rd.FinishedAt = DateTime.UtcNow;
                }
                await runs.Broadcast(run.Id, "runEvent", new
                {
                    type = "document", run_id = run.Id, record_id = rec.RecordId, document = task.DocumentName,
                    decision = rec.Decision, priority = rec.Priority, confidence = rec.DocumentConfidence,
                });
            }
            else if (res["delegation"] is JsonObject d)
            {
                next = AddTask(run.Id, d).Id;
            }
            await db.SaveChangesAsync(ct);

            if (await db.DelegatedTasks.AnyAsync(t => t.ExecutionId == run.Id && t.Status == DelegatedTaskStatus.Pending, ct))
            {
                run.Status = RunStatus.AwaitingClient;
                await db.SaveChangesAsync(ct);
            }
            else await FinalizeAsync(run, cancelled: false, ct);
            return new(Outcome.Ok, TaskStatus: task.Status, RecordId: recordId, Decision: decision, NextTaskId: next);
        }
        finally { gate.Release(); }
    }

    /// <summary>Records an investigation tool call the client made for a document's pending task (audit in the record).</summary>
    public async Task LogToolCallAsync(Guid runId, string document, string tool, JsonObject args, string summary, CancellationToken ct)
    {
        var task = await db.DelegatedTasks.Where(t => t.ExecutionId == runId && t.DocumentName == document && t.Status == DelegatedTaskStatus.Pending)
            .OrderByDescending(t => t.CreatedAt).FirstOrDefaultAsync(ct);
        if (task is null) return;
        var calls = JsonNode.Parse(task.ToolCallsJson ?? "[]") as JsonArray ?? [];
        if (calls.Count >= 50) return;
        calls.Add(new JsonObject { ["tool"] = tool, ["args"] = args.DeepClone(), ["result_summary"] = summary.Length > 300 ? summary[..300] : summary });
        task.ToolCallsJson = calls.ToJsonString();
        await db.SaveChangesAsync(ct);
    }

    /// <summary>The latest paused state of a document (for the investigation tools).</summary>
    public Task<DelegatedTask?> LatestTaskAsync(Guid runId, string document, CancellationToken ct) =>
        db.DelegatedTasks.Where(t => t.ExecutionId == runId && t.DocumentName == document)
            .OrderBy(t => t.Status == DelegatedTaskStatus.Pending ? 0 : 1).ThenByDescending(t => t.CreatedAt).FirstOrDefaultAsync(ct);

    /// <summary>cancel-run on a run waiting for the client: pending tasks are cancelled, finished documents keep their outputs.</summary>
    public async Task<bool> CancelAsync(Execution run, string actor, CancellationToken ct)
    {
        var gate = RunService.LockFor(run.Id);
        await gate.WaitAsync(ct);
        try
        {
            var pending = await PendingAsync(run.Id, ct);
            foreach (var t in pending)
            {
                t.Status = DelegatedTaskStatus.Cancelled;
                t.ResolvedAt = DateTime.UtcNow;
                t.ResolvedBy = actor;
            }
            await db.SaveChangesAsync(ct);
            if (run.Status != RunStatus.AwaitingClient) return pending.Count > 0;
            await db.Entry(run).Collection(r => r.Steps).LoadAsync(ct);
            await FinalizeAsync(run, cancelled: true, ct);
            return true;
        }
        finally { gate.Release(); }
    }

    /// <summary>Every document is finished: the worker writes the same outputs a normal run writes; the run completes.</summary>
    public async Task FinalizeAsync(Execution run, bool cancelled, CancellationToken ct)
    {
        var state = JsonNode.Parse(run.WorkerStateJson ?? "{}") as JsonObject ?? [];
        var records = (await db.Records.Where(r => r.ExecutionId == run.Id).ToListAsync(ct))
            .OrderBy(r => r.DocumentName).Select(r => JsonNode.Parse(r.PayloadJson)).ToList();
        var (res, err) = await worker.FinalizeAsync(run.Id, new
        {
            records,
            golden_summary = state["golden_summary"] ?? new JsonObject(),
            inputs = state["inputs"] ?? new JsonArray(),
            meta = state["meta"] ?? new JsonObject(),
        }, ct);
        if (res is null)
        {
            run.Status = RunStatus.Failed;
            run.Message = $"Could not write the run outputs: {err}";
            run.FinishedAt = DateTime.UtcNow;
            await db.SaveChangesAsync(ct);
            await runs.Broadcast(run.Id, "runEvent", new { type = "run", run_id = run.Id, status = "failed", message = run.Message });
            return;
        }
        foreach (var f in (res["files"] as JsonArray ?? []).OfType<JsonObject>())
            await runs.SaveArtifactAsync(run.Id, Path.GetFileName(f["name"]!.GetValue<string>()), Encoding.UTF8.GetBytes(f["content"]!.GetValue<string>()), ct);
        run.SummaryJson = res["summary"]?.ToJsonString();
        foreach (var s in run.Steps.Where(s => s.Status is "queued" or "awaiting_client")) s.Status = "skipped";
        run.Status = cancelled ? RunStatus.Cancelled : RunStatus.Completed;
        run.FinishedAt = DateTime.UtcNow;
        await runs.PostCompletionMessageAsync(run, ct);
        await db.SaveChangesAsync(ct);
        await runs.Broadcast(run.Id, "runEvent", new { type = "run", run_id = run.Id, status = run.Status });
        await runs.Broadcast(run.Id, "runCompleted", await runs.SummaryAsync(run.Id, ct));
    }

    private static string? ClientModel(Execution run)
    {
        if (run.ClientInfoJson is null) return null;
        try { return (JsonNode.Parse(run.ClientInfoJson) as JsonObject)?["model"]?.GetValue<string>(); }
        catch (JsonException) { return null; }
    }
}

/// <summary>Tasks nobody answered within <see cref="McpOptions.TaskTtl"/> resolve as unavailable (planning/11 §3.2).</summary>
public sealed class DelegationExpiryService(IServiceScopeFactory scopes, ILogger<DelegationExpiryService> log) : BackgroundService
{
    protected override async Task ExecuteAsync(CancellationToken stoppingToken)
    {
        using var timer = new PeriodicTimer(TimeSpan.FromMinutes(1));
        do
        {
            try
            {
                using var scope = scopes.CreateScope();
                var db = scope.ServiceProvider.GetRequiredService<CaeDbContext>();
                var now = DateTime.UtcNow;
                var expired = await db.DelegatedTasks.Where(t => t.Status == DelegatedTaskStatus.Pending && t.ExpiresAt < now)
                    .Select(t => new { t.ExecutionId, t.Id }).Take(50).ToListAsync(stoppingToken);
                var svc = scope.ServiceProvider.GetRequiredService<DelegationService>();
                foreach (var t in expired)
                {
                    var r = await svc.SubmitAsync(t.ExecutionId, t.Id, null, null, "system", null,
                        "the MCP client did not answer before the task expired", DelegatedTaskStatus.Expired, stoppingToken);
                    log.LogInformation("Delegated task {Task} expired: {Outcome}", t.Id, r.Outcome);
                }
            }
            catch (Exception e) when (e is not OperationCanceledException) { log.LogWarning(e, "Delegation expiry pass failed"); }
        } while (await timer.WaitForNextTickAsync(stoppingToken));
    }
}
