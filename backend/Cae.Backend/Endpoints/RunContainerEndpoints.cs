using Cae.Backend.Infrastructure;
using Cae.Backend.Infrastructure.Security;
using Cae.Data;
using Microsoft.Extensions.Options;

namespace Cae.Backend.Endpoints;

/// <summary>Runs as containers: their documents, golden set and executions (planning/13 §7).</summary>
public static class RunContainerEndpoints
{
    public record CreateRunRequest(string? Name, Guid? GoldenSetId);
    public record UpdateRunRequest(string? Name, Guid? GoldenSetId);
    public record ExecuteRequest(string? Documents = null, List<Guid>? DocumentIds = null, string? PolicyProfile = null,
        bool? UseCopilot = null, string? PipelineMode = null, Dictionary<string, string?>? Models = null);

    public static IResult Problem(RunCatalog.RunRuleException e) =>
        Results.Json(new { error = e.Code, message = e.Message }, statusCode: e.Status);

    public static void MapRunContainers(this IEndpointRouteBuilder app)
    {
        var g = app.MapGroup("/api/runs").WithTags("Runs");
        var opts = app.ServiceProvider.GetRequiredService<IOptions<CaeOptions>>().Value;

        g.MapGet("/", async (bool? archived, string? source, CaeDbContext db, CancellationToken ct) =>
            Results.Ok(await RunCatalog.ListAsync(db, archived == true, source, ct))).RequireScope(Scopes.RunsRead);

        g.MapPost("/", async (CreateRunRequest req, CaeDbContext db, CurrentUser cu, Audit audit, CancellationToken ct) =>
        {
            try
            {
                var run = await RunCatalog.CreateAsync(db, audit, cu.Login, req.Name, req.GoldenSetId, ct);
                return Results.Ok(await RunCatalog.DetailAsync(db, (await RunCatalog.FindAsync(db, run.Id, ct))!, ct));
            }
            catch (RunCatalog.RunRuleException e) { return Problem(e); }
        }).RequireScope(Scopes.RunsWrite);

        g.MapGet("/{id:guid}", async (Guid id, CaeDbContext db, CancellationToken ct) =>
            await RunCatalog.FindAsync(db, id, ct) is { } run ? Results.Ok(await RunCatalog.DetailAsync(db, run, ct)) : Results.NotFound())
            .RequireScope(Scopes.RunsRead);

        g.MapPatch("/{id:guid}", async (Guid id, UpdateRunRequest req, CaeDbContext db, CurrentUser cu, Audit audit, CancellationToken ct) =>
        {
            if (await RunCatalog.FindAsync(db, id, ct) is not { } run) return Results.NotFound();
            try
            {
                if (req.Name is not null) await RunCatalog.RenameAsync(db, audit, cu.Login, run, req.Name, ct);
                if (req.GoldenSetId is { } gid) await RunCatalog.SetGoldenAsync(db, audit, cu.Login, run, gid, ct);
            }
            catch (RunCatalog.RunRuleException e) { return Problem(e); }
            return Results.Ok(await RunCatalog.DetailAsync(db, (await RunCatalog.FindAsync(db, id, ct))!, ct));
        }).RequireScope(Scopes.RunsWrite);

        foreach (var (path, archive) in new[] { ("/{id:guid}/archive", true), ("/{id:guid}/restore", false) })
            g.MapPost(path, async (Guid id, CaeDbContext db, CurrentUser cu, Audit audit, CancellationToken ct) =>
            {
                if (await RunCatalog.FindAsync(db, id, ct) is not { } run) return Results.NotFound();
                try { await RunCatalog.ArchiveAsync(db, audit, cu.Login, run, archive, ct); }
                catch (RunCatalog.RunRuleException e) { return Problem(e); }
                return Results.Ok(new { run.Id, run.ArchivedAt });
            }).RequireScope(Scopes.RunsWrite);

        g.MapGet("/{id:guid}/documents", async (Guid id, CaeDbContext db, CancellationToken ct) =>
            await RunCatalog.FindAsync(db, id, ct) is { } run ? Results.Ok(await RunCatalog.DocumentsAsync(db, run, ct)) : Results.NotFound())
            .RequireScope(Scopes.DocumentsRead);

        g.MapPost("/{id:guid}/documents", async (Guid id, HttpRequest request, DocumentService docs, CaeDbContext db, CurrentUser cu,
            IOptions<CaeOptions> o, CancellationToken ct) =>
        {
            if (await RunCatalog.FindAsync(db, id, ct) is not { } run) return Results.NotFound();
            if (run.ArchivedAt is not null) return Problem(new RunCatalog.RunRuleException("run_archived", "This run is archived: restore it first"));
            return await DocumentEndpoints.UploadAsync(request, run, docs, db, cu.Login, o.Value, ct);
        }).DisableAntiforgery().WithMetadata(new Microsoft.AspNetCore.Mvc.RequestSizeLimitAttribute(opts.MaxUploadRequestBytes))
            .RequireScope(Scopes.DocumentsWrite);

        g.MapDelete("/{id:guid}/documents/{docId:guid}", async (Guid id, Guid docId, CaeDbContext db, IBlobStore blobs, CurrentUser cu,
            Audit audit, CancellationToken ct) =>
        {
            if (await RunCatalog.FindAsync(db, id, ct) is not { } run) return Results.NotFound();
            try { await RunCatalog.RemoveDocumentAsync(db, blobs, audit, cu.Login, run, docId, ct); }
            catch (RunCatalog.RunRuleException e) { return Problem(e); }
            return Results.NoContent();
        }).RequireScope(Scopes.DocumentsWrite);

        g.MapGet("/{id:guid}/executions", async (Guid id, CaeDbContext db, CancellationToken ct) =>
            await RunCatalog.FindAsync(db, id, ct) is { } run
                ? Results.Ok(await RunCatalog.ExecutionsAsync(db, run, ct))
                : Results.NotFound()).RequireScope(Scopes.RunsRead);

        g.MapPost("/{id:guid}/executions", async (Guid id, ExecuteRequest? req, CaeDbContext db, CurrentUser cu, RunService runs, Audit audit,
            IOptions<CaeOptions> o, HttpContext http, CancellationToken ct) =>
        {
            if (await RunCatalog.FindAsync(db, id, ct) is not { } run) return Results.NotFound();
            return await ExecuteAsync(run, req ?? new ExecuteRequest(), db, cu, runs, audit, o.Value, http, ct);
        }).RequireScope(Scopes.RunsWrite);
    }

    /// <summary>Starts execution #n of a run from the REST API (web UI and the mantis CLI).</summary>
    public static async Task<IResult> ExecuteAsync(Run run, ExecuteRequest req, CaeDbContext db, CurrentUser cu, RunService runs, Audit audit,
        CaeOptions opts, HttpContext http, CancellationToken ct)
    {
        try
        {
            RunCatalog.EnsureActive(run);
            await RunCatalog.EnsureIdleAsync(db, run, ct);
            var docs = await RunCatalog.SelectDocumentsAsync(db, run, req.Documents, req.DocumentIds, ct);
            var golden = await RunCatalog.GoldenForAsync(db, run, ct);
            // A token uses the owner's Copilot credential only with the "copilot" scope (planning/10 D11).
            var copilotAllowed = Scopes.Has(http.User, Scopes.Copilot);
            var token = copilotAllowed ? await cu.GetTokenAsync(ct) : null;
            var useCopilot = (req.UseCopilot ?? true) && token is not null;
            var mode = req.PipelineMode is "copilot" ? "copilot" : "hybrid";
            if (mode == "hybrid" && opts.ModelsProfile.Equals("Copilot", StringComparison.OrdinalIgnoreCase))
                return Results.BadRequest(new { error = "This environment runs without local models (started with -Models Copilot): choose the Copilot-only pipeline in Run settings" });
            if (mode == "copilot" && !copilotAllowed) return RunEndpoints.InsufficientScope(Scopes.Copilot);
            if (mode == "copilot" && token is null) return Results.BadRequest(new { error = "Copilot-only mode needs a Copilot sign-in" });
            string[] allowedModelKeys = ["classify", "extract", "investigate", "local_extract"];
            var models = (req.Models ?? []).Where(kv => allowedModelKeys.Contains(kv.Key) && !string.IsNullOrWhiteSpace(kv.Value))
                .ToDictionary(kv => kv.Key, kv => kv.Value!.Trim());
            var callback = opts.InternalBaseUrl ?? $"{http.Request.Scheme}://{http.Request.Host}";
            var source = http.Request.Headers["X-CAE-Client"].ToString() == "cli" ? "cli" : "ui";
            var execution = await runs.StartAsync(new RunService.RunSpec(run, docs, golden, req.PolicyProfile ?? opts.DefaultPolicyProfile,
                mode, useCopilot, models, cu.Login, source), token, callback, audit, ct);
            return Results.Json(new
            {
                execution.Id, execution.ShortId, execution.Number, runId = run.Id, execution.Status, execution.Message, execution.UseCopilot,
                documents = docs.Count,
            }, statusCode: StatusCodes.Status202Accepted);
        }
        catch (RunCatalog.RunRuleException e) { return Problem(e); }
        catch (RunService.ExecutionInProgressException e)
        {
            return Results.Conflict(new { error = "execution_in_progress", message = e.Message, executionId = e.ExecutionId });
        }
    }
}
