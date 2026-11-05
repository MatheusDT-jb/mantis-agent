using System.Text.Json.Nodes;
using Cae.Backend.Infrastructure;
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

    private static string Dir => Path.Combine(AppContext.BaseDirectory, "Demo");

    public static bool Available() =>
        File.Exists(Path.Combine(Dir, "events.json")) && Directory.Exists(Path.Combine(Dir, "records"))
        && Directory.Exists(Path.Combine(Dir, "documents")) && File.Exists(Path.Combine(Dir, "golden_records.csv"));

    public static void MapDemo(this IEndpointRouteBuilder app)
    {
        var g = app.MapGroup("/api/demo").WithTags("Demo");

        g.MapGet("/", () => Results.Ok(new { available = Available() }));

        g.MapPost("/run", async (CaeDbContext db, IBlobStore blobs, RunService runs, CurrentUser cu, Audit audit, CancellationToken ct) =>
        {
            if (!Available()) return Results.NotFound(new { error = "Demo fixtures are not installed (Demo/ folder)" });
            var user = cu.Login ?? "demo";

            // golden records: a dedicated, inactive set, so the user's active set is not replaced
            var parsed = GoldenCsv.Parse(await File.ReadAllBytesAsync(Path.Combine(Dir, "golden_records.csv"), ct));
            if (parsed.Errors.Count > 0) return Results.Problem($"Demo golden records invalid: {string.Join("; ", parsed.Errors)}");
            var golden = await db.GoldenSets.FirstOrDefaultAsync(s => s.Name == GoldenSetName && s.Sha256 == parsed.Sha256, ct);
            if (golden is null)
            {
                golden = new GoldenSet
                {
                    Name = GoldenSetName, Version = await db.GoldenSets.CountAsync(s => s.Name == GoldenSetName, ct) + 1,
                    Sha256 = parsed.Sha256, CsvContent = parsed.Csv, IsActive = false, UploadedBy = "demo", Records = parsed.Records,
                };
                db.GoldenSets.Add(golden);
            }

            // documents: reuse by content hash (shown in the Documents panel during the tour)
            var docs = new List<Document>();
            foreach (var path in Directory.GetFiles(Path.Combine(Dir, "documents"), "*.pdf").Order())
            {
                var bytes = await File.ReadAllBytesAsync(path, ct);
                var sha = Hashing.Sha256Hex(bytes);
                var doc = await db.Documents.FirstOrDefaultAsync(d => d.Sha256 == sha && !d.Deleted, ct);
                if (doc is null)
                {
                    doc = new Document
                    {
                        FileName = Path.GetFileName(path), Sha256 = sha, SizeBytes = bytes.Length, UploadedBy = "demo",
                        ContentType = "application/pdf",
                    };
                    doc.BlobKey = $"documents/{doc.Id:N}/{sha}.pdf";
                    await blobs.PutAsync(doc.BlobKey, new MemoryStream(bytes), doc.ContentType, ct);
                    db.Documents.Add(doc);
                }
                docs.Add(doc);
            }

            var run = new Run
            {
                ShortId = $"demo-{Guid.NewGuid():N}"[..10], GoldenSetId = golden.Id, StartedBy = user, UseCopilot = true,
                PolicyProfile = "case", PipelineMode = "hybrid",
            };
            foreach (var d in docs)
            {
                run.Documents.Add(new RunDocument { DocumentId = d.Id, FileName = d.FileName });
                for (var i = 0; i < RunService.Stages.Length; i++)
                    run.Steps.Add(new RunStep { DocumentName = d.FileName, Stage = RunService.Stages[i], Order = i });
            }
            db.Runs.Add(run);
            audit.Add(user, "demo.run", "Run", run.Id.ToString(), new { documents = docs.Count });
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
            return Results.Ok(new { run.Id, run.ShortId, goldenSetId = golden.Id, documentIds = docs.Select(d => d.Id) });
        });
    }
}
