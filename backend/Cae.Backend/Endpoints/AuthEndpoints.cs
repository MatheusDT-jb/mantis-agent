using System.Net.Mail;
using Cae.Backend.Infrastructure;
using Cae.Backend.Infrastructure.Email;
using Cae.Backend.Infrastructure.Security;
using Cae.Data;
using Microsoft.AspNetCore.Authentication;
using Microsoft.AspNetCore.Authentication.Cookies;
using Microsoft.AspNetCore.Identity;
using Microsoft.AspNetCore.Mvc;
using Microsoft.Extensions.Caching.Memory;
using Microsoft.Extensions.Options;
using OpenIddict.Abstractions;

namespace Cae.Backend.Endpoints;

/// <summary>
/// Mantis accounts (planning/12 §2): email + password, open sign-up, password recovery by email. GitHub is linked
/// separately (<see cref="GitHubEndpoints"/>).
/// </summary>
public static class AuthEndpoints
{
    public const string RateLimitPolicy = "auth";

    public record SignUpRequest(string? Name, string? Email, string? Password, string? Lang);
    public record SignInRequest(string? Email, string? Password, string? Lang = null);
    public record ConfirmRequest(string? Email, string? Token);
    public record ForgotRequest(string? Email, string? Lang);
    public record ResetRequest(string? Email, string? Token, string? Password, string? Lang);
    public record ChangePasswordRequest(string? CurrentPassword, string? NewPassword, string? Lang);
    public record ProfileRequest(string? Name);
    public record DeleteRequest(string? Password);

    /// <summary>A hash to verify against when the email is unknown, so both cases take the same time (same iterations).</summary>
    private static readonly PasswordHasher<User> Hasher =
        new(Microsoft.Extensions.Options.Options.Create(new PasswordHasherOptions { IterationCount = AccountRules.HashIterations }));
    private static readonly Lazy<string> DummyHash = new(() => Hasher.HashPassword(new User(), Guid.NewGuid().ToString()));

    public static void MapAuth(this IEndpointRouteBuilder app)
    {
        var g = app.MapGroup("/api/auth").WithTags("Account");

        g.MapGet("/me", async (CurrentUser cu, CaeDbContext db, IMemoryCache cache, CancellationToken ct) =>
            cu.UserId is { } id && await db.Users.FindAsync([id], ct) is { PasswordHash: not null } user
                ? Results.Ok(Me(user, cache))
                : Results.Ok(new { authenticated = false })).AllowAnonymous();

        g.MapPost("/signup", async (SignUpRequest req, UserManager<User> users, CaeDbContext db, HttpContext http, Audit audit,
            IMemoryCache cache, EmailOutbox outbox, IOptions<CaeOptions> o, EmailConfirmation confirmation) =>
        {
            var name = (req.Name ?? "").Trim();
            var email = (req.Email ?? "").Trim();
            var password = req.Password ?? "";
            if (name.Length is 0 or > AccountRules.MaxName) return Error(400, $"Enter a name of 1 to {AccountRules.MaxName} characters.", "invalid_name");
            if (!IsEmail(email)) return Error(400, "Enter a valid email address.", "invalid_email");
            var user = new User { UserName = email, Email = email, Name = name, LockoutEnabled = true, EmailConfirmed = false };
            if (!confirmation.Required)
            {
                var created = await users.CreateAsync(user, password);
                if (!created.Succeeded) return IdentityProblem(created);
                audit.Add(email, "account.create", "User", user.Id.ToString());
                await db.SaveChangesAsync();
                await FirstSignInSetupAsync(http, user, email);
                await AccountSession.SignInAsync(http, user);
                return Results.Ok(Me(user, cache));
            }

            // With confirmation, the answer (and its timing) is the same whether or not the email has an account: the
            // password rules first, then "check your email". The owner of an existing account is told by email.
            foreach (var validator in users.PasswordValidators)
                if (await validator.ValidateAsync(users, user, password) is { Succeeded: false } invalid) return IdentityProblem(invalid);
            var lang = req.Lang ?? "en";
            var existing = await users.FindByEmailAsync(email);
            if (existing is null)
            {
                var created = await users.CreateAsync(user, password);
                if (created.Succeeded)
                {
                    audit.Add(email, "account.create", "User", user.Id.ToString());
                    await db.SaveChangesAsync();
                    await SendConfirmationAsync(users, user, outbox, o.Value, lang);
                    return Pending(email);
                }
                if (!created.Errors.Any(e => e.Code is "DuplicateEmail" or "DuplicateUserName")) return IdentityProblem(created);
                existing = await users.FindByEmailAsync(email); // signed up twice at the same moment
            }
            else Hasher.HashPassword(user, password); // the same cost as creating an account
            if (existing is { Email: { } to } && WithinMailLimit(cache, "signup", existing.Id))
            {
                if (existing.PasswordHash is not null && !existing.EmailConfirmed) await SendConfirmationAsync(users, existing, outbox, o.Value, lang);
                else outbox.Enqueue(AccountEmails.SignUpExisting(to, existing.Name, o.Value.PublicBase, lang));
            }
            return Pending(email);
        }).AllowAnonymous().RequireRateLimiting(RateLimitPolicy);

        // Confirms a new account's email (the link of AccountEmails.ConfirmEmail). The token is always checked, so the
        // answer doesn't tell whether an email has an account or is already confirmed. The person then signs in.
        g.MapPost("/email/confirm", async (ConfirmRequest req, UserManager<User> users, CaeDbContext db, HttpContext http, Audit audit) =>
        {
            var email = (req.Email ?? "").Trim();
            var user = IsEmail(email) ? await users.FindByEmailAsync(email) : null;
            if (user?.PasswordHash is null || string.IsNullOrEmpty(req.Token)) return InvalidConfirmLink();
            if (user.EmailConfirmed)
                return await users.VerifyUserTokenAsync(user, users.Options.Tokens.EmailConfirmationTokenProvider,
                    UserManager<User>.ConfirmEmailTokenPurpose, req.Token) ? Results.Ok(new { ok = true }) : InvalidConfirmLink();
            if (!(await users.ConfirmEmailAsync(user, req.Token)).Succeeded) return InvalidConfirmLink();
            audit.Add(UserClaims.Actor(user), "account.email_confirmed", "User", user.Id.ToString());
            await db.SaveChangesAsync();
            await FirstSignInSetupAsync(http, user, UserClaims.Actor(user));
            return Results.Ok(new { ok = true });
        }).AllowAnonymous().RequireRateLimiting(RateLimitPolicy);

        g.MapPost("/login", async (SignInRequest req, UserManager<User> users, CaeDbContext db, HttpContext http, Audit audit,
            IMemoryCache cache, EmailOutbox outbox, IOptions<CaeOptions> o, EmailConfirmation confirmation) =>
        {
            var email = (req.Email ?? "").Trim();
            var password = req.Password ?? "";
            var user = IsEmail(email) ? await users.FindByEmailAsync(email) : null;
            if (user is null || user.PasswordHash is null)
            {
                Hasher.VerifyHashedPassword(new User(), DummyHash.Value, password);
                return Error(401, "Email or password is incorrect.", "invalid_credentials");
            }
            if (await users.IsLockedOutAsync(user)) return LockedOut();
            if (!await users.CheckPasswordAsync(user, password))
            {
                await users.AccessFailedAsync(user);
                if (await users.IsLockedOutAsync(user))
                {
                    audit.Add(UserClaims.Actor(user), "account.locked_out", "User", user.Id.ToString());
                    await db.SaveChangesAsync();
                    return LockedOut();
                }
                return Error(401, "Email or password is incorrect.", "invalid_credentials");
            }
            await users.ResetAccessFailedCountAsync(user);
            if (confirmation.Required && !user.EmailConfirmed)
            {
                if (WithinMailLimit(cache, "confirm", user.Id)) await SendConfirmationAsync(users, user, outbox, o.Value, req.Lang ?? "en");
                return Error(403, "Confirm your email first: we sent a new confirmation link to your address.", "email_not_confirmed");
            }
            user.LastLoginAt = DateTime.UtcNow;
            audit.Add(UserClaims.Actor(user), "auth.login", "User", user.Id.ToString());
            await db.SaveChangesAsync();
            await AccountSession.SignInAsync(http, user);
            return Results.Ok(Me(user, cache));
        }).AllowAnonymous().RequireRateLimiting(RateLimitPolicy);

        g.MapPost("/logout", async (HttpContext http, CurrentUser cu, Audit audit, CaeDbContext db) =>
        {
            if (cu.UserId is { } id && http.User.Identity?.AuthenticationType == CookieAuthenticationDefaults.AuthenticationScheme)
            {
                audit.Add(cu.Login, "auth.logout", "User", id.ToString());
                await db.SaveChangesAsync();
            }
            await http.SignOutAsync(CookieAuthenticationDefaults.AuthenticationScheme);
            return Results.Ok(new { ok = true });
        }).AllowAnonymous();

        // Always the same answer, whether or not the email has an account (no account discovery).
        g.MapPost("/password/forgot", async (ForgotRequest req, UserManager<User> users, EmailOutbox outbox, IMemoryCache cache,
            IOptions<CaeOptions> o, Audit audit, CaeDbContext db) =>
        {
            var email = (req.Email ?? "").Trim();
            var user = IsEmail(email) ? await users.FindByEmailAsync(email) : null;
            if (user is { PasswordHash: not null, Email: { } to } && WithinMailLimit(cache, "reset", user.Id))
            {
                var token = await users.GeneratePasswordResetTokenAsync(user);
                var link = $"{o.Value.PublicBase}/?reset=1&email={Uri.EscapeDataString(to)}&token={Uri.EscapeDataString(token)}";
                outbox.Enqueue(AccountEmails.PasswordReset(to, user.Name, link, req.Lang ?? "en", AccountRules.ResetLinkLifetime));
                audit.Add(UserClaims.Actor(user), "account.password_reset_requested", "User", user.Id.ToString());
                await db.SaveChangesAsync();
            }
            return Results.Ok(new { ok = true });
        }).AllowAnonymous().RequireRateLimiting(RateLimitPolicy);

        g.MapPost("/password/reset", async (ResetRequest req, UserManager<User> users, CaeDbContext db, EmailOutbox outbox,
            IMemoryCache cache, Audit audit, IServiceProvider sp, HttpContext http, CancellationToken ct) =>
        {
            var email = (req.Email ?? "").Trim();
            var user = IsEmail(email) ? await users.FindByEmailAsync(email) : null;
            if (user?.PasswordHash is null || string.IsNullOrEmpty(req.Token)) return InvalidResetLink();
            var reset = await users.ResetPasswordAsync(user, req.Token, req.Password ?? "");
            if (!reset.Succeeded)
                return reset.Errors.Any(e => e.Code == "InvalidToken") ? InvalidResetLink() : IdentityProblem(reset);
            await users.ResetAccessFailedCountAsync(user);
            await users.SetLockoutEndDateAsync(user, null);
            if (!user.EmailConfirmed)
            {
                // The reset link reached the mailbox: that confirms the email too.
                user.EmailConfirmed = true;
                await users.UpdateAsync(user);
                await FirstSignInSetupAsync(http, user, UserClaims.Actor(user));
            }
            await AfterPasswordChangeAsync(user, sp, db, cache, outbox, req.Lang, "account.password_reset", audit, ct);
            return Results.Ok(new { ok = true });
        }).AllowAnonymous().RequireRateLimiting(RateLimitPolicy);

        var session = g.MapGroup("").RequireAuthorization(AuthSetup.CookieOnlyPolicy);

        session.MapPost("/password/change", async (ChangePasswordRequest req, CurrentUser cu, UserManager<User> users, CaeDbContext db,
            HttpContext http, EmailOutbox outbox, IMemoryCache cache, Audit audit, IServiceProvider sp, CancellationToken ct) =>
        {
            if (await CurrentAsync(cu, db, ct) is not { } user) return Results.Unauthorized();
            var changed = await users.ChangePasswordAsync(user, req.CurrentPassword ?? "", req.NewPassword ?? "");
            if (!changed.Succeeded) return IdentityProblem(changed);
            await AfterPasswordChangeAsync(user, sp, db, cache, outbox, req.Lang, "account.password_change", audit, ct);
            await AccountSession.SignInAsync(http, user); // this browser stays signed in with the new stamp
            return Results.Ok(new { ok = true });
        }).RequireRateLimiting(RateLimitPolicy);

        session.MapPut("/profile", async (ProfileRequest req, CurrentUser cu, CaeDbContext db, IMemoryCache cache, Audit audit, CancellationToken ct) =>
        {
            if (await CurrentAsync(cu, db, ct) is not { } user) return Results.Unauthorized();
            var name = (req.Name ?? "").Trim();
            if (name.Length is 0 or > AccountRules.MaxName) return Error(400, $"Enter a name of 1 to {AccountRules.MaxName} characters.", "invalid_name");
            if (name != user.Name)
            {
                user.Name = name;
                audit.Add(UserClaims.Actor(user), "account.profile_update", "User", user.Id.ToString());
                await db.SaveChangesAsync(ct);
            }
            return Results.Ok(Me(user, cache));
        });

        // Deletes the account and everything it owns: runs, executions, documents, golden sets and their blobs, its GitHub
        // link, settings and OAuth grants (planning/12 §3.3, 13 §4.9).
        session.MapDelete("/account", async ([FromBody] DeleteRequest req, CurrentUser cu, UserManager<User> users, CaeDbContext db, HttpContext http,
            IMemoryCache cache, Audit audit, IServiceProvider sp, IBlobStore blobs, CancellationToken ct) =>
        {
            if (await CurrentAsync(cu, db, ct) is not { } user) return Results.Unauthorized();
            if (!await users.CheckPasswordAsync(user, req.Password ?? "")) return Error(400, "The password is incorrect.", "wrong_password");
            await RunCatalog.DeleteOwnedDataAsync(db, blobs, user.Id, ct);
            await DeleteOAuthDataAsync(sp, user.Id, ct);
            var deleted = await users.DeleteAsync(user);
            if (!deleted.Succeeded) return IdentityProblem(deleted);
            AccountSession.Forget(cache, user.Id);
            cache.Remove(GitHubEndpoints.CopilotKey(user.Id));
            audit.Add(UserClaims.Actor(user), "account.delete", "User", user.Id.ToString());
            await db.SaveChangesAsync(ct);
            await http.SignOutAsync(CookieAuthenticationDefaults.AuthenticationScheme);
            return Results.Ok(new { ok = true });
        }).RequireRateLimiting(RateLimitPolicy);
    }

    /// <summary>The <c>/api/auth/me</c> shape (frontend <c>AccountMe</c>, CLI <c>current_account</c>).</summary>
    public static object Me(User user, IMemoryCache cache) => new
    {
        authenticated = true,
        account = new { id = user.Id, name = user.Name ?? "", email = user.Email ?? "", createdAt = user.CreatedAt },
        github = new { linked = user.GitHubId is not null, login = user.GitHubLogin, avatarUrl = user.AvatarUrl },
        copilot = user.GitHubId is null ? null : cache.Get<GitHubEndpoints.CopilotStatus>(GitHubEndpoints.CopilotKey(user.Id)),
    };

    public static IResult Error(int status, string message, string code) => Results.Json(new { error = message, code }, statusCode: status);

    private static IResult LockedOut() => Error(429,
        $"Too many failed attempts. Try again in {(int)AccountRules.Lockout.TotalMinutes} minutes, or reset the password.", "locked_out");

    private static IResult InvalidResetLink() =>
        Error(400, "This reset link is invalid or has expired. Ask for a new one.", "invalid_token");

    private static IResult IdentityProblem(IdentityResult r)
    {
        var codes = r.Errors.Select(e => e.Code).ToList();
        if (codes.Any(c => c is "DuplicateEmail" or "DuplicateUserName"))
            return Error(409, "An account with this email already exists. Sign in, or use Forgot password.", "email_taken");
        if (codes.Any(c => c is "InvalidEmail" or "InvalidUserName")) return Error(400, "Enter a valid email address.", "invalid_email");
        if (codes.Contains("PasswordMismatch")) return Error(400, "The current password is incorrect.", "wrong_password");
        var code = codes.FirstOrDefault(c => c.StartsWith("Password", StringComparison.Ordinal)) switch
        {
            "PasswordTooShort" => "password_too_short",
            "PasswordTooCommon" or "PasswordRequiresUniqueChars" => "password_too_common",
            "PasswordHasEmail" => "password_has_email",
            "PasswordHasName" => "password_has_name",
            "PasswordTooLong" => "password_too_long",
            _ => "invalid",
        };
        return Error(400, string.Join(" ", r.Errors.Select(e => e.Description)), code);
    }

    private static bool IsEmail(string email) =>
        email.Length is > 3 and <= AccountRules.MaxEmail && MailAddress.TryCreate(email, out var a) && a.Address == email;

    private static bool WithinMailLimit(IMemoryCache cache, string kind, Guid userId)
    {
        var key = $"{kind}-mails:{userId}";
        var sent = cache.GetOrCreate(key, e => { e.AbsoluteExpirationRelativeToNow = TimeSpan.FromHours(1); return new int[1]; })!;
        return Interlocked.Increment(ref sent[0]) <= AccountRules.ResetEmailsPerHour;
    }

    private static IResult Pending(string email) => Results.Ok(new { pending = true, email });

    private static IResult InvalidConfirmLink() =>
        Error(400, "This confirmation link is invalid or has expired. Sign in to get a new one.", "invalid_confirm_link");

    private static async Task SendConfirmationAsync(UserManager<User> users, User user, EmailOutbox outbox, CaeOptions o, string lang)
    {
        if (user.Email is not { } to) return;
        var token = await users.GenerateEmailConfirmationTokenAsync(user);
        var link = $"{o.PublicBase}/?confirm=1&email={Uri.EscapeDataString(to)}&token={Uri.EscapeDataString(token)}";
        outbox.Enqueue(AccountEmails.ConfirmEmail(to, user.Name, link, lang, AccountRules.ConfirmLinkLifetime));
    }

    /// <summary>
    /// When an account becomes usable (sign-up without confirmation, or its email confirmed): the first account takes
    /// over the data from before accounts (planning/13 §3) and every account starts with the Initial profile's samples (§4.7).
    /// </summary>
    private static async Task FirstSignInSetupAsync(HttpContext http, User user, string actor)
    {
        using (http.RequestServices.GetRequiredService<HttpOwnerScope>().AsSystem())
            await http.RequestServices.GetRequiredService<RunsMigration>().RunAsync();
        await AccountSamples.EnsureAsync(http.RequestServices, user.Id, actor);
    }

    private static async Task<User?> CurrentAsync(CurrentUser cu, CaeDbContext db, CancellationToken ct) =>
        cu.UserId is { } id ? await db.Users.FindAsync([id], ct) : null;

    /// <summary>Password changed or reset: every other session, device and token is signed out, and the owner is told.</summary>
    private static async Task AfterPasswordChangeAsync(User user, IServiceProvider sp, CaeDbContext db, IMemoryCache cache, EmailOutbox outbox,
        string? lang, string action, Audit audit, CancellationToken ct)
    {
        await AccountGrants.RevokeAllAsync(sp, db, user.Id, ct);
        AccountSession.Forget(cache, user.Id);
        if (user.Email is { } to) outbox.Enqueue(AccountEmails.PasswordChanged(to, user.Name, lang ?? "en"));
        audit.Add(UserClaims.Actor(user), action, "User", user.Id.ToString());
        await db.SaveChangesAsync(ct);
    }

    private static async Task DeleteOAuthDataAsync(IServiceProvider sp, Guid userId, CancellationToken ct)
    {
        var subject = userId.ToString();
        var tokens = sp.GetRequiredService<IOpenIddictTokenManager>();
        var authorizations = sp.GetRequiredService<IOpenIddictAuthorizationManager>();
        var tokenList = new List<object>();
        await foreach (var t in tokens.FindBySubjectAsync(subject, ct)) tokenList.Add(t);
        foreach (var t in tokenList) await tokens.DeleteAsync(t, ct);
        var authorizationList = new List<object>();
        await foreach (var a in authorizations.FindBySubjectAsync(subject, ct)) authorizationList.Add(a);
        foreach (var a in authorizationList) await authorizations.DeleteAsync(a, ct);
    }
}
