namespace Cae.Backend.Infrastructure.Email;

/// <summary>Sends account emails (password recovery). Plan: planning/12-accounts-oauth.md §2.2.</summary>
public interface IEmailSender
{
    /// <summary>True when emails really leave the machine (not the Development log fallback).</summary>
    bool DeliversEmail { get; }

    Task SendAsync(EmailMessage message, CancellationToken ct = default);
}

public sealed record EmailMessage(string To, string Subject, string TextBody, string? HtmlBody = null);

public class EmailOptions
{
    /// <summary>Gmail | Smtp | Log. Empty: Gmail when its address is set, otherwise Log (Development only).</summary>
    public string Provider { get; set; } = "";
    public string FromName { get; set; } = "Mantis";
    /// <summary>
    /// Write account emails to the log when no sender is configured, outside Development too. Set by the AppHost for
    /// local Production-style runs without Gmail; cloud environments leave it off and must configure a sender.
    /// </summary>
    public bool AllowLogFallback { get; set; }
    public GmailOptions Gmail { get; set; } = new();
    /// <summary>Any SMTP server (tests, local mail catchers, a company relay).</summary>
    public SmtpOptions Smtp { get; set; } = new();
}

public class GmailOptions
{
    /// <summary>The sender mailbox, e.g. mantis.notices@gmail.com.</summary>
    public string? Address { get; set; }
    /// <summary>App Password of a personal Gmail account with 2-Step Verification.</summary>
    public string? AppPassword { get; set; }
    /// <summary>OAuth 2.0 (XOAUTH2), required by Google Workspace: a Google Cloud OAuth client and a refresh token for the mailbox.</summary>
    public string? OAuthClientId { get; set; }
    public string? OAuthClientSecret { get; set; }
    public string? OAuthRefreshToken { get; set; }

    public bool UsesOAuth => !string.IsNullOrWhiteSpace(OAuthRefreshToken);
    public bool IsConfigured => !string.IsNullOrWhiteSpace(Address) && (UsesOAuth
        ? !string.IsNullOrWhiteSpace(OAuthClientId) && !string.IsNullOrWhiteSpace(OAuthClientSecret)
        : !string.IsNullOrWhiteSpace(AppPassword));
}

public class SmtpOptions
{
    public string? Host { get; set; }
    public int Port { get; set; } = 587;
    /// <summary>StartTls | SslOnConnect | None (None only for local test servers).</summary>
    public string Security { get; set; } = "StartTls";
    public string? From { get; set; }
    public string? UserName { get; set; }
    public string? Password { get; set; }

    public bool IsConfigured => !string.IsNullOrWhiteSpace(Host) && !string.IsNullOrWhiteSpace(From);
}
