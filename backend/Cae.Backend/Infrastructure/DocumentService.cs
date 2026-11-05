using Cae.Backend.Endpoints;
using Cae.Backend.Infrastructure.Security;
using Cae.Data;
using Microsoft.EntityFrameworkCore;
using Microsoft.Extensions.Options;

namespace Cae.Backend.Infrastructure;

public sealed class DocumentRejectedException(string code, string message) : Exception(message)
{
    public string Code { get; } = code;
}

/// <summary>
/// Stores uploaded documents, whatever the interface (REST upload, seeder, demo, MCP). The content is streamed:
/// counted against the size limit, hashed and encrypted on the way to the blob store, so memory stays flat and no
/// plaintext copy is written (planning/10 §1.3, §3). Duplicates are found by the keyed HMAC of the content hash.
/// </summary>
public sealed class DocumentService(CaeDbContext db, IBlobStore blobs, ContentHasher hasher, IOptions<CaeOptions> opts, Audit audit)
{
    public record StoreResult(Document Document, bool Duplicate);

    public long MaxBytes => opts.Value.MaxDocumentBytes;

    /// <summary>Stores one document (not saved: the caller calls SaveChanges). Throws <see cref="FileTooLargeException"/>
    /// or <see cref="DocumentRejectedException"/>.</summary>
    public async Task<StoreResult> StoreAsync(Stream content, string fileName, string? contentType, string uploadedBy, CancellationToken ct)
    {
        var name = Path.GetFileName(fileName ?? "").Trim();
        if (name.Length == 0) throw new DocumentRejectedException("NO_NAME", "A file name is required");
        var ext = Path.GetExtension(name);
        if (!DocumentEndpoints.AllowedExtensions.Contains(ext))
            throw new DocumentRejectedException("UNSUPPORTED_TYPE", $"Extension {(ext.Length > 0 ? ext : "(none)")} not supported");

        var doc = new Document
        {
            FileName = name, UploadedBy = uploadedBy,
            ContentType = string.IsNullOrWhiteSpace(contentType) ? ContentTypeFor(name) : contentType,
        };
        doc.BlobKey = EncryptionMigration.DocumentBlobKey(doc.Id, ext);
        var meter = new MeteredStream(content, opts.Value.MaxDocumentBytes);
        try
        {
            await blobs.PutAsync(doc.BlobKey, meter, doc.ContentType, ct);
        }
        catch
        {
            await TryDeleteAsync(doc.BlobKey);
            throw;
        }
        if (meter.BytesRead == 0)
        {
            await TryDeleteAsync(doc.BlobKey);
            throw new DocumentRejectedException("EMPTY_FILE", "Empty file");
        }
        var sha = meter.Sha256Hex;
        var hmac = hasher.Hmac(sha);
        var existing = db.Documents.Local.FirstOrDefault(d => d.ContentHmac == hmac && !d.Deleted)
                       ?? await db.Documents.FirstOrDefaultAsync(d => d.ContentHmac == hmac && !d.Deleted, ct);
        if (existing is not null)
        {
            await TryDeleteAsync(doc.BlobKey);
            return new(existing, true);
        }
        doc.Sha256 = sha;
        doc.ContentHmac = hmac;
        doc.SizeBytes = meter.BytesRead;
        db.Documents.Add(doc);
        audit.Add(uploadedBy, "document.upload", "Document", doc.Id.ToString(), new { name, size = doc.SizeBytes });
        return new(doc, false);
    }

    /// <summary>Size of base64 content once decoded, without decoding it (reject before decoding, planning/10 §3.5).</summary>
    public static long DecodedLength(string base64)
    {
        var len = base64.Length;
        var padding = len > 0 && base64[^1] == '=' ? (len > 1 && base64[^2] == '=' ? 2 : 1) : 0;
        return len / 4 * 3 - padding;
    }

    private static readonly Microsoft.AspNetCore.StaticFiles.FileExtensionContentTypeProvider Types = new();

    public static string ContentTypeFor(string name) =>
        Types.TryGetContentType(name, out var t) ? t : "application/octet-stream";

    private async Task TryDeleteAsync(string key)
    {
        try { await blobs.DeleteAsync(key, CancellationToken.None); } catch { /* nothing was stored */ }
    }
}
