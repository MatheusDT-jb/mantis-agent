using System.Net;
using System.Net.Http.Headers;
using System.Net.Http.Json;
using System.Text;
using System.Text.Json.Nodes;
using Cae.Backend.Infrastructure;
using Cae.Backend.Infrastructure.Mcp;
using Cae.Data;
using Microsoft.EntityFrameworkCore;
using Microsoft.Extensions.DependencyInjection;

namespace Cae.Backend.Tests;

/// <summary>Stands in for the Python worker: records the calls and answers like it does.</summary>
public sealed class FakeWorker : HttpMessageHandler
{
    public List<(string Path, JsonNode? Body)> Calls { get; } = [];
    public string ResumeDecision { get; set; } = "APPROVED_WITH_NOTES";

    protected override async Task<HttpResponseMessage> SendAsync(HttpRequestMessage request, CancellationToken ct)
    {
        var path = request.RequestUri!.AbsolutePath;
        var body = request.Content is null ? null : JsonNode.Parse(await request.Content.ReadAsStringAsync(ct) is { Length: > 0 } s ? s : "null");
        lock (Calls) Calls.Add((path, body));
        JsonNode? reply = path switch
        {
            "/health" => new JsonObject { ["status"] = "ok" },
            "/v1/runs" => new JsonObject { ["status"] = "queued" },
            _ when path.EndsWith("/cancel") => new JsonObject { ["status"] = "cancelling" },
            _ when path.EndsWith("/resume") => Resume(body!),
            _ when path.EndsWith("/finalize") => Finalize(body!),
            _ when path.StartsWith("/v1/tools/") => new JsonObject
            {
                ["result"] = new JsonArray(new JsonObject { ["page"] = 1, ["line"] = 4, ["text"] = "Valor bruto R$ 0,10" }),
            },
            "/v1/kit" => new JsonObject { ["version"] = "local-kit.v1", ["steps"] = new JsonArray("classify", "extract") },
            "/v1/records/verify" => Verify(body!),
            "/v1/preview" => new JsonObject
            {
                ["parts"] = new JsonArray(new JsonObject
                {
                    ["file_name"] = body?["file_name"]?.DeepClone(), ["pages"] = 1, ["text"] = "AVISO page one",
                    ["page_texts"] = new JsonArray(new JsonObject { ["page"] = 1, ["text"] = "AVISO page one" }),
                }),
            },
            _ => null,
        };
        return reply is null
            ? new HttpResponseMessage(HttpStatusCode.NotFound)
            : new HttpResponseMessage(HttpStatusCode.OK) { Content = new StringContent(reply.ToJsonString(), Encoding.UTF8, "application/json") };
    }

    private JsonObject Resume(JsonNode body)
    {
        var recordId = body["record_id"]!.GetValue<string>();
        var skipped = body["answer"] is null;
        var events = new JsonArray(new JsonObject
        {
            ["type"] = "step", ["document"] = "aviso.md", ["stage"] = "investigate", ["status"] = skipped ? "warning" : "success",
            ["message"] = "resumed", ["at"] = DateTime.UtcNow.ToString("O"),
        });
        if (body["usage"] is JsonObject u)  // the pipeline emits one usage event per answered step
            events.Add(new JsonObject
            {
                ["type"] = "usage", ["provider"] = "mcp-client", ["model"] = u["model"]?.DeepClone(), ["purpose"] = "investigate",
                ["input_tokens"] = u["input_tokens"]?.DeepClone(), ["output_tokens"] = u["output_tokens"]?.DeepClone(),
                ["document"] = "aviso.md", ["event_id"] = Guid.NewGuid().ToString(),
            });
        return new JsonObject
        {
            ["status"] = "done",
            ["events"] = events,
            ["record"] = Record(recordId, skipped ? "HUMAN_REVIEW" : ResumeDecision),
        };
    }

    /// <summary>The worker's local-execution verification: every document with a result becomes a HUMAN_REVIEW record.</summary>
    private static JsonObject Verify(JsonNode body)
    {
        var execution = body["run_id"]!.GetValue<string>();
        var records = new JsonArray();
        var events = new JsonArray(new JsonObject { ["type"] = "run", ["status"] = "running", ["event_id"] = $"{execution}-v0" });
        var verification = new JsonArray();
        var files = new JsonArray();
        foreach (var d in body["documents"]!.AsArray())
        {
            var name = d!["file_name"]!.GetValue<string>();
            if (body["results"]![name] is null) continue;
            var stem = Path.GetFileNameWithoutExtension(name);
            var rec = Record(stem + "#1", "HUMAN_REVIEW");
            rec["document"]!["file_name"] = name;
            records.Add(rec);
            events.Add(new JsonObject { ["type"] = "document", ["document"] = name, ["decision"] = "HUMAN_REVIEW", ["event_id"] = $"{execution}-{stem}" });
            events.Add(new JsonObject
            {
                ["type"] = "usage", ["provider"] = "mcp-client", ["purpose"] = "local", ["document"] = name, ["input_tokens"] = 10,
                ["event_id"] = $"{execution}-{stem}-u",
            });
            verification.Add(new JsonObject { ["document"] = name, ["decision"] = "HUMAN_REVIEW", ["changes"] = new JsonArray("dropped: gross") });
            files.Add(new JsonObject { ["name"] = stem + ".json", ["content"] = rec.ToJsonString() });
        }
        events.Add(new JsonObject { ["type"] = "run", ["status"] = "completed", ["event_id"] = $"{execution}-v9" });
        files.Add(new JsonObject { ["name"] = "run_manifest.json", ["content"] = "{}" });
        return new JsonObject { ["records"] = records, ["events"] = events, ["files"] = files, ["verification"] = verification };
    }

    public static JsonObject Record(string recordId, string decision) => new()
    {
        ["record_id"] = recordId,
        ["document"] = new JsonObject { ["file_name"] = "aviso.md" },
        ["classification"] = new JsonObject { ["event_type"] = "JCP" },
        ["fields"] = new JsonObject(),
        ["routing"] = new JsonObject
        {
            ["decision"] = decision, ["priority"] = decision == "HUMAN_REVIEW" ? "HIGH" : null, ["document_confidence"] = 0.93,
            ["reasons"] = new JsonArray(),
        },
    };

    private static JsonObject Finalize(JsonNode body)
    {
        var files = new JsonArray();
        foreach (var r in body["records"]!.AsArray())
            files.Add(new JsonObject { ["name"] = r!["record_id"]!.GetValue<string>().Replace("#1", "") + ".json", ["content"] = r.ToJsonString() });
        files.Add(new JsonObject { ["name"] = "exceptions_report.md", ["content"] = "# Exceptions" });
        files.Add(new JsonObject { ["name"] = "exceptions_report.csv", ["content"] = "record_id\n" });
        files.Add(new JsonObject { ["name"] = "run_manifest.json", ["content"] = "{\"inputs\":" + body["inputs"]!.ToJsonString() + "}" });
        return new JsonObject { ["files"] = files, ["summary"] = new JsonObject { ["HUMAN_REVIEW"] = 0 } };
    }
}

[Collection("api")]
public class McpTests
{
    private const string Scopes = "documents:read documents:write golden:read golden:write runs:read runs:write reviews:write telemetry:read";
    private const string Instructions = "SECRET-PACKET-INSTRUCTIONS answer with the verdict";

    private static readonly JsonObject Schema = new()
    {
        ["type"] = "object", ["additionalProperties"] = false, ["required"] = new JsonArray("fields", "summary"),
        ["properties"] = new JsonObject
        {
            ["summary"] = new JsonObject { ["type"] = "string" },
            ["fields"] = new JsonObject
            {
                ["type"] = "array",
                ["items"] = new JsonObject
                {
                    ["type"] = "object", ["required"] = new JsonArray("field", "verdict"),
                    ["properties"] = new JsonObject
                    {
                        ["field"] = new JsonObject { ["type"] = "string" },
                        ["verdict"] = new JsonObject { ["type"] = "string", ["enum"] = new JsonArray("CONFIRMED", "CORRECTED", "UNRESOLVED") },
                        ["value"] = new JsonObject { ["type"] = new JsonArray("string", "null") },
                    },
                },
            },
        },
    };

    internal static string GoldenCsv() => File.ReadAllText(Path.Combine(RepoRoot(), "golden_records", "golden records.csv"));

    /// <summary>The repository root: from the build output, or from this source file when the build output is elsewhere (--artifacts-path).</summary>
    private static string RepoRoot([System.Runtime.CompilerServices.CallerFilePath] string source = "")
    {
        DirectoryInfo? Find(string start)
        {
            var dir = new DirectoryInfo(start);
            while (dir is not null && !Directory.Exists(Path.Combine(dir.FullName, "golden_records"))) dir = dir.Parent;
            return dir;
        }
        return (Find(AppContext.BaseDirectory) ?? Find(Path.GetDirectoryName(source)!))!.FullName;
    }

    private static ApiHost Host(FakeWorker worker) => new(services: s =>
        s.AddHttpClient<WorkerClient>().ConfigurePrimaryHttpMessageHandler(() => worker));

    /// <summary>One JSON-RPC call over Streamable HTTP (stateless: no session); the reply may come as JSON or SSE.</summary>
    internal static async Task<(HttpStatusCode Status, JsonNode? Reply)> Rpc(HttpClient c, string method, JsonObject? @params = null)
    {
        using var req = new HttpRequestMessage(HttpMethod.Post, "/mcp")
        {
            Content = new StringContent(new JsonObject { ["jsonrpc"] = "2.0", ["id"] = 1, ["method"] = method, ["params"] = @params ?? [] }.ToJsonString(),
                Encoding.UTF8, "application/json"),
        };
        req.Headers.Accept.Add(new MediaTypeWithQualityHeaderValue("application/json"));
        req.Headers.Accept.Add(new MediaTypeWithQualityHeaderValue("text/event-stream"));
        using var resp = await c.SendAsync(req);
        var text = await resp.Content.ReadAsStringAsync();
        if (!resp.IsSuccessStatusCode) return (resp.StatusCode, text.Length > 0 && text.TrimStart().StartsWith('{') ? JsonNode.Parse(text) : null);
        if (resp.Content.Headers.ContentType?.MediaType == "text/event-stream")
        {
            var data = text.Split('\n').Where(l => l.StartsWith("data:")).Select(l => JsonNode.Parse(l[5..].Trim()))
                .LastOrDefault(n => n?["id"] is not null);
            return (resp.StatusCode, data);
        }
        return (resp.StatusCode, JsonNode.Parse(text));
    }

    internal static async Task<JsonObject> Call(HttpClient c, string tool, JsonObject args, bool expectError = false)
    {
        var (status, reply) = await Rpc(c, "tools/call", new JsonObject { ["name"] = tool, ["arguments"] = args });
        Assert.Equal(HttpStatusCode.OK, status);
        var result = reply!["result"]!.AsObject();
        Assert.True((result["isError"]?.GetValue<bool>() ?? false) == expectError, $"{tool}: {result.ToJsonString()}");
        return result["structuredContent"]!.AsObject();
    }

    internal static async Task Post(ApiHost host, string path, JsonObject body)
    {
        using var c = host.Client();
        c.DefaultRequestHeaders.Add("X-Internal-Key", "test-internal-key");
        var r = await c.PostAsJsonAsync(path, body);
        Assert.Equal(HttpStatusCode.OK, r.StatusCode);
    }

    private static JsonObject Delegations(string document = "aviso.md") => new()
    {
        ["inputs"] = new JsonArray(new JsonObject { ["file"] = document, ["sha256"] = "abc" }),
        ["meta"] = new JsonObject { ["pipeline_version"] = "test" },
        ["golden_summary"] = new JsonObject(),
        ["tasks"] = new JsonArray(new JsonObject
        {
            ["record_id"] = "aviso#1", ["document"] = document, ["kind"] = "investigate", ["stage"] = "investigate",
            ["packet"] = new JsonObject { ["kind"] = "investigate", ["instructions"] = Instructions, ["result_schema"] = Schema.DeepClone() },
            ["snapshot"] = new JsonObject { ["version"] = 1, ["record_id"] = "aviso#1" },
        }),
    };

    /// <summary>execute-workflow: creates a run and its execution #1; returns the execution id (the worker's run_id).</summary>
    private static async Task<string> StartRun(HttpClient c, string classification = "auto")
    {
        var res = await Call(c, "execute-workflow", new JsonObject
        {
            ["documents"] = new JsonArray(new JsonObject { ["name"] = "aviso.md", ["text"] = "# AVISO AOS ACIONISTAS\nJuros sobre o capital próprio" }),
            ["golden_records"] = new JsonObject { ["csv"] = GoldenCsv() },
            ["options"] = new JsonObject { ["wait_seconds"] = 0, ["classification"] = classification },
            ["client"] = new JsonObject { ["model"] = "test-model", ["label"] = "unit" },
        });
        Assert.Equal("running", res["status"]!.GetValue<string>());
        Assert.Equal(1, res["execution_number"]!.GetValue<int>());
        Assert.NotEqual(res["run_id"]!.GetValue<string>(), res["execution_id"]!.GetValue<string>());
        return res["execution_id"]!.GetValue<string>();
    }

    [Fact]
    public async Task Mcp_needs_an_access_token_and_lists_the_tools()
    {
        var worker = new FakeWorker();
        using var host = Host(worker);
        using var anon = host.Client();
        var (status, _) = await Rpc(anon, "tools/list");
        Assert.Equal(HttpStatusCode.Unauthorized, status);

        var (token, _) = await host.CreateTokenAsync(Scopes);
        using var c = host.Client(token);
        var (ok, reply) = await Rpc(c, "tools/list");
        Assert.Equal(HttpStatusCode.OK, ok);
        var names = reply!["result"]!["tools"]!.AsArray().Select(t => t!["name"]!.GetValue<string>()).ToHashSet();
        foreach (var n in new[] { "execute-workflow", "get-run-status", "get-pending-tasks", "submit-task-result", "skip-task", "get-run-outputs",
                     "get-record", "cancel-run", "list-runs", "list-golden-sets", "get-telemetry", "resolve-review", "search-document",
                     "get-page-text", "get-page-image", "lookup-golden-record", "check-dates", "check-amounts", "trading-calendar", "validate-identifier",
                     "create-run", "get-run", "rename-run", "archive-run", "restore-run", "add-documents", "remove-document", "list-documents",
                     "get-document", "upload-golden-records", "get-golden-records", "set-run-golden-set", "execute-run",
                     "get-local-execution-kit", "submit-local-results" })
            Assert.Contains(n, names);

        // A browser page on another origin can't drive the endpoint (DNS rebinding guard).
        using var req = new HttpRequestMessage(HttpMethod.Post, "/mcp") { Content = new StringContent("{}", Encoding.UTF8, "application/json") };
        req.Headers.Add("Origin", "http://evil.example");
        Assert.Equal(HttpStatusCode.Forbidden, (await c.SendAsync(req)).StatusCode);

        // A read-only token can't start runs.
        var (ro, _) = await host.CreateTokenAsync("documents:read golden:read runs:read telemetry:read");
        using var roc = host.Client(ro);
        var denied = await Call(roc, "execute-workflow", new JsonObject
        {
            ["documents"] = new JsonArray(new JsonObject { ["name"] = "a.md", ["text"] = "x" }),
        }, expectError: true);
        Assert.Equal("insufficient_scope", denied["error"]!.GetValue<string>());
        Assert.DoesNotContain(worker.Calls, x => x.Path == "/v1/runs");
    }

    [Fact]
    public async Task Delegated_investigation_round_trip_stores_everything_like_a_normal_run()
    {
        var worker = new FakeWorker();
        using var host = Host(worker);
        var (token, _) = await host.CreateTokenAsync(Scopes);
        using var c = host.Client(token);

        var runId = await StartRun(c);
        var start = worker.Calls.Single(x => x.Path == "/v1/runs").Body!;
        Assert.Equal("client", start["investigator"]!.GetValue<string>());
        Assert.Equal("hybrid", start["pipeline_mode"]!.GetValue<string>());
        Assert.Equal("test-model", start["client_model"]!.GetValue<string>());

        using (var scope = host.Factory.Services.CreateScope())
        {
            var db = scope.ServiceProvider.GetRequiredService<CaeDbContext>();
            var run = await db.Executions.Include(r => r.GoldenSet).SingleAsync(r => r.Id == Guid.Parse(runId));
            Assert.Equal("mcp", run.Source);
            Assert.False(run.GoldenSet!.IsActive); // MCP golden CSVs are stored as a new version, not activated
            Assert.Single(await db.Documents.Where(d => d.FileName == "aviso.md").ToListAsync());
        }

        // The worker pauses the document on the investigation.
        await Post(host, $"/internal/executions/{runId}/events", new JsonObject
        {
            ["events"] = new JsonArray(new JsonObject
            {
                ["type"] = "step", ["document"] = "aviso.md", ["stage"] = "investigate", ["status"] = "awaiting_client",
                ["message"] = "investigate delegated to the MCP client", ["at"] = DateTime.UtcNow.ToString("O"),
            }),
        });
        await Post(host, $"/internal/executions/{runId}/delegations", Delegations());

        var status = await Call(c, "get-run-status", new JsonObject { ["run_id"] = runId });
        Assert.Equal("awaiting_client", status["status"]!.GetValue<string>());
        var doc = status["documents"]!.AsArray().Single()!;
        Assert.Equal("awaiting_client", doc["status"]!.GetValue<string>());
        var taskId = doc["task_id"]!.GetValue<string>();
        Assert.Contains("/?run=" + status["run_id"]!.GetValue<string>(), status["ui_url"]!.GetValue<string>());
        Assert.Equal(runId, status["execution_id"]!.GetValue<string>());

        var tasks = await Call(c, "get-pending-tasks", new JsonObject { ["run_id"] = runId });
        var packet = tasks["pending_tasks"]!.AsArray().Single()!;
        Assert.Equal(taskId, packet["task_id"]!.GetValue<string>());
        Assert.Equal(Instructions, packet["instructions"]!.GetValue<string>());
        Assert.NotNull(packet["result_schema"]);

        // Investigation tools run over the paused state and are kept with the task.
        var search = await Call(c, "search-document", new JsonObject { ["run_id"] = runId, ["document"] = "aviso.md", ["query"] = "valor bruto" });
        Assert.Equal(4, search["result"]![0]!["line"]!.GetValue<int>());
        Assert.Equal("valor bruto", worker.Calls.Single(x => x.Path == "/v1/tools/search-document").Body!["args"]!["query"]!.GetValue<string>());

        // A result that doesn't match the schema is returned without consuming the task.
        var bad = await Call(c, "submit-task-result", new JsonObject
        {
            ["run_id"] = runId, ["task_id"] = taskId,
            ["result"] = new JsonObject { ["fields"] = new JsonArray(new JsonObject { ["field"] = "gross", ["verdict"] = "MAYBE" }) },
        }, expectError: true);
        Assert.Equal("schema_mismatch", bad["error"]!.GetValue<string>());
        Assert.Contains(bad["details"]!["errors"]!.AsArray(), e => e!.GetValue<string>().Contains("summary"));
        Assert.DoesNotContain(worker.Calls, x => x.Path.EndsWith("/resume"));

        var ok = await Call(c, "submit-task-result", new JsonObject
        {
            ["run_id"] = runId, ["task_id"] = taskId,
            ["result"] = new JsonObject
            {
                ["fields"] = new JsonArray(new JsonObject { ["field"] = "gross", ["verdict"] = "CONFIRMED", ["value"] = null }),
                ["summary"] = "ok",
            },
            ["usage"] = new JsonObject { ["input_tokens"] = 1200, ["output_tokens"] = 80 },
        });
        Assert.Equal("completed", ok["status"]!.GetValue<string>());
        Assert.Equal("applied", ok["task_outcome"]!["task_status"]!.GetValue<string>());
        Assert.Equal("APPROVED_WITH_NOTES", ok["task_outcome"]!["decision"]!.GetValue<string>());

        var resume = worker.Calls.Single(x => x.Path.EndsWith("/resume")).Body!;
        Assert.Equal("investigate", resume["stage"]!.GetValue<string>());
        Assert.Equal("ok", resume["answer"]!["summary"]!.GetValue<string>());
        Assert.Equal("search-document", resume["tool_calls"]![0]!["tool"]!.GetValue<string>());
        Assert.Equal("test-model", resume["usage"]!["model"]!.GetValue<string>());
        Assert.Equal(1, resume["snapshot"]!["version"]!.GetValue<int>());
        Assert.Equal("aviso.md", worker.Calls.Single(x => x.Path.EndsWith("/finalize")).Body!["inputs"]![0]!["file"]!.GetValue<string>());

        var outputs = await Call(c, "get-run-outputs", new JsonObject { ["run_id"] = runId });
        var paths = outputs["files"]!.AsArray().Select(f => f!["path"]!.GetValue<string>()).ToList();
        Assert.Contains("output/aviso.json", paths);
        Assert.Contains("output/run_manifest.json", paths);
        Assert.All(outputs["files"]!.AsArray(), f => Assert.Equal(64, f!["sha256"]!.GetValue<string>().Length));

        var again = await Call(c, "submit-task-result", new JsonObject
        {
            ["run_id"] = runId, ["task_id"] = taskId, ["result"] = new JsonObject { ["fields"] = new JsonArray(), ["summary"] = "x" },
        }, expectError: true);
        Assert.Equal("already_resolved", again["error"]!.GetValue<string>());

        using (var scope = host.Factory.Services.CreateScope())
        {
            var db = scope.ServiceProvider.GetRequiredService<CaeDbContext>();
            var run = await db.Executions.Include(r => r.Steps).SingleAsync(r => r.Id == Guid.Parse(runId));
            Assert.Equal(RunStatus.Completed, run.Status);
            Assert.Equal("success", run.Steps.Single(s => s.Stage == "investigate").Status);
            var task = await db.DelegatedTasks.SingleAsync();
            Assert.Contains("\"summary\":\"ok\"", task.AnswerJson);
            Assert.Contains("search-document", task.ToolCallsJson);
            var usage = await db.AiUsages.SingleAsync(u => u.ExecutionId == run.Id);
            Assert.Equal(("mcp-client", "test-model", 1200L), (usage.Provider, usage.Model, usage.InputTokens));
            Assert.True(await db.ChatMessages.AnyAsync(m => m.ExecutionId == run.Id && m.Author == "system"));
            Assert.Contains(await db.AuditEvents.Select(a => a.Action).ToListAsync(), a => a == "mcp.submit-task-result");
        }

        // Packets, snapshots and answers are encrypted at rest.
        var raw = SecurityApiTests_ReadShared(Path.Combine(host.DataDir, "app.db"));
        Assert.DoesNotContain("SECRET-PACKET-INSTRUCTIONS", Encoding.UTF8.GetString(raw));
    }

    [Fact]
    public async Task Skipping_and_cancelling_close_the_run()
    {
        var worker = new FakeWorker();
        using var host = Host(worker);
        var (token, _) = await host.CreateTokenAsync(Scopes);
        using var c = host.Client(token);

        var runId = await StartRun(c);
        await Post(host, $"/internal/executions/{runId}/delegations", Delegations());
        var taskId = (await Call(c, "get-run-status", new JsonObject { ["run_id"] = runId }))["documents"]![0]!["task_id"]!.GetValue<string>();
        var skipped = await Call(c, "skip-task", new JsonObject { ["run_id"] = runId, ["task_id"] = taskId, ["reason"] = "can't read the scan" });
        Assert.Equal("skipped", skipped["task_outcome"]!["task_status"]!.GetValue<string>());
        Assert.Equal("HUMAN_REVIEW", skipped["task_outcome"]!["decision"]!.GetValue<string>());
        Assert.Contains("skipped the task: can't read the scan", worker.Calls.Last(x => x.Path.EndsWith("/resume")).Body!["skipped_reason"]!.GetValue<string>());

        var run2 = await StartRun(c);
        await Post(host, $"/internal/executions/{run2}/delegations", Delegations());
        var cancelled = await Call(c, "cancel-run", new JsonObject { ["run_id"] = run2 });
        Assert.Equal("cancelled", cancelled["status"]!.GetValue<string>());
        var after = await Call(c, "get-run-status", new JsonObject { ["run_id"] = run2 });
        Assert.Empty(after["pending_tasks"]!.AsArray());
        Assert.Contains(worker.Calls, x => x.Path == $"/v1/runs/{run2}/finalize");

        var runs = await Call(c, "list-runs", new JsonObject { ["source"] = "mcp" });
        Assert.Equal(2, runs["runs"]!.AsArray().Count);
        var telemetry = await Call(c, "get-telemetry", new JsonObject { ["view"] = "runs", ["source"] = "mcp" });
        Assert.Equal(2, telemetry["executions"]!.AsArray().Count);
    }

    [Fact]
    public async Task Classification_auto_delegates_everything_without_local_models()
    {
        var worker = new FakeWorker();
        using var host = new ApiHost(new() { ["Cae__ModelsProfile"] = "Copilot" },
            services: s => s.AddHttpClient<WorkerClient>().ConfigurePrimaryHttpMessageHandler(() => worker));
        var (token, _) = await host.CreateTokenAsync(Scopes);
        using var c = host.Client(token);
        await StartRun(c);
        Assert.Equal("client", worker.Calls.Single(x => x.Path == "/v1/runs").Body!["pipeline_mode"]!.GetValue<string>());
        var local = await Call(c, "execute-workflow", new JsonObject
        {
            ["documents"] = new JsonArray(new JsonObject { ["name"] = "b.md", ["text"] = "x" }),
            ["options"] = new JsonObject { ["classification"] = "local" },
        }, expectError: true);
        Assert.Equal("invalid_argument", local["error"]!.GetValue<string>());
    }

    [Fact]
    public void Schema_validation_covers_the_packet_schemas()
    {
        Assert.Empty(JsonSchemaLite.Validate(JsonNode.Parse("""{"fields":[{"field":"a","verdict":"CONFIRMED","value":null}],"summary":"s"}"""), Schema));
        var errs = JsonSchemaLite.Validate(JsonNode.Parse("""{"fields":[{"field":1,"verdict":"X","extra":true}],"other":1}"""), Schema);
        Assert.Contains(errs, e => e.Contains("missing required property 'summary'"));
        Assert.Contains(errs, e => e.Contains("unexpected property 'other'"));
        Assert.Contains(errs, e => e.Contains("$.fields[0].field: expected string"));
        Assert.Contains(errs, e => e.Contains("$.fields[0].verdict: must be one of"));
        Assert.Single(JsonSchemaLite.Validate(JsonNode.Parse("""{"n": 1}"""), JsonNode.Parse("""{"type":"object","properties":{"n":{"type":"string"}}}""")));
        Assert.Empty(JsonSchemaLite.Validate(JsonNode.Parse("""{"n": 1}"""), JsonNode.Parse("""{"type":"object","properties":{"n":{"type":"number"}}}""")));
    }

    private static byte[] SecurityApiTests_ReadShared(string path)
    {
        using var fs = new FileStream(path, FileMode.Open, FileAccess.Read, FileShare.ReadWrite | FileShare.Delete);
        using var ms = new MemoryStream();
        fs.CopyTo(ms);
        return ms.ToArray();
    }
}
