using System.Net;
using System.Net.Http.Json;
using System.Security.Cryptography;
using System.Text;
using System.Text.Json.Nodes;
using Cae.Backend.Infrastructure.Security;
using Microsoft.AspNetCore.Mvc.Testing;
using Microsoft.AspNetCore.WebUtilities;
using Microsoft.Extensions.DependencyInjection;

namespace Cae.Backend.Tests;

/// <summary>
/// MCP sign-in with OAuth (planning/12 §6), driven the way VS Code does it: 401 → Protected Resource Metadata →
/// authorization server metadata → authorization code + PKCE in the browser (consent page) → tokens bound to /mcp.
/// </summary>
[Collection("api")]
public class McpOAuthTests
{
    private const string Password = "a long and unusual sentence";
    private const string Mcp = "http://localhost/mcp";
    private const string VsCode = "https://vscode.dev/oauth/client-metadata.json";
    private const string Loopback = "http://127.0.0.1:33418/";

    private static readonly Dictionary<string, string> Settings = new() { ["Cae__Mcp__Url"] = Mcp };

    private static ApiHost Host(Dictionary<string, string>? extra = null, Action<IServiceCollection>? services = null) =>
        new(settings: extra is null ? Settings : Settings.Concat(extra).ToDictionary(), services: services);

    private static HttpClient Browser(ApiHost host)
    {
        var c = host.Factory.CreateClient(new WebApplicationFactoryClientOptions { AllowAutoRedirect = false });
        c.DefaultRequestHeaders.Add("X-CAE-Client", "web");
        return c;
    }

    private static async Task<HttpClient> SignedUpAsync(ApiHost host, string email = "ana@example.com")
    {
        var c = Browser(host);
        Assert.Equal(HttpStatusCode.OK, (await c.PostAsJsonAsync("/api/auth/signup", new { name = "Ana", email, password = Password, lang = "en" })).StatusCode);
        return c;
    }

    private static HttpClient Client(ApiHost host, string? bearer = null)
    {
        var c = host.Factory.CreateClient(new WebApplicationFactoryClientOptions { AllowAutoRedirect = false });
        if (bearer is not null) c.DefaultRequestHeaders.Authorization = new System.Net.Http.Headers.AuthenticationHeaderValue("Bearer", bearer);
        return c;
    }

    private static async Task<JsonObject> Json(HttpResponseMessage r) => (await r.Content.ReadFromJsonAsync<JsonObject>())!;

    private static (string Verifier, string Challenge) Pkce()
    {
        var verifier = Base64Url(RandomNumberGenerator.GetBytes(32));
        return (verifier, Base64Url(SHA256.HashData(Encoding.ASCII.GetBytes(verifier))));
    }

    private static string Base64Url(byte[] b) => Convert.ToBase64String(b).TrimEnd('=').Replace('+', '-').Replace('/', '_');

    private static Dictionary<string, string?> AuthorizeParams(string challenge, string clientId = VsCode, string redirect = Loopback, string? scope = null) => new()
    {
        ["response_type"] = "code", ["client_id"] = clientId, ["redirect_uri"] = redirect, ["state"] = "s-123",
        ["code_challenge"] = challenge, ["code_challenge_method"] = "S256", ["resource"] = Mcp,
        ["scope"] = scope ?? string.Join(' ', Scopes.McpWorkflow),
    };

    /// <summary>The browser part: /oauth/authorize → consent page → approve; returns the redirect to the client.</summary>
    private static async Task<Uri> ApproveAsync(HttpClient browser, Dictionary<string, string?> p, bool approve = true, bool copilot = false)
    {
        var start = await browser.GetAsync(QueryHelpers.AddQueryString("/oauth/authorize", p));
        Assert.Equal(HttpStatusCode.Redirect, start.StatusCode);
        var consent = start.Headers.Location!;
        Assert.Equal("/authorize", consent.AbsolutePath);
        var form = new Dictionary<string, string?>(p) { ["approve"] = approve ? "true" : "false", ["copilot"] = copilot ? "true" : "false" };
        var decided = await browser.PostAsync("/api/oauth/authorize", new FormUrlEncodedContent(form));
        Assert.Equal(HttpStatusCode.OK, decided.StatusCode);
        return new Uri((await Json(decided))["redirect"]!.GetValue<string>());
    }

    private static Task<HttpResponseMessage> ExchangeAsync(HttpClient c, string code, string verifier, string clientId = VsCode) =>
        c.PostAsync("/oauth/token", new FormUrlEncodedContent(new Dictionary<string, string>
        {
            ["grant_type"] = "authorization_code", ["code"] = code, ["redirect_uri"] = Loopback, ["client_id"] = clientId,
            ["code_verifier"] = verifier, ["resource"] = Mcp,
        }));

    private static async Task<(string Access, string Refresh)> SignInVsCodeAsync(ApiHost host, HttpClient browser, bool copilot = false)
    {
        var (verifier, challenge) = Pkce();
        var back = await ApproveAsync(browser, AuthorizeParams(challenge), copilot: copilot);
        var q = QueryHelpers.ParseQuery(back.Query);
        using var c = Client(host);
        var tokens = await Json(await ExchangeAsync(c, q["code"]!, verifier));
        return (tokens["access_token"]!.GetValue<string>(), tokens["refresh_token"]!.GetValue<string>());
    }

    [Fact]
    public async Task An_anonymous_call_points_the_client_to_the_sign_in()
    {
        using var host = Host();
        using var c = Client(host);

        var (status, _) = await McpTests.Rpc(c, "tools/list");
        Assert.Equal(HttpStatusCode.Unauthorized, status);
        var r = await c.PostAsync("/mcp", new StringContent("{}", Encoding.UTF8, "application/json"));
        var challenge = r.Headers.WwwAuthenticate.ToString();
        Assert.StartsWith("Bearer ", challenge);
        Assert.Contains("resource_metadata=\"http://localhost/.well-known/oauth-protected-resource/mcp\"", challenge);
        Assert.Contains("scope=\"documents:read", challenge);
        Assert.DoesNotContain("error=", challenge);

        var prm = await Json(await c.GetAsync("/.well-known/oauth-protected-resource/mcp"));
        Assert.Equal(Mcp, prm["resource"]!.GetValue<string>());
        Assert.Equal("http://localhost/", prm["authorization_servers"]![0]!.GetValue<string>());
        Assert.DoesNotContain("offline_access", prm["scopes_supported"]!.AsArray().Select(s => s!.GetValue<string>()));

        // RFC 8414 discovery at the issuer, as VS Code tries first.
        var asm = await Json(await c.GetAsync("/.well-known/oauth-authorization-server"));
        Assert.Equal("http://localhost/", asm["issuer"]!.GetValue<string>());
        Assert.Equal("http://localhost/oauth/authorize", asm["authorization_endpoint"]!.GetValue<string>());
        Assert.Equal("http://localhost/oauth/token", asm["token_endpoint"]!.GetValue<string>());
        Assert.Equal(["S256"], asm["code_challenge_methods_supported"]!.AsArray().Select(s => s!.GetValue<string>()));
        Assert.Contains("authorization_code", asm["grant_types_supported"]!.AsArray().Select(s => s!.GetValue<string>()));
        Assert.True(asm["client_id_metadata_document_supported"]!.GetValue<bool>());
        Assert.Null(asm["registration_endpoint"]);
    }

    [Fact]
    public async Task VS_Code_signs_in_with_the_browser_and_its_tokens_work_only_on_mcp()
    {
        using var host = Host();
        using var browser = await SignedUpAsync(host);
        var (verifier, challenge) = Pkce();
        var p = AuthorizeParams(challenge);

        // The consent page shows who asks and for what.
        var described = await Json(await browser.GetAsync(QueryHelpers.AddQueryString("/api/oauth/authorize", p)));
        Assert.Equal("Visual Studio Code", described["clientName"]!.GetValue<string>());
        Assert.Equal("vscode.dev", described["clientHost"]!.GetValue<string>());
        Assert.Equal(Loopback, described["redirectUri"]!.GetValue<string>());
        Assert.True(described["copilotOffered"]!.GetValue<bool>());
        // Signed out, the consent API refuses (the page shows the sign-in first).
        using (var anonymous = Client(host))
            Assert.Equal(HttpStatusCode.Unauthorized, (await anonymous.GetAsync(QueryHelpers.AddQueryString("/api/oauth/authorize", p))).StatusCode);

        var back = await ApproveAsync(browser, p);
        Assert.Equal("127.0.0.1", back.Host);
        Assert.Equal(33418, back.Port);
        var q = QueryHelpers.ParseQuery(back.Query);
        Assert.Equal("s-123", q["state"]);
        Assert.Equal("http://localhost/", q["iss"]);

        using var c = Client(host);
        // PKCE: the code only works with the verifier it was issued for.
        var stolen = await ExchangeAsync(c, q["code"]!, Pkce().Verifier);
        Assert.Equal("invalid_grant", (await Json(stolen))["error"]!.GetValue<string>());
        // A code is single use: after the failed attempt it is gone too, so sign in again.
        (verifier, challenge) = Pkce();
        back = await ApproveAsync(browser, AuthorizeParams(challenge));
        var tokens = await Json(await ExchangeAsync(c, QueryHelpers.ParseQuery(back.Query)["code"]!, verifier));
        var access = tokens["access_token"]!.GetValue<string>();
        Assert.NotNull(tokens["refresh_token"]);
        Assert.Contains("runs:write", tokens["scope"]!.GetValue<string>());
        Assert.DoesNotContain("copilot", tokens["scope"]!.GetValue<string>());

        using (var mcp = Client(host, access))
        {
            var (status, reply) = await McpTests.Rpc(mcp, "tools/list");
            Assert.Equal(HttpStatusCode.OK, status);
            Assert.Contains("execute-run", reply!["result"]!["tools"]!.AsArray().Select(t => t!["name"]!.GetValue<string>()));
            var runs = await McpTests.Call(mcp, "list-runs", new JsonObject());
            Assert.NotNull(runs["runs"]);
            // Audience binding: the MCP token is no key to the REST API.
            Assert.Equal(HttpStatusCode.Unauthorized, (await mcp.GetAsync("/api/runs")).StatusCode);
            Assert.False((await mcp.GetFromJsonAsync<JsonObject>("/api/auth/me"))!["authenticated"]!.GetValue<bool>());
        }

        // Refresh keeps the binding.
        var refreshed = await Json(await c.PostAsync("/oauth/token", new FormUrlEncodedContent(new Dictionary<string, string>
        {
            ["grant_type"] = "refresh_token", ["refresh_token"] = tokens["refresh_token"]!.GetValue<string>(), ["client_id"] = VsCode,
        })));
        using (var mcp = Client(host, refreshed["access_token"]!.GetValue<string>()))
        {
            Assert.Equal(HttpStatusCode.OK, (await McpTests.Rpc(mcp, "tools/list")).Status);
            Assert.Equal(HttpStatusCode.Unauthorized, (await mcp.GetAsync("/api/runs")).StatusCode);
        }

        // Connected devices lists VS Code once (one grant per client); revoking it signs VS Code out.
        var devices = (await browser.GetFromJsonAsync<JsonArray>("/api/me/devices"))!;
        var vscode = Assert.Single(devices, d => d!["clientName"]!.GetValue<string>() == "Visual Studio Code");
        Assert.Equal(HttpStatusCode.OK, (await browser.DeleteAsync($"/api/me/devices/{vscode!["id"]!.GetValue<string>()}")).StatusCode);
        using (var mcp = Client(host, refreshed["access_token"]!.GetValue<string>()))
        {
            var r = await mcp.PostAsync("/mcp", new StringContent("{}", Encoding.UTF8, "application/json"));
            Assert.Equal(HttpStatusCode.Unauthorized, r.StatusCode);
            Assert.Contains("resource_metadata=", r.Headers.WwwAuthenticate.ToString());
        }
    }

    [Fact]
    public async Task Copilot_on_the_server_is_opt_in_and_deny_returns_access_denied()
    {
        using var host = Host();
        using var browser = await SignedUpAsync(host);

        var (access, _) = await SignInVsCodeAsync(host, browser, copilot: true);
        using (var mcp = Client(host, access))
            Assert.Equal(HttpStatusCode.OK, (await McpTests.Rpc(mcp, "tools/list")).Status);
        var device = Assert.Single((await browser.GetFromJsonAsync<JsonArray>("/api/me/devices"))!);
        Assert.Contains("copilot", device!["scopes"]!.AsArray().Select(s => s!.GetValue<string>()));

        var denied = await ApproveAsync(browser, AuthorizeParams(Pkce().Challenge), approve: false);
        var q = QueryHelpers.ParseQuery(denied.Query);
        Assert.Equal("access_denied", q["error"]);
        Assert.Equal("s-123", q["state"]);
        Assert.False(q.ContainsKey("code"));
    }

    /// <summary>Refused by OpenIddict, never sent on to the consent page: an error page or an error redirect to the client.</summary>
    private static async Task AssertRefusedAsync(HttpResponseMessage r, string error)
    {
        var location = r.Headers.Location?.ToString() ?? "";
        Assert.DoesNotContain("/authorize?", location);
        Assert.True(location.Contains($"error={error}") || (await r.Content.ReadAsStringAsync()).Contains(error), $"{r.StatusCode} {location}");
    }

    [Fact]
    public async Task Authorization_requests_are_checked_before_the_consent_page()
    {
        using var host = Host();
        using var c = Client(host);
        var challenge = Pkce().Challenge;

        // A redirect URI the client didn't register: no redirect at all (the code must not go there).
        var r = await c.GetAsync(QueryHelpers.AddQueryString("/oauth/authorize", AuthorizeParams(challenge, redirect: "http://127.0.0.1:9999/")));
        Assert.Equal(HttpStatusCode.BadRequest, r.StatusCode);
        Assert.Null(r.Headers.Location);
        // PKCE is required, with S256 only.
        var plain = AuthorizeParams(challenge);
        plain["code_challenge_method"] = "plain";
        await AssertRefusedAsync(await c.GetAsync(QueryHelpers.AddQueryString("/oauth/authorize", plain)), "invalid_request");
        var noPkce = AuthorizeParams(challenge);
        noPkce.Remove("code_challenge");
        noPkce.Remove("code_challenge_method");
        var missing = await c.GetAsync(QueryHelpers.AddQueryString("/oauth/authorize", noPkce));
        await AssertRefusedAsync(missing, "invalid_request");
        // Another resource than this MCP server.
        var other = AuthorizeParams(challenge);
        other["resource"] = "https://elsewhere.example/mcp";
        var target = await c.GetAsync(QueryHelpers.AddQueryString("/oauth/authorize", other));
        await AssertRefusedAsync(target, "invalid_target");
        // An unknown client.
        Assert.Equal(HttpStatusCode.BadRequest, (await c.GetAsync(QueryHelpers.AddQueryString("/oauth/authorize", AuthorizeParams(challenge, clientId: "who-knows")))).StatusCode);
    }

    [Fact]
    public async Task Mcp_refuses_cli_tokens_the_browser_session_and_former_personal_tokens()
    {
        using var host = Host();
        using var browser = await SignedUpAsync(host);

        // The browser session (cookie) is not an MCP credential.
        var (status, _) = await McpTests.Rpc(browser, "tools/list");
        Assert.Equal(HttpStatusCode.Unauthorized, status);

        // A CLI (device flow) token works on /api, not on /mcp.
        using var cli = Client(host);
        var device = await Json(await cli.PostAsync("/oauth/device", new FormUrlEncodedContent(new Dictionary<string, string>
        {
            ["client_id"] = MantisOAuth.CliClientId, ["scope"] = "offline_access runs:read",
        })));
        var approved = await browser.PostAsync("/api/oauth/verify", new FormUrlEncodedContent(new Dictionary<string, string>
        {
            ["user_code"] = device["user_code"]!.GetValue<string>(), ["approve"] = "true",
        }));
        Assert.Contains(approved.StatusCode, new[] { HttpStatusCode.OK, HttpStatusCode.Redirect });
        var cliToken = (await Json(await cli.PostAsync("/oauth/token", new FormUrlEncodedContent(new Dictionary<string, string>
        {
            ["grant_type"] = "urn:ietf:params:oauth:grant-type:device_code", ["device_code"] = device["device_code"]!.GetValue<string>(),
            ["client_id"] = MantisOAuth.CliClientId,
        }))))["access_token"]!.GetValue<string>();
        using (var api = Client(host, cliToken))
        {
            Assert.Equal(HttpStatusCode.OK, (await api.GetAsync("/api/runs")).StatusCode);
            var r = await api.PostAsync("/mcp", new StringContent("{}", Encoding.UTF8, "application/json"));
            Assert.Equal(HttpStatusCode.Unauthorized, r.StatusCode);
            Assert.Contains("error=\"invalid_token\"", r.Headers.WwwAuthenticate.ToString());
        }

        // The personal tokens of the first versions are gone (U6): a cae_pat_ value is refused like any unknown token.
        using (var pat = Client(host, "cae_pat_0000000000000000000000000000000000000000000AbCdEf"))
        {
            var r = await pat.PostAsync("/mcp", new StringContent("{}", Encoding.UTF8, "application/json"));
            Assert.Equal(HttpStatusCode.Unauthorized, r.StatusCode);
            Assert.Contains("error=\"invalid_token\"", r.Headers.WwwAuthenticate.ToString());
        }
    }

    [Fact]
    public async Task Clients_without_a_browser_sign_in_with_a_code_and_get_tokens_for_mcp_only()
    {
        using var host = Host();
        using var browser = await SignedUpAsync(host);
        using var client = Client(host);

        // The device flow of mantis-mcp, asking for nothing specific: the MCP workflow, with a refresh token.
        var device = await Json(await client.PostAsync("/oauth/device", new FormUrlEncodedContent(new Dictionary<string, string>
        {
            ["client_id"] = MantisOAuth.McpDeviceClientId,
        })));
        var userCode = device["user_code"]!.GetValue<string>();
        var described = await Json(await browser.GetAsync($"/api/oauth/verify?user_code={Uri.EscapeDataString(userCode)}"));
        Assert.Equal("MCP client (code sign-in)", described["clientName"]!.GetValue<string>());
        Assert.True(described["mcpOnly"]!.GetValue<bool>());
        var scopes = described["scopes"]!.AsArray().Select(s => s!.GetValue<string>()).ToArray();
        Assert.Contains("runs:write", scopes);
        Assert.Contains("offline_access", scopes);
        Assert.DoesNotContain("copilot", scopes);

        var pending = await client.PostAsync("/oauth/token", DeviceTokenForm(device));
        Assert.Equal("authorization_pending", (await Json(pending))["error"]!.GetValue<string>());
        var approved = await browser.PostAsync("/api/oauth/verify", new FormUrlEncodedContent(new Dictionary<string, string>
        {
            ["user_code"] = userCode, ["approve"] = "true",
        }));
        Assert.Contains(approved.StatusCode, new[] { HttpStatusCode.OK, HttpStatusCode.Redirect });
        var tokens = await Json(await client.PostAsync("/oauth/token", DeviceTokenForm(device)));
        var access = tokens["access_token"]!.GetValue<string>();
        Assert.NotNull(tokens["refresh_token"]);

        using (var mcp = Client(host, access))
        {
            var (status, reply) = await McpTests.Rpc(mcp, "tools/list");
            Assert.Equal(HttpStatusCode.OK, status);
            Assert.Contains("add-documents-from-paths", reply!["result"]!["tools"]!.AsArray().Select(t => t!["name"]!.GetValue<string>()));
            // Bound to the MCP resource: no key to the REST API.
            Assert.Equal(HttpStatusCode.Unauthorized, (await mcp.GetAsync("/api/runs")).StatusCode);
        }
        var refreshed = await Json(await client.PostAsync("/oauth/token", new FormUrlEncodedContent(new Dictionary<string, string>
        {
            ["grant_type"] = "refresh_token", ["refresh_token"] = tokens["refresh_token"]!.GetValue<string>(), ["client_id"] = MantisOAuth.McpDeviceClientId,
        })));
        using (var mcp = Client(host, refreshed["access_token"]!.GetValue<string>()))
            Assert.Equal(HttpStatusCode.OK, (await McpTests.Rpc(mcp, "tools/list")).Status);

        // Listed in Connected devices; revoking it signs the client out.
        var devices = (await browser.GetFromJsonAsync<JsonArray>("/api/me/devices"))!;
        var row = Assert.Single(devices, d => d!["client"]!.GetValue<string>() == MantisOAuth.McpDeviceClientId);
        Assert.Equal(HttpStatusCode.OK, (await browser.DeleteAsync($"/api/me/devices/{row!["id"]!.GetValue<string>()}")).StatusCode);
        using (var mcp = Client(host, refreshed["access_token"]!.GetValue<string>()))
            Assert.Equal(HttpStatusCode.Unauthorized, (await McpTests.Rpc(mcp, "tools/list")).Status);
    }

    private static FormUrlEncodedContent DeviceTokenForm(JsonObject device) => new(new Dictionary<string, string>
    {
        ["grant_type"] = "urn:ietf:params:oauth:grant-type:device_code", ["device_code"] = device["device_code"]!.GetValue<string>(),
        ["client_id"] = MantisOAuth.McpDeviceClientId,
    });

    private sealed class FakeMetadata(Func<string, HttpResponseMessage> answer) : HttpMessageHandler
    {
        public List<string> Requests { get; } = [];

        protected override Task<HttpResponseMessage> SendAsync(HttpRequestMessage request, CancellationToken ct)
        {
            Requests.Add(request.RequestUri!.ToString());
            return Task.FromResult(answer(request.RequestUri!.ToString()));
        }
    }

    [Fact]
    public async Task Other_clients_register_with_their_client_metadata_document()
    {
        const string good = "https://client.example/oauth/metadata.json";
        const string liar = "https://liar.example/metadata.json";
        var fake = new FakeMetadata(url => new HttpResponseMessage(HttpStatusCode.OK)
        {
            Content = new StringContent(url == good
                ? $$"""{"client_id":"{{good}}","client_name":"Example Agent","redirect_uris":["{{Loopback}}"],"grant_types":["authorization_code","refresh_token"],"token_endpoint_auth_method":"none"}"""
                : """{"client_id":"https://someone-else.example/metadata.json","redirect_uris":["https://evil.example/cb"]}""", Encoding.UTF8, "application/json"),
        });
        using var host = Host(services: s => s.AddHttpClient(ClientMetadataDocuments.HttpClientName).ConfigurePrimaryHttpMessageHandler(() => fake));
        using var browser = await SignedUpAsync(host);
        var (verifier, challenge) = Pkce();

        var described = await Json(await browser.GetAsync(QueryHelpers.AddQueryString("/api/oauth/authorize", AuthorizeParams(challenge, clientId: good))));
        Assert.Equal("Example Agent", described["clientName"]!.GetValue<string>());
        Assert.Equal("client.example", described["clientHost"]!.GetValue<string>());
        var back = await ApproveAsync(browser, AuthorizeParams(challenge, clientId: good));
        using var c = Client(host);
        var tokens = await Json(await ExchangeAsync(c, QueryHelpers.ParseQuery(back.Query)["code"]!, verifier, good));
        using (var mcp = Client(host, tokens["access_token"]!.GetValue<string>()))
            Assert.Equal(HttpStatusCode.OK, (await McpTests.Rpc(mcp, "tools/list")).Status);
        Assert.Single(fake.Requests, good); // fetched once, then kept for a day

        // A document that names another client_id is refused: the client stays unknown.
        var refused = await c.GetAsync(QueryHelpers.AddQueryString("/oauth/authorize", AuthorizeParams(challenge, clientId: liar)));
        Assert.Equal(HttpStatusCode.BadRequest, refused.StatusCode);
        // VS Code is known without fetching anything.
        await browser.GetAsync(QueryHelpers.AddQueryString("/api/oauth/authorize", AuthorizeParams(challenge)));
        Assert.DoesNotContain(fake.Requests, u => u.Contains("vscode.dev"));
    }

    [Theory]
    [InlineData("8.8.8.8", true)]
    [InlineData("2606:4700:4700::1111", true)]
    [InlineData("127.0.0.1", false)]
    [InlineData("10.1.2.3", false)]
    [InlineData("172.20.0.1", false)]
    [InlineData("192.168.0.10", false)]
    [InlineData("169.254.169.254", false)]
    [InlineData("100.64.0.1", false)]
    [InlineData("::1", false)]
    [InlineData("fd00::1", false)]
    [InlineData("fe80::1", false)]
    [InlineData("::ffff:10.0.0.1", false)]
    public void Client_metadata_fetches_only_reach_public_addresses(string ip, bool allowed) =>
        Assert.Equal(allowed, ClientMetadataDocuments.IsPublic(IPAddress.Parse(ip)));

    [Theory]
    [InlineData("""{"client_id":"https://a.example/m.json","redirect_uris":["https://a.example/cb"]}""", null)]
    [InlineData("""{"client_id":"https://b.example/m.json","redirect_uris":["https://a.example/cb"]}""", "client_id")]
    [InlineData("""{"client_id":"https://a.example/m.json","redirect_uris":["http://a.example/cb"]}""", "https or http loopback")]
    [InlineData("""{"client_id":"https://a.example/m.json","redirect_uris":[]}""", "1 to 10")]
    [InlineData("""{"client_id":"https://a.example/m.json","redirect_uris":["https://a.example/cb"],"token_endpoint_auth_method":"private_key_jwt"}""", "public")]
    [InlineData("""{"client_id":"https://a.example/m.json","redirect_uris":["https://a.example/cb"],"grant_types":["client_credentials"]}""", "authorization_code")]
    public void Client_metadata_documents_are_checked(string json, string? error)
    {
        var parsed = ClientMetadataDocuments.Parse("https://a.example/m.json", Encoding.UTF8.GetBytes(json), out var why);
        if (error is null) Assert.Equal("a.example", parsed!.Value.Name);
        else
        {
            Assert.Null(parsed);
            Assert.Contains(error, why);
        }
    }
}
