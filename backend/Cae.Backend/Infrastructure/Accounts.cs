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
    /// <summary>PBKDF2-HMAC-SHA512 iterations (Identity's V3 format), the OWASP 2023 recommendation.</summary>
    public const int HashIterations = 210_000;
    public static readonly TimeSpan Lockout = TimeSpan.FromMinutes(5);
    public static readonly TimeSpan ResetLinkLifetime = TimeSpan.FromHours(1);
    /// <summary>Email confirmation of a new account (its own token provider, so the link outlives a reset link).</summary>
    public static readonly TimeSpan ConfirmLinkLifetime = TimeSpan.FromHours(24);
    public const string ConfirmTokenProvider = "ConfirmEmail";
    /// <summary>Reset emails per address per hour (on top of the per-IP limit).</summary>
    public const int ResetEmailsPerHour = 3;
    public static readonly TimeSpan SessionLifetime = TimeSpan.FromDays(7);
}

/// <summary>
/// Whether new accounts confirm their email before signing in (Cae:RequireEmailConfirmation; by default on in
/// Development and wherever real email is configured). Without it, sign-up would tell anyone which emails have accounts.
/// </summary>
public sealed record EmailConfirmation(bool Required);

public sealed class ConfirmEmailTokenProviderOptions : DataProtectionTokenProviderOptions
{
    public ConfirmEmailTokenProviderOptions()
    {
        Name = AccountRules.ConfirmTokenProvider;
        TokenLifespan = AccountRules.ConfirmLinkLifetime;
    }
}

/// <summary>Email confirmation tokens: Data Protection, like reset tokens, but valid for 24 hours.</summary>
public sealed class ConfirmEmailTokenProvider(Microsoft.AspNetCore.DataProtection.IDataProtectionProvider dataProtection,
    Microsoft.Extensions.Options.IOptions<ConfirmEmailTokenProviderOptions> options, ILogger<DataProtectorTokenProvider<User>> log)
    : DataProtectorTokenProvider<User>(dataProtection, options, log);

/// <summary>The user behind a request: the cookie carries NameIdentifier, OAuth tokens carry "sub".</summary>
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

/// <summary>
/// Password checks beyond the length (planning/12 §2.1, NIST SP 800-63B §5.1.1.2): known breached or common passwords,
/// a common word with digits or symbols around it (also in leetspeak, like <c>P@ssw0rd2026!</c>), repeated or sequential
/// characters, and the account's own email or name, or the service's name.
/// </summary>
public sealed class PasswordRules : IPasswordValidator<User>
{
    /// <summary>
    /// The 72,540 entries of 12 to 64 characters (lowercased) of SecLists' <c>Pwdb_top-1000000</c> and
    /// <c>xato-net-10-million-passwords-1000000</c> (MIT, github.com/danielmiessler/SecLists), plus the common words
    /// below. Loaded once, on the first password that is set.
    /// </summary>
    private static readonly Lazy<HashSet<string>> Known = new(Load);

    /// <summary>Short common words and service names: a password that is only one of them plus digits/symbols is refused.</summary>
    private static readonly string[] CommonWords =
    [
        "password", "passw", "pass", "senha", "minhasenha", "mudar", "admin", "administrator", "root", "user", "login",
        "welcome", "letmein", "changeme", "default", "secret", "master", "qwerty", "qwertyuiop", "asdfgh", "zxcvbn",
        "iloveyou", "princess", "sunshine", "football", "baseball", "dragon", "monkey", "superman", "batman", "trustno",
        "brasil", "brazil", "flamengo", "corinthians", "palmeiras", "saopaulo", "abc", "abcd", "abcdef",
        "mantis", "btg", "pactual", "btgpactual", "case", "teste", "test",
    ];

    private static readonly string[] Sequences =
        ["01234567890123456789", "98765432109876543210", "abcdefghijklmnopqrstuvwxyz", "zyxwvutsrqponmlkjihgfedcba",
         "qwertyuiopasdfghjklzxcvbnm", "1qaz2wsx3edc4rfv5tgb6yhn", "1q2w3e4r5t6y7u8i9o0p"];

    private static HashSet<string> Load()
    {
        var set = new HashSet<string>(CommonWords, StringComparer.Ordinal);
        using var stream = typeof(PasswordRules).Assembly.GetManifestResourceStream("Cae.CommonPasswords.txt.gz")
            ?? throw new InvalidOperationException("The common-password list is missing from the build");
        using var reader = new StreamReader(new System.IO.Compression.GZipStream(stream, System.IO.Compression.CompressionMode.Decompress));
        while (reader.ReadLine() is { } line)
            if (line.Length > 0) set.Add(line);
        return set;
    }

    public Task<IdentityResult> ValidateAsync(UserManager<User> manager, User user, string? password)
    {
        var errors = new List<IdentityError>();
        var p = password ?? "";
        if (p.Length > AccountRules.MaxPassword)
            errors.Add(new IdentityError { Code = "PasswordTooLong", Description = $"Use at most {AccountRules.MaxPassword} characters." });
        var lower = p.Normalize(System.Text.NormalizationForm.FormKC).Trim().ToLowerInvariant();
        var compact = new string(lower.Where(c => !char.IsWhiteSpace(c)).ToArray());
        var core = Core(compact);
        if (IsCommon(lower, compact, core))
            errors.Add(new IdentityError
            {
                Code = "PasswordTooCommon",
                Description = "This password is too common or too easy to guess. A sentence you remember works well.",
            });
        var local = user.Email?.Split('@')[0].ToLowerInvariant();
        if (local is { Length: >= 4 } && (lower.Contains(local) || Unleet(compact).Contains(local)))
            errors.Add(new IdentityError { Code = "PasswordHasEmail", Description = "Don't use your email address in the password." });
        else if (NameParts(user.Name).Any(n => core == n || core == string.Concat(NameParts(user.Name))))
            errors.Add(new IdentityError { Code = "PasswordHasName", Description = "Don't build the password from your name." });
        return Task.FromResult(errors.Count == 0 ? IdentityResult.Success : IdentityResult.Failed([.. errors]));
    }

    private static bool IsCommon(string lower, string compact, string core)
    {
        var known = Known.Value;
        return known.Contains(lower) || known.Contains(compact) || known.Contains(Unleet(compact))
            || compact.Distinct().Count() < 4
            || Sequences.Any(s => s.Contains(compact))
            || IsRepeat(new string(compact.Where(char.IsLetterOrDigit).ToArray()))
            || (core.Length > 0 && (known.Contains(core) || IsRepeat(core)));
    }

    /// <summary>The letters left after leetspeak is undone and the digits/symbols around them are dropped: "P@ssw0rd2026!" → "password".</summary>
    private static string Core(string compact)
    {
        int a = 0, b = compact.Length;
        while (a < b && !char.IsLetter(compact[a]) && compact[a] != '@' && compact[a] != '$') a++;
        while (b > a && !char.IsLetter(compact[b - 1])) b--;
        return new(Unleet(compact[a..b]).Where(char.IsLetter).ToArray());
    }

    private static string Unleet(string s) => string.Create(s.Length, s, (span, src) =>
    {
        for (var i = 0; i < src.Length; i++)
            span[i] = src[i] switch { '0' => 'o', '1' => 'i', '3' => 'e', '4' => 'a', '5' => 's', '7' => 't', '@' => 'a', '$' => 's', '!' => 'i', _ => src[i] };
    });

    /// <summary>A short block repeated: "abcabcabcabc", "lolololol".</summary>
    private static bool IsRepeat(string s)
    {
        for (var n = 1; n <= s.Length / 2; n++)
            if (s.Length % n == 0 && string.Concat(Enumerable.Repeat(s[..n], s.Length / n)) == s) return true;
        return false;
    }

    private static IEnumerable<string> NameParts(string? name) =>
        (name ?? "").Normalize(System.Text.NormalizationForm.FormKC).ToLowerInvariant()
            .Split([' ', '-', '.', '_'], StringSplitOptions.RemoveEmptyEntries).Where(n => n.Length >= 3);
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
    /// Ends every device of an account: OAuth grants and their tokens (password change or reset, account deletion;
    /// planning/12 §2.2, §4.5).
    /// </summary>
    public static async Task RevokeAllAsync(IServiceProvider sp, CaeDbContext db, Guid userId, CancellationToken ct)
    {
        var subject = userId.ToString();
        await sp.GetRequiredService<IOpenIddictAuthorizationManager>().RevokeBySubjectAsync(subject, ct);
        await sp.GetRequiredService<IOpenIddictTokenManager>().RevokeBySubjectAsync(subject, ct);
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
