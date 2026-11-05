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

    /// <summary>Stores one document in <paramref name="run"/> (not saved: the caller calls SaveChanges). Duplicates are found
    /// within the run (planning/13: each run has its own document set). Throws <see cref="FileTooLargeException"/> or
    /// <see cref="DocumentRejectedException"/>.</summary>
    public async Task<StoreResult> StoreAsync(Stream content, string fileName, string? contentType, string uploadedBy, Run run, CancellationToken ct)
    {
        var name = Path.GetFileName(fileName ?? "").Trim();
        if (name.Length == 0) throw new DocumentRejectedException("NO_NAME", "A file name is required");
        var ext = Path.GetExtension(name);
        if (!DocumentEndpoints.AllowedExtensions.Contains(ext))
            throw new DocumentRejectedException("UNSUPPORTED_TYPE", $"Extension {(ext.Length > 0 ? ext : "(none)")} not supported");
        var max = opts.Value.MaxDocumentsPerRun;
        var pending = db.ChangeTracker.Entries<Document>().Count(e => e.State == EntityState.Added && e.Entity.RunId == run.Id);
        if (await db.Documents.CountAsync(d => d.RunId == run.Id && !d.Deleted, ct) + pending >= max)
            throw new DocumentRejectedException("RUN_FULL", $"A run holds at most {max} documents");

        var doc = new Document
        {
            FileName = name, UploadedBy = uploadedBy, RunId = run.Id, OwnerId = run.OwnerId,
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
        var existing = db.Documents.Local.FirstOrDefault(d => d.RunId == run.Id && d.ContentHmac == hmac && !d.Deleted)
                       ?? await db.Documents.FirstOrDefaultAsync(d => d.RunId == run.Id && d.ContentHmac == hmac && !d.Deleted, ct);
        if (existing is not null)
        {
            await TryDeleteAsync(doc.BlobKey);
            return new(existing, true);
        }
        // Executions, records and reviews follow documents by file name: one document per name in a run.
        if (db.Documents.Local.Any(d => d.RunId == run.Id && !d.Deleted && d.FileName == name)
            || await db.Documents.AnyAsync(d => d.RunId == run.Id && !d.Deleted && d.FileName == name, ct))
        {
            await TryDeleteAsync(doc.BlobKey);
            throw new DocumentRejectedException("NAME_EXISTS", $"Another document named {name} is already in this run: remove it first or rename the file");
        }
        doc.Sha256 = sha;
        doc.ContentHmac = hmac;
        doc.SizeBytes = meter.BytesRead;
        db.Documents.Add(doc);
        audit.Add(uploadedBy, "document.upload", "Document", doc.Id.ToString(), new { name, size = doc.SizeBytes, run = run.Id });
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
