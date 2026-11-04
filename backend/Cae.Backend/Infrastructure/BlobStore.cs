using System.Security.Cryptography;
using Amazon.S3;
using Amazon.S3.Model;
using Microsoft.Extensions.Options;

namespace Cae.Backend.Infrastructure;

public interface IBlobStore
{
    Task PutAsync(string key, Stream content, string contentType, CancellationToken ct = default);
    Task<Stream> OpenReadAsync(string key, CancellationToken ct = default);
    Task DeleteAsync(string key, CancellationToken ct = default);
}

public sealed class FileSystemBlobStore(IOptions<CaeOptions> options, IWebHostEnvironment env) : IBlobStore
{
    private readonly string _root = Path.GetFullPath(Path.Combine(env.ContentRootPath, options.Value.DataDirectory, "blobs"));

    private string PathFor(string key)
    {
        var full = Path.GetFullPath(Path.Combine(_root, key.Replace('/', Path.DirectorySeparatorChar)));
        if (!full.StartsWith(_root, StringComparison.OrdinalIgnoreCase)) throw new InvalidOperationException("Invalid blob key");
        return full;
    }

    public async Task PutAsync(string key, Stream content, string contentType, CancellationToken ct = default)
    {
        var path = PathFor(key);
        Directory.CreateDirectory(Path.GetDirectoryName(path)!);
        await using var fs = File.Create(path);
        await content.CopyToAsync(fs, ct);
    }

    public Task<Stream> OpenReadAsync(string key, CancellationToken ct = default) =>
        Task.FromResult<Stream>(File.OpenRead(PathFor(key)));

    public Task DeleteAsync(string key, CancellationToken ct = default)
    {
        var p = PathFor(key);
        if (File.Exists(p)) File.Delete(p);
        return Task.CompletedTask;
    }
}

/// <summary>S3-compatible store: SeaweedFS in Production-style mode, Amazon S3 on AWS.</summary>
public sealed class S3BlobStore : IBlobStore
{
    private readonly AmazonS3Client _s3;
    private readonly string _bucket;
    private bool _ensured;

    public S3BlobStore(IOptions<BlobOptions> o)
    {
        var cfg = new AmazonS3Config { ForcePathStyle = true };
        if (!string.IsNullOrEmpty(o.Value.ServiceUrl)) cfg.ServiceURL = o.Value.ServiceUrl;
        _s3 = string.IsNullOrEmpty(o.Value.AccessKey)
            ? new AmazonS3Client(cfg)
            : new AmazonS3Client(o.Value.AccessKey, o.Value.SecretKey, cfg);
        _bucket = o.Value.Bucket;
    }

    private async Task EnsureBucket(CancellationToken ct)
    {
        if (_ensured) return;
        try { await _s3.PutBucketAsync(new PutBucketRequest { BucketName = _bucket }, ct); }
        catch (AmazonS3Exception e) when (e.ErrorCode is "BucketAlreadyOwnedByYou" or "BucketAlreadyExists") { }
        _ensured = true;
    }

    public async Task PutAsync(string key, Stream content, string contentType, CancellationToken ct = default)
    {
        await EnsureBucket(ct);
        using var ms = new MemoryStream();
        await content.CopyToAsync(ms, ct);
        ms.Position = 0;
        await _s3.PutObjectAsync(new PutObjectRequest { BucketName = _bucket, Key = key, InputStream = ms, ContentType = contentType }, ct);
    }

    public async Task<Stream> OpenReadAsync(string key, CancellationToken ct = default)
    {
        var resp = await _s3.GetObjectAsync(_bucket, key, ct);
        var ms = new MemoryStream();
        await resp.ResponseStream.CopyToAsync(ms, ct);
        ms.Position = 0;
        return ms;
    }

    public Task DeleteAsync(string key, CancellationToken ct = default) => _s3.DeleteObjectAsync(_bucket, key, ct);
}

public static class Hashing
{
    public static string Sha256Hex(byte[] data) => Convert.ToHexStringLower(SHA256.HashData(data));
}
