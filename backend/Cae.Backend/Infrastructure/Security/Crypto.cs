using System.Security.Cryptography;
using System.Text;
using Cae.Data;

namespace Cae.Backend.Infrastructure.Security;

public class EncryptionOptions
{
    /// <summary>On by default. Off only for tooling (design-time migrations) and unit tests that don't need it.</summary>
    public bool Enabled { get; set; } = true;
    /// <summary>Master key (KEK). Set by the AppHost from the persisted secret parameter <c>cae-master-key</c>.</summary>
    public string? MasterKey { get; set; }
    /// <summary>Earlier master keys, still accepted for reading during a rotation (re-wrap / re-encrypt).</summary>
    public List<string> PreviousMasterKeys { get; set; } = [];
}

/// <summary>
/// Master keys of this environment (planning/10 §1.2). Each key gets a short id that is written into every envelope, so
/// data stays readable while a rotation re-wraps it. All keys used for data are derived with HKDF and a purpose label.
/// </summary>
public sealed class MasterKeyring
{
    private readonly Dictionary<string, byte[]> _keys = new(StringComparer.Ordinal);

    public string CurrentId { get; }
    public IReadOnlyCollection<string> KeyIds => _keys.Keys;

    public MasterKeyring(string currentSecret, IEnumerable<string>? previousSecrets = null)
    {
        CurrentId = Add(currentSecret);
        foreach (var s in previousSecrets ?? []) if (!string.IsNullOrWhiteSpace(s)) Add(s);
    }

    public static MasterKeyring FromOptions(EncryptionOptions o) =>
        string.IsNullOrWhiteSpace(o.MasterKey)
            ? throw new InvalidOperationException(
                "Encryption at rest needs a master key: Cae:Encryption:MasterKey is not set. The Aspire AppHost generates it "
                + "(parameter 'cae-master-key', kept in its user secrets); outside Aspire set Cae__Encryption__MasterKey.")
            : new MasterKeyring(o.MasterKey, o.PreviousMasterKeys);

    private string Add(string secret)
    {
        if (secret.Trim().Length < 32) throw new InvalidOperationException("The master key must have at least 32 characters");
        var master = HKDF.Extract(HashAlgorithmName.SHA256, Encoding.UTF8.GetBytes(secret.Trim()), "mantis-master-v1"u8.ToArray());
        var id = Convert.ToHexStringLower(HMACSHA256.HashData(master, "mantis:key-id"u8))[..10];
        _keys[id] = master;
        return id;
    }

    public bool Has(string keyId) => _keys.ContainsKey(keyId);

    public byte[] Derive(string keyId, string purpose)
    {
        if (!_keys.TryGetValue(keyId, out var master))
            throw new CryptographicException($"Data was encrypted with master key '{keyId}', which is not configured");
        return HKDF.Expand(HashAlgorithmName.SHA256, master, 32, Encoding.UTF8.GetBytes($"mantis:{purpose}:v1"));
    }

    /// <summary>Wraps a random per-blob data key (AES-GCM under the master key).</summary>
    public byte[] Wrap(byte[] dataKey, ReadOnlySpan<byte> aad) => Aead.Seal(Derive(CurrentId, "wrap"), dataKey, aad);

    public byte[] Unwrap(string keyId, byte[] wrapped, ReadOnlySpan<byte> aad) => Aead.Open(Derive(keyId, "wrap"), wrapped, aad);
}

/// <summary>AES-256-GCM with a random 96-bit nonce: output = nonce | ciphertext | tag.</summary>
public static class Aead
{
    public const int NonceSize = 12, TagSize = 16;

    public static byte[] Seal(byte[] key, ReadOnlySpan<byte> plaintext, ReadOnlySpan<byte> aad)
    {
        var output = new byte[NonceSize + plaintext.Length + TagSize];
        var nonce = output.AsSpan(0, NonceSize);
        RandomNumberGenerator.Fill(nonce);
        using var gcm = new AesGcm(key, TagSize);
        gcm.Encrypt(nonce, plaintext, output.AsSpan(NonceSize, plaintext.Length), output.AsSpan(NonceSize + plaintext.Length), aad);
        return output;
    }

    public static byte[] Open(byte[] key, ReadOnlySpan<byte> sealedData, ReadOnlySpan<byte> aad)
    {
        if (sealedData.Length < NonceSize + TagSize) throw new CryptographicException("Encrypted value is truncated");
        var len = sealedData.Length - NonceSize - TagSize;
        var plaintext = new byte[len];
        using var gcm = new AesGcm(key, TagSize);
        gcm.Decrypt(sealedData[..NonceSize], sealedData.Slice(NonceSize, len), sealedData[(NonceSize + len)..], plaintext, aad);
        return plaintext;
    }
}

/// <summary>Column cipher: <c>enc:v1:&lt;keyId&gt;:&lt;base64(nonce | ciphertext | tag)&gt;</c>, one derived key per data class.</summary>
public sealed class FieldCipher(MasterKeyring ring) : IFieldCipher
{
    private readonly Dictionary<(string, string), byte[]> _keys = new();
    private readonly Lock _gate = new();

    private byte[] KeyFor(string keyId, string purpose)
    {
        lock (_gate)
        {
            if (!_keys.TryGetValue((keyId, purpose), out var k)) _keys[(keyId, purpose)] = k = ring.Derive(keyId, $"column:{purpose}");
            return k;
        }
    }

    public string Encrypt(string plaintext, string purpose)
    {
        var sealedBytes = Aead.Seal(KeyFor(ring.CurrentId, purpose), Encoding.UTF8.GetBytes(plaintext), Encoding.UTF8.GetBytes(purpose));
        return $"{FieldEncryption.Prefix}{ring.CurrentId}:{Convert.ToBase64String(sealedBytes)}";
    }

    public string Decrypt(string stored, string purpose)
    {
        var rest = stored.AsSpan(FieldEncryption.Prefix.Length);
        var colon = rest.IndexOf(':');
        if (colon <= 0) throw new CryptographicException("Malformed encrypted value");
        var keyId = rest[..colon].ToString();
        var data = Convert.FromBase64String(rest[(colon + 1)..].ToString());
        return Encoding.UTF8.GetString(Aead.Open(KeyFor(keyId, purpose), data, Encoding.UTF8.GetBytes(purpose)));
    }

    /// <summary>Key id of an encrypted value (null for plaintext).</summary>
    public static string? KeyIdOf(string? stored)
    {
        if (!FieldEncryption.IsEncrypted(stored)) return null;
        var rest = stored![FieldEncryption.Prefix.Length..];
        var colon = rest.IndexOf(':');
        return colon > 0 ? rest[..colon] : null;
    }
}

/// <summary>
/// Keyed hash used for duplicate detection (planning/10 D4): HMAC-SHA256 of the document's SHA-256. Without encryption
/// (tests, tooling) it is the SHA-256 itself.
/// </summary>
public sealed class ContentHasher(MasterKeyring? ring)
{
    private readonly byte[]? _key = ring?.Derive(ring.CurrentId, "dedupe");

    public string Hmac(string sha256Hex) =>
        _key is null ? sha256Hex : Convert.ToHexStringLower(HMACSHA256.HashData(_key, Encoding.ASCII.GetBytes(sha256Hex)));
}
