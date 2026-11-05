using System.Text;
using System.Xml.Linq;
using Microsoft.AspNetCore.DataProtection.XmlEncryption;

namespace Cae.Backend.Infrastructure.Security;

/// <summary>
/// Encrypts the ASP.NET Data Protection key ring with the master key (planning/10 §1.7, finding F5). Those keys protect the
/// users' GitHub tokens and the session cookies, so copying <c>data/keys</c> alone no longer reveals them. Same code on
/// Windows, Linux and in containers (no DPAPI or certificate needed).
/// </summary>
public sealed class MasterKeyXmlEncryptor(MasterKeyring ring) : IXmlEncryptor
{
    public const string Purpose = "dataprotection";

    public EncryptedXmlInfo Encrypt(XElement plaintextElement)
    {
        var plain = Encoding.UTF8.GetBytes(plaintextElement.ToString(SaveOptions.DisableFormatting));
        var sealedBytes = Aead.Seal(ring.Derive(ring.CurrentId, Purpose), plain, Encoding.UTF8.GetBytes(Purpose));
        var element = new XElement("encryptedSecret",
            new XComment(" Encrypted with the Mantis master key (AES-256-GCM). "),
            new XAttribute("keyId", ring.CurrentId),
            new XElement("value", Convert.ToBase64String(sealedBytes)));
        return new EncryptedXmlInfo(element, typeof(MasterKeyXmlDecryptor));
    }
}

/// <summary>Created by Data Protection through its activator, hence the <see cref="IServiceProvider"/> constructor.</summary>
public sealed class MasterKeyXmlDecryptor(IServiceProvider services) : IXmlDecryptor
{
    public XElement Decrypt(XElement encryptedElement)
    {
        var ring = services.GetRequiredService<MasterKeyring>();
        var keyId = (string?)encryptedElement.Attribute("keyId") ?? throw new InvalidOperationException("keyId missing");
        var data = Convert.FromBase64String((string?)encryptedElement.Element("value") ?? "");
        var plain = Aead.Open(ring.Derive(keyId, MasterKeyXmlEncryptor.Purpose), data, Encoding.UTF8.GetBytes(MasterKeyXmlEncryptor.Purpose));
        return XElement.Parse(Encoding.UTF8.GetString(plain));
    }
}
