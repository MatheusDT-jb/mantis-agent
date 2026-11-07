using System.Net;

namespace Cae.Backend.Infrastructure.Email;

/// <summary>The account emails, in English or Portuguese (the language chosen in the UI).</summary>
public static class AccountEmails
{
    public static EmailMessage PasswordReset(string to, string? name, string link, string lang, TimeSpan validFor)
    {
        var pt = IsPt(lang);
        var hours = Math.Max(1, (int)Math.Round(validFor.TotalHours));
        var hello = Hello(name, pt);
        var subject = pt ? "Mantis: redefinir a senha" : "Mantis: reset your password";
        var lines = pt
            ? new[] { hello, "Recebemos um pedido para redefinir a senha da sua conta Mantis.",
                $"Abra o link abaixo para escolher uma nova senha. Ele vale por {hours} hora(s) e só pode ser usado uma vez:",
                link, "Se não foi você, ignore este email: a sua senha continua a mesma." }
            : new[] { hello, "We received a request to reset the password of your Mantis account.",
                $"Open the link below to choose a new password. It's valid for {hours} hour(s) and can be used once:",
                link, "If this wasn't you, ignore this email: your password stays the same." };
        var html = $"""
            <p>{Enc(lines[0])}</p><p>{Enc(lines[1])}</p><p>{Enc(lines[2])}</p>
            <p><a href="{Enc(link)}" style="display:inline-block;padding:10px 18px;background:#1f5fbf;color:#fff;text-decoration:none;border-radius:6px">{(pt ? "Redefinir a senha" : "Reset password")}</a></p>
            <p style="color:#666;font-size:12px">{Enc(link)}</p><p>{Enc(lines[4])}</p>
            """;
        return new EmailMessage(to, subject, string.Join("\n\n", lines), html);
    }

    public static EmailMessage ConfirmEmail(string to, string? name, string link, string lang, TimeSpan validFor)
    {
        var pt = IsPt(lang);
        var hours = Math.Max(1, (int)Math.Round(validFor.TotalHours));
        var lines = pt
            ? new[] { Hello(name, pt), "Boas-vindas ao Mantis! Confirme este endereço de email para terminar de criar a sua conta.",
                $"Abra o link abaixo. Ele vale por {hours} horas; depois disso, entre no Mantis para receber um novo:",
                link, "Se você não criou uma conta, ignore este email: nada acontece sem a confirmação." }
            : new[] { Hello(name, pt), "Welcome to Mantis! Confirm this email address to finish creating your account.",
                $"Open the link below. It's valid for {hours} hours; after that, sign in to Mantis to get a new one:",
                link, "If you didn't create an account, ignore this email: nothing happens without the confirmation." };
        var html = $"""
            <p>{Enc(lines[0])}</p><p>{Enc(lines[1])}</p><p>{Enc(lines[2])}</p>
            <p><a href="{Enc(link)}" style="display:inline-block;padding:10px 18px;background:#1f5fbf;color:#fff;text-decoration:none;border-radius:6px">{(pt ? "Confirmar o email" : "Confirm email")}</a></p>
            <p style="color:#666;font-size:12px">{Enc(link)}</p><p>{Enc(lines[4])}</p>
            """;
        return new EmailMessage(to, pt ? "Mantis: confirme o seu email" : "Mantis: confirm your email", string.Join("\n\n", lines), html);
    }

    /// <summary>Sign-up with an email that already has an account: its owner is told (the page only says "check your email").</summary>
    public static EmailMessage SignUpExisting(string to, string? name, string appUrl, string lang)
    {
        var pt = IsPt(lang);
        var lines = pt
            ? new[] { Hello(name, pt), "Alguém (talvez você) tentou criar uma conta no Mantis com este email, que já tem uma conta.",
                $"Entre em {appUrl}. Se não lembrar a senha, use \"Esqueci a senha\" na tela de entrada.",
                "Se não foi você, pode ignorar este email: a sua conta não mudou." }
            : new[] { Hello(name, pt), "Someone (maybe you) tried to create a Mantis account with this email address, which already has an account.",
                $"Sign in at {appUrl}. If you don't remember the password, use \"Forgot password\" on the sign-in screen.",
                "If this wasn't you, you can ignore this email: your account was not changed." };
        return new EmailMessage(to, pt ? "Mantis: você já tem uma conta" : "Mantis: you already have an account", string.Join("\n\n", lines),
            string.Concat(lines.Select(l => $"<p>{Enc(l)}</p>")));
    }

    public static EmailMessage PasswordChanged(string to, string? name, string lang)
    {
        var pt = IsPt(lang);
        var lines = pt
            ? new[] { Hello(name, pt), "A senha da sua conta Mantis foi alterada. Por segurança, todas as sessões e dispositivos conectados foram desconectados.",
                "Se não foi você, use \"Esqueci a senha\" na tela de entrada para recuperar a conta." }
            : new[] { Hello(name, pt), "The password of your Mantis account was changed. For safety, every session and connected device was signed out.",
                "If this wasn't you, use \"Forgot password\" on the sign-in screen to recover the account." };
        return new EmailMessage(to, pt ? "Mantis: senha alterada" : "Mantis: your password was changed", string.Join("\n\n", lines),
            string.Concat(lines.Select(l => $"<p>{Enc(l)}</p>")));
    }

    private static bool IsPt(string lang) => lang.StartsWith("pt", StringComparison.OrdinalIgnoreCase);

    private static string Hello(string? name, bool pt) =>
        string.IsNullOrWhiteSpace(name) ? (pt ? "Olá," : "Hello,") : (pt ? $"Olá, {name.Trim()}," : $"Hello {name.Trim()},");

    private static string Enc(string s) => WebUtility.HtmlEncode(s);
}
