using System.Net;
using System.Net.Sockets;
using System.Text;
using Cae.Backend.Infrastructure.Email;
using Microsoft.Extensions.Configuration;
using Microsoft.Extensions.DependencyInjection;
using Microsoft.Extensions.Logging;
using Microsoft.Extensions.Logging.Abstractions;
using Microsoft.Extensions.Options;

namespace Cae.Backend.Tests;

/// <summary>Email sender for password recovery (planning/12 §2.2): provider choice, start-up rules, templates, real SMTP delivery.</summary>
public class EmailTests
{
    private static IConfiguration Config(params (string Key, string? Value)[] values) =>
        new ConfigurationBuilder().AddInMemoryCollection(values.Select(v => new KeyValuePair<string, string?>(v.Key, v.Value))).Build();

    [Fact]
    public void Provider_is_chosen_from_what_is_configured()
    {
        Assert.Equal("Log", EmailSetup.ResolveProvider(new EmailOptions()));
        Assert.Equal("Gmail", EmailSetup.ResolveProvider(new EmailOptions { Gmail = { Address = "a@gmail.com" } }));
        Assert.Equal("Smtp", EmailSetup.ResolveProvider(new EmailOptions { Smtp = { Host = "localhost", From = "a@b.c" } }));
        Assert.Equal("Smtp", EmailSetup.ResolveProvider(new EmailOptions { Provider = "smtp" }));
    }

    [Theory]
    [InlineData("pass word", null, null, null, true)]   // App Password
    [InlineData(null, "cid", "secret", "refresh", true)] // Workspace OAuth
    [InlineData(null, null, null, null, false)]
    [InlineData(null, "cid", null, "refresh", false)]    // OAuth without the client secret
    public void Gmail_needs_an_app_password_or_complete_oauth(string? appPassword, string? clientId, string? secret, string? refresh, bool ok)
    {
        var g = new GmailOptions { Address = "a@gmail.com", AppPassword = appPassword, OAuthClientId = clientId, OAuthClientSecret = secret, OAuthRefreshToken = refresh };
        Assert.Equal(ok, g.IsConfigured);
    }

    [Fact]
    public void Development_without_email_falls_back_to_the_log()
    {
        var sp = new ServiceCollection().AddLogging().AddMantisEmail(Config(), development: true).BuildServiceProvider();
        var sender = sp.GetRequiredService<IEmailSender>();
        Assert.IsType<LogEmailSender>(sender);
        Assert.False(sender.DeliversEmail);
    }

    [Fact]
    public void Other_modes_refuse_to_start_without_email()
    {
        var e = Assert.Throws<InvalidOperationException>(() => new ServiceCollection().AddMantisEmail(Config(), development: false));
        Assert.Contains("gmail-address", e.Message);
    }

    /// <summary>Collects every log message (the Production-style fallback must not log links).</summary>
    private sealed class CapturedLogs : ILoggerProvider
    {
        public List<string> Messages { get; } = [];
        public ILogger CreateLogger(string category) => new Logger(this);
        public void Dispose() { }

        private sealed class Logger(CapturedLogs owner) : ILogger
        {
            public IDisposable? BeginScope<TState>(TState state) where TState : notnull => null;
            public bool IsEnabled(LogLevel level) => true;
            public void Log<TState>(LogLevel level, EventId id, TState state, Exception? e, Func<TState, Exception?, string> format)
            {
                lock (owner.Messages) owner.Messages.Add(format(state, e));
            }
        }
    }

    [Fact]
    public async Task The_production_style_fallback_never_logs_the_email_or_its_link()
    {
        var logs = new CapturedLogs();
        var sp = new ServiceCollection().AddLogging(b => b.AddProvider(logs))
            .AddMantisEmail(Config(("Email:AllowLogFallback", "true")), development: false).BuildServiceProvider();
        await sp.GetRequiredService<IEmailSender>().SendAsync(
            AccountEmails.PasswordReset("ana@example.com", "Ana", "http://app/?reset=1&token=SECRET-TOKEN", "en", TimeSpan.FromHours(1)));
        var all = string.Join("\n", logs.Messages);
        Assert.Contains("a***@example.com", all);
        Assert.DoesNotContain("SECRET-TOKEN", all);
        Assert.DoesNotContain("ana@example.com", all);
    }

    [Fact]
    public async Task Development_also_writes_each_email_to_the_dev_mailbox()
    {
        var dir = Path.Combine(Path.GetTempPath(), "mantis-test-mail-" + Guid.NewGuid().ToString("N")[..8]);
        try
        {
            var sp = new ServiceCollection().AddLogging().AddMantisEmail(Config(), development: true, dataDirectory: dir).BuildServiceProvider();
            await sp.GetRequiredService<IEmailSender>().SendAsync(
                AccountEmails.ConfirmEmail("ana@example.com", "Ana", "http://app/?confirm=1&token=T", "pt", TimeSpan.FromHours(24)));
            var file = Assert.Single(Directory.GetFiles(Path.Combine(dir, EmailSetup.DevMailFolder)));
            var text = await File.ReadAllTextAsync(file);
            Assert.Contains("To: ana@example.com", text);
            Assert.Contains("Subject: Mantis: confirme o seu email", text);
            Assert.Contains("http://app/?confirm=1&token=T", text);
        }
        finally { if (Directory.Exists(dir)) Directory.Delete(dir, true); }
    }

    [Fact]
    public void An_incomplete_gmail_configuration_fails_even_in_development()
    {
        // A typo in the configuration must not silently send the reset link to the log instead of the inbox.
        Assert.Throws<InvalidOperationException>(() =>
            new ServiceCollection().AddMantisEmail(Config(("Email:Gmail:Address", "a@gmail.com")), development: true));
    }

    [Fact]
    public void Reset_email_contains_the_link_and_escapes_the_name()
    {
        var m = AccountEmails.PasswordReset("u@x.com", "<b>Ana</b>", "http://localhost:5173/reset?token=a&email=u%40x.com", "pt-BR", TimeSpan.FromHours(1));
        Assert.Equal("Mantis: redefinir a senha", m.Subject);
        Assert.Contains("http://localhost:5173/reset?token=a&email=u%40x.com", m.TextBody);
        Assert.Contains("&lt;b&gt;Ana&lt;/b&gt;", m.HtmlBody);
        Assert.DoesNotContain("<b>Ana</b>", m.HtmlBody);
        Assert.Contains("href=\"http://localhost:5173/reset?token=a&amp;email=u%40x.com\"", m.HtmlBody);
        Assert.StartsWith("Hello", AccountEmails.PasswordReset("u@x.com", null, "l", "en", TimeSpan.FromHours(1)).TextBody);
    }

    [Theory]
    [InlineData("ana@example.com", "a***@example.com")]
    [InlineData("a@example.com", "***@example.com")]
    public void Logs_mask_the_address(string email, string masked) => Assert.Equal(masked, SmtpEmailSender.Mask(email));

    [Fact]
    public async Task Smtp_sender_delivers_through_a_real_smtp_conversation()
    {
        using var server = new FakeSmtpServer();
        var options = Options.Create(new EmailOptions
        {
            Provider = "Smtp", FromName = "Mantis",
            Smtp = { Host = "127.0.0.1", Port = server.Port, Security = "None", From = "mantis@test.local" },
        });
        var sender = new SmtpEmailSender(options, new NoHttp(), NullLogger<SmtpEmailSender>.Instance);
        await sender.SendAsync(AccountEmails.PasswordReset("ana@example.com", "Ana", "http://app/reset?token=t1", "en", TimeSpan.FromHours(1)));

        var mail = await server.Received.Task.WaitAsync(TimeSpan.FromSeconds(10));
        Assert.Equal("<mantis@test.local>", mail.From);
        Assert.Equal("<ana@example.com>", mail.To);
        Assert.Contains("Subject: Mantis: reset your password", mail.Data);
        Assert.Contains("http://app/reset?token=t1", mail.Data);
    }

    private sealed class NoHttp : IHttpClientFactory
    {
        public HttpClient CreateClient(string name) => throw new InvalidOperationException("no HTTP expected");
    }

    /// <summary>Just enough SMTP (RFC 5321) for one message, no TLS.</summary>
    private sealed class FakeSmtpServer : IDisposable
    {
        public sealed record Mail(string From, string To, string Data);

        private readonly TcpListener _listener = new(IPAddress.Loopback, 0);
        public TaskCompletionSource<Mail> Received { get; } = new(TaskCreationOptions.RunContinuationsAsynchronously);
        public int Port => ((IPEndPoint)_listener.LocalEndpoint).Port;

        public FakeSmtpServer()
        {
            _listener.Start();
            _ = Task.Run(ServeAsync);
        }

        private async Task ServeAsync()
        {
            try
            {
                using var client = await _listener.AcceptTcpClientAsync();
                using var stream = client.GetStream();
                using var reader = new StreamReader(stream, Encoding.ASCII);
                await using var writer = new StreamWriter(stream, Encoding.ASCII) { NewLine = "\r\n", AutoFlush = true };
                await writer.WriteLineAsync("220 fake ESMTP");
                string from = "", to = "";
                while (await reader.ReadLineAsync() is { } line)
                {
                    var cmd = line.Length >= 4 ? line[..4].ToUpperInvariant() : line.ToUpperInvariant();
                    if (cmd is "EHLO" or "HELO") { await writer.WriteLineAsync("250-fake"); await writer.WriteLineAsync("250 8BITMIME"); }
                    else if (cmd == "MAIL") { from = line[(line.IndexOf(':') + 1)..].Split(' ')[0]; await writer.WriteLineAsync("250 OK"); }
                    else if (cmd == "RCPT") { to = line[(line.IndexOf(':') + 1)..].Split(' ')[0]; await writer.WriteLineAsync("250 OK"); }
                    else if (cmd == "DATA")
                    {
                        await writer.WriteLineAsync("354 go");
                        var data = new StringBuilder();
                        while (await reader.ReadLineAsync() is { } d && d != ".") data.AppendLine(d);
                        await writer.WriteLineAsync("250 queued");
                        Received.TrySetResult(new Mail(from, to, data.ToString()));
                    }
                    else if (cmd == "QUIT") { await writer.WriteLineAsync("221 bye"); break; }
                    else await writer.WriteLineAsync("250 OK");
                }
            }
            catch (Exception e) { Received.TrySetException(e); }
        }

        public void Dispose() => _listener.Stop();
    }
}
