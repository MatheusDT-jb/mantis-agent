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
