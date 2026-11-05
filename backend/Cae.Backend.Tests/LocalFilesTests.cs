using System.Text.Json;
using System.Text.Json.Nodes;

namespace Cae.Backend.Tests;

/// <summary>add-documents-from-paths and upload-golden-records csv_path (planning/11 §6.1), and the CLI discovery file.</summary>
[Collection("api")]
public class LocalFilesTests : IDisposable
{
    private readonly string _root = Path.Combine(Path.GetTempPath(), "mantis-local-" + Guid.NewGuid().ToString("N")[..8]);
    private readonly string _docs;
    private readonly string _data;

    public LocalFilesTests()
    {
        _docs = Directory.CreateDirectory(Path.Combine(_root, "notices")).FullName;
        _data = Path.Combine(_root, "mantis-data");
        File.WriteAllText(Path.Combine(_docs, "aviso-a.md"), "# Aviso aos acionistas\nDividendos de R$ 0,50 por ação.");
        File.WriteAllText(Path.Combine(_docs, "aviso-b.txt"), "Aviso: JCP de R$ 0,12 por ação.");
        File.WriteAllText(Path.Combine(_docs, "tool.exe"), "MZ");
        File.WriteAllText(Path.Combine(_docs, ".hidden.md"), "hidden");
        Directory.CreateDirectory(Path.Combine(_docs, "sub"));
        File.WriteAllText(Path.Combine(_docs, "sub", "deeper.md"), "not taken: folders are not recursive");
        Directory.CreateDirectory(Path.Combine(_root, ".secrets"));
        File.WriteAllText(Path.Combine(_root, ".secrets", "key.txt"), "secret");
        File.WriteAllText(Path.Combine(_root, "golden.csv"), McpTests.GoldenCsv());
    }

    public void Dispose()
    {
        try { Directory.Delete(_root, recursive: true); } catch { /* best effort */ }
    }

    private ApiHost Host(Dictionary<string, string>? extra = null)
    {
        var settings = new Dictionary<string, string> { ["Cae__Mcp__LocalFiles__Roots__0"] = _root };
        foreach (var (k, v) in extra ?? []) settings[k] = v;
        return new ApiHost(settings, dataDir: _data);
    }

    private static async Task<(HttpClient Mcp, string RunId)> RunAsync(ApiHost host)
    {
        var (token, _) = await host.CreateTokenAsync("documents:read documents:write golden:read golden:write runs:read runs:write");
        var mcp = host.Client(token);
        var run = await McpTests.Call(mcp, "create-run", new JsonObject { ["name"] = "paths" });
        return (mcp, run["run_id"]!.ToString());
    }

    private static string[] Names(JsonObject result, string list = "documents") =>
        result[list]!.AsArray().Select(d => d!["file_name"]!.GetValue<string>()).Order().ToArray();

    private static string[] Errors(JsonObject result) =>
        result["rejected"]!.AsArray().Select(d => d!["error"]!.GetValue<string>()).ToArray();

    [Fact]
    public async Task Files_and_folders_are_read_by_path_without_base64()
    {
        using var host = Host();
        var (mcp, runId) = await RunAsync(host);
        using var _ = mcp;

        var r = await McpTests.Call(mcp, "add-documents-from-paths", new JsonObject
        {
            ["run_id"] = runId,
            ["paths"] = new JsonArray(_docs, Path.Combine(_docs, "aviso-a.md")), // the folder and one of its files: stored once
        });
        Assert.Equal(["aviso-a.md", "aviso-b.txt"], Names(r));
        Assert.Equal(["tool.exe"], r["skipped_unsupported"]!.AsArray().Select(x => x!.GetValue<string>()));
        Assert.Empty(r["rejected"]!.AsArray());
        Assert.Equal(Path.Combine(_docs, "aviso-a.md"), r["documents"]![0]!["path"]!.GetValue<string>());

        var listed = await McpTests.Call(mcp, "list-documents", new JsonObject { ["run_id"] = runId });
        Assert.Equal(2, listed["documents"]!.AsArray().Count);
        var content = await McpTests.Call(mcp, "get-document", new JsonObject
        {
            ["run_id"] = runId, ["document_id"] = r["documents"]![0]!["document_id"]!.ToString(), ["format"] = "base64",
        });
        Assert.Contains(Convert.ToBase64String(File.ReadAllBytes(Path.Combine(_docs, "aviso-a.md"))), content.ToJsonString());

        // Golden records by path; csv and csv_path together are refused.
        var golden = await McpTests.Call(mcp, "upload-golden-records", new JsonObject { ["csv_path"] = Path.Combine(_root, "golden.csv"), ["run_id"] = runId });
        Assert.True(golden["rows"]!.GetValue<int>() > 0);
        Assert.Equal("golden", golden["name"]!.GetValue<string>());
        var both = await McpTests.Call(mcp, "upload-golden-records", new JsonObject { ["csv"] = "a,b", ["csv_path"] = Path.Combine(_root, "golden.csv") }, expectError: true);
        Assert.Equal("invalid_argument", both["error"]!.GetValue<string>());
        var notCsv = await McpTests.Call(mcp, "upload-golden-records", new JsonObject { ["csv_path"] = Path.Combine(_docs, "aviso-a.md") }, expectError: true);
        Assert.Equal("invalid_path", notCsv["error"]!.GetValue<string>());
    }

    [Fact]
    public async Task Paths_outside_the_rules_are_refused()
    {
        using var host = Host();
        var (mcp, runId) = await RunAsync(host);
        using var _ = mcp;
        Directory.CreateDirectory(_data);
        var inData = Path.Combine(_data, "leak.txt");
        File.WriteAllText(inData, "data folder");
        var outside = Path.Combine(Path.GetTempPath(), "mantis-outside-" + Guid.NewGuid().ToString("N")[..6] + ".txt");
        File.WriteAllText(outside, "outside the roots");
        try
        {
            var cases = new (string Path, string Error)[]
            {
                (outside, "PATH_NOT_ALLOWED"),                                  // outside the allowed folders
                (Path.Combine(_root, ".secrets", "key.txt"), "PATH_NOT_ALLOWED"), // inside a hidden folder
                (Path.Combine(_docs, ".hidden.md"), "PATH_NOT_ALLOWED"),         // a hidden file
                (inData, "PATH_NOT_ALLOWED"),                                    // Mantis's own data folder
                ("notices/aviso-a.md", "INVALID_PATH"),                          // relative
                (@"\\server\share\aviso.pdf", "PATH_NOT_ALLOWED"),               // network share
                (Path.Combine(_docs, "tool.exe"), "UNSUPPORTED_TYPE"),
                (Path.Combine(_docs, "missing.pdf"), "NOT_FOUND"),
            };
            if (OperatingSystem.IsWindows()) cases = [.. cases, (Path.Combine(_docs, "aviso-a.md") + ":stream", "INVALID_PATH")];
            foreach (var (path, error) in cases)
            {
                var r = await McpTests.Call(mcp, "add-documents-from-paths", new JsonObject { ["run_id"] = runId, ["paths"] = new JsonArray(path) }, expectError: true);
                Assert.Equal("no_documents", r["error"]!.GetValue<string>());
                Assert.Equal([error], r["details"]!["rejected"]!.AsArray().Select(d => d!["error"]!.GetValue<string>()));
            }

            // A link inside the root that leads elsewhere is not followed.
            var link = Path.Combine(_docs, "linked");
            var made = OperatingSystem.IsWindows()
                ? System.Diagnostics.Process.Start(new System.Diagnostics.ProcessStartInfo("cmd", $"/c mklink /J \"{link}\" \"{Path.GetDirectoryName(outside)}\"") { CreateNoWindow = true })!.WaitForExit(10_000) && Directory.Exists(link)
                : TryLink(link, Path.GetDirectoryName(outside)!);
            if (made)
            {
                var r = await McpTests.Call(mcp, "add-documents-from-paths", new JsonObject { ["run_id"] = runId, ["paths"] = new JsonArray(Path.Combine(link, Path.GetFileName(outside))) }, expectError: true);
                Assert.Equal(["PATH_NOT_ALLOWED"], r["details"]!["rejected"]!.AsArray().Select(d => d!["error"]!.GetValue<string>()));
                Directory.Delete(link);
            }
        }
        finally { File.Delete(outside); }
    }

    private static bool TryLink(string link, string target)
    {
        try { Directory.CreateSymbolicLink(link, target); return true; } catch { return false; }
    }

    [Fact]
    public async Task Turned_off_the_tools_explain_the_alternatives()
    {
        using var host = Host(new() { ["Cae__Mcp__LocalFiles__Enabled"] = "false" });
        var (mcp, runId) = await RunAsync(host);
        using var _ = mcp;
        var r = await McpTests.Call(mcp, "add-documents-from-paths", new JsonObject { ["run_id"] = runId, ["paths"] = new JsonArray(_docs) }, expectError: true);
        Assert.Equal("local_files_unavailable", r["error"]!.GetValue<string>());
        Assert.Contains("mantis -r -d", r["message"]!.GetValue<string>());
        var g = await McpTests.Call(mcp, "upload-golden-records", new JsonObject { ["csv_path"] = Path.Combine(_root, "golden.csv") }, expectError: true);
        Assert.Equal("local_files_unavailable", g["error"]!.GetValue<string>());
    }

    [Fact]
    public void The_development_backend_tells_the_cli_where_it_is()
    {
        using var host = Host(new() { ["Cae__Mcp__Url"] = "http://localhost:8765/mcp" });
        var file = Path.Combine(_data, "app.json");
        Assert.True(File.Exists(file), "the CLI discovery file was not written");
        using var doc = JsonDocument.Parse(File.ReadAllText(file));
        Assert.Equal("http://localhost:8765", doc.RootElement.GetProperty("url").GetString());
        Assert.Equal(Environment.ProcessId, doc.RootElement.GetProperty("pid").GetInt32());
    }
}
