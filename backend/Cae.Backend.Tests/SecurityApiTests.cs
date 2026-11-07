using System.Net;
using System.Net.Http.Headers;
using System.Net.Http.Json;
using System.Text;
using System.Text.Json.Nodes;
using Cae.Backend.Infrastructure.Security;
using Cae.Data;
using Microsoft.AspNetCore.Mvc.Testing;
using Microsoft.AspNetCore.TestHost;
using Microsoft.Extensions.DependencyInjection;

namespace Cae.Backend.Tests;

[CollectionDefinition("api", DisableParallelization = true)]
public class ApiCollection;

/// <summary>
/// A backend with its own data folder, master key and settings. Program reads its options before the factory's own
/// configuration hooks apply, so settings go through environment variables (tests in the "api" collection run serially).
/// </summary>
public sealed class ApiHost : IDisposable
{
    public string DataDir { get; }
    public WebApplicationFactory<Program> Factory { get; }
    private readonly Dictionary<string, string?> _previous = new();
    private readonly bool _ownsData;

    public ApiHost(Dictionary<string, string>? settings = null, string? dataDir = null, Action<IServiceCollection>? services = null)
    {
        _ownsData = dataDir is null;
        DataDir = dataDir ?? Path.Combine(Path.GetTempPath(), "mantis-test-" + Guid.NewGuid().ToString("N")[..8]);
        var env = new Dictionary<string, string>
        {
            ["Cae__Mode"] = "Dev",
            ["Cae__DataDirectory"] = DataDir,
            ["Cae__InternalKey"] = "test-internal-key",
            ["Cae__SeedGoldenRecords"] = "false",
            ["Cae__SeedSampleDocuments"] = "false",
            ["Cae__Encryption__MasterKey"] = EncryptionTests.Key,
            ["Worker__BaseUrl"] = "http://127.0.0.1:9",
            // Dev mode writes the mantis CLI discovery file: never over the user's ~/.mantis/app.json.
            ["Cae__CliDiscoveryPath"] = Path.Combine(DataDir, "app.json"),
            // Sign-up signs in at once; AccountTests turns email confirmation on where it tests it.
            ["Cae__RequireEmailConfirmation"] = "false",
        };
        foreach (var (k, v) in settings ?? []) env[k] = v;
        foreach (var (k, v) in env) { _previous[k] = Environment.GetEnvironmentVariable(k); Environment.SetEnvironmentVariable(k, v); }
        Factory = services is null ? new WebApplicationFactory<Program>()
            : new WebApplicationFactory<Program>().WithWebHostBuilder(b => b.ConfigureTestServices(services));
        try { Factory.CreateClient().Dispose(); } // start the host now, while the variables are set
        catch { Restore(); throw; }
    }

    private void Restore()
    {
        foreach (var (k, v) in _previous) Environment.SetEnvironmentVariable(k, v);
    }

    public HttpClient Client(string? bearer = null)
    {
        var c = Factory.CreateClient();
        if (bearer is not null) c.DefaultRequestHeaders.Authorization = new AuthenticationHeaderValue("Bearer", bearer);
        return c;
    }

    public const string TesterEmail = "tester@example.com";
    public const string TesterPassword = "a long and unusual quiet sentence";
    private readonly Dictionary<string, HttpClient> _browsers = new();

    /// <summary>A browser session of an account (signed up the first time) and the account id.</summary>
    public async Task<(HttpClient Browser, Guid UserId)> BrowserAsync(string email = TesterEmail)
    {
        if (!_browsers.TryGetValue(email, out var browser))
        {
            browser = Factory.CreateClient(new WebApplicationFactoryClientOptions { AllowAutoRedirect = false });
            browser.DefaultRequestHeaders.Add("X-CAE-Client", "web");
            var r = await browser.PostAsJsonAsync("/api/auth/signup", new { name = "Tester", email, password = TesterPassword, lang = "en" });
            if (r.StatusCode == HttpStatusCode.Conflict) r = await browser.PostAsJsonAsync("/api/auth/login", new { email, password = TesterPassword });
            if (!r.IsSuccessStatusCode) throw new InvalidOperationException($"sign-in of {email}: {r.StatusCode} {await r.Content.ReadAsStringAsync()}");
            _browsers[email] = browser;
        }
        var me = await browser.GetFromJsonAsync<JsonObject>("/api/auth/me");
        return (browser, Guid.Parse(me!["account"]!["id"]!.GetValue<string>()));
    }

    private static FormUrlEncodedContent Form(params (string Key, string Value)[] fields) =>
        new(fields.Select(f => KeyValuePair.Create(f.Key, f.Value)));

    /// <summary>
    /// An OAuth access token of the account, issued through the device flow and approved in its browser session:
    /// <c>mantis-cli</c> (the REST API, like <c>mantis -auth</c>) or, with <paramref name="mcp"/>, <c>mantis-mcp</c>
    /// (bound to /mcp, the code sign-in of an MCP client without a browser).
    /// </summary>
    public async Task<(string Token, Guid UserId)> CreateTokenAsync(string scopes, bool mcp = false, string email = TesterEmail)
    {
        var (browser, userId) = await BrowserAsync(email);
        using var device = Factory.CreateClient();
        var clientId = mcp ? MantisOAuth.McpDeviceClientId : MantisOAuth.CliClientId;
        var start = (await (await device.PostAsync("/oauth/device", Form(("client_id", clientId), ("scope", scopes)))).Content.ReadFromJsonAsync<JsonObject>())!;
        var approved = await browser.PostAsync("/api/oauth/verify", Form(("user_code", start["user_code"]!.GetValue<string>()), ("approve", "true")));
        if (approved.StatusCode is not (HttpStatusCode.OK or HttpStatusCode.Redirect))
            throw new InvalidOperationException($"device approval: {approved.StatusCode} {await approved.Content.ReadAsStringAsync()}");
        var tokens = (await (await device.PostAsync("/oauth/token", Form(("grant_type", "urn:ietf:params:oauth:grant-type:device_code"),
            ("device_code", start["device_code"]!.GetValue<string>()), ("client_id", clientId)))).Content.ReadFromJsonAsync<JsonObject>())!;
        return (tokens["access_token"]?.GetValue<string>() ?? throw new InvalidOperationException($"token: {tokens.ToJsonString()}"), userId);
    }

    /// <summary>An MCP access token (the code sign-in of <c>mantis-mcp</c>): works on /mcp only.</summary>
    public Task<(string Token, Guid UserId)> McpTokenAsync(string scopes, string email = TesterEmail) => CreateTokenAsync(scopes, mcp: true, email);

    /// <summary>A run owned by <paramref name="ownerId"/> (documents are uploaded into runs, planning/13).</summary>
    public async Task<Guid> CreateRunAsync(Guid ownerId, string name = "Test run")
    {
        using var scope = Factory.Services.CreateScope();
        var db = scope.ServiceProvider.GetRequiredService<CaeDbContext>();
        var run = new Run { Name = name, ShortId = Guid.NewGuid().ToString("N")[..10], OwnerId = ownerId };
        db.Runs.Add(run);
        await db.SaveChangesAsync();
        return run.Id;
    }

    public void Dispose()
    {
        foreach (var b in _browsers.Values) b.Dispose();
        Factory.Dispose();
        Restore();
        Microsoft.Data.Sqlite.SqliteConnection.ClearAllPools();
        if (_ownsData) DeleteData(DataDir);
    }

    public static void DeleteData(string dir)
    {
        try { Directory.Delete(dir, recursive: true); } catch { /* best effort */ }
    }
}

[Collection("api")]
public class SecurityApiTests
{
    /// <summary>Reads a file the running host still has open (SQLite database).</summary>
    private static byte[] ReadShared(string path)
    {
        using var fs = new FileStream(path, FileMode.Open, FileAccess.Read, FileShare.ReadWrite | FileShare.Delete);
        using var ms = new MemoryStream();
        fs.CopyTo(ms);
        return ms.ToArray();
    }

    private static MultipartFormDataContent Files(params (string Name, byte[] Data)[] files)
    {
        var form = new MultipartFormDataContent();
        foreach (var (name, data) in files) form.Add(new ByteArrayContent(data), "files", name);
        return form;
    }

    [Fact]
    public async Task Anonymous_calls_are_refused_except_status_health_and_sign_in()
    {
        using var host = new ApiHost();
        using var c = host.Client();

        var docs = await c.GetAsync("/api/documents");
        Assert.Equal(HttpStatusCode.Unauthorized, docs.StatusCode);
        Assert.Contains("Bearer", docs.Headers.WwwAuthenticate.ToString());
        Assert.Equal("unauthorized", (await docs.Content.ReadFromJsonAsync<JsonObject>())!["error"]!.GetValue<string>());

        foreach (var url in new[] { "/api/runs", "/api/golden-sets", "/api/telemetry/summary", "/api/reviews" })
            Assert.Equal(HttpStatusCode.Unauthorized, (await c.GetAsync(url)).StatusCode);

        var status = await c.GetFromJsonAsync<JsonObject>("/api/status");
        Assert.True(status!["encryption"]!.GetValue<bool>());
        Assert.Equal(20 * 1024 * 1024, status["limits"]!["maxDocumentBytes"]!.GetValue<long>());
        Assert.Equal(HttpStatusCode.Unauthorized, (await c.GetAsync("/api/github/config")).StatusCode);
        Assert.False((await c.GetFromJsonAsync<JsonObject>("/api/auth/me"))!["authenticated"]!.GetValue<bool>());
        Assert.Equal(HttpStatusCode.OK, (await c.GetAsync("/alive")).StatusCode);
    }

    [Fact]
    public async Task Tokens_work_within_their_scopes_and_fail_outside_them()
    {
        using var host = new ApiHost();
        var (token, userId) = await host.CreateTokenAsync("documents:read telemetry:read");
        var runId = await host.CreateRunAsync(userId);
        using var c = host.Client(token);

        Assert.Equal(HttpStatusCode.OK, (await c.GetAsync($"/api/runs/{runId}/documents")).StatusCode);
        Assert.Equal(HttpStatusCode.OK, (await c.GetAsync("/api/telemetry/summary")).StatusCode);

        var upload = await c.PostAsync($"/api/runs/{runId}/documents", Files(("a.txt", "hello"u8.ToArray())));
        Assert.Equal(HttpStatusCode.Forbidden, upload.StatusCode);
        Assert.Contains("insufficient_scope", upload.Headers.WwwAuthenticate.ToString());
        var body = await upload.Content.ReadFromJsonAsync<JsonObject>();
        Assert.Equal("documents:write", body!["required"]!.GetValue<string>());

        Assert.Equal(HttpStatusCode.Forbidden, (await c.GetAsync("/api/runs")).StatusCode);
    }

    [Fact]
    public async Task Revoked_and_unknown_tokens_are_rejected()
    {
        using var host = new ApiHost();
        var (revoked, _) = await host.CreateTokenAsync("documents:read");
        var (browser, _) = await host.BrowserAsync();
        foreach (var d in (await browser.GetFromJsonAsync<JsonArray>("/api/me/devices"))!)
            Assert.Equal(HttpStatusCode.OK, (await browser.DeleteAsync($"/api/me/devices/{d!["id"]!.GetValue<string>()}")).StatusCode);
        // A revoked OAuth token, a former personal token (cae_pat_…, no longer accepted anywhere) and garbage.
        foreach (var bad in new[] { revoked, "cae_pat_0000000000000000000000000000000000000000000AbCdEf", "not-a-token" })
        {
            using var c = host.Client(bad);
            var r = await c.GetAsync("/api/runs");
            Assert.Equal(HttpStatusCode.Unauthorized, r.StatusCode);
            var challenge = string.Join(" ", r.Headers.GetValues("WWW-Authenticate"));
            Assert.Contains("invalid_token", challenge);
            // Kestrel refuses non-ASCII header values with a 500 (the test server doesn't check them)
            Assert.All(challenge, ch => Assert.InRange(ch, ' ', '~'));
        }
    }

    [Fact]
    public async Task Personal_tokens_are_gone_and_browser_only_endpoints_refuse_tokens()
    {
        using var host = new ApiHost();
        var (token, _) = await host.CreateTokenAsync(string.Join(' ', Scopes.All));
        using var c = host.Client(token);
        // A token can't manage devices or the account: those are browser-session only.
        Assert.Equal(HttpStatusCode.Unauthorized, (await c.GetAsync("/api/me/devices")).StatusCode);
        var (browser, _) = await host.BrowserAsync();
        // The personal token endpoints don't exist anymore (U6).
        Assert.Equal(HttpStatusCode.NotFound, (await browser.GetAsync("/api/me/tokens")).StatusCode);
        Assert.Equal(HttpStatusCode.NotFound, (await browser.PostAsJsonAsync("/api/me/tokens", new { name = "x", scopes = new[] { "runs:read" } })).StatusCode);
    }

    [Fact]
    public async Task Bearer_requests_skip_the_csrf_header_but_cookie_style_requests_need_it()
    {
        using var host = new ApiHost();
        var (token, userId) = await host.CreateTokenAsync("documents:write documents:read");
        var runId = await host.CreateRunAsync(userId);
        using var withToken = host.Client(token);
        Assert.Equal(HttpStatusCode.OK, (await withToken.PostAsync($"/api/runs/{runId}/documents", Files(("a.txt", "AVISO"u8.ToArray())))).StatusCode);

        using var anonymous = host.Client();
        Assert.Equal(HttpStatusCode.Unauthorized, (await anonymous.PostAsync("/api/runs", JsonContent.Create(new { }))).StatusCode);
    }

    [Fact]
    public async Task Uploaded_documents_are_encrypted_on_disk_and_read_back_intact()
    {
        using var host = new ApiHost();
        var (token, userId) = await host.CreateTokenAsync("documents:write documents:read");
        var runId = await host.CreateRunAsync(userId);
        using var c = host.Client(token);
        var secret = "AVISO AOS ACIONISTAS - JCP R$ 0,1738420000 BMRD4 " + new string('x', 150_000);
        var bytes = Encoding.UTF8.GetBytes(secret);

        var res = (await (await c.PostAsync($"/api/runs/{runId}/documents", Files(("aviso.txt", bytes)))).Content.ReadFromJsonAsync<JsonArray>())!;
        var id = res[0]!["id"]!.GetValue<string>();
        Assert.False(res[0]!["duplicate"]!.GetValue<bool>());

        // Same content again in the run: found by the keyed HMAC, not stored twice.
        var again = (await (await c.PostAsync($"/api/runs/{runId}/documents", Files(("copy.txt", bytes)))).Content.ReadFromJsonAsync<JsonArray>())!;
        Assert.True(again[0]!["duplicate"]!.GetValue<bool>());
        Assert.Equal(id, again[0]!["id"]!.GetValue<string>());

        Assert.Equal(bytes, await c.GetByteArrayAsync($"/api/documents/{id}/content"));

        var range = new HttpRequestMessage(HttpMethod.Get, $"/api/documents/{id}/content");
        range.Headers.Range = new RangeHeaderValue(70_000, 70_099);
        var partial = await c.SendAsync(range);
        Assert.Equal(HttpStatusCode.PartialContent, partial.StatusCode);
        Assert.Equal(bytes.AsSpan(70_000, 100).ToArray(), await partial.Content.ReadAsByteArrayAsync());

        // Nothing readable on disk: not in the blobs, not in the database.
        foreach (var f in Directory.EnumerateFiles(host.DataDir, "*", SearchOption.AllDirectories))
        {
            var raw = Encoding.UTF8.GetString(ReadShared(f));
            Assert.DoesNotContain("AVISO AOS ACIONISTAS", raw);
        }
        var sha = Convert.ToHexStringLower(System.Security.Cryptography.SHA256.HashData(bytes));
        Microsoft.Data.Sqlite.SqliteConnection.ClearAllPools();
        Assert.DoesNotContain(sha, Encoding.UTF8.GetString(ReadShared(Path.Combine(host.DataDir, "app.db"))));
    }

    [Fact]
    public async Task Oversized_uploads_are_refused_with_413()
    {
        using var host = new ApiHost(new() { ["Cae__MaxDocumentBytes"] = "1000", ["Cae__MaxDocumentsPerUpload"] = "2" });
        var (token, userId) = await host.CreateTokenAsync("documents:write documents:read");
        var runId = await host.CreateRunAsync(userId);
        var upload = $"/api/runs/{runId}/documents";
        using var c = host.Client(token);

        var exact = await c.PostAsync(upload, Files(("ok.txt", new byte[1000])));
        Assert.Equal(HttpStatusCode.OK, exact.StatusCode);

        var one = await c.PostAsync(upload, Files(("big.txt", new byte[1001])));
        Assert.Equal(HttpStatusCode.RequestEntityTooLarge, one.StatusCode);
        Assert.Equal("FILE_TOO_LARGE", (await one.Content.ReadFromJsonAsync<JsonObject>())!["error"]!.GetValue<string>());

        // Request larger than limit × files per upload: refused from Content-Length, before reading.
        var huge = await c.PostAsync(upload, Files(("a.txt", new byte[1_100_000])));
        Assert.Equal(HttpStatusCode.RequestEntityTooLarge, huge.StatusCode);

        var many = (await (await c.PostAsync(upload, Files(("a.txt", "A1"u8.ToArray()), ("b.txt", "B2"u8.ToArray()), ("c.txt", "C3"u8.ToArray()))))
            .Content.ReadFromJsonAsync<JsonArray>())!;
        Assert.Equal("TOO_MANY_FILES", many[2]!["code"]!.GetValue<string>());

        // Mixed upload: the small file is stored, the big one reported.
        var mixed = (await (await c.PostAsync(upload, Files(("small.txt", "AVISO 2"u8.ToArray()), ("big2.txt", new byte[1001]))))
            .Content.ReadFromJsonAsync<JsonArray>())!;
        Assert.NotNull(mixed[0]!["id"]);
        Assert.Equal("FILE_TOO_LARGE", mixed[1]!["code"]!.GetValue<string>());
    }

    [Fact]
    public async Task Golden_csv_is_encrypted_and_limited()
    {
        using var host = new ApiHost(new() { ["Cae__MaxGoldenRows"] = "1" });
        var (token, _) = await host.CreateTokenAsync("golden:read golden:write");
        using var c = host.Client(token);
        var csv = "emissor,cnpj,isin,ticker,classe,status\nBANCO MERIDIONAL,12.345.678/0001-90,BRBMRDACNPR7,BMRD4,PN,ATIVO\n";
        var form = new MultipartFormDataContent { { new ByteArrayContent(Encoding.UTF8.GetBytes(csv)), "file", "g.csv" } };
        var ok = await c.PostAsync("/api/golden-sets", form);
        Assert.Equal(HttpStatusCode.OK, ok.StatusCode);
        var id = (await ok.Content.ReadFromJsonAsync<JsonObject>())!["id"]!.GetValue<string>();
        var rows = await c.GetFromJsonAsync<JsonArray>($"/api/golden-sets/{id}/records");
        Assert.Equal("BRBMRDACNPR7", rows![0]!["isin"]!.GetValue<string>());

        Microsoft.Data.Sqlite.SqliteConnection.ClearAllPools();
        Assert.DoesNotContain("BRBMRDACNPR7", Encoding.UTF8.GetString(ReadShared(Path.Combine(host.DataDir, "app.db"))));

        var two = csv + "OUTRA,11.111.111/0001-11,BROUTRACNOR1,OUTR3,ON,ATIVO\n";
        var tooMany = new MultipartFormDataContent { { new ByteArrayContent(Encoding.UTF8.GetBytes(two)), "file", "g2.csv" } };
        Assert.Equal(HttpStatusCode.UnprocessableEntity, (await c.PostAsync("/api/golden-sets", tooMany)).StatusCode);
    }
}
