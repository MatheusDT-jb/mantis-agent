using System.Security.Claims;
using System.Threading.Channels;
using Cae.Backend.Infrastructure.Email;
using Cae.Data;
using Microsoft.AspNetCore.Authentication;
using Microsoft.AspNetCore.Authentication.Cookies;
using Microsoft.AspNetCore.Identity;
using Microsoft.EntityFrameworkCore;
using Microsoft.Extensions.Caching.Memory;
using OpenIddict.Abstractions;

namespace Cae.Backend.Infrastructure;

/// <summary>Account rules of planning/12 §2.1–2.2.</summary>
public static class AccountRules
{
    public const int MinPassword = 12;
    public const int MaxPassword = 256;
    public const int MaxName = 100;
    public const int MaxEmail = 256;
    public const int MaxFailedSignIns = 5;
    public static readonly TimeSpan Lockout = TimeSpan.FromMinutes(5);
    public static readonly TimeSpan ResetLinkLifetime = TimeSpan.FromHours(1);
    /// <summary>Reset emails per address per hour (on top of the per-IP limit).</summary>
    public const int ResetEmailsPerHour = 3;
    public static readonly TimeSpan SessionLifetime = TimeSpan.FromDays(7);
}

/// <summary>The user behind a request: the cookie and personal tokens carry NameIdentifier, OAuth tokens carry "sub".</summary>
public static class UserClaims
{
    public const string Stamp = "cae:stamp";

    public static Guid? UserId(ClaimsPrincipal? p) =>
        Guid.TryParse(p?.FindFirstValue(ClaimTypes.NameIdentifier) ?? p?.FindFirstValue(OpenIddictConstants.Claims.Subject), out var id)
            ? id : null;

    /// <summary>The account email (audit actor, uploaded-by and started-by columns).</summary>
    public static string? Name(ClaimsPrincipal? p) =>
        p?.FindFirstValue(ClaimTypes.Name) ?? p?.FindFirstValue(OpenIddictConstants.Claims.Name);

    public static string Actor(User u) => u.Email ?? u.GitHubLogin ?? u.Id.ToString();
}

/// <summary>Password checks beyond the length (planning/12 §2.1): common, guessable or containing the email.</summary>
public sealed class PasswordRules : IPasswordValidator<User>
{
    private static readonly HashSet<string> Common = new(StringComparer.OrdinalIgnoreCase)
    {
        "password1234", "password12345", "password123456", "passwordpassword", "password1234567", "p@ssword1234", "p@ssw0rd1234",
        "123456789012", "1234567890123", "12345678901234", "123456123456", "123123123123", "111111111111", "000000000000",
        "qwertyuiopas", "qwerty123456", "qwertyuiop123", "qwertyqwerty", "1q2w3e4r5t6y", "1qaz2wsx3edc", "asdfghjklqwe",
        "iloveyou1234", "abc123456789", "abcdefghijkl", "aaaaaaaaaaaa", "letmein12345", "welcome12345", "welcome123456",
        "administrator", "admin1234567", "adminadmin12", "changeme1234", "default12345", "football1234", "baseball1234",
        "sunshine1234", "princess1234", "dragon123456", "monkey123456", "master123456", "superman1234", "trustno11234",
        "mantis123456", "mantismantis", "mantis@12345", "btgpactual123", "btgpactual1234", "btg123456789",
        "senha1234567", "senha12345678", "senhasenha12", "minhasenha123", "mudar1234567", "brasil123456",
    };

    private static readonly string[] Sequences =
        ["01234567890123456789", "98765432109876543210", "abcdefghijklmnopqrstuvwxyz", "qwertyuiopasdfghjklzxcvbnm"];

    public Task<IdentityResult> ValidateAsync(UserManager<User> manager, User user, string? password)
    {
        var errors = new List<IdentityError>();
        var p = password ?? "";
        if (p.Length > AccountRules.MaxPassword)
            errors.Add(new IdentityError { Code = "PasswordTooLong", Description = $"Use at most {AccountRules.MaxPassword} characters." });
        var lower = p.Trim().ToLowerInvariant();
        if (Common.Contains(lower) || lower.Distinct().Count() < 4 || Sequences.Any(s => s.Contains(lower)))
            errors.Add(new IdentityError
            {
                Code = "PasswordTooCommon",
                Description = "This password is too common or too easy to guess. A sentence you remember works well.",
            });
        var local = user.Email?.Split('@')[0];
        if (local is { Length: >= 4 } && lower.Contains(local.ToLowerInvariant()))
            errors.Add(new IdentityError { Code = "PasswordHasEmail", Description = "Don't use your email address in the password." });
        return Task.FromResult(errors.Count == 0 ? IdentityResult.Success : IdentityResult.Failed([.. errors]));
    }
}

/// <summary>The browser session: an HTTP-only cookie bound to the account's security stamp.</summary>
public static class AccountSession
{
    public static Task SignInAsync(HttpContext http, User user)
    {
        var identity = new ClaimsIdentity(
        [
            new Claim(ClaimTypes.NameIdentifier, user.Id.ToString()),
            new Claim(ClaimTypes.Name, UserClaims.Actor(user)),
            new Claim(UserClaims.Stamp, user.SecurityStamp ?? ""),
        ], CookieAuthenticationDefaults.AuthenticationScheme);
        return http.SignInAsync(CookieAuthenticationDefaults.AuthenticationScheme, new ClaimsPrincipal(identity),
            new AuthenticationProperties { IsPersistent = true, ExpiresUtc = DateTimeOffset.UtcNow.Add(AccountRules.SessionLifetime) });
    }

    /// <summary>
    /// Cookie check: the account still exists and its security stamp matches. A password change or reset changes the
    /// stamp, which signs out every other browser session. Cookies from before accounts (no stamp) are refused.
    /// </summary>
    public static async Task ValidateAsync(CookieValidatePrincipalContext ctx)
    {
        var stamp = ctx.Principal?.FindFirstValue(UserClaims.Stamp);
        if (UserClaims.UserId(ctx.Principal) is not { } id || string.IsNullOrEmpty(stamp)) { await RejectAsync(ctx); return; }
        var services = ctx.HttpContext.RequestServices;
        var current = await services.GetRequiredService<IMemoryCache>().GetOrCreateAsync(StampKey(id), async e =>
        {
            e.AbsoluteExpirationRelativeToNow = TimeSpan.FromSeconds(30);
            return await services.GetRequiredService<CaeDbContext>().Users.AsNoTracking()
                .Where(u => u.Id == id && u.PasswordHash != null).Select(u => u.SecurityStamp).FirstOrDefaultAsync();
        });
        if (current is null || !string.Equals(current, stamp, StringComparison.Ordinal)) await RejectAsync(ctx);
    }

    /// <summary>Drops the cached stamp so a change applies to the next request, not 30 seconds later.</summary>
    public static void Forget(IMemoryCache cache, Guid userId) => cache.Remove(StampKey(userId));

    private static string StampKey(Guid id) => $"stamp:{id}";

    private static async Task RejectAsync(CookieValidatePrincipalContext ctx)
    {
        ctx.RejectPrincipal();
        await ctx.HttpContext.SignOutAsync(CookieAuthenticationDefaults.AuthenticationScheme);
    }
}

public static class AccountGrants
{
    /// <summary>
    /// Ends every device and token of an account: OAuth grants and their tokens, and personal tokens
    /// (password change or reset, account deletion; planning/12 §2.2, §4.5).
    /// </summary>
    public static async Task RevokeAllAsync(IServiceProvider sp, CaeDbContext db, Guid userId, CancellationToken ct)
    {
        var subject = userId.ToString();
        await sp.GetRequiredService<IOpenIddictAuthorizationManager>().RevokeBySubjectAsync(subject, ct);
        await sp.GetRequiredService<IOpenIddictTokenManager>().RevokeBySubjectAsync(subject, ct);
        await db.AccessTokens.Where(t => t.UserId == userId && t.RevokedAt == null)
            .ExecuteUpdateAsync(s => s.SetProperty(t => t.RevokedAt, DateTime.UtcNow), ct);
    }
}

/// <summary>
/// Sends account emails in the background, so a request takes the same time whether or not the email exists
/// (no account discovery through timing) and an SMTP hiccup doesn't fail the request.
/// </summary>
public sealed class EmailOutbox(IEmailSender sender, ILogger<EmailOutbox> log) : BackgroundService
{
    private readonly Channel<EmailMessage> _queue =
        Channel.CreateBounded<EmailMessage>(new BoundedChannelOptions(500) { FullMode = BoundedChannelFullMode.DropWrite });

    public void Enqueue(EmailMessage message)
    {
        if (!_queue.Writer.TryWrite(message)) log.LogWarning("Email outbox full: \"{Subject}\" dropped", message.Subject);
    }

    protected override async Task ExecuteAsync(CancellationToken stoppingToken)
    {
        await foreach (var m in _queue.Reader.ReadAllAsync(stoppingToken))
        {
            try { await sender.SendAsync(m, stoppingToken); }
            catch (Exception e) when (e is not OperationCanceledException) { log.LogError(e, "Could not send the email \"{Subject}\"", m.Subject); }
        }
    }
}
