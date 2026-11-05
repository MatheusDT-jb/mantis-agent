using System.IO.Compression;
using System.Security.Cryptography;
using System.Text;
using System.Text.Json;
using System.Text.Json.Nodes;
using Cae.Backend.Infrastructure;
using Cae.Backend.Infrastructure.Mcp;
using Cae.Backend.Infrastructure.Security;
using Cae.Data;
using Microsoft.EntityFrameworkCore;
using Microsoft.Extensions.Options;

namespace Cae.Backend.Endpoints;

public static class RunEndpoints
{
    public record ResolveRequest(string Action, List<CorrectionInput>? Corrections, string? Justification);
    public record CorrectionInput(string Field, string? Value, string? Justification);
    public record ChatRequest(string Question, string? Model = null);
    public record AssistTurn(string Role, string Content);
    public record AssistRequest(string Message, List<AssistTurn>? History, string? Model = null);

    public static void MapRuns(this IEndpointRouteBuilder app)
    {
        // Executions of a run (planning/13 §7): the run containers, their documents and starting an execution are in
        // RunContainerEndpoints.
        var g = app.MapGroup("/api/executions").WithTags("Executions");

        g.MapGet("/{id:guid}", async (Guid id, CaeDbContext db, RunService runs, DelegationService delegations, CancellationToken ct) =>
        {
            var run = await db.Executions.Include(r => r.Documents).Include(r => r.Steps).Include(r => r.GoldenSet).Include(r => r.Run)
                .AsSplitQuery().FirstOrDefaultAsync(r => r.Id == id, ct);
            if (run is null) return Results.NotFound();
            var records = await db.Records.Where(r => r.ExecutionId == id).OrderBy(r => r.DocumentName)
                .Select(r => new { r.Id, r.RecordId, r.DocumentName, r.EventType, r.Decision, r.Priority, r.DocumentConfidence, r.ReviewState, r.Version })
                .ToListAsync(ct);
            var pending = await delegations.PendingAsync(id, ct);
            return Results.Ok(new
            {
                run.Id, run.ShortId, run.Number, run.RunId, runName = run.Run?.Name, run.Status, run.Message, run.PolicyProfile,
                run.UseCopilot, run.StartedBy, run.CreatedAt, run.StartedAt, run.FinishedAt,
                golden = run.GoldenSet is null ? null : new { run.GoldenSet.Id, run.GoldenSet.Name, run.GoldenSet.Version },
                run.PipelineMode, models = run.ModelsJson is null ? null : JsonNode.Parse(run.ModelsJson),
                run.Source, run.Investigator, client = run.ClientInfoJson is null ? null : JsonNode.Parse(run.ClientInfoJson),
                pendingTasks = pending.Select(t => delegations.Packet(t, full: false)),
                summary = run.SummaryJson is null ? null : JsonNode.Parse(run.SummaryJson),
                stages = RunService.Stages,
                documents = run.Documents.OrderBy(d => d.FileName).Select(d => new { d.DocumentId, d.FileName, d.Status, d.Decision }),
                steps = run.Steps.OrderBy(s => s.DocumentName).ThenBy(s => s.Order)
                    .Select(s => new { s.DocumentName, s.Stage, s.Status, s.Message, s.DurationMs, s.StartedAt, s.FinishedAt }),
                records,
                artifacts = (await runs.LatestArtifactsAsync(id, ct)).Select(a => new { a.Name, a.Kind, a.Version, a.SizeBytes }),
            });
        }).RequireScope(Scopes.RunsRead);

        g.MapGet("/{id:guid}/steps/log", async (Guid id, string document, string stage, CaeDbContext db, CancellationToken ct) =>
        {
            var s = await db.ExecutionSteps.FirstOrDefaultAsync(x => x.ExecutionId == id && x.DocumentName == document && x.Stage == stage, ct);
            return s is null ? Results.NotFound() : Results.Text(s.Log);
        }).RequireScope(Scopes.RunsRead);

        g.MapPost("/{id:guid}/cancel", async (Guid id, CaeDbContext db, WorkerClient worker, DelegationService delegations,
            CurrentUser cu, Audit audit, CancellationToken ct) =>
        {
            var run = await db.Executions.FindAsync([id], ct);
            if (run is null) return Results.NotFound();
            await worker.CancelRunAsync(id.ToString(), ct);
            audit.Add(cu.Login, "run.cancel", "Run", id.ToString());
            await db.SaveChangesAsync(ct);
            // A run waiting for the MCP client has nothing running in the worker: cancel its tasks and close it here.
            if (await delegations.CancelAsync(run, cu.Login, ct)) return Results.Ok(new { id, status = run.Status });
            return Results.Ok(new { id, status = "cancelling" });
        }).RequireScope(Scopes.RunsWrite);

        g.MapGet("/{id:guid}/records/{recordId}", async (Guid id, string recordId, CaeDbContext db, CancellationToken ct) =>
        {
            var rec = await db.Records.FirstOrDefaultAsync(r => r.ExecutionId == id && r.RecordId == recordId, ct);
            return rec is null ? Results.NotFound() : Results.Content(rec.PayloadJson, "application/json");
        }).RequireScope(Scopes.RunsRead);

        g.MapGet("/{id:guid}/artifacts/{name}", async (Guid id, string name, RunService runs, IBlobStore blobs, CancellationToken ct) =>
        {
            var art = (await runs.LatestArtifactsAsync(id, ct)).FirstOrDefault(a => a.Name == name);
            if (art is null) return Results.NotFound();
            var type = name.EndsWith(".json") ? "application/json" : name.EndsWith(".csv") ? "text/csv" : "text/markdown";
            return Results.File(await blobs.OpenReadAsync(art.BlobKey, ct), type, name);
        }).RequireScope(Scopes.RunsRead);

        g.MapGet("/{id:guid}/artifacts.zip", async (Guid id, CaeDbContext db, RunService runs, IBlobStore blobs, CancellationToken ct) =>
        {
            var run = await db.Executions.FindAsync([id], ct);
            if (run is null) return Results.NotFound();
            var ms = new MemoryStream();
            using (var zip = new ZipArchive(ms, ZipArchiveMode.Create, leaveOpen: true))
            {
                foreach (var a in await runs.LatestArtifactsAsync(id, ct))
                {
                    var entry = zip.CreateEntry(a.Name, CompressionLevel.Optimal);
                    await using var es = entry.Open();
                    await using var bs = await blobs.OpenReadAsync(a.BlobKey, ct);
                    await bs.CopyToAsync(es, ct);
                }
            }
            ms.Position = 0;
            return Results.File(ms, "application/zip", $"run_{run.ShortId}_outputs.zip");
        }).RequireScope(Scopes.RunsRead);

        // ------------------------------------------------------------------ reviews
        var rv = app.MapGroup("/api/reviews").WithTags("Reviews");

        rv.MapGet("/", async (Guid? runId, Guid? executionId, string? status, CaeDbContext db, CancellationToken ct) =>
        {
            var q = db.ReviewTasks.AsQueryable();
            if (executionId is { } eid) q = q.Where(t => t.ExecutionId == eid);
            if (runId is { } rid) q = q.Where(t => db.Executions.Any(e => e.Id == t.ExecutionId && e.RunId == rid));
            if (!string.IsNullOrEmpty(status)) q = q.Where(t => t.Status == status);
            var list = await q.OrderBy(t => t.Priority == "HIGH" ? 0 : t.Priority == "MEDIUM" ? 1 : 2).ThenBy(t => t.DocumentName)
                .Include(t => t.Corrections).ToListAsync(ct);
            var execIds = list.Select(t => t.ExecutionId).Distinct().ToList();
            var execs = await db.Executions.Where(e => execIds.Contains(e.Id)).Select(e => new { e.Id, e.RunId, e.Number }).ToDictionaryAsync(e => e.Id, ct);
            return Results.Ok(list.Select(t => new
            {
                t.Id, t.ExecutionId, runId = execs.GetValueOrDefault(t.ExecutionId)?.RunId, executionNumber = execs.GetValueOrDefault(t.ExecutionId)?.Number,
                t.RecordId, t.DocumentName, t.Priority, t.Status, t.Resolution, t.ResolvedBy, t.Justification,
                t.CreatedAt, t.ResolvedAt, reasons = JsonNode.Parse(t.ReasonsJson),
                corrections = t.Corrections.Select(c => new { c.Field, c.OldValue, c.NewValue, c.Justification, c.By, c.At }),
            }));
        }).RequireScope(Scopes.RunsRead);

        rv.MapPost("/{id:guid}/resolve", (Guid id, ResolveRequest req, CaeDbContext db, WorkerClient worker, RunService runs,
            CurrentUser cu, Audit audit, CancellationToken ct) => ResolveReviewAsync(id, req, db, worker, runs, cu.Login, audit, ct))
            .RequireScope(Scopes.ReviewsWrite);

        // Review assistant: the analyst describes the fix in plain language; Copilot returns a proposal that the
        // analyst then applies through /resolve (nothing is changed here).
        rv.MapPost("/{id:guid}/assist", async (Guid id, AssistRequest req, CaeDbContext db, WorkerClient worker, RunService runs,
            CurrentUser cu, Audit audit, HttpContext http, CancellationToken ct) =>
        {
            if (string.IsNullOrWhiteSpace(req.Message)) return Results.BadRequest(new { error = "Message is required" });
            if (!Scopes.Has(http.User, Scopes.Copilot)) return InsufficientScope(Scopes.Copilot);
            var token = await cu.GetTokenAsync(ct);
            if (token is null) return Results.Json(new { error = "Sign in to Copilot to use the review assistant" }, statusCode: 401);
            var task = await db.ReviewTasks.FindAsync([id], ct);
            if (task is null) return Results.NotFound();
            var rec = await db.Records.FindAsync([task.RecordRowId], ct);
            if (rec is null) return Results.NotFound();
            var (proposal, error) = await worker.ReviewAssistAsync(new
            {
                record = JsonNode.Parse(rec.PayloadJson),
                reasons = JsonNode.Parse(task.ReasonsJson),
                message = req.Message,
                history = (req.History ?? []).TakeLast(8).Select(h => new { role = h.Role, content = h.Content }),
                copilot_model = string.IsNullOrWhiteSpace(req.Model) ? null : req.Model,
            }, token, ct);
            if (proposal is null) return Results.Json(new { error = error ?? "Review assistant failed" }, statusCode: 502);
            if (proposal["usage"] is JsonArray calls)
                foreach (var call in calls.OfType<JsonObject>())
                {
                    call["document"] = task.DocumentName;
                    await runs.AddUsageAsync(task.ExecutionId, call, cu.Login, ct);
                }
            proposal.Remove("usage");
            audit.Add(cu.Login, "review.assist", "Record", rec.RecordId, new
            {
                task = task.Id, req.Message, action = proposal["action"]?.GetValue<string>(), corrections = proposal["corrections"]?.ToJsonString(),
            });
            await db.SaveChangesAsync(ct);
            return Results.Ok(proposal);
        }).RequireScope(Scopes.ReviewsWrite);

        // ------------------------------------------------------------------ chat
        g.MapGet("/{id:guid}/chat", async (Guid id, CaeDbContext db, CancellationToken ct) =>
            Results.Ok((await db.ChatMessages.Where(m => m.ExecutionId == id).OrderBy(m => m.At).ToListAsync(ct))
                .Select(m => new { m.Id, m.Role, m.Content, m.Author, m.At, meta = m.MetaJson }))).RequireScope(Scopes.RunsRead);

        g.MapPost("/{id:guid}/chat", async (Guid id, ChatRequest req, HttpContext http, CaeDbContext db, CurrentUser cu,
            WorkerClient worker, RunService runs, CancellationToken ct) =>
        {
            var token = await cu.GetTokenAsync(ct);
            if (token is null) { http.Response.StatusCode = 401; await http.Response.WriteAsJsonAsync(new { error = "Sign in to Copilot first" }, ct); return; }
            var run = await db.Executions.FindAsync([id], ct);
            if (run is null) { http.Response.StatusCode = 404; return; }
            var history = await db.ChatMessages.Where(m => m.ExecutionId == id).OrderBy(m => m.At)
                .Select(m => new { role = m.Role, content = m.Content }).ToListAsync(ct);
            db.ChatMessages.Add(new ChatMessage { ExecutionId = id, Role = "user", Content = req.Question, Author = cu.Login });
            await db.SaveChangesAsync(ct);
            var records = await db.Records.Where(r => r.ExecutionId == id).Select(r => r.PayloadJson).ToListAsync(ct);
            var exc = (await runs.LatestArtifactsAsync(id, ct)).FirstOrDefault(a => a.Name == "exceptions_report.md");
            var excMd = exc is null ? "" : await runs.ReadArtifactTextAsync(exc, ct);

            using var resp = await worker.ChatAsync(new
            {
                question = req.Question,
                history = history.TakeLast(12),
                records = records.Select(p => JsonNode.Parse(p)),
                exceptions_md = excMd,
                copilot_model = string.IsNullOrWhiteSpace(req.Model) ? null : req.Model,
            }, token, ct);
            http.Response.ContentType = "text/event-stream";
            http.Response.Headers.CacheControl = "no-cache";
            if (!resp.IsSuccessStatusCode)
            {
                var err = await resp.Content.ReadAsStringAsync(ct);
                await http.Response.WriteAsync($"event: error\ndata: {JsonSerializer.Serialize(new { message = err })}\n\n", ct);
                return;
            }
            string? final = null;
            JsonNode? proposals = null;
            await using var stream = await resp.Content.ReadAsStreamAsync(ct);
            using var reader = new StreamReader(stream, Encoding.UTF8);
            string? line;
            while ((line = await reader.ReadLineAsync(ct)) is not null)
            {
                await http.Response.WriteAsync(line + "\n", ct);
                if (line.Length == 0) await http.Response.Body.FlushAsync(ct);
                if (line.StartsWith("data:"))
                {
                    try
                    {
                        var data = JsonNode.Parse(line[5..].Trim());
                        var dtype = data?["type"]?.GetValue<string>();
                        if (dtype == "message")
                        {
                            final = data!["content"]?.GetValue<string>();
                            proposals = data["proposals"];
                        }
                        else if (dtype == "usage" && data!["usage"] is JsonArray calls)
                            foreach (var call in calls.OfType<JsonObject>())
                                await runs.AddUsageAsync(id, call, cu.Login, CancellationToken.None);
                    }
                    catch (JsonException) { }
                }
            }
            if (final is not null)
            {
                db.ChatMessages.Add(new ChatMessage
                {
                    ExecutionId = id, Role = "assistant", Content = final, Author = "copilot",
                    MetaJson = proposals is null ? null : new JsonObject { ["proposals"] = proposals.DeepClone() }.ToJsonString(),
                });
            }
            await db.SaveChangesAsync(CancellationToken.None);
        }).RequireScope(Scopes.Chat);
    }

    /// <summary>Approve / correct / reject a HUMAN_REVIEW record (web UI, REST and the MCP resolve-review tool).</summary>
    public static async Task<IResult> ResolveReviewAsync(Guid id, ResolveRequest req, CaeDbContext db, WorkerClient worker, RunService runs,
        string actor, Audit audit, CancellationToken ct)
    {
        var task = await db.ReviewTasks.FindAsync([id], ct);
        if (task is null) return Results.NotFound();
        if (task.Status == ReviewStatus.Superseded)
            return Results.Json(new { error = "A newer execution of this run processed the document again: review its result instead", code = "superseded" },
                statusCode: StatusCodes.Status409Conflict);
        var rec = await db.Records.FindAsync([task.RecordRowId], ct);
        var run = await db.Executions.FindAsync([task.ExecutionId], ct);
        if (rec is null || run is null) return Results.NotFound();
        if (string.IsNullOrWhiteSpace(req.Justification)) return Results.BadRequest(new { error = "A justification is required" });
        var payload = JsonNode.Parse(rec.PayloadJson)!.AsObject();
        switch (req.Action)
        {
            case "approve":
            case "reject":
                task.Status = ReviewStatus.Resolved;
                task.Resolution = req.Action == "approve" ? "approved" : "rejected";
                rec.ReviewState = req.Action == "approve" ? "approved_by_human" : "rejected_by_human";
                break;
            case "correct":
                if (req.Corrections is not { Count: > 0 }) return Results.BadRequest(new { error = "Corrections required" });
                var golden = await db.GoldenSets.FindAsync([run.GoldenSetId], ct);
                var (updated, error) = await worker.RevalidateAsync(new
                {
                    record = payload,
                    corrections = req.Corrections.Select(c => new { field = c.Field, value = c.Value, justification = c.Justification ?? req.Justification, by = actor }),
                    golden_csv = golden!.CsvContent,
                    policy_profile = run.PolicyProfile,
                }, ct);
                if (updated is null) return Results.UnprocessableEntity(new { error });
                foreach (var c in req.Corrections)
                    db.Corrections.Add(new Correction
                    {
                        ReviewTaskId = task.Id, Field = c.Field, OldValue = payload["fields"]?[c.Field]?["value"]?.ToJsonString(),
                        NewValue = c.Value, Justification = c.Justification ?? req.Justification!, By = actor,
                    });
                payload = updated;
                var stillNeedsReview = payload["routing"]?["decision"]?.GetValue<string>() == "HUMAN_REVIEW";
                task.ReasonsJson = payload["routing"]?["reasons"]?.ToJsonString() ?? "[]";
                if (!stillNeedsReview)
                {
                    task.Status = ReviewStatus.Resolved;
                    task.Resolution = "corrected";
                    rec.ReviewState = "approved_by_human";
                }
                break;
            default:
                return Results.BadRequest(new { error = "action must be approve | correct | reject" });
        }
        task.ResolvedBy = actor;
        task.Justification = req.Justification;
        if (task.Status == ReviewStatus.Resolved) task.ResolvedAt = DateTime.UtcNow;
        payload["human_review"] = new JsonObject
        {
            ["state"] = rec.ReviewState, ["by"] = actor, ["at"] = DateTime.UtcNow.ToString("O"),
            ["action"] = req.Action, ["justification"] = req.Justification,
        };
        RunService.FillSummary(rec, payload);
        rec.Version++;
        audit.Add(actor, $"review.{req.Action}", "Record", rec.RecordId, new { task = task.Id, req.Corrections, req.Justification });
        await db.SaveChangesAsync(ct);
        await runs.RegenerateOutputsAsync(run, rec, ct);
        await runs.Broadcast(run.Id, "recordUpdated", new { rec.RecordId, rec.Decision, rec.Priority, rec.DocumentConfidence, rec.ReviewState });
        return Results.Ok(new { task.Id, task.Status, task.Resolution, rec.ReviewState, decision = rec.Decision, reasons = JsonNode.Parse(task.ReasonsJson) });
    }

    public static IResult InsufficientScope(string scope) =>
        Results.Json(new { error = "insufficient_scope", required = scope,
            message = scope == Scopes.Copilot ? "This token can't use Copilot: create one with the 'copilot' scope" : null },
            statusCode: StatusCodes.Status403Forbidden);

    // ------------------------------------------------------------------ internal (worker → backend)
    public static void MapInternal(this IEndpointRouteBuilder app)
    {
        var g = app.MapGroup("/internal").WithTags("Internal").ExcludeFromDescription().AllowAnonymous()
            .AddEndpointFilter(async (ctx, next) =>
            {
                var key = ctx.HttpContext.RequestServices.GetRequiredService<IOptions<CaeOptions>>().Value.InternalKey;
                var given = ctx.HttpContext.Request.Headers["X-Internal-Key"].ToString();
                return CryptographicOperations.FixedTimeEquals(Encoding.UTF8.GetBytes(given), Encoding.UTF8.GetBytes(key))
                    ? await next(ctx) : Results.Unauthorized();
            });

        g.MapGet("/documents/{id:guid}/content", async (Guid id, CaeDbContext db, IBlobStore blobs, CancellationToken ct) =>
        {
            var d = await db.Documents.FindAsync([id], ct);
            return d is null ? Results.NotFound() : Results.File(await blobs.OpenReadAsync(d.BlobKey, ct), d.ContentType, d.FileName);
        });

        g.MapPost("/executions/{id:guid}/events", async (Guid id, JsonObject body, CaeDbContext db, RunService runs, CancellationToken ct) =>
        {
            var gate = RunService.LockFor(id);
            await gate.WaitAsync(ct);
            try
            {
                var run = await db.Executions.Include(r => r.Steps).Include(r => r.Documents).AsSplitQuery().FirstOrDefaultAsync(r => r.Id == id, ct);
                if (run is null) return Results.NotFound();
                await runs.ApplyEventsAsync(run, body["events"]?.AsArray() ?? [], ct);
                return Results.Ok();
            }
            finally { gate.Release(); }
        });

        g.MapPost("/executions/{id:guid}/records", async (Guid id, JsonObject payload, CaeDbContext db, RunService runs, CancellationToken ct) =>
        {
            var gate = RunService.LockFor(id);
            await gate.WaitAsync(ct);
            try
            {
                var run = await db.Executions.FindAsync([id], ct);
                if (run is null) return Results.NotFound();
                var rec = await runs.UpsertRecordAsync(run, payload, ct);
                return Results.Ok(new { rec.Id });
            }
            finally { gate.Release(); }
        });

        g.MapPost("/executions/{id:guid}/artifacts", async (Guid id, HttpRequest request, RunService runs, CancellationToken ct) =>
        {
            var form = await request.ReadFormAsync(ct);
            foreach (var f in form.Files)
            {
                using var ms = new MemoryStream();
                await f.CopyToAsync(ms, ct);
                await runs.SaveArtifactAsync(id, Path.GetFileName(f.FileName), ms.ToArray(), ct);
            }
            return Results.Ok();
        }).DisableAntiforgery();

        // Documents paused on a step delegated to the MCP client (planning/11 §3).
        g.MapPost("/executions/{id:guid}/delegations", async (Guid id, JsonObject body, CaeDbContext db, DelegationService delegations, CancellationToken ct) =>
        {
            var gate = RunService.LockFor(id);
            await gate.WaitAsync(ct);
            try
            {
                var run = await db.Executions.FindAsync([id], ct);
                if (run is null) return Results.NotFound();
                await delegations.RegisterAsync(run, body, ct);
                return Results.Ok();
            }
            finally { gate.Release(); }
        });
    }
}
