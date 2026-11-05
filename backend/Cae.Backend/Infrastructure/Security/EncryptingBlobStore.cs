using System.Buffers.Binary;
using System.Security.Cryptography;
using System.Text;

namespace Cae.Backend.Infrastructure.Security;

/// <summary>
/// Envelope-encrypted blobs (planning/10 §1.3). Layout:
/// <c>"CAEENC1" | keyIdLen | keyId | wrappedLen(2) | wrapped data key | base nonce | chunk 0 | chunk 1 | …</c>,
/// 64 KiB of plaintext per chunk, each AES-256-GCM with nonce = base nonce XOR index and associated data
/// = blob key | index | is-last, so reordered, truncated or swapped blobs fail instead of returning altered data.
/// Blobs written before encryption (no header) are still read as plaintext until the migration job rewrites them.
/// </summary>
public sealed class EncryptingBlobStore(IBlobStore inner, MasterKeyring ring) : IBlobStore
{
    public static readonly byte[] Magic = "CAEENC1"u8.ToArray();
    public const int ChunkSize = 64 * 1024;

    public IBlobStore Inner => inner;

    public Task PutAsync(string key, Stream content, string contentType, CancellationToken ct = default)
    {
        var dek = RandomNumberGenerator.GetBytes(32);
        var baseNonce = RandomNumberGenerator.GetBytes(Aead.NonceSize);
        var wrapped = ring.Wrap(dek, WrapAad(key));
        var keyId = Encoding.ASCII.GetBytes(ring.CurrentId);
        var header = new byte[Magic.Length + 1 + keyId.Length + 2 + wrapped.Length + baseNonce.Length];
        var span = header.AsSpan();
        Magic.CopyTo(span);
        var o = Magic.Length;
        span[o++] = (byte)keyId.Length;
        keyId.CopyTo(span[o..]); o += keyId.Length;
        BinaryPrimitives.WriteUInt16BigEndian(span[o..], (ushort)wrapped.Length); o += 2;
        wrapped.CopyTo(span[o..]); o += wrapped.Length;
        baseNonce.CopyTo(span[o..]);
        return inner.PutAsync(key, new EncryptingReadStream(content, header, dek, baseNonce, key), contentType, ct);
    }

    public async Task<Stream> OpenReadAsync(string key, CancellationToken ct = default)
    {
        var s = await inner.OpenReadAsync(key, ct);
        if (!s.CanSeek)
        {
            var ms = new MemoryStream();
            await using (s) await s.CopyToAsync(ms, ct);
            ms.Position = 0;
            s = ms;
        }
        if (!await StartsWithMagicAsync(s, ct)) { s.Position = 0; return s; }
        return new DecryptingStream(s, ring, key);
    }

    public Task DeleteAsync(string key, CancellationToken ct = default) => inner.DeleteAsync(key, ct);

    /// <summary>True when the stored blob already has the encrypted header (migration job).</summary>
    public async Task<bool> IsEncryptedAsync(string key, CancellationToken ct = default)
    {
        await using var s = await inner.OpenReadAsync(key, ct);
        return await StartsWithMagicAsync(s, ct);
    }

    /// <summary>Master key id the blob's data key is wrapped with (null for plaintext blobs).</summary>
    public async Task<string?> KeyIdOfAsync(string key, CancellationToken ct = default)
    {
        await using var s = await inner.OpenReadAsync(key, ct);
        if (!await StartsWithMagicAsync(s, ct)) return null;
        var len = s.ReadByte();
        var id = new byte[len];
        await s.ReadExactlyAsync(id, ct);
        return Encoding.ASCII.GetString(id);
    }

    internal static byte[] WrapAad(string key) => Encoding.UTF8.GetBytes("mantis-blob:" + key);

    internal static byte[] ChunkAad(string key, long index, bool last)
    {
        var k = Encoding.UTF8.GetBytes(key);
        var aad = new byte[k.Length + 9];
        k.CopyTo(aad, 0);
        BinaryPrimitives.WriteInt64BigEndian(aad.AsSpan(k.Length), index);
        aad[^1] = last ? (byte)1 : (byte)0;
        return aad;
    }

    internal static byte[] ChunkNonce(byte[] baseNonce, long index)
    {
        var n = (byte[])baseNonce.Clone();
        var tail = BinaryPrimitives.ReadInt64BigEndian(n.AsSpan(4));
        BinaryPrimitives.WriteInt64BigEndian(n.AsSpan(4), tail ^ index);
        return n;
    }

    private static async Task<bool> StartsWithMagicAsync(Stream s, CancellationToken ct)
    {
        var head = new byte[Magic.Length];
        var n = await s.ReadAtLeastAsync(head, head.Length, throwOnEndOfStream: false, ct);
        return n == head.Length && head.AsSpan().SequenceEqual(Magic);
    }
}

/// <summary>Produces the encrypted blob while the plaintext is read, so memory stays flat (one chunk of read-ahead).</summary>
internal sealed class EncryptingReadStream(Stream source, byte[] header, byte[] dek, byte[] baseNonce, string blobKey) : Stream
{
    private readonly AesGcm _gcm = new(dek, Aead.TagSize);
    private byte[] _out = header;
    private int _outPos;
    private byte[]? _current;
    private int _currentLen;
    private long _index;
    private bool _done;

    public override bool CanRead => true;
    public override bool CanSeek => false;
    public override bool CanWrite => false;
    public override long Length => throw new NotSupportedException();
    public override long Position { get => throw new NotSupportedException(); set => throw new NotSupportedException(); }
    public override void Flush() { }
    public override long Seek(long offset, SeekOrigin origin) => throw new NotSupportedException();
    public override void SetLength(long value) => throw new NotSupportedException();
    public override void Write(byte[] buffer, int offset, int count) => throw new NotSupportedException();

    public override int Read(byte[] buffer, int offset, int count) => ReadAsync(buffer.AsMemory(offset, count)).AsTask().GetAwaiter().GetResult();

    public override async ValueTask<int> ReadAsync(Memory<byte> buffer, CancellationToken ct = default)
    {
        while (_outPos == _out.Length)
        {
            if (_done) return 0;
            await ProduceNextChunkAsync(ct);
        }
        var n = Math.Min(buffer.Length, _out.Length - _outPos);
        _out.AsMemory(_outPos, n).CopyTo(buffer);
        _outPos += n;
        return n;
    }

    public override Task<int> ReadAsync(byte[] buffer, int offset, int count, CancellationToken ct) =>
        ReadAsync(buffer.AsMemory(offset, count), ct).AsTask();

    private async Task ProduceNextChunkAsync(CancellationToken ct)
    {
        if (_current is null)
        {
            _current = new byte[EncryptingBlobStore.ChunkSize];
            _currentLen = await source.ReadAtLeastAsync(_current, _current.Length, throwOnEndOfStream: false, ct);
        }
        var next = new byte[EncryptingBlobStore.ChunkSize];
        var nextLen = _currentLen < EncryptingBlobStore.ChunkSize ? 0
            : await source.ReadAtLeastAsync(next, next.Length, throwOnEndOfStream: false, ct);
        var last = nextLen == 0;
        var chunk = new byte[_currentLen + Aead.TagSize];
        _gcm.Encrypt(EncryptingBlobStore.ChunkNonce(baseNonce, _index), _current.AsSpan(0, _currentLen), chunk.AsSpan(0, _currentLen),
            chunk.AsSpan(_currentLen), EncryptingBlobStore.ChunkAad(blobKey, _index, last));
        _out = chunk;
        _outPos = 0;
        _index++;
        if (last) { _done = true; return; }
        _current = next;
        _currentLen = nextLen;
    }

    protected override void Dispose(bool disposing)
    {
        if (disposing) { _gcm.Dispose(); source.Dispose(); }
        base.Dispose(disposing);
    }
}

/// <summary>Seekable plaintext view of an encrypted blob (HTTP range requests on encrypted PDFs keep working).</summary>
internal sealed class DecryptingStream : Stream
{
    private readonly Stream _inner;
    private readonly AesGcm _gcm;
    private readonly byte[] _baseNonce;
    private readonly string _blobKey;
    private readonly long _headerLen, _chunkCount, _length;
    private const int CipherChunk = EncryptingBlobStore.ChunkSize + Aead.TagSize;
    private long _position;
    private long _cachedIndex = -1;
    private byte[] _cached = [];

    public DecryptingStream(Stream inner, MasterKeyring ring, string blobKey)
    {
        _inner = inner;
        _blobKey = blobKey;
        inner.Position = EncryptingBlobStore.Magic.Length;
        var idLen = inner.ReadByte();
        if (idLen <= 0) throw new CryptographicException("Encrypted blob header is corrupt");
        var id = new byte[idLen];
        inner.ReadExactly(id);
        var lenBytes = new byte[2];
        inner.ReadExactly(lenBytes);
        var wrapped = new byte[BinaryPrimitives.ReadUInt16BigEndian(lenBytes)];
        inner.ReadExactly(wrapped);
        _baseNonce = new byte[Aead.NonceSize];
        inner.ReadExactly(_baseNonce);
        _headerLen = inner.Position;
        var dek = ring.Unwrap(Encoding.ASCII.GetString(id), wrapped, EncryptingBlobStore.WrapAad(blobKey));
        _gcm = new AesGcm(dek, Aead.TagSize);
        var body = inner.Length - _headerLen;
        if (body < Aead.TagSize) throw new CryptographicException("Encrypted blob is truncated");
        _chunkCount = (body + CipherChunk - 1) / CipherChunk;
        var lastCipher = body - (_chunkCount - 1) * CipherChunk;
        if (lastCipher < Aead.TagSize) throw new CryptographicException("Encrypted blob is truncated");
        _length = (_chunkCount - 1) * EncryptingBlobStore.ChunkSize + (lastCipher - Aead.TagSize);
    }

    public override bool CanRead => true;
    public override bool CanSeek => true;
    public override bool CanWrite => false;
    public override long Length => _length;
    public override long Position { get => _position; set => _position = Math.Clamp(value, 0, _length); }
    public override void Flush() { }
    public override void SetLength(long value) => throw new NotSupportedException();
    public override void Write(byte[] buffer, int offset, int count) => throw new NotSupportedException();

    public override long Seek(long offset, SeekOrigin origin) => Position = origin switch
    {
        SeekOrigin.Begin => offset,
        SeekOrigin.Current => _position + offset,
        _ => _length + offset,
    };

    public override int Read(byte[] buffer, int offset, int count) => Read(buffer.AsSpan(offset, count));

    public override int Read(Span<byte> buffer)
    {
        if (_position >= _length || buffer.Length == 0) return 0;
        var index = _position / EncryptingBlobStore.ChunkSize;
        if (index != _cachedIndex) LoadChunk(index);
        var within = (int)(_position - index * EncryptingBlobStore.ChunkSize);
        var n = Math.Min(buffer.Length, _cached.Length - within);
        _cached.AsSpan(within, n).CopyTo(buffer);
        _position += n;
        return n;
    }

    public override ValueTask<int> ReadAsync(Memory<byte> buffer, CancellationToken ct = default) => new(Read(buffer.Span));

    public override Task<int> ReadAsync(byte[] buffer, int offset, int count, CancellationToken ct) =>
        Task.FromResult(Read(buffer.AsSpan(offset, count)));

    private void LoadChunk(long index)
    {
        var last = index == _chunkCount - 1;
        var start = _headerLen + index * CipherChunk;
        var cipherLen = (int)Math.Min(CipherChunk, _inner.Length - start);
        var cipher = new byte[cipherLen];
        _inner.Position = start;
        _inner.ReadExactly(cipher);
        var plain = new byte[cipherLen - Aead.TagSize];
        _gcm.Decrypt(EncryptingBlobStore.ChunkNonce(_baseNonce, index), cipher.AsSpan(0, plain.Length), cipher.AsSpan(plain.Length),
            plain, EncryptingBlobStore.ChunkAad(_blobKey, index, last));
        _cached = plain;
        _cachedIndex = index;
    }

    protected override void Dispose(bool disposing)
    {
        if (disposing) { _gcm.Dispose(); _inner.Dispose(); }
        base.Dispose(disposing);
    }
}

/// <summary>Counts and hashes the bytes read through it; stops with <see cref="FileTooLargeException"/> past the limit.</summary>
public sealed class MeteredStream(Stream inner, long maxBytes) : Stream
{
    private readonly IncrementalHash _sha = IncrementalHash.CreateHash(HashAlgorithmName.SHA256);
    private string? _hash;

    public long BytesRead { get; private set; }

    /// <summary>Hex SHA-256 of everything read (available once the stream was read to the end).</summary>
    public string Sha256Hex => _hash ??= Convert.ToHexStringLower(_sha.GetHashAndReset());

    public override bool CanRead => true;
    public override bool CanSeek => false;
    public override bool CanWrite => false;
    public override long Length => throw new NotSupportedException();
    public override long Position { get => BytesRead; set => throw new NotSupportedException(); }
    public override void Flush() { }
    public override long Seek(long offset, SeekOrigin origin) => throw new NotSupportedException();
    public override void SetLength(long value) => throw new NotSupportedException();
    public override void Write(byte[] buffer, int offset, int count) => throw new NotSupportedException();

    public override int Read(byte[] buffer, int offset, int count) => Count(buffer.AsSpan(offset, inner.Read(buffer, offset, count)));

    public override async ValueTask<int> ReadAsync(Memory<byte> buffer, CancellationToken ct = default)
    {
        var n = await inner.ReadAsync(buffer, ct);
        return Count(buffer.Span[..n]);
    }

    public override Task<int> ReadAsync(byte[] buffer, int offset, int count, CancellationToken ct) =>
        ReadAsync(buffer.AsMemory(offset, count), ct).AsTask();

    private int Count(ReadOnlySpan<byte> data)
    {
        BytesRead += data.Length;
        if (BytesRead > maxBytes) throw new FileTooLargeException(maxBytes, BytesRead);
        _sha.AppendData(data);
        return data.Length;
    }

    protected override void Dispose(bool disposing)
    {
        if (disposing) _sha.Dispose();
        base.Dispose(disposing);
    }
}

public sealed class FileTooLargeException(long limitBytes, long sizeBytes)
    : Exception($"{SizeText(sizeBytes)} is over the {SizeText(limitBytes)} limit")
{
    public long LimitBytes { get; } = limitBytes;
    public long SizeBytes { get; } = sizeBytes;

    public static string SizeText(long bytes) => bytes >= 1024 * 1024 ? $"{bytes / 1024d / 1024d:0.#} MB" : $"{bytes / 1024d:0.#} KB";
}
