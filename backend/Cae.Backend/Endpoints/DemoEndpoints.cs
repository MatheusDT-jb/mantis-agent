using System.Text.Json.Nodes;
using Cae.Backend.Infrastructure;
using Cae.Backend.Infrastructure.Security;
using Cae.Data;
using Microsoft.EntityFrameworkCore;

namespace Cae.Backend.Endpoints;

/// <summary>
/// Welcome tour: creates a demo run from a recorded run of 3 fictional notices (Demo/ folder, produced by
/// ai-worker/tests/demo/record_demo_run.py). The recording is replayed through the same code paths as a live run
/// (step events, records, review tasks, artifacts), so the whole UI, including human review, works on it.
/// No AI worker or Copilot call is made, and its recorded model usage is not counted in telemetry.
/// </summary>
public static class DemoEndpoints
{
    public const string GoldenSetName = "Demo golden records (welcome tour)";
    public const string TourRunName = "Welcome tour";

    private static string Dir => Path.Combine(AppContext.BaseDirectory, "Demo");

    public static bool Available() =>
        File.Exists(Path.Combine(Dir, "events.json")) && Directory.Exists(Path.Combine(Dir, "records"))
        && Directory.Exists(Path.Combine(Dir, "documents")) && File.Exists(Path.Combine(Dir, "golden_records.csv"));

    public static void MapDemo(this IEndpointRouteBuilder app)
    {
        var g = app.MapGroup("/api/demo").WithTags("Demo");

        g.MapGet("/", () => Results.Ok(new { available = Available() }));

        g.MapPost("/run", async (CaeDbContext db, DocumentService docStore, RunService runs, CurrentUser cu, Audit audit, CancellationToken ct) =>
        {
            if (!Available()) return Results.NotFound(new { error = "Demo fixtures are not installed (Demo/ folder)" });
            var user = cu.Login ?? "demo";

            // golden records: a dedicated set that isn't the default, so the user's default for new runs is not replaced
            var parsed = GoldenCsv.Parse(await File.ReadAllBytesAsync(Path.Combine(Dir, "golden_records.csv"), ct));
            if (parsed.Errors.Count > 0) return Results.Problem($"Demo golden records invalid: {string.Join("; ", parsed.Errors)}");
            var golden = await GoldenService.AddAsync(db, audit, parsed, GoldenSetName, "demo", activate: false, ct);

            // the tour has its own run in the account (planning/13 §4.7); taking it again adds an execution
            var container = await db.Runs.Where(r => r.Name == TourRunName && r.ArchivedAt == null).OrderByDescending(r => r.CreatedAt)
                .FirstOrDefaultAsync(ct);
            if (container is null)
            {
                container = new Run { Name = TourRunName, ShortId = RunsMigration.NewShortId() };
                db.Runs.Add(container);
            }
            container.GoldenSetId = golden.Id;
            container.UpdatedAt = DateTime.UtcNow;
            await db.SaveChangesAsync(ct);

            // documents: reused by content hash within the run (shown in the Documents panel during the tour)
            var docs = new List<Document>();
            foreach (var path in Directory.GetFiles(Path.Combine(Dir, "documents"), "*.pdf").Order())
            {
                await using var fs = File.OpenRead(path);
                docs.Add((await docStore.StoreAsync(fs, Path.GetFileName(path), "application/pdf", "demo", container, ct)).Document);
            }

            var number = (await db.Executions.Where(e => e.RunId == container.Id).MaxAsync(e => (int?)e.Number, ct) ?? 0) + 1;
            var run = new Execution
            {
                ShortId = $"demo-{Guid.NewGuid():N}"[..10], GoldenSetId = golden.Id, StartedBy = user, UseCopilot = true,
                PolicyProfile = "case", PipelineMode = "hybrid", RunId = container.Id, Number = number, OwnerId = container.OwnerId,
            };
            foreach (var d in docs)
            {
                run.Documents.Add(new ExecutionDocument { DocumentId = d.Id, FileName = d.FileName });
                for (var i = 0; i < RunService.Stages.Length; i++)
                    run.Steps.Add(new ExecutionStep { DocumentName = d.FileName, Stage = RunService.Stages[i], Order = i });
            }
            db.Executions.Add(run);
            container.LastExecutionId = run.Id;
            audit.Add(user, "demo.run", "Execution", run.Id.ToString(), new { run = container.Id, number, documents = docs.Count });
            await db.SaveChangesAsync(ct);

            // replay the recorded events, shifted so the recorded run starts now (keeps the durations)
            var events = JsonNode.Parse(await File.ReadAllTextAsync(Path.Combine(Dir, "events.json"), ct))!.AsArray();
            var first = events.OfType<JsonObject>().Select(e => DateTime.TryParse(e["at"]?.GetValue<string>(), out var t) ? t.ToUniversalTime() : (DateTime?)null)
                .FirstOrDefault(t => t is not null) ?? DateTime.UtcNow;
            var shift = DateTime.UtcNow - first;
            var replay = new JsonArray();
            foreach (var e in events.OfType<JsonObject>())
            {
                if (e["type"]?.GetValue<string>() == "usage") continue; // recorded cost: not counted in telemetry
                var copy = e.DeepClone().AsObject();
                copy["run_id"] = run.Id.ToString();
                if (DateTime.TryParse(copy["at"]?.GetValue<string>(), out var at))
                    copy["at"] = (at.ToUniversalTime() + shift).ToString("O");
                replay.Add(copy);
            }
            await runs.ApplyEventsAsync(run, replay, ct);

            // records (+ review tasks for HUMAN_REVIEW) and artifacts, as the worker would post them
            foreach (var path in Directory.GetFiles(Path.Combine(Dir, "records"), "*.json").Order())
            {
                var payload = JsonNode.Parse(await File.ReadAllTextAsync(path, ct))!.AsObject();
                if (payload["run"] is JsonObject info)
                {
                    info["run_id"] = run.Id.ToString();
                    info["processed_at"] = DateTime.UtcNow.ToString("O");
                }
                await runs.UpsertRecordAsync(run, payload, ct);
                await runs.SaveArtifactAsync(run.Id, Path.GetFileName(path), System.Text.Encoding.UTF8.GetBytes(payload.ToJsonString()), ct);
            }
            var outputs = Path.Combine(Dir, "outputs");
            if (Directory.Exists(outputs))
                foreach (var path in Directory.GetFiles(outputs).Order())
                    await runs.SaveArtifactAsync(run.Id, Path.GetFileName(path), await File.ReadAllBytesAsync(path, ct), ct);

            await runs.ApplyEventsAsync(run, [new JsonObject { ["type"] = "run", ["run_id"] = run.Id.ToString(), ["status"] = "artifacts_ready" }], ct);
            await runs.SupersedeOlderReviewsAsync(container.Id, run.Id, docs.Select(d => d.FileName).ToList(), ct);
            return Results.Ok(new { run.Id, run.ShortId, run.Number, runId = container.Id, goldenSetId = golden.Id, documentIds = docs.Select(d => d.Id) });
        }).RequireScope(Scopes.RunsWrite);
    }
}
