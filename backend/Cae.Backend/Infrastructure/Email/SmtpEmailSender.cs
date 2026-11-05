using System.Net.Http.Json;
using System.Text.Json.Serialization;
using MailKit.Net.Smtp;
using MailKit.Security;
using Microsoft.Extensions.Options;
using MimeKit;

namespace Cae.Backend.Infrastructure.Email;

/// <summary>
/// SMTP through MailKit. Gmail: smtp.gmail.com:587 with STARTTLS, authenticated with an App Password or, for Google
/// Workspace (where Google requires OAuth since May 2025), XOAUTH2 with an access token from a refresh token.
/// </summary>
public sealed class SmtpEmailSender(IOptions<EmailOptions> options, IHttpClientFactory http, ILogger<SmtpEmailSender> log) : IEmailSender
{
    public const string GmailHost = "smtp.gmail.com";
    public const string GoogleTokenUrl = "https://oauth2.googleapis.com/token";

    public bool DeliversEmail => true;

    public async Task SendAsync(EmailMessage message, CancellationToken ct = default)
    {
        var o = options.Value;
        var gmail = EmailSetup.ResolveProvider(o) == "Gmail";
        var from = gmail ? o.Gmail.Address! : o.Smtp.From!;
        var mime = Build(message, from, o.FromName);

        using var client = new SmtpClient { Timeout = 30_000 };
        if (gmail)
        {
            await client.ConnectAsync(GmailHost, 587, SecureSocketOptions.StartTls, ct);
            if (o.Gmail.UsesOAuth)
                await client.AuthenticateAsync(new SaslMechanismOAuth2(from, await GoogleAccessTokenAsync(o.Gmail, ct)), ct);
            else
                await client.AuthenticateAsync(from, o.Gmail.AppPassword!.Replace(" ", ""), ct); // shown by Google in groups of 4
        }
        else
        {
            var security = o.Smtp.Security.ToLowerInvariant() switch
            {
                "none" => SecureSocketOptions.None,
                "sslonconnect" => SecureSocketOptions.SslOnConnect,
                _ => SecureSocketOptions.StartTls,
            };
            await client.ConnectAsync(o.Smtp.Host!, o.Smtp.Port, security, ct);
            if (!string.IsNullOrEmpty(o.Smtp.UserName)) await client.AuthenticateAsync(o.Smtp.UserName, o.Smtp.Password ?? "", ct);
        }
        await client.SendAsync(mime, ct);
        await client.DisconnectAsync(true, ct);
        log.LogInformation("Email \"{Subject}\" sent to {To} through {Provider}", message.Subject, Mask(message.To), gmail ? "Gmail" : o.Smtp.Host);
    }

    public static MimeMessage Build(EmailMessage message, string from, string fromName)
    {
        var mime = new MimeMessage();
        mime.From.Add(new MailboxAddress(fromName, from));
        mime.To.Add(MailboxAddress.Parse(message.To));
        mime.Subject = message.Subject;
        var body = new BodyBuilder { TextBody = message.TextBody, HtmlBody = message.HtmlBody };
        mime.Body = body.ToMessageBody();
        return mime;
    }

    private async Task<string> GoogleAccessTokenAsync(GmailOptions g, CancellationToken ct)
    {
        using var resp = await http.CreateClient(nameof(SmtpEmailSender)).PostAsync(GoogleTokenUrl, new FormUrlEncodedContent(new Dictionary<string, string>
        {
            ["client_id"] = g.OAuthClientId!, ["client_secret"] = g.OAuthClientSecret!,
            ["refresh_token"] = g.OAuthRefreshToken!, ["grant_type"] = "refresh_token",
        }), ct);
        var body = await resp.Content.ReadFromJsonAsync<GoogleToken>(ct);
        if (!resp.IsSuccessStatusCode || string.IsNullOrEmpty(body?.AccessToken))
            throw new InvalidOperationException($"Google refused the Gmail OAuth refresh token ({(int)resp.StatusCode} {body?.Error}).");
        return body.AccessToken;
    }

    /// <summary>a***@example.com: logs show which mailbox without exposing the address.</summary>
    public static string Mask(string email)
    {
        var at = email.IndexOf('@');
        return at <= 1 ? "***" + (at >= 0 ? email[at..] : "") : email[0] + "***" + email[at..];
    }

    private sealed record GoogleToken(
        [property: JsonPropertyName("access_token")] string? AccessToken,
        [property: JsonPropertyName("error")] string? Error);
}

/// <summary>Development fallback when no email account is configured: the message (and its link) goes to the log.</summary>
public sealed class LogEmailSender(ILogger<LogEmailSender> log) : IEmailSender
{
    public bool DeliversEmail => false;

    public Task SendAsync(EmailMessage message, CancellationToken ct = default)
    {
        log.LogWarning("Email sending is not configured (Development): email to {To}, \"{Subject}\":\n{Body}",
            message.To, message.Subject, message.TextBody);
        return Task.CompletedTask;
    }
}

public static class EmailSetup
{
    /// <summary>Gmail | Smtp | Log, from the explicit provider or from what is configured.</summary>
    public static string ResolveProvider(EmailOptions o)
    {
        if (!string.IsNullOrWhiteSpace(o.Provider)) return o.Provider.Trim() switch
        {
            var p when p.Equals("gmail", StringComparison.OrdinalIgnoreCase) => "Gmail",
            var p when p.Equals("smtp", StringComparison.OrdinalIgnoreCase) => "Smtp",
            _ => "Log",
        };
        if (!string.IsNullOrWhiteSpace(o.Gmail.Address)) return "Gmail";
        if (o.Smtp.IsConfigured) return "Smtp";
        return "Log";
    }

    /// <summary>Why the configuration can't send, or null when it can.</summary>
    public static string? Problem(EmailOptions o) => ResolveProvider(o) switch
    {
        "Gmail" when !o.Gmail.IsConfigured => "Gmail needs Email:Gmail:Address and either Email:Gmail:AppPassword (personal Gmail " +
            "with 2-Step Verification) or Email:Gmail:OAuthClientId/OAuthClientSecret/OAuthRefreshToken (Google Workspace).",
        "Smtp" when !o.Smtp.IsConfigured => "SMTP needs Email:Smtp:Host and Email:Smtp:From.",
        "Log" => "No email account is configured (Email:Gmail:Address and its App Password or OAuth settings).",
        _ => null,
    };

    /// <summary>
    /// Registers the email sender. Development may fall back to the log; other modes must send real email
    /// (planning/12-accounts-oauth.md §2.2), so a missing or incomplete configuration stops the start.
    /// </summary>
    public static IServiceCollection AddMantisEmail(this IServiceCollection services, IConfiguration config, bool development)
    {
        services.Configure<EmailOptions>(config.GetSection("Email"));
        var o = config.GetSection("Email").Get<EmailOptions>() ?? new EmailOptions();
        var problem = Problem(o);
        if (problem is null)
        {
            services.AddHttpClient(nameof(SmtpEmailSender));
            services.AddSingleton<IEmailSender, SmtpEmailSender>();
        }
        else if ((development || o.AllowLogFallback) && ResolveProvider(o) == "Log")
            services.AddSingleton<IEmailSender, LogEmailSender>();
        else
            throw new InvalidOperationException($"Email sending is required for password recovery: {problem} " +
                "Set it with: dotnet user-secrets set \"Parameters:gmail-address\" <address> --project aspire/AppHost " +
                "(and gmail-app-password), see the README.");
        return services;
    }
}
