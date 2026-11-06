using Microsoft.EntityFrameworkCore.Storage.ValueConversion;

namespace Cae.Data;

/// <summary>Encrypts/decrypts one column value. The backend plugs in an AES-GCM implementation keyed by the master key.</summary>
public interface IFieldCipher
{
    string Encrypt(string plaintext, string purpose);
    string Decrypt(string stored, string purpose);
}

/// <summary>
/// Application-level column encryption (planning/10 §1.4). Values are stored as <c>enc:v1:&lt;keyId&gt;:&lt;base64&gt;</c>.
/// The cipher is set once by the backend at startup; EF builds the model once per process, so the converters read it
/// from here instead of capturing a DbContext instance. Without a cipher (design-time migrations) values pass through.
/// </summary>
public static class FieldEncryption
{
    public const string Prefix = "enc:v1:";

    public static IFieldCipher? Cipher { get; set; }

    public static bool IsEncrypted(string? value) => value is not null && value.StartsWith(Prefix, StringComparison.Ordinal);

    public static string Protect(string value, string purpose) => Cipher is { } c ? c.Encrypt(value, purpose) : value;

    /// <summary>Plaintext written before encryption was enabled is returned as is until the migration job rewrites it.</summary>
    public static string Unprotect(string value, string purpose)
    {
        if (!IsEncrypted(value)) return value;
        if (Cipher is not { } c)
            throw new InvalidOperationException("An encrypted column was read but no master key is configured (Cae:Encryption:MasterKey)");
        return c.Decrypt(value, purpose);
    }
}

/// <summary>Data classes: each one gets its own derived key and is bound to it as associated data.</summary>
public static class DataClass
{
    public const string Documents = "documents";
    public const string Golden = "golden";
    public const string Outputs = "outputs";
    public const string Derived = "derived";
    public const string Audit = "audit";
    public const string Mcp = "mcp";
    public const string Accounts = "accounts";
}

public sealed class EncryptedConverter(string purpose)
    : ValueConverter<string, string>(v => FieldEncryption.Protect(v, purpose), v => FieldEncryption.Unprotect(v, purpose));
