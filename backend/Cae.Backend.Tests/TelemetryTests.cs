using System.Text.Json;
using System.Text.Json.Nodes;
using Cae.Backend.Endpoints;
using Cae.Backend.Infrastructure;
using Cae.Data;
using Microsoft.AspNetCore.SignalR;
using Microsoft.Data.Sqlite;
using Microsoft.EntityFrameworkCore;
using Microsoft.Extensions.Logging.Abstractions;
using Microsoft.Extensions.Options;
using NSubstitute;

namespace Cae.Backend.Tests;

public class TelemetryTests
{
    private static readonly TelemetryOptions Rates = new() { UsdPerAiCredit = 0.01, UsdPerPremiumRequest = 0.04 };
    private static readonly DateTime T0 = new(2026, 11, 4, 12, 0, 0, DateTimeKind.Utc);

    private static JsonNode ToJson(object o) => JsonNode.Parse(JsonSerializer.Serialize(o, RunService.Json))!;

    [Fact]
    public void CountFields_follows_the_quality_buckets()
    {
        var payload = JsonNode.Parse("""
        {"fields": {
          "isin":         {"status": "EXTRACTED", "needs_review": false, "required": true},
          "net_amount":   {"status": "INFERRED",  "needs_review": false, "required": false},
          "payment_date": {"status": "EXTRACTED", "needs_review": true,  "required": true},
          "record_date":  {"status": "MISSING",   "needs_review": false, "required": true},
          "ratio":        {"status": "NOT_APPLICABLE"},
          "approval":     {"status": "MISSING",   "needs_review": false, "required": false}
        }}
        """)!.AsObject();
        var (total, confident, uncertain) = RunService.CountFields(payload);
        Assert.Equal(5, total);       // NOT_APPLICABLE excluded
        Assert.Equal(2, confident);   // EXTRACTED/INFERRED without review
        Assert.Equal(2, uncertain);   // needs_review + required MISSING; optional MISSING is neither
    }

    [Fact]
    public void Summary_maths_cost_quality_and_timing()
    {
        var run = Guid.NewGuid();
        var input = new TelemetryInput(
            Docs:
            [
                new(run, "r1", T0, T0, "a.pdf", "done", T0, T0.AddSeconds(10)),
                new(run, "r1", T0, T0, "b.pdf", "done", T0, T0.AddSeconds(30)),
                new(run, "r1", T0, T0, "c.pdf", "running", T0, null),
            ],
            Records:
            [
                new(run, "a.pdf", "a#1", "JCP", "AUTO_APPROVED", "none", 10, 10, 0),
                new(run, "b.pdf", "b#1", "DIVIDENDO", "HUMAN_REVIEW", "approved_by_human", 10, 7, 3),
            ],
            Reviews: [new(run, "b#1", "b.pdf", "resolved", "approved", T0.AddSeconds(30), T0.AddMinutes(10), 0)],
            Usage:
            [
                // b.pdf investigated: 2 Copilot calls = 3 AI credits = $0.03
                new(run, "b.pdf", "investigate", "copilot", "claude-sonnet-5.5", 1000, 200, 500, 0, 1, 1e9, 4000, T0),
                new(run, "b.pdf", "investigate", "copilot", "claude-sonnet-5.5", 800, 100, 0, 0, 1, 2e9, 3000, T0),
                // local model: free
                new(run, "a.pdf", "extract", "ollama", "llama3.1:8b", 3000, 300, 0, 0, 0, 0, 5000, T0),
                // legacy call without AI credits → premium-request rate; chat excluded from cost per document
                new(run, null, "chat", "copilot", "gpt-x", 10, 10, 0, 0, 2, 0, 100, T0),
            ],
            Steps: [new("parse", "success", 100), new("parse", "success", 300), new("investigate", "skipped", null)]);

        var s = ToJson(TelemetryCalculator.Summary(input, Rates));

        Assert.Equal(2, s["documents"]!["processed"]!.GetValue<int>());
        Assert.Equal(2, s["documents"]!["done"]!.GetValue<int>());   // b.pdf done once the human approved
        Assert.Equal(1, s["documents"]!["investigated"]!.GetValue<int>());

        Assert.Equal(20, s["quality"]!["fieldsTotal"]!.GetValue<int>());
        Assert.Equal(85.0, s["quality"]!["confidentPct"]!.GetValue<double>());
        Assert.Equal(3, s["quality"]!["humanConfirmed"]!.GetValue<int>());

        Assert.Equal(3.0, s["usage"]!["pipeline"]!["aiCredits"]!.GetValue<double>());
        Assert.Equal(0.03, s["usage"]!["pipeline"]!["estUsd"]!.GetValue<double>(), 6);
        Assert.Equal(0.08, s["usage"]!["chat"]!["estUsd"]!.GetValue<double>(), 6);   // 2 premium requests × $0.04
        Assert.Equal(0.015, s["costPerDocument"]!["allDocuments"]!.GetValue<double>(), 6);      // $0.03 / 2 processed
        Assert.Equal(0.03, s["costPerDocument"]!["investigatedOnly"]!.GetValue<double>(), 6);   // $0.03 / 1 investigated

        Assert.Equal(20000, s["timing"]!["processing"]!["avgMs"]!.GetValue<double>());           // (10 s + 30 s) / 2
        Assert.Equal(10000, s["timing"]!["processing"]!["p50Ms"]!.GetValue<double>());
        Assert.Equal(30000, s["timing"]!["processing"]!["p90Ms"]!.GetValue<double>());
        Assert.Equal(305000, s["timing"]!["timeToDone"]!["avgMs"]!.GetValue<double>());          // (10 s + 10 min) / 2
        var parse = s["timing"]!["byStage"]!.AsArray().First(x => x!["stage"]!.GetValue<string>() == "parse")!;
        Assert.Equal(200, parse["stat"]!["avgMs"]!.GetValue<double>());
    }

    [Fact]
    public void Documents_executed_by_an_mcp_client_are_marked_and_left_out_of_the_cost_averages()
    {
        var ui = Guid.NewGuid();
        var silent = Guid.NewGuid();
        var reporting = Guid.NewGuid();
        var input = new TelemetryInput(
            Docs:
            [
                new(ui, "u1", T0, T0, "a.pdf", "done", T0, T0.AddSeconds(10), "ui"),
                new(silent, "l1", T0, T0, "b.pdf", "done", T0, T0.AddSeconds(1), "mcp-local"),
                new(reporting, "l2", T0, T0, "c.pdf", "done", T0, T0.AddSeconds(1), "mcp-local"),
            ],
            Records: [], Reviews: [],
            Usage:
            [
                new(ui, "a.pdf", "investigate", "copilot", "claude-sonnet-5.5", 1000, 200, 0, 0, 1, 2e9, 4000, T0),   // $0.02
                // c.pdf: the client sent its token counts (no cost); b.pdf: it sent nothing
                new(reporting, "c.pdf", "local", "mcp-client", "client-model", 5000, 400, 0, 0, 0, 0, 0, T0),
            ],
            Steps: []);

        var rows = TelemetryCalculator.Documents(input, Rates).ToDictionary(r => r.DocumentName);
        Assert.Equal(TelemetryCalculator.UsageMeasured, rows["a.pdf"].Usage);
        Assert.Equal(TelemetryCalculator.UsageClientNotSent, rows["b.pdf"].Usage);
        Assert.Equal(TelemetryCalculator.UsageClientReported, rows["c.pdf"].Usage);
        Assert.Equal("mcp-local", rows["b.pdf"].Source);

        var s = ToJson(TelemetryCalculator.Summary(input, Rates));
        var client = s["clientSide"]!;
        Assert.Equal(2, client["executions"]!.GetValue<int>());
        Assert.Equal(2, client["documents"]!.GetValue<int>());
        Assert.Equal(1, client["tokensReported"]!.GetValue<int>());
        Assert.Equal(1, client["notSent"]!.GetValue<int>());
        Assert.Equal(5000, client["inputTokens"]!.GetValue<long>());
        // The average is over the one document whose AI calls Mantis made: $0.02, not $0.02 / 3.
        Assert.Equal(0.02, s["costPerDocument"]!["allDocuments"]!.GetValue<double>(), 6);
        Assert.Equal(1, s["costPerDocument"]!["measuredDocuments"]!.GetValue<int>());
        Assert.Equal(3, s["costPerDocument"]!["processedDocuments"]!.GetValue<int>());
    }

    [Fact]
    public void Document_in_open_review_is_processed_but_not_done()
    {
        var run = Guid.NewGuid();
        var input = new TelemetryInput(
            [new(run, "r1", T0, T0, "x.pdf", "done", T0, T0.AddSeconds(5))],
            [new(run, "x.pdf", "x#1", "JCP", "HUMAN_REVIEW", "pending", 8, 6, 2)],
            [new(run, "x#1", "x.pdf", "open", null, T0.AddSeconds(5), null, 0)], [], []);
        var row = Assert.Single(TelemetryCalculator.Documents(input, Rates));
        Assert.False(row.Done);
        Assert.Null(row.TimeToDoneMs);
        Assert.Equal(5000, row.ProcessingMs);
    }

    [Fact]
    public async Task Worker_events_become_usage_rows_timings_and_summary()
    {
        await using var conn = new SqliteConnection("DataSource=:memory:");
        await conn.OpenAsync();
        await using var db = new CaeDbContext(new DbContextOptionsBuilder<CaeDbContext>().UseSqlite(conn).Options);
        await db.Database.EnsureCreatedAsync();

        var golden = new GoldenSet { Name = "g" };
        var doc = new Document { FileName = "07.pdf" };
        var run = new Execution { ShortId = "abc", GoldenSetId = golden.Id, StartedAt = T0, CreatedAt = T0 };
        run.Documents.Add(new ExecutionDocument { ExecutionId = run.Id, DocumentId = doc.Id, FileName = "07.pdf" });
        db.AddRange(golden, doc, run);
        await db.SaveChangesAsync();

        var service = new RunService(db, Substitute.For<IBlobStore>(), Substitute.For<IHubContext<RunHub>>(),
            new WorkerClient(new HttpClient(), Options.Create(new CaeOptions())), NullLogger<RunService>.Instance);
        var usage = new JsonObject
        {
            ["type"] = "usage", ["event_id"] = "abc-7", ["document"] = "07.pdf", ["purpose"] = "investigate",
            ["provider"] = "copilot", ["model"] = "claude-sonnet-5.5", ["input_tokens"] = 1500, ["output_tokens"] = 250,
            ["cache_read_tokens"] = 0, ["cache_write_tokens"] = 0, ["premium_requests"] = 1.0, ["nano_aiu"] = 4.5e9,
            ["duration_ms"] = 3500, ["at"] = T0.AddSeconds(20).ToString("O"),
        };
        await service.ApplyEventsAsync(run, new JsonArray(
            new JsonObject { ["type"] = "step", ["document"] = "07.pdf", ["stage"] = "parse", ["status"] = "running", ["at"] = T0.AddSeconds(1).ToString("O") },
            usage.DeepClone(),
            usage.DeepClone(), // retried batch: same event id must not be counted twice
            new JsonObject { ["type"] = "document", ["document"] = "07.pdf", ["decision"] = "APPROVED_WITH_NOTES", ["at"] = T0.AddSeconds(41).ToString("O") }
        ), CancellationToken.None);

        var record = new Cae.Data.Record { ExecutionId = run.Id, RecordId = "07#1" };
        RunService.FillSummary(record, JsonNode.Parse("""
            {"document": {"file_name": "07.pdf"}, "classification": {"event_type": "JCP"},
             "routing": {"decision": "APPROVED_WITH_NOTES", "document_confidence": 0.95},
             "fields": {"isin": {"status": "EXTRACTED", "needs_review": false, "required": true},
                        "payment_date": {"status": "EXTRACTED", "needs_review": false, "required": true}}}
            """)!.AsObject());
        db.Records.Add(record);
        await db.SaveChangesAsync();

        Assert.Equal(1, await db.AiUsages.CountAsync());
        var rd = await db.ExecutionDocuments.SingleAsync();
        Assert.Equal(T0.AddSeconds(1), rd.StartedAt);
        Assert.Equal(T0.AddSeconds(41), rd.FinishedAt);

        var input = await TelemetryEndpoints.LoadAsync(db, null, null, null, CancellationToken.None);
        var s = ToJson(TelemetryCalculator.Summary(input, Rates));
        Assert.Equal(4.5, s["usage"]!["total"]!["aiCredits"]!.GetValue<double>());
        Assert.Equal(0.045, s["costPerDocument"]!["allDocuments"]!.GetValue<double>(), 6);
        Assert.Equal(40000, s["timing"]!["processing"]!["avgMs"]!.GetValue<double>());
        Assert.Equal(41000, s["timing"]!["timeToDone"]!["avgMs"]!.GetValue<double>());
        Assert.Equal(100.0, s["quality"]!["confidentPct"]!.GetValue<double>());
    }
}
