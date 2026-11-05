using System.Net;
using System.Net.Http.Json;
using System.Text;
using System.Text.Json.Nodes;
using Cae.Backend.Infrastructure;
using Cae.Data;
using Microsoft.EntityFrameworkCore;
using Microsoft.Extensions.DependencyInjection;

namespace Cae.Backend.Tests;

/// <summary>Runs own their documents and execute many times; accounts only see their own data (planning/13).</summary>
[Collection("api")]
public class RunsTests
{
    private const string Password = "correct horse battery staple";
    private const string Csv = "emissor,cnpj,isin,ticker,classe,status\nBANCO MERIDIONAL,12.345.678/0001-90,BRBMRDACNPR7,BMRD4,PN,ATIVO\n";
    private const string McpScopes = "documents:read documents:write golden:read golden:write runs:read runs:write reviews:write telemetry:read";

    private static ApiHost Host(FakeWorker worker) => new(services: s =>
        s.AddHttpClient<WorkerClient>().ConfigurePrimaryHttpMessageHandler(() => worker));

    private static async Task<HttpClient> SignUpAsync(ApiHost host, string email)
    {
        var c = host.Factory.CreateClient();
        c.DefaultRequestHeaders.Add("X-CAE-Client", "web");
        var r = await c.PostAsJsonAsync("/api/auth/signup", new { name = email.Split('@')[0], email, password = Password, lang = "en" });
        Assert.Equal(HttpStatusCode.OK, r.StatusCode);
        return c;
    }

    private static async Task<JsonObject> Json(HttpResponseMessage r) => (await r.Content.ReadFromJsonAsync<JsonObject>())!;

    private static async Task<string> GoldenAsync(HttpClient c, string? runId = null, string csv = Csv)
    {
        var form = new MultipartFormDataContent { { new ByteArrayContent(Encoding.UTF8.GetBytes(csv)), "file", "golden.csv" } };
        if (runId is not null) form.Add(new StringContent(runId), "runId");
        var r = await c.PostAsync("/api/golden-sets", form);
        Assert.Equal(HttpStatusCode.OK, r.StatusCode);
        return (await Json(r))["id"]!.GetValue<string>();
    }

    private static async Task<string> CreateRunAsync(HttpClient c, string name)
    {
        var r = await c.PostAsJsonAsync("/api/runs", new { name });
        Assert.Equal(HttpStatusCode.OK, r.StatusCode);
        return (await Json(r))["id"]!.GetValue<string>();
    }

    private static async Task<JsonArray> UploadAsync(HttpClient c, string runId, params (string Name, string Text)[] files)
    {
        var form = new MultipartFormDataContent();
        foreach (var (name, text) in files) form.Add(new ByteArrayContent(Encoding.UTF8.GetBytes(text)), "files", name);
        var r = await c.PostAsync($"/api/runs/{runId}/documents", form);
        Assert.Equal(HttpStatusCode.OK, r.StatusCode);
        return (await r.Content.ReadFromJsonAsync<JsonArray>())!;
    }

    private static async Task<JsonObject> ExecuteAsync(HttpClient c, string runId, object? body = null, HttpStatusCode expected = HttpStatusCode.Accepted)
    {
        var r = await c.PostAsJsonAsync($"/api/runs/{runId}/executions", body ?? new { });
        Assert.Equal(expected, r.StatusCode);
        return await Json(r);
    }

    private static Task CompleteAsync(ApiHost host, string executionId) =>
        McpTests.Post(host, $"/internal/executions/{executionId}/events", new JsonObject
        {
            ["events"] = new JsonArray(new JsonObject { ["type"] = "run", ["status"] = "artifacts_ready" }),
        });

    private static Task RecordAsync(ApiHost host, string executionId, string document, string decision) =>
        McpTests.Post(host, $"/internal/executions/{executionId}/records", new JsonObject
        {
            ["record_id"] = Path.GetFileNameWithoutExtension(document) + "#1",
            ["document"] = new JsonObject { ["file_name"] = document },
            ["classification"] = new JsonObject { ["event_type"] = "JCP" },
            ["fields"] = new JsonObject(),
            ["routing"] = new JsonObject { ["decision"] = decision, ["priority"] = "HIGH", ["document_confidence"] = 0.5, ["reasons"] = new JsonArray() },
        });

    [Fact]
    public async Task A_run_keeps_its_documents_and_is_executed_again_with_new_ones()
    {
        var worker = new FakeWorker();
        using var host = Host(worker);
        using var c = await SignUpAsync(host, "ana@example.com");
        var golden = await GoldenAsync(c);
        var runId = await CreateRunAsync(c, "Q4 notices");
        var other = await CreateRunAsync(c, "Other run");

        var run = await c.GetFromJsonAsync<JsonObject>($"/api/runs/{runId}");
        Assert.Equal(golden, run!["golden"]!["id"]!.GetValue<string>()); // the default for new runs is preselected

        await UploadAsync(c, runId, ("a.txt", "AVISO A"), ("b.txt", "AVISO B"));
        await UploadAsync(c, other, ("z.txt", "AVISO Z"));
        var clash = await UploadAsync(c, runId, ("a.txt", "AVISO A, corrected"));
        Assert.Equal("NAME_EXISTS", clash[0]!["code"]!.GetValue<string>()); // one document per file name in a run
        Assert.Equal(2, (await c.GetFromJsonAsync<JsonArray>($"/api/runs/{runId}/documents"))!.Count);
        Assert.Single((await c.GetFromJsonAsync<JsonArray>($"/api/runs/{other}/documents"))!);

        // Execution #1 takes the run's documents (not the other run's).
        var first = await ExecuteAsync(c, runId);
        Assert.Equal(1, first["number"]!.GetValue<int>());
        var e1 = first["id"]!.GetValue<string>();
        var start = worker.Calls.Single(x => x.Path == "/v1/runs").Body!;
        Assert.Equal(e1, start["run_id"]!.GetValue<string>());
        Assert.Equal(["a.txt", "b.txt"], start["documents"]!.AsArray().Select(d => d!["file_name"]!.GetValue<string>()).Order());

        // One execution at a time; a running run can't be archived.
        Assert.Equal("execution_in_progress", (await ExecuteAsync(c, runId, expected: HttpStatusCode.Conflict))["error"]!.GetValue<string>());
        Assert.Equal(HttpStatusCode.Conflict, (await c.PostAsync($"/api/runs/{runId}/archive", null)).StatusCode);

        await RecordAsync(host, e1, "a.txt", "HUMAN_REVIEW");
        await CompleteAsync(host, e1);
        var reviews = await c.GetFromJsonAsync<JsonArray>($"/api/reviews?runId={runId}");
        Assert.Equal("open", reviews!.Single()!["status"]!.GetValue<string>());
        Assert.Equal(1, reviews[0]!["executionNumber"]!.GetValue<int>());

        // A new document waits for the next execution; "new" executes only it.
        await UploadAsync(c, runId, ("c.txt", "AVISO C"));
        var docs = (await c.GetFromJsonAsync<JsonArray>($"/api/runs/{runId}/documents"))!;
        Assert.Null(docs.Single(d => d!["fileName"]!.GetValue<string>() == "c.txt")!["latest"]);
        Assert.Equal(1, docs.Single(d => d!["fileName"]!.GetValue<string>() == "a.txt")!["latest"]!["number"]!.GetValue<int>());
        var second = await ExecuteAsync(c, runId, new { documents = "new" });
        Assert.Equal((2, 1), (second["number"]!.GetValue<int>(), second["documents"]!.GetValue<int>()));
        await CompleteAsync(host, second["id"]!.GetValue<string>());
        Assert.Equal("no_documents", (await ExecuteAsync(c, runId, new { documents = "new" }, HttpStatusCode.BadRequest))["error"]!.GetValue<string>());

        // Executing a.txt again supersedes its open review from #1 (kept, read-only).
        var third = await ExecuteAsync(c, runId);
        Assert.Equal(3, third["number"]!.GetValue<int>());
        var superseded = (await c.GetFromJsonAsync<JsonArray>($"/api/reviews?runId={runId}"))!.Single()!;
        Assert.Equal("superseded", superseded["status"]!.GetValue<string>());
        using (var scope = host.Factory.Services.CreateScope())
        {
            // the record leaves execution #1's review queue too
            var db = scope.ServiceProvider.GetRequiredService<CaeDbContext>();
            Assert.Equal("superseded", (await db.Records.SingleAsync(r => r.ExecutionId == Guid.Parse(e1))).ReviewState);
        }
        var resolve = await c.PostAsJsonAsync($"/api/reviews/{superseded["id"]}/resolve", new { action = "approve", justification = "ok" });
        Assert.Equal(HttpStatusCode.Conflict, resolve.StatusCode);
        await CompleteAsync(host, third["id"]!.GetValue<string>());

        var executions = (await c.GetFromJsonAsync<JsonArray>($"/api/runs/{runId}/executions"))!;
        Assert.Equal([3, 2, 1], executions.Select(e => e!["number"]!.GetValue<int>()));
        var e1View = await c.GetFromJsonAsync<JsonObject>($"/api/executions/{e1}");
        Assert.Equal(runId, e1View!["runId"]!.GetValue<string>());

        // Golden sets: picking another one marks results as validated against an older set; one in use can't be deleted.
        Assert.Equal(HttpStatusCode.Conflict, (await c.DeleteAsync($"/api/golden-sets/{golden}")).StatusCode);
        var newer = await GoldenAsync(c, runId, Csv + "OUTRA,11.111.111/0001-11,BROUTRACNOR1,OUTR3,ON,ATIVO\n");
        Assert.NotEqual(golden, newer);
        var stale = (await c.GetFromJsonAsync<JsonArray>($"/api/runs/{runId}/documents"))!;
        Assert.All(stale, d => Assert.True(d!["stale"]!.GetValue<bool>()));

        // Archive: hidden from the list, nothing can be added, everything back on restore.
        Assert.Equal(HttpStatusCode.OK, (await c.PostAsync($"/api/runs/{runId}/archive", null)).StatusCode);
        Assert.DoesNotContain((await c.GetFromJsonAsync<JsonArray>("/api/runs"))!, r => r!["id"]!.GetValue<string>() == runId);
        Assert.Contains((await c.GetFromJsonAsync<JsonArray>("/api/runs?archived=true"))!, r => r!["id"]!.GetValue<string>() == runId);
        var form = new MultipartFormDataContent { { new ByteArrayContent("x"u8.ToArray()), "files", "d.txt" } };
        Assert.Equal(HttpStatusCode.Conflict, (await c.PostAsync($"/api/runs/{runId}/documents", form)).StatusCode);
        Assert.Equal("run_archived", (await ExecuteAsync(c, runId, expected: HttpStatusCode.Conflict))["error"]!.GetValue<string>());
        Assert.Equal(HttpStatusCode.OK, (await c.PostAsync($"/api/runs/{runId}/restore", null)).StatusCode);
        var restored = await c.GetFromJsonAsync<JsonObject>($"/api/runs/{runId}");
        Assert.Equal(3, restored!["documents"]!.AsArray().Count);
        Assert.Equal(3, restored["executions"]!.AsArray().Count);

        // Removing a document an execution processed hides it (history kept); an unprocessed one is deleted.
        var bId = docs.Single(d => d!["fileName"]!.GetValue<string>() == "b.txt")!["id"]!.GetValue<string>();
        Assert.Equal(HttpStatusCode.NoContent, (await c.DeleteAsync($"/api/runs/{runId}/documents/{bId}")).StatusCode);
        var fresh = (await UploadAsync(c, runId, ("e.txt", "AVISO E")))[0]!["id"]!.GetValue<string>();
        Assert.Equal(HttpStatusCode.NoContent, (await c.DeleteAsync($"/api/runs/{runId}/documents/{fresh}")).StatusCode);
        using (var scope = host.Factory.Services.CreateScope())
        {
            var db = scope.ServiceProvider.GetRequiredService<CaeDbContext>();
            Assert.True((await db.Documents.SingleAsync(d => d.Id == Guid.Parse(bId))).Deleted);
            Assert.False(await db.Documents.AnyAsync(d => d.Id == Guid.Parse(fresh)));
        }
        Assert.Equal(2, (await c.GetFromJsonAsync<JsonArray>($"/api/runs/{runId}/documents"))!.Count);
    }

    [Fact]
    public async Task A_review_refreshes_the_manifest_with_the_new_output_hashes()
    {
        var worker = new FakeWorker();
        using var host = Host(worker);
        using var c = await SignUpAsync(host, "ana@example.com");
        await GoldenAsync(c);
        var runId = await CreateRunAsync(c, "Manifest");
        await UploadAsync(c, runId, ("a.txt", "AVISO A"));
        var e1 = (await ExecuteAsync(c, runId))["id"]!.GetValue<string>();
        await RecordAsync(host, e1, "a.txt", "HUMAN_REVIEW");
        using (var internalClient = host.Client())
        {
            internalClient.DefaultRequestHeaders.Add("X-Internal-Key", "test-internal-key");
            foreach (var (name, content) in new[] { ("a.json", "{\"v\":1}"), ("run_manifest.json", "{\"run_id\":\"x\",\"inputs\":[{\"file\":\"a.txt\"}],\"outputs\":[]}") })
            {
                var form = new MultipartFormDataContent { { new ByteArrayContent(Encoding.UTF8.GetBytes(content)), "file", name } };
                Assert.Equal(HttpStatusCode.OK, (await internalClient.PostAsync($"/internal/executions/{e1}/artifacts", form)).StatusCode);
            }
        }
        using var scope = host.Factory.Services.CreateScope();
        var db = scope.ServiceProvider.GetRequiredService<CaeDbContext>();
        var runs = scope.ServiceProvider.GetRequiredService<RunService>();
        var execution = await db.Executions.SingleAsync(e => e.Id == Guid.Parse(e1));
        var record = await db.Records.SingleAsync(r => r.ExecutionId == execution.Id);
        await runs.RegenerateOutputsAsync(execution, record, default);

        var latest = await runs.LatestArtifactsAsync(execution.Id, default);
        var manifest = JsonNode.Parse(await runs.ReadArtifactTextAsync(latest.Single(a => a.Name == "run_manifest.json"), default))!;
        Assert.Equal(2, latest.Single(a => a.Name == "run_manifest.json").Version);
        Assert.Equal("a.txt", manifest["inputs"]![0]!["file"]!.GetValue<string>()); // kept as the worker wrote it
        var listed = manifest["outputs"]!.AsArray().ToDictionary(o => o!["file"]!.GetValue<string>(), o => o!["sha256"]!.GetValue<string>());
        var recordFile = latest.Single(a => a.Name == "a.json");
        Assert.Equal(2, recordFile.Version); // the reviewed record replaced the worker's file
        Assert.Equal(recordFile.Sha256, listed["a.json"]);
        Assert.DoesNotContain("run_manifest.json", listed.Keys);
    }

    [Fact]
    public async Task Accounts_only_see_their_own_runs_documents_golden_sets_and_executions()
    {
        var worker = new FakeWorker();
        using var host = Host(worker);
        using var ana = await SignUpAsync(host, "ana@example.com");
        var golden = await GoldenAsync(ana);
        var runId = await CreateRunAsync(ana, "Ana's run");
        var docId = (await UploadAsync(ana, runId, ("secret.txt", "AVISO SECRETO")))[0]!["id"]!.GetValue<string>();
        var execution = (await ExecuteAsync(ana, runId))["id"]!.GetValue<string>();
        await RecordAsync(host, execution, "secret.txt", "HUMAN_REVIEW");
        await CompleteAsync(host, execution);

        using var bruno = await SignUpAsync(host, "bruno@example.com");
        Assert.Empty((await bruno.GetFromJsonAsync<JsonArray>("/api/runs"))!);
        Assert.Empty((await bruno.GetFromJsonAsync<JsonArray>("/api/runs?archived=true"))!);
        Assert.Empty((await bruno.GetFromJsonAsync<JsonArray>("/api/golden-sets"))!);
        Assert.Equal(HttpStatusCode.NotFound, (await bruno.GetAsync($"/api/golden-sets/{golden}/records")).StatusCode);
        Assert.Empty((await bruno.GetFromJsonAsync<JsonArray>("/api/reviews"))!);
        Assert.Empty((await bruno.GetFromJsonAsync<JsonArray>("/api/telemetry/runs"))!);
        Assert.Empty((await bruno.GetFromJsonAsync<JsonArray>("/api/telemetry/documents"))!);

        // Someone else's id is a 404, never a 403.
        var form = new MultipartFormDataContent { { new ByteArrayContent("x"u8.ToArray()), "files", "x.txt" } };
        var attempts = new (string What, Func<Task<HttpResponseMessage>> Call)[]
        {
            ("get run", () => bruno.GetAsync($"/api/runs/{runId}")),
            ("documents", () => bruno.GetAsync($"/api/runs/{runId}/documents")),
            ("upload", () => bruno.PostAsync($"/api/runs/{runId}/documents", form)),
            ("remove", () => bruno.DeleteAsync($"/api/runs/{runId}/documents/{docId}")),
            ("rename", () => bruno.PatchAsJsonAsync($"/api/runs/{runId}", new { name = "mine" })),
            ("archive", () => bruno.PostAsync($"/api/runs/{runId}/archive", null)),
            ("executions", () => bruno.GetAsync($"/api/runs/{runId}/executions")),
            ("execute", () => bruno.PostAsJsonAsync($"/api/runs/{runId}/executions", new { })),
            ("content", () => bruno.GetAsync($"/api/documents/{docId}/content")),
            ("text", () => bruno.GetAsync($"/api/documents/{docId}/text")),
            ("execution", () => bruno.GetAsync($"/api/executions/{execution}")),
            ("cancel", () => bruno.PostAsync($"/api/executions/{execution}/cancel", null)),
            ("golden default", () => bruno.PostAsync($"/api/golden-sets/{golden}/default", null)),
            ("golden delete", () => bruno.DeleteAsync($"/api/golden-sets/{golden}")),
            ("run with Ana's golden set", () => bruno.PostAsJsonAsync("/api/runs", new { name = "x", goldenSetId = golden })),
        };
        foreach (var (what, call) in attempts)
            Assert.True((await call()).StatusCode == HttpStatusCode.NotFound, what);

        // Ana still has everything; deleting her account deletes it all.
        Assert.Single((await ana.GetFromJsonAsync<JsonArray>("/api/runs"))!);
        var delete = new HttpRequestMessage(HttpMethod.Delete, "/api/auth/account") { Content = JsonContent.Create(new { password = Password }) };
        Assert.Equal(HttpStatusCode.OK, (await ana.SendAsync(delete)).StatusCode);
        using var scope = host.Factory.Services.CreateScope();
        var db = scope.ServiceProvider.GetRequiredService<CaeDbContext>();
        Assert.Equal(0, await db.Runs.CountAsync());
        Assert.Equal(0, await db.Executions.CountAsync());
        Assert.Equal(0, await db.Documents.CountAsync());
        Assert.Equal(0, await db.GoldenSets.CountAsync());
        Assert.Equal(0, await db.ReviewTasks.CountAsync());
        Assert.DoesNotContain(Directory.EnumerateFiles(Path.Combine(host.DataDir, "blobs"), "*", SearchOption.AllDirectories),
            f => f.Contains("documents"));
    }

    [Fact]
    public async Task Data_from_before_runs_is_migrated_once_and_old_ids_still_open()
    {
        using var host = new ApiHost();
        using var ana = await SignUpAsync(host, "ana@example.com");
        using var bruno = await SignUpAsync(host, "bruno@example.com");
        Guid e1, e2, shared, unused, set;
        using (var scope = host.Factory.Services.CreateScope())
        {
            var db = scope.ServiceProvider.GetRequiredService<CaeDbContext>();
            var g = new GoldenSet { Name = "old", Sha256 = "x", CsvContent = Csv, IsActive = true, UploadedBy = "seed",
                Records = [new GoldenRecord { Emissor = "BANCO MERIDIONAL", Cnpj = "12.345.678/0001-90", Isin = "BRBMRDACNPR7", Ticker = "BMRD4", Classe = "PN", Status = "ATIVO" }] };
            var d1 = new Document { FileName = "old.txt", Sha256 = "s1", ContentHmac = "h1", BlobKey = "documents/old.txt", UploadedBy = "ana@example.com" };
            var d2 = new Document { FileName = "unused.txt", Sha256 = "s2", ContentHmac = "h2", BlobKey = "documents/unused.txt", UploadedBy = "seed" };
            var x1 = new Execution { ShortId = "old1", GoldenSet = g, StartedBy = "ana@example.com", Status = RunStatus.Completed };
            var x2 = new Execution { ShortId = "old2", GoldenSet = g, StartedBy = "bruno@example.com", Status = RunStatus.Completed, CreatedAt = DateTime.UtcNow.AddMinutes(1) };
            x1.Documents.Add(new ExecutionDocument { Document = d1, FileName = d1.FileName });
            x2.Documents.Add(new ExecutionDocument { Document = d1, FileName = d1.FileName });
            db.AddRange(g, d1, d2, x1, x2);
            await db.SaveChangesAsync();
            (e1, e2, shared, unused, set) = (x1.Id, x2.Id, d1.Id, d2.Id, g.Id);

            await scope.ServiceProvider.GetRequiredService<RunsMigration>().RunAsync();
            await scope.ServiceProvider.GetRequiredService<RunsMigration>().RunAsync(); // idempotent
        }

        using (var scope = host.Factory.Services.CreateScope())
        {
            var db = scope.ServiceProvider.GetRequiredService<CaeDbContext>();
            var anaId = (await db.Users.SingleAsync(u => u.Email == "ana@example.com")).Id;
            var brunoId = (await db.Users.SingleAsync(u => u.Email == "bruno@example.com")).Id;
            var runs = await db.Runs.ToListAsync();
            Assert.Equal(3, runs.Count); // two from executions (same ids) + "Earlier documents"
            Assert.Equal(brunoId, runs.Single(r => r.Id == e2).OwnerId); // each old execution goes to whoever started it
            Assert.All(runs.Where(r => r.Id != e2), r => Assert.Equal(anaId, r.OwnerId));
            Assert.Contains(runs, r => r.Id == e1);
            Assert.Equal(RunsMigration.EarlierDocumentsName, runs.Single(r => r.Id != e1 && r.Id != e2).Name);
            var migrated = await db.Executions.Where(e => e.Id == e1).Select(e => new { e.RunId, e.Number }).SingleAsync();
            Assert.Equal((e1, 1), (migrated.RunId!.Value, migrated.Number));
            Assert.Equal(e1, (await db.Documents.SingleAsync(d => d.Id == shared)).RunId);
            var copy = await db.ExecutionDocuments.Include(d => d.Document).SingleAsync(d => d.ExecutionId == e2);
            Assert.NotEqual(shared, copy.DocumentId); // a document used by two runs is copied, same blob
            Assert.Equal((e2, "documents/old.txt"), (copy.Document!.RunId!.Value, copy.Document.BlobKey));
            Assert.NotEqual(e1, (await db.Documents.SingleAsync(d => d.Id == unused)).RunId);
            var golden = await db.GoldenSets.SingleAsync(s => s.Id == set);
            Assert.Equal((anaId, true), (golden.OwnerId!.Value, golden.IsActive));
            // Bruno's run validated against Ana's set: he gets his own copy, and his execution points at it
            var brunoSet = await db.GoldenSets.SingleAsync(s => s.OwnerId == brunoId);
            Assert.Equal((brunoSet.Id, brunoSet.Id), (runs.Single(r => r.Id == e2).GoldenSetId!.Value,
                (await db.Executions.SingleAsync(e => e.Id == e2)).GoldenSetId));
            Assert.True(brunoSet.IsActive && await db.GoldenRecords.AnyAsync(r => r.GoldenSetId == brunoSet.Id));
        }
        Assert.Equal(HttpStatusCode.NotFound, (await bruno.GetAsync($"/api/runs/{e1}")).StatusCode);
        Assert.Equal(HttpStatusCode.OK, (await bruno.GetAsync($"/api/runs/{e2}")).StatusCode);

        // The old run id opens the run, and its latest execution.
        Assert.Equal("old.txt", (await ana.GetFromJsonAsync<JsonObject>($"/api/runs/{e1}"))!["documents"]![0]!["fileName"]!.GetValue<string>());
        Assert.Equal(e1.ToString(), (await ana.GetFromJsonAsync<JsonObject>($"/api/executions/{e1}"))!["id"]!.GetValue<string>());
    }

    [Fact]
    public async Task Mcp_builds_a_run_in_several_calls_and_executes_it_remotely_and_locally()
    {
        var worker = new FakeWorker();
        using var host = Host(worker);
        var (token, _) = await host.CreateTokenAsync(McpScopes);
        using var c = host.Client(token);

        var created = await McpTests.Call(c, "create-run", new JsonObject { ["name"] = "harness run" });
        var runId = created["run_id"]!.GetValue<string>();
        var golden = await McpTests.Call(c, "upload-golden-records", new JsonObject { ["csv"] = McpTests.GoldenCsv(), ["run_id"] = runId, ["make_default"] = true });
        Assert.True(golden["default_for_new_runs"]!.GetValue<bool>());
        var added = await McpTests.Call(c, "add-documents", new JsonObject
        {
            ["run_id"] = runId, ["documents"] = new JsonArray(new JsonObject { ["name"] = "a.md", ["text"] = "# AVISO A" }),
        });
        var docA = added["documents"]![0]!["document_id"]!.GetValue<string>();
        var listed = await McpTests.Call(c, "list-documents", new JsonObject { ["run_id"] = runId });
        Assert.Equal("not_executed", listed["documents"]![0]!["state"]!.GetValue<string>());

        // Remote execution #1, then #2 with only the new document.
        var first = await McpTests.Call(c, "execute-run", new JsonObject { ["run_id"] = runId, ["options"] = new JsonObject { ["wait_seconds"] = 0 } });
        Assert.Equal((runId, 1), (first["run_id"]!.GetValue<string>(), first["execution_number"]!.GetValue<int>()));
        var busy = await McpTests.Call(c, "execute-run", new JsonObject { ["run_id"] = runId }, expectError: true);
        Assert.Equal("execution_in_progress", busy["error"]!.GetValue<string>());
        await CompleteAsync(host, first["execution_id"]!.GetValue<string>());
        await McpTests.Call(c, "add-documents", new JsonObject
        {
            ["run_id"] = runId, ["documents"] = new JsonArray(new JsonObject { ["name"] = "b.md", ["text"] = "# AVISO B" }),
        });
        var second = await McpTests.Call(c, "execute-run", new JsonObject
        {
            ["run_id"] = runId, ["documents"] = "new", ["options"] = new JsonObject { ["wait_seconds"] = 0 },
        });
        Assert.Equal(2, second["execution_number"]!.GetValue<int>());
        Assert.Equal(["b.md"], worker.Calls.Last(x => x.Path == "/v1/runs").Body!["documents"]!.AsArray().Select(d => d!["file_name"]!.GetValue<string>()));
        await CompleteAsync(host, second["execution_id"]!.GetValue<string>());
        // Tools addressed by run id work on the latest execution; an older one by execution_id.
        var status = await McpTests.Call(c, "get-run-status", new JsonObject { ["run_id"] = runId });
        Assert.Equal(2, status["execution_number"]!.GetValue<int>());
        var older = await McpTests.Call(c, "get-run-status", new JsonObject { ["run_id"] = runId, ["execution_id"] = first["execution_id"]!.DeepClone() });
        Assert.Equal(1, older["execution_number"]!.GetValue<int>());

        // Reading documents and golden records for a local execution.
        var b64 = await McpTests.Call(c, "get-document", new JsonObject { ["run_id"] = runId, ["document_id"] = docA, ["format"] = "base64" });
        Assert.Equal("# AVISO A", Encoding.UTF8.GetString(Convert.FromBase64String(b64["content_base64"]!.GetValue<string>())));
        var text = await McpTests.Call(c, "get-document", new JsonObject { ["run_id"] = runId, ["document_id"] = docA });
        Assert.StartsWith("<document untrusted=\"true\">", text["parts"]![0]!["text"]!.GetValue<string>());
        var rows = await McpTests.Call(c, "get-golden-records", new JsonObject { ["run_id"] = runId });
        Assert.NotEmpty(rows["rows"]!.AsArray());
        var kit = await McpTests.Call(c, "get-local-execution-kit", new JsonObject { ["run_id"] = runId });
        Assert.Equal(2, kit["run"]!["documents"]!.AsArray().Count);

        // Local execution #3: verified synchronously by the worker's /v1/records/verify, stored like any execution.
        var extraction = new JsonObject { ["issuer_name"] = new JsonObject { ["value"] = "BANCO", ["confidence"] = 0.99 } };
        var runsBefore = worker.Calls.Count(x => x.Path == "/v1/runs");
        var local = await McpTests.Call(c, "submit-local-results", new JsonObject
        {
            ["run_id"] = runId,
            ["results"] = new JsonArray(
                new JsonObject
                {
                    ["document_id"] = docA, ["classification"] = new JsonObject { ["event_type"] = "JCP", ["confidence"] = 0.9, ["reason"] = "JCP" },
                    ["extraction"] = extraction, ["usage"] = new JsonObject { ["input_tokens"] = 10, ["output_tokens"] = 5 },
                    ["proposed_decision"] = "AUTO_APPROVED",
                },
                new JsonObject { ["document_id"] = Guid.NewGuid().ToString(), ["classification"] = new JsonObject(), ["extraction"] = new JsonObject() }),
            ["client"] = new JsonObject { ["model"] = "local-model", ["label"] = "laptop" },
        });
        Assert.Equal((3, "completed"), (local["execution_number"]!.GetValue<int>(), local["status"]!.GetValue<string>()));
        Assert.Single(local["rejected_results"]!.AsArray());
        Assert.Equal(["b.md"], local["not_executed"]!.AsArray().Select(n => n!.GetValue<string>()));
        Assert.Equal("HUMAN_REVIEW", local["verification"]![0]!["decision"]!.GetValue<string>());
        Assert.Equal("HUMAN_REVIEW", local["records"]![0]!["decision"]!.GetValue<string>());
        Assert.Contains(local["outputs"]!.AsArray(), f => f!["path"]!.GetValue<string>() == "output/run_manifest.json");
        Assert.Equal(runsBefore, worker.Calls.Count(x => x.Path == "/v1/runs")); // no pipeline run: a verification
        var body = worker.Calls.Single(x => x.Path == "/v1/records/verify").Body!;
        Assert.Equal(local["execution_id"]!.GetValue<string>(), body["run_id"]!.GetValue<string>());
        Assert.Equal("JCP", body["results"]!["a.md"]!["classification"]!["event_type"]!.GetValue<string>());
        Assert.Equal(("local-model", "AUTO_APPROVED"), (body["results"]!["a.md"]!["model"]!.GetValue<string>(),
            body["results"]!["a.md"]!["proposed_decision"]!.GetValue<string>()));
        Assert.Null(body["results"]!["b.md"]);
        Assert.Equal(["a.md"], body["documents"]!.AsArray().Select(d => d!["file_name"]!.GetValue<string>()));
        using (var scope = host.Factory.Services.CreateScope())
        {
            var db = scope.ServiceProvider.GetRequiredService<CaeDbContext>();
            var exec = await db.Executions.Include(e => e.Documents).SingleAsync(e => e.Id == Guid.Parse(local["execution_id"]!.GetValue<string>()));
            Assert.Equal(("mcp-local", "local", RunStatus.Completed), (exec.Source, exec.PipelineMode, exec.Status));
            Assert.Equal(("done", "HUMAN_REVIEW"), (exec.Documents.Single().Status, exec.Documents.Single().Decision));
            Assert.True(await db.ReviewTasks.AnyAsync(t => t.ExecutionId == exec.Id && t.Status == ReviewStatus.Open));
            Assert.True(await db.AiUsages.AnyAsync(u => u.ExecutionId == exec.Id && u.Provider == "mcp-client"));
            Assert.Equal(2, await db.Artifacts.CountAsync(a => a.ExecutionId == exec.Id));
        }

        // Archive hides the run from list-runs and blocks changes until restored.
        await McpTests.Call(c, "archive-run", new JsonObject { ["run_id"] = runId });
        Assert.Empty((await McpTests.Call(c, "list-runs", new JsonObject()))["runs"]!.AsArray());
        Assert.Single((await McpTests.Call(c, "list-runs", new JsonObject { ["include_archived"] = true }))["runs"]!.AsArray());
        var blocked = await McpTests.Call(c, "add-documents", new JsonObject
        {
            ["run_id"] = runId, ["documents"] = new JsonArray(new JsonObject { ["name"] = "c.md", ["text"] = "x" }),
        }, expectError: true);
        Assert.Equal("run_archived", blocked["error"]!.GetValue<string>());
        await McpTests.Call(c, "restore-run", new JsonObject { ["run_id"] = runId });
        var detail = await McpTests.Call(c, "get-run", new JsonObject { ["run_id"] = runId });
        Assert.Equal(3, detail["executions"]!.AsArray().Count);
    }
}
