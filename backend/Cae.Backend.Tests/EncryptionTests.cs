using System.Security.Cryptography;
using System.Text;
using Cae.Backend.Infrastructure;
using Cae.Backend.Infrastructure.Security;
using Cae.Data;

namespace Cae.Backend.Tests;

/// <summary>Encryption at rest building blocks (planning/10 §1.8).</summary>
public class EncryptionTests
{
    internal const string Key = "test-master-key-0123456789-abcdefghijklmnopqrstuvwxyz-ABCDEFGHIJKLMNOP";
    private static readonly MasterKeyring Ring = new(Key);

    internal sealed class MemoryBlobStore : IBlobStore
    {
        public readonly Dictionary<string, byte[]> Blobs = new();

        public async Task PutAsync(string key, Stream content, string contentType, CancellationToken ct = default)
        {
            using var ms = new MemoryStream();
            await content.CopyToAsync(ms, ct);
            Blobs[key] = ms.ToArray();
        }

        public Task<Stream> OpenReadAsync(string key, CancellationToken ct = default) =>
            Blobs.TryGetValue(key, out var b) ? Task.FromResult<Stream>(new MemoryStream(b)) : throw new FileNotFoundException(key);

        public Task DeleteAsync(string key, CancellationToken ct = default) { Blobs.Remove(key); return Task.CompletedTask; }
    }

    private static async Task<byte[]> ReadAll(IBlobStore store, string key)
    {
        await using var s = await store.OpenReadAsync(key);
        using var ms = new MemoryStream();
        await s.CopyToAsync(ms);
        return ms.ToArray();
    }

    [Theory]
    [InlineData(0)]
    [InlineData(1)]
    [InlineData(EncryptingBlobStore.ChunkSize)]
    [InlineData(EncryptingBlobStore.ChunkSize + 1)]
    [InlineData(3 * EncryptingBlobStore.ChunkSize + 17)]
    public async Task Blob_round_trip(int size)
    {
        var inner = new MemoryBlobStore();
        var store = new EncryptingBlobStore(inner, Ring);
        var data = RandomNumberGenerator.GetBytes(size);
        await store.PutAsync("documents/x/content.pdf", new MemoryStream(data), "application/pdf");

        Assert.True(await store.IsEncryptedAsync("documents/x/content.pdf"));
        Assert.Equal(data, await ReadAll(store, "documents/x/content.pdf"));
        await using var s = await store.OpenReadAsync("documents/x/content.pdf");
        Assert.Equal(size, s.Length);
    }

    [Fact]
    public async Task Stored_blob_does_not_contain_the_plaintext()
    {
        var inner = new MemoryBlobStore();
        var store = new EncryptingBlobStore(inner, Ring);
        var text = Encoding.UTF8.GetBytes("AVISO AOS ACIONISTAS - Juros sobre o Capital Proprio " + new string('x', 1000));
        await store.PutAsync("k", new MemoryStream(text), "text/plain");
        Assert.DoesNotContain("AVISO AOS ACIONISTAS", Encoding.UTF8.GetString(inner.Blobs["k"]));
    }

    [Fact]
    public async Task Range_reads_return_the_right_bytes()
    {
        var store = new EncryptingBlobStore(new MemoryBlobStore(), Ring);
        var data = RandomNumberGenerator.GetBytes(200_000);
        await store.PutAsync("k", new MemoryStream(data), "x");
        await using var s = await store.OpenReadAsync("k");
        s.Seek(EncryptingBlobStore.ChunkSize - 10, SeekOrigin.Begin);
        var buf = new byte[100];
        s.ReadExactly(buf);
        Assert.Equal(data.AsSpan(EncryptingBlobStore.ChunkSize - 10, 100).ToArray(), buf);
        s.Seek(-5, SeekOrigin.End);
        Assert.Equal(5, s.Read(buf, 0, 100));
        Assert.Equal(data[^5..], buf[..5]);
    }

    [Fact]
    public async Task Tampering_is_detected_never_returned()
    {
        var inner = new MemoryBlobStore();
        var store = new EncryptingBlobStore(inner, Ring);
        await store.PutAsync("k", new MemoryStream(RandomNumberGenerator.GetBytes(150_000)), "x");
        var original = inner.Blobs["k"];

        var flipped = (byte[])original.Clone();
        flipped[^100] ^= 0x01;
        inner.Blobs["k"] = flipped;
        await Assert.ThrowsAnyAsync<CryptographicException>(() => ReadAll(store, "k"));

        inner.Blobs["k"] = original[..^(EncryptingBlobStore.ChunkSize / 2)]; // truncated
        await Assert.ThrowsAnyAsync<CryptographicException>(() => ReadAll(store, "k"));

        inner.Blobs["other"] = original; // moved to another key: bound to its blob key
        await Assert.ThrowsAnyAsync<CryptographicException>(() => ReadAll(store, "other"));
    }

    [Fact]
    public async Task Chunks_cannot_be_reordered()
    {
        var inner = new MemoryBlobStore();
        var store = new EncryptingBlobStore(inner, Ring);
        await store.PutAsync("k", new MemoryStream(RandomNumberGenerator.GetBytes(3 * EncryptingBlobStore.ChunkSize)), "x");
        var b = inner.Blobs["k"];
        var chunk = EncryptingBlobStore.ChunkSize + Aead.TagSize;
        var header = b.Length - 3 * chunk;
        var swapped = (byte[])b.Clone();
        Array.Copy(b, header, swapped, header + chunk, chunk);
        Array.Copy(b, header + chunk, swapped, header, chunk);
        inner.Blobs["k"] = swapped;
        await Assert.ThrowsAnyAsync<CryptographicException>(() => ReadAll(store, "k"));
    }

    [Fact]
    public async Task Wrong_master_key_cannot_read_and_plaintext_blobs_stay_readable()
    {
        var inner = new MemoryBlobStore();
        await new EncryptingBlobStore(inner, Ring).PutAsync("k", new MemoryStream([1, 2, 3]), "x");
        var other = new EncryptingBlobStore(inner, new MasterKeyring(Key + "-other"));
        await Assert.ThrowsAnyAsync<CryptographicException>(() => ReadAll(other, "k"));

        inner.Blobs["legacy"] = Encoding.UTF8.GetBytes("written before encryption");
        Assert.Equal("written before encryption", Encoding.UTF8.GetString(await ReadAll(other, "legacy")));
    }

    [Fact]
    public void Rotation_keeps_old_data_readable()
    {
        var oldRing = new MasterKeyring(Key);
        var stored = new FieldCipher(oldRing).Encrypt("golden value", DataClass.Golden);
        var rotated = new MasterKeyring(Key + "-new", [Key]);
        Assert.NotEqual(oldRing.CurrentId, rotated.CurrentId);
        Assert.Equal("golden value", new FieldCipher(rotated).Decrypt(stored, DataClass.Golden));
        Assert.Equal(oldRing.CurrentId, FieldCipher.KeyIdOf(stored));
    }

    [Fact]
    public void Column_values_round_trip_and_are_bound_to_their_data_class()
    {
        var cipher = new FieldCipher(Ring);
        var stored = cipher.Encrypt("BRBMRDACNPR7", DataClass.Golden);
        Assert.StartsWith(FieldEncryption.Prefix, stored);
        Assert.DoesNotContain("BRBMRD", stored);
        Assert.Equal("BRBMRDACNPR7", cipher.Decrypt(stored, DataClass.Golden));
        Assert.NotEqual(stored, cipher.Encrypt("BRBMRDACNPR7", DataClass.Golden)); // random nonce
        Assert.ThrowsAny<CryptographicException>(() => cipher.Decrypt(stored, DataClass.Outputs));
    }

    [Fact]
    public void Short_master_key_is_refused()
    {
        Assert.Throws<InvalidOperationException>(() => new MasterKeyring("too-short"));
        Assert.Throws<InvalidOperationException>(() => MasterKeyring.FromOptions(new EncryptionOptions()));
    }

    [Fact]
    public async Task Metered_stream_accepts_exactly_the_limit_and_refuses_one_byte_more()
    {
        var ok = new MeteredStream(new MemoryStream(new byte[100]), 100);
        await ok.CopyToAsync(Stream.Null);
        Assert.Equal(100, ok.BytesRead);
        Assert.Equal(Convert.ToHexStringLower(SHA256.HashData(new byte[100])), ok.Sha256Hex);

        var tooBig = new MeteredStream(new MemoryStream(new byte[101]), 100);
        await Assert.ThrowsAsync<FileTooLargeException>(() => tooBig.CopyToAsync(Stream.Null));
    }

    [Fact]
    public void Content_hmac_is_keyed()
    {
        var sha = Convert.ToHexStringLower(SHA256.HashData("doc"u8));
        var a = new ContentHasher(Ring).Hmac(sha);
        Assert.NotEqual(sha, a);
        Assert.Equal(a, new ContentHasher(Ring).Hmac(sha));
        Assert.NotEqual(a, new ContentHasher(new MasterKeyring(Key + "x")).Hmac(sha));
    }

    [Fact]
    public void Base64_decoded_length_is_exact()
    {
        foreach (var n in new[] { 0, 1, 2, 3, 4, 100, 1001 })
            Assert.Equal(n, DocumentService.DecodedLength(Convert.ToBase64String(new byte[n])));
    }

    [Fact]
    public void Access_token_format_has_prefix_and_checksum()
    {
        var token = AccessTokenFormat.Generate();
        Assert.StartsWith("cae_pat_", token);
        Assert.True(AccessTokenFormat.IsWellFormed(token));
        var broken = token[..^1] + (token[^1] == 'a' ? 'b' : 'a');
        Assert.False(AccessTokenFormat.IsWellFormed(broken));
        Assert.False(AccessTokenFormat.IsWellFormed("ghp_" + token[8..]));
        Assert.NotEqual(token, AccessTokenFormat.Generate());
        Assert.Equal(64, AccessTokenFormat.Hash(token).Length);
    }
}
