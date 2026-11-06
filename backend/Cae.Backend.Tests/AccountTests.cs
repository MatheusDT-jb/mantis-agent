using System.Collections.Concurrent;
using System.Net;
using System.Net.Http.Json;
using System.Text;
using System.Text.Json.Nodes;
using Cae.Backend.Infrastructure;
using Cae.Backend.Infrastructure.Email;
using Cae.Backend.Infrastructure.Security;
using Cae.Data;
using Microsoft.AspNetCore.WebUtilities;
using Microsoft.EntityFrameworkCore;
using Microsoft.Extensions.DependencyInjection;
using Microsoft.Extensions.DependencyInjection.Extensions;

namespace Cae.Backend.Tests;

/// <summary>Accounts, password recovery, GitHub linking and the Mantis OAuth device flow (planning/12 U1 + U3).</summary>
[Collection("api")]
public class AccountTests
{
    private const string Password = "a quiet harbor waits at seven";

    private sealed class CapturedEmails : IEmailSender
    {
        public ConcurrentQueue<EmailMessage> Sent { get; } = new();
        public bool DeliversEmail => true;
        public Task SendAsync(EmailMessage message, CancellationToken ct = default) { Sent.Enqueue(message); return Task.CompletedTask; }

        public async Task<EmailMessage> WaitForAsync(Func<EmailMessage, bool> match)
        {
            for (var i = 0; i < 100; i++)
            {
                if (Sent.FirstOrDefault(match) is { } m) return m;
                await Task.Delay(50);
            }
            throw new TimeoutException("Email not sent");
        }
    }

    /// <summary>GitHub's /user endpoint: every token is the account with id 4242.</summary>
    private sealed class FakeGitHub : HttpMessageHandler
    {
        protected override Task<HttpResponseMessage> SendAsync(HttpRequestMessage request, CancellationToken ct) =>
            Task.FromResult(new HttpResponseMessage(HttpStatusCode.OK)
            {
                Content = new StringContent("""{"id":4242,"login":"octo","name":"Octo Cat","avatar_url":"https://avatars.example/octo.png"}""",
                    Encoding.UTF8, "application/json"),
            });
    }

    private static ApiHost Host(CapturedEmails? emails = null) => new(services: s =>
    {
        if (emails is not null) s.Replace(ServiceDescriptor.Singleton<IEmailSender>(emails));
        s.AddHttpClient<Infrastructure.GitHubClient>().ConfigurePrimaryHttpMessageHandler(() => new FakeGitHub());
    });

    /// <summary>A browser: keeps the session cookie and sends the UI's CSRF header.</summary>
    private static HttpClient Browser(ApiHost host)
    {
        var c = host.Factory.CreateClient();
        c.DefaultRequestHeaders.Add("X-CAE-Client", "web");
        return c;
    }

    private static async Task<HttpClient> SignedUpAsync(ApiHost host, string email = "ana@example.com", string name = "Ana Souza")
    {
        var c = Browser(host);
        var r = await c.PostAsJsonAsync("/api/auth/signup", new { name, email, password = Password, lang = "en" });
        Assert.Equal(HttpStatusCode.OK, r.StatusCode);
        return c;
    }

    private static async Task<JsonObject> Json(HttpResponseMessage r) => (await r.Content.ReadFromJsonAsync<JsonObject>())!;

    private static string Code(JsonObject o) => o["code"]?.GetValue<string>() ?? "";

    [Fact]
    public async Task Sign_up_signs_in_and_the_rules_are_enforced()
    {
        using var host = Host();
        using var c = await SignedUpAsync(host);

        var me = await c.GetFromJsonAsync<JsonObject>("/api/auth/me");
        Assert.True(me!["authenticated"]!.GetValue<bool>());
        Assert.Equal("ana@example.com", me["account"]!["email"]!.GetValue<string>());
        Assert.Equal("Ana Souza", me["account"]!["name"]!.GetValue<string>());
        Assert.False(me["github"]!["linked"]!.GetValue<bool>());
        Assert.Equal(HttpStatusCode.OK, (await c.GetAsync("/api/runs")).StatusCode);

        using var other = Browser(host);
        var taken = await other.PostAsJsonAsync("/api/auth/signup", new { name = "X", email = "ANA@example.com", password = Password });
        Assert.Equal(HttpStatusCode.Conflict, taken.StatusCode);
        Assert.Equal("email_taken", Code(await Json(taken)));

        foreach (var (password, code) in new[] { ("short", "password_too_short"), ("password1234", "password_too_common"),
                     ("aaaaaaaaaaaaaaaa", "password_too_common"), ("bruno.lima-secret-phrase", "password_has_email") })
        {
            var r = await other.PostAsJsonAsync("/api/auth/signup", new { name = "Bruno", email = "bruno.lima@example.com", password });
            Assert.Equal(HttpStatusCode.BadRequest, r.StatusCode);
            Assert.Equal(code, Code(await Json(r)));
        }
        Assert.Equal("invalid_email", Code(await Json(await other.PostAsJsonAsync("/api/auth/signup", new { name = "B", email = "not-an-email", password = Password }))));

        // Without the UI's header, a cookie-style POST is refused (CSRF guard).
        using var noHeader = host.Factory.CreateClient();
        Assert.Equal(HttpStatusCode.BadRequest, (await noHeader.PostAsJsonAsync("/api/auth/login", new { email = "ana@example.com", password = Password })).StatusCode);
    }

    [Fact]
    public async Task Breached_guessable_and_personal_passwords_are_refused()
    {
        using var host = Host();
        using var c = Browser(host);
        foreach (var (password, code) in new[]
                 {
                     ("wtfwtfwtf123", "password_too_common"),                  // in the breached-password list
                     ("correct horse battery staple", "password_too_common"),  // a famous passphrase (listed without spaces)
                     ("P@ssw0rd2026!", "password_too_common"),                 // leetspeak common word + digits/symbols
                     ("Dragon123456", "password_too_common"),
                     ("Mantis2026!!!", "password_too_common"),                 // the service's name
                     ("abcabcabcabc", "password_too_common"),                  // repeated block
                     ("2026-2026-2026", "password_too_common"),
                     ("Bruno2026!!!!", "password_has_name"),                   // the account's own name
                 })
        {
            var r = await c.PostAsJsonAsync("/api/auth/signup", new { name = "Bruno Lima", email = "b.lima@example.com", password });
            Assert.True(r.StatusCode == HttpStatusCode.BadRequest, $"{password}: {r.StatusCode}");
            Assert.Equal(code, Code(await Json(r)));
        }
        foreach (var good in new[] { "a quiet harbor waits at seven", "Lima beans grow by the old fence", "x7#Qm2!vRt9&Lp" })
        {
            using var fresh = Browser(host);
            var r = await fresh.PostAsJsonAsync("/api/auth/signup", new { name = "Bruno Lima", email = $"{Guid.NewGuid():N}@example.com", password = good });
            Assert.True(r.StatusCode == HttpStatusCode.OK, $"{good}: {await r.Content.ReadAsStringAsync()}");
        }
    }

    [Fact]
    public async Task Password_hashes_are_encrypted_at_rest_and_older_hashes_are_upgraded_at_sign_in()
    {
        using var host = Host();
        (await SignedUpAsync(host)).Dispose();
        using (var scope = host.Factory.Services.CreateScope())
        {
            var db = scope.ServiceProvider.GetRequiredService<CaeDbContext>();
            Assert.All(await EncryptionMigrationTests.RawPasswordHashesAsync(db), h => Assert.StartsWith(FieldEncryption.Prefix, h));
            var user = await db.Users.SingleAsync();
            Assert.Equal(AccountRules.HashIterations, Iterations(user.PasswordHash!));

            // An account whose hash was made with fewer iterations (the old default) signs in and gets the stronger hash.
            user.PasswordHash = new Microsoft.AspNetCore.Identity.PasswordHasher<User>().HashPassword(user, Password);
            Assert.Equal(100_000, Iterations(user.PasswordHash));
            await db.SaveChangesAsync();
        }
        using var c = Browser(host);
        Assert.Equal(HttpStatusCode.OK, (await c.PostAsJsonAsync("/api/auth/login", new { email = "ana@example.com", password = Password })).StatusCode);
        using (var scope = host.Factory.Services.CreateScope())
        {
            var db = scope.ServiceProvider.GetRequiredService<CaeDbContext>();
            Assert.Equal(AccountRules.HashIterations, Iterations((await db.Users.AsNoTracking().SingleAsync()).PasswordHash!));
        }
        Assert.True((await c.GetFromJsonAsync<JsonObject>("/api/auth/me"))!["authenticated"]!.GetValue<bool>());
    }

    [Fact]
    public async Task With_email_confirmation_sign_up_never_reveals_an_account_and_the_link_activates_it()
    {
        var emails = new CapturedEmails();
        using var host = new ApiHost(new() { ["Cae__RequireEmailConfirmation"] = "true" },
            services: s => s.Replace(ServiceDescriptor.Singleton<IEmailSender>(emails)));
        const string email = "ana@example.com";
        using var c = Browser(host);

        var first = await c.PostAsJsonAsync("/api/auth/signup", new { name = "Ana Souza", email, password = Password, lang = "en" });
        Assert.Equal(HttpStatusCode.OK, first.StatusCode);
        var firstBody = await Json(first);
        Assert.True(firstBody["pending"]!.GetValue<bool>());
        Assert.False((await c.GetFromJsonAsync<JsonObject>("/api/auth/me"))!["authenticated"]!.GetValue<bool>());
        await emails.WaitForAsync(m => m.To == email && m.Subject == "Mantis: confirm your email");

        // Before confirming: the right password is refused, and a new link is sent.
        var early = await c.PostAsJsonAsync("/api/auth/login", new { email, password = Password });
        Assert.Equal(HttpStatusCode.Forbidden, early.StatusCode);
        Assert.Equal("email_not_confirmed", Code(await Json(early)));
        await WaitForCountAsync(() => emails.Sent.Count(m => m.Subject == "Mantis: confirm your email"), 2);
        var link = emails.Sent.Last(m => m.Subject == "Mantis: confirm your email").TextBody.Split('\n').Select(l => l.Trim())
            .First(l => l.Contains("confirm=1"));
        var q = QueryHelpers.ParseQuery(new Uri(link).Query);
        Assert.Equal(email, q["email"].ToString());

        // A wrong token and an unknown email get the same answer.
        foreach (var (e, token) in new[] { (email, "not-a-token"), ("nobody@example.com", q["token"].ToString()) })
        {
            var bad = await c.PostAsJsonAsync("/api/auth/email/confirm", new { email = e, token });
            Assert.Equal(HttpStatusCode.BadRequest, bad.StatusCode);
            Assert.Equal("invalid_confirm_link", Code(await Json(bad)));
        }
        Assert.Equal(HttpStatusCode.OK, (await c.PostAsJsonAsync("/api/auth/email/confirm", new { email, token = q["token"].ToString() })).StatusCode);
        Assert.Equal(HttpStatusCode.OK, (await c.PostAsJsonAsync("/api/auth/login", new { email, password = Password })).StatusCode);
        Assert.True((await c.GetFromJsonAsync<JsonObject>("/api/auth/me"))!["authenticated"]!.GetValue<bool>());

        // Signing up again with that email: the same answer as a new account, the owner is told by email, no second account.
        using var other = Browser(host);
        var again = await other.PostAsJsonAsync("/api/auth/signup", new { name = "Someone Else", email, password = "another quiet harbor at night", lang = "en" });
        Assert.Equal(HttpStatusCode.OK, again.StatusCode);
        Assert.Equal(firstBody.ToJsonString(), (await Json(again)).ToJsonString());
        await emails.WaitForAsync(m => m.To == email && m.Subject == "Mantis: you already have an account");
        Assert.False((await other.GetFromJsonAsync<JsonObject>("/api/auth/me"))!["authenticated"]!.GetValue<bool>());
        using (var scope = host.Factory.Services.CreateScope())
            Assert.Equal(1, await scope.ServiceProvider.GetRequiredService<CaeDbContext>().Users.CountAsync());

        // Password rules are still reported, whatever the email.
        var weak = await other.PostAsJsonAsync("/api/auth/signup", new { name = "Someone Else", email, password = "password1234" });
        Assert.Equal("password_too_common", Code(await Json(weak)));
    }

    private static async Task WaitForCountAsync(Func<int> count, int atLeast)
    {
        for (var i = 0; i < 100 && count() < atLeast; i++) await Task.Delay(50);
        Assert.True(count() >= atLeast, $"expected at least {atLeast}, got {count()}");
    }

    /// <summary>Identity's V3 hash: 0x01, PRF (uint32 BE), iteration count (uint32 BE), salt size, salt, subkey.</summary>
    private static int Iterations(string hash)
    {
        var b = Convert.FromBase64String(hash);
        Assert.Equal(0x01, b[0]);
        Assert.Equal(2, System.Buffers.Binary.BinaryPrimitives.ReadInt32BigEndian(b.AsSpan(1))); // HMAC-SHA512
        return System.Buffers.Binary.BinaryPrimitives.ReadInt32BigEndian(b.AsSpan(5));
    }

    [Fact]
    public async Task Sign_in_locks_out_after_five_failures()
    {
        using var host = Host();
        (await SignedUpAsync(host)).Dispose();
        using var c = Browser(host);

        var unknown = await c.PostAsJsonAsync("/api/auth/login", new { email = "nobody@example.com", password = Password });
        Assert.Equal(HttpStatusCode.Unauthorized, unknown.StatusCode);
        Assert.Equal("invalid_credentials", Code(await Json(unknown)));

        for (var i = 1; i <= 4; i++)
            Assert.Equal(HttpStatusCode.Unauthorized, (await c.PostAsJsonAsync("/api/auth/login", new { email = "ana@example.com", password = "wrong password " + i })).StatusCode);
        var fifth = await c.PostAsJsonAsync("/api/auth/login", new { email = "ana@example.com", password = "wrong password 5" });
        Assert.Equal(HttpStatusCode.TooManyRequests, fifth.StatusCode);
        Assert.Equal("locked_out", Code(await Json(fifth)));
        // Even the right password waits for the lockout to end.
        Assert.Equal(HttpStatusCode.TooManyRequests, (await c.PostAsJsonAsync("/api/auth/login", new { email = "ana@example.com", password = Password })).StatusCode);
        Assert.False((await c.GetFromJsonAsync<JsonObject>("/api/auth/me"))!["authenticated"]!.GetValue<bool>());
    }

    [Fact]
    public async Task Password_reset_by_email_signs_out_everywhere_and_the_link_works_once()
    {
        var emails = new CapturedEmails();
        using var host = Host(emails);
        using var session = await SignedUpAsync(host);
        using var anonymous = Browser(host);

        Assert.Equal(HttpStatusCode.OK, (await anonymous.PostAsJsonAsync("/api/auth/password/forgot", new { email = "nobody@example.com" })).StatusCode);
        Assert.Equal(HttpStatusCode.OK, (await anonymous.PostAsJsonAsync("/api/auth/password/forgot", new { email = "ana@example.com", lang = "pt" })).StatusCode);
        var mail = await emails.WaitForAsync(m => m.Subject.Contains("redefinir"));
        Assert.Equal("ana@example.com", mail.To);
        Assert.DoesNotContain(emails.Sent, m => m.To == "nobody@example.com");

        var link = mail.TextBody.Split('\n').Select(l => l.Trim()).First(l => l.StartsWith("http://localhost:5173/?reset=1", StringComparison.Ordinal));
        var q = QueryHelpers.ParseQuery(new Uri(link).Query);
        var token = q["token"].ToString();
        Assert.Equal("ana@example.com", q["email"].ToString());

        var weak = await anonymous.PostAsJsonAsync("/api/auth/password/reset", new { email = "ana@example.com", token, password = "password1234" });
        Assert.Equal("password_too_common", Code(await Json(weak)));
        const string newPassword = "a brand new sentence to remember";
        Assert.Equal(HttpStatusCode.OK, (await anonymous.PostAsJsonAsync("/api/auth/password/reset", new { email = "ana@example.com", token, password = newPassword, lang = "pt" })).StatusCode);
        await emails.WaitForAsync(m => m.Subject.Contains("senha alterada"));

        // The old browser session is gone (security stamp), the old password too, the link can't be reused.
        Assert.False((await session.GetFromJsonAsync<JsonObject>("/api/auth/me"))!["authenticated"]!.GetValue<bool>());
        Assert.Equal(HttpStatusCode.Unauthorized, (await anonymous.PostAsJsonAsync("/api/auth/login", new { email = "ana@example.com", password = Password })).StatusCode);
        Assert.Equal(HttpStatusCode.OK, (await anonymous.PostAsJsonAsync("/api/auth/login", new { email = "ana@example.com", password = newPassword })).StatusCode);
        var reused = await anonymous.PostAsJsonAsync("/api/auth/password/reset", new { email = "ana@example.com", token, password = "yet another long sentence" });
        Assert.Equal("invalid_token", Code(await Json(reused)));
    }

    [Fact]
    public async Task Changing_the_password_keeps_this_session_and_signs_out_the_others()
    {
        using var host = Host(new CapturedEmails());
        using var first = await SignedUpAsync(host);
        using var second = Browser(host);
        Assert.Equal(HttpStatusCode.OK, (await second.PostAsJsonAsync("/api/auth/login", new { email = "ana@example.com", password = Password })).StatusCode);

        var wrong = await first.PostAsJsonAsync("/api/auth/password/change", new { currentPassword = "not it at all", newPassword = "the next long sentence" });
        Assert.Equal("wrong_password", Code(await Json(wrong)));
        Assert.Equal(HttpStatusCode.OK, (await first.PostAsJsonAsync("/api/auth/password/change", new { currentPassword = Password, newPassword = "the next long sentence" })).StatusCode);

        Assert.True((await first.GetFromJsonAsync<JsonObject>("/api/auth/me"))!["authenticated"]!.GetValue<bool>());
        Assert.False((await second.GetFromJsonAsync<JsonObject>("/api/auth/me"))!["authenticated"]!.GetValue<bool>());
    }

    private sealed class Cli(ApiHost host) : IDisposable
    {
        public HttpClient Http { get; } = host.Factory.CreateClient();

        public async Task<JsonObject> StartAsync(string scope = "offline_access runs:read telemetry:read") =>
            await Json(await Http.PostAsync("/oauth/device", new FormUrlEncodedContent(new Dictionary<string, string>
            {
                ["client_id"] = MantisOAuth.CliClientId, ["scope"] = scope,
            })));

        public Task<HttpResponseMessage> PollAsync(string deviceCode) => Http.PostAsync("/oauth/token", new FormUrlEncodedContent(new Dictionary<string, string>
        {
            ["grant_type"] = "urn:ietf:params:oauth:grant-type:device_code", ["device_code"] = deviceCode, ["client_id"] = MantisOAuth.CliClientId,
        }));

        public Task<HttpResponseMessage> RefreshAsync(string refreshToken) => Http.PostAsync("/oauth/token", new FormUrlEncodedContent(new Dictionary<string, string>
        {
            ["grant_type"] = "refresh_token", ["refresh_token"] = refreshToken, ["client_id"] = MantisOAuth.CliClientId,
        }));

        public HttpClient WithBearer(string token)
        {
            var c = host.Factory.CreateClient();
            c.DefaultRequestHeaders.Authorization = new System.Net.Http.Headers.AuthenticationHeaderValue("Bearer", token);
            return c;
        }

        public void Dispose() => Http.Dispose();
    }

    private static Task<HttpResponseMessage> DecideAsync(HttpClient browser, string userCode, bool approve) =>
        browser.PostAsync("/api/oauth/verify", new FormUrlEncodedContent(new Dictionary<string, string>
        {
            ["user_code"] = userCode, ["approve"] = approve ? "true" : "false",
        }));

    [Fact]
    public async Task Device_flow_gives_the_cli_scoped_tokens_that_refresh_and_revoke()
    {
        using var host = Host();
        using var browser = await SignedUpAsync(host);
        using var cli = new Cli(host);

        var device = await cli.StartAsync();
        var userCode = device["user_code"]!.GetValue<string>();
        Assert.Matches("^[BCDFGHJKLMNPQRSTVWXZ]{4}-[BCDFGHJKLMNPQRSTVWXZ]{4}$", userCode);
        var deviceCode = device["device_code"]!.GetValue<string>();
        Assert.Equal("http://localhost:5173/device", device["verification_uri"]!.GetValue<string>());
        Assert.StartsWith("http://localhost:5173/device?user_code=", device["verification_uri_complete"]!.GetValue<string>());

        var pending = await cli.PollAsync(deviceCode);
        Assert.Equal(HttpStatusCode.BadRequest, pending.StatusCode);
        Assert.Equal("authorization_pending", (await Json(pending))["error"]!.GetValue<string>());

        // The /device page: look the code up (shows client and scopes), then approve.
        Assert.Equal("invalid_code", Code(await Json(await browser.GetAsync("/api/oauth/verify?user_code=BBBB-CCCC"))));
        var described = await Json(await browser.GetAsync($"/api/oauth/verify?user_code={Uri.EscapeDataString(userCode)}"));
        Assert.Equal("Mantis CLI", described["clientName"]!.GetValue<string>());
        Assert.Contains("runs:read", described["scopes"]!.AsArray().Select(s => s!.GetValue<string>()));
        var approved = await DecideAsync(browser, userCode, approve: true);
        Assert.Equal(HttpStatusCode.OK, approved.StatusCode);
        Assert.True((await Json(approved))["ok"]!.GetValue<bool>());

        var tokens = await Json(await cli.PollAsync(deviceCode));
        var access = tokens["access_token"]!.GetValue<string>();
        var refresh = tokens["refresh_token"]!.GetValue<string>();
        Assert.InRange(tokens["expires_in"]!.GetValue<int>(), 86_000, 86_400);

        // The token acts as the account, within its scopes.
        using (var api = cli.WithBearer(access))
        {
            var me = await api.GetFromJsonAsync<JsonObject>("/api/auth/me");
            Assert.Equal("ana@example.com", me!["account"]!["email"]!.GetValue<string>());
            Assert.Equal(HttpStatusCode.OK, (await api.GetAsync("/api/runs")).StatusCode);
            var upload = await api.PostAsync($"/api/runs/{Guid.NewGuid()}/documents", new MultipartFormDataContent());
            Assert.Equal(HttpStatusCode.Forbidden, upload.StatusCode);
            Assert.Equal("documents:write", (await Json(upload))["required"]!.GetValue<string>());
            // A device can't approve devices or link GitHub: those are browser-session only.
            Assert.Equal(HttpStatusCode.Unauthorized, (await api.GetAsync("/api/oauth/verify")).StatusCode);
            Assert.Equal(HttpStatusCode.Unauthorized, (await api.PostAsync("/api/github/device/start", null)).StatusCode);
        }

        // Refresh rotates the refresh token; the new access token works.
        var refreshed = await Json(await cli.RefreshAsync(refresh));
        var refresh2 = refreshed["refresh_token"]!.GetValue<string>();
        Assert.NotEqual(refresh, refresh2);
        using (var api = cli.WithBearer(refreshed["access_token"]!.GetValue<string>()))
            Assert.Equal(HttpStatusCode.OK, (await api.GetAsync("/api/runs")).StatusCode);

        // Connected devices lists the grant; revoking it stops every token of that device.
        var devices = (await browser.GetFromJsonAsync<JsonArray>("/api/me/devices"))!;
        var grant = Assert.Single(devices)!;
        Assert.Equal(MantisOAuth.CliClientId, grant["client"]!.GetValue<string>());
        Assert.NotNull(grant["lastUsedAt"]?.GetValue<string>());
        Assert.Equal(HttpStatusCode.OK, (await browser.DeleteAsync($"/api/me/devices/{grant["id"]!.GetValue<string>()}")).StatusCode);
        using (var api = cli.WithBearer(refreshed["access_token"]!.GetValue<string>()))
            Assert.Equal(HttpStatusCode.Unauthorized, (await api.GetAsync("/api/runs")).StatusCode);
        Assert.Equal(HttpStatusCode.BadRequest, (await cli.RefreshAsync(refresh2)).StatusCode);
        Assert.Empty((await browser.GetFromJsonAsync<JsonArray>("/api/me/devices"))!);
    }

    [Fact]
    public async Task Denied_codes_end_the_flow_and_used_codes_cannot_be_approved_again()
    {
        using var host = Host();
        using var browser = await SignedUpAsync(host);
        using var cli = new Cli(host);

        var device = await cli.StartAsync();
        var userCode = device["user_code"]!.GetValue<string>();
        Assert.Equal(HttpStatusCode.OK, (await DecideAsync(browser, userCode, approve: false)).StatusCode);
        var denied = await cli.PollAsync(device["device_code"]!.GetValue<string>());
        Assert.Equal("access_denied", (await Json(denied))["error"]!.GetValue<string>());
        Assert.Equal("invalid_code", Code(await Json(await DecideAsync(browser, userCode, approve: true))));

        // An approved code entered again is treated as leaked: OpenIddict revokes that device's grant.
        var second = await cli.StartAsync();
        var secondCode = second["user_code"]!.GetValue<string>();
        await DecideAsync(browser, secondCode, approve: true);
        var access = (await Json(await cli.PollAsync(second["device_code"]!.GetValue<string>())))["access_token"]!.GetValue<string>();
        using var api = cli.WithBearer(access);
        Assert.Equal(HttpStatusCode.OK, (await api.GetAsync("/api/runs")).StatusCode);
        Assert.Equal("invalid_code", Code(await Json(await browser.GetAsync($"/api/oauth/verify?user_code={secondCode}"))));
        Assert.Equal(HttpStatusCode.Unauthorized, (await api.GetAsync("/api/runs")).StatusCode);
    }

    [Fact]
    public async Task Password_change_and_logout_revoke_cli_tokens()
    {
        using var host = Host(new CapturedEmails());
        using var browser = await SignedUpAsync(host);
        using var cli = new Cli(host);

        async Task<(string Access, string Refresh)> SignInCliAsync()
        {
            var d = await cli.StartAsync();
            await DecideAsync(browser, d["user_code"]!.GetValue<string>(), approve: true);
            var t = await Json(await cli.PollAsync(d["device_code"]!.GetValue<string>()));
            return (t["access_token"]!.GetValue<string>(), t["refresh_token"]!.GetValue<string>());
        }

        // mantis -logout: RFC 7009 revocation of the refresh token signs the whole device out.
        var (firstAccess, refresh) = await SignInCliAsync();
        var revoke = await cli.Http.PostAsync("/oauth/revoke", new FormUrlEncodedContent(new Dictionary<string, string>
        {
            ["token"] = refresh, ["token_type_hint"] = "refresh_token", ["client_id"] = MantisOAuth.CliClientId,
        }));
        Assert.Equal(HttpStatusCode.OK, revoke.StatusCode);
        Assert.Equal(HttpStatusCode.BadRequest, (await cli.RefreshAsync(refresh)).StatusCode);
        using (var first = cli.WithBearer(firstAccess))
            Assert.Equal(HttpStatusCode.Unauthorized, (await first.GetAsync("/api/runs")).StatusCode);
        Assert.Empty((await browser.GetFromJsonAsync<JsonArray>("/api/me/devices"))!);

        var (access, _) = await SignInCliAsync();
        using var api = cli.WithBearer(access);
        Assert.Equal(HttpStatusCode.OK, (await api.GetAsync("/api/runs")).StatusCode);
        Assert.Equal(HttpStatusCode.OK, (await browser.PostAsJsonAsync("/api/auth/password/change", new { currentPassword = Password, newPassword = "the next long sentence" })).StatusCode);
        Assert.Equal(HttpStatusCode.Unauthorized, (await api.GetAsync("/api/runs")).StatusCode);
    }

    [Fact]
    public async Task Linking_github_takes_over_a_pre_account_user_and_is_unique()
    {
        using var host = Host();
        Guid legacyId;
        using (var scope = host.Factory.Services.CreateScope())
        {
            var db = scope.ServiceProvider.GetRequiredService<CaeDbContext>();
            var legacy = new User { GitHubId = 4242, GitHubLogin = "octo", SettingsJson = """{"pipelineMode":"copilot"}""" };
            db.Users.Add(legacy);
            await db.SaveChangesAsync();
            legacyId = legacy.Id;
        }

        using var ana = await SignedUpAsync(host);
        var linked = await Json(await ana.PostAsJsonAsync("/api/github/pat", new { token = "github_pat_example" }));
        Assert.Equal("authorized", linked["status"]!.GetValue<string>());
        var me = await ana.GetFromJsonAsync<JsonObject>("/api/auth/me");
        Assert.True(me!["github"]!["linked"]!.GetValue<bool>());
        Assert.Equal("octo", me["github"]!["login"]!.GetValue<string>());
        Assert.Equal("https://avatars.example/octo.png", me["github"]!["avatarUrl"]!.GetValue<string>());

        using (var scope = host.Factory.Services.CreateScope())
        {
            var db = scope.ServiceProvider.GetRequiredService<CaeDbContext>();
            Assert.Null(await db.Users.FindAsync(legacyId));
            var account = await db.Users.SingleAsync(u => u.Email == "ana@example.com");
            Assert.Contains("copilot", account.SettingsJson);
        }

        using var bruno = await SignedUpAsync(host, "bruno@example.com", "Bruno");
        var taken = await bruno.PostAsJsonAsync("/api/github/pat", new { token = "github_pat_example" });
        Assert.Equal(HttpStatusCode.Conflict, taken.StatusCode);
        Assert.Equal("github_taken", Code(await Json(taken)));
        Assert.Equal("classic_pat", Code(await Json(await bruno.PostAsJsonAsync("/api/github/pat", new { token = "ghp_classic" }))));
        Assert.Equal("github_not_linked", Code(await Json(await bruno.PostAsync("/api/github/recheck", null))));

        Assert.Equal(HttpStatusCode.OK, (await ana.PostAsync("/api/github/unlink", null)).StatusCode);
        Assert.False((await ana.GetFromJsonAsync<JsonObject>("/api/auth/me"))!["github"]!["linked"]!.GetValue<bool>());
        Assert.Equal(HttpStatusCode.OK, (await bruno.PostAsJsonAsync("/api/github/pat", new { token = "github_pat_example" })).StatusCode);
    }

    [Fact]
    public async Task Deleting_the_account_needs_the_password_and_removes_it()
    {
        using var host = Host();
        using var c = await SignedUpAsync(host);
        using var cli = new Cli(host);
        var d = await cli.StartAsync();
        await DecideAsync(c, d["user_code"]!.GetValue<string>(), approve: true);
        var access = (await Json(await cli.PollAsync(d["device_code"]!.GetValue<string>())))["access_token"]!.GetValue<string>();

        var wrong = await c.SendAsync(new HttpRequestMessage(HttpMethod.Delete, "/api/auth/account") { Content = JsonContent.Create(new { password = "nope nope nope" }) });
        Assert.Equal("wrong_password", Code(await Json(wrong)));
        var deleted = await c.SendAsync(new HttpRequestMessage(HttpMethod.Delete, "/api/auth/account") { Content = JsonContent.Create(new { password = Password }) });
        Assert.Equal(HttpStatusCode.OK, deleted.StatusCode);

        Assert.False((await c.GetFromJsonAsync<JsonObject>("/api/auth/me"))!["authenticated"]!.GetValue<bool>());
        using (var api = cli.WithBearer(access))
            Assert.Equal(HttpStatusCode.Unauthorized, (await api.GetAsync("/api/runs")).StatusCode);
        using var again = Browser(host);
        Assert.Equal(HttpStatusCode.Unauthorized, (await again.PostAsJsonAsync("/api/auth/login", new { email = "ana@example.com", password = Password })).StatusCode);
        using var scope = host.Factory.Services.CreateScope();
        Assert.False(await scope.ServiceProvider.GetRequiredService<CaeDbContext>().Users.AnyAsync());
    }
}
