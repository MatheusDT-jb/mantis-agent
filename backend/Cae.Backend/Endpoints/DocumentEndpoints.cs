using Cae.Backend.Infrastructure;
using Cae.Data;
using System.Text.Json.Nodes;
using Microsoft.EntityFrameworkCore;
using Microsoft.Extensions.Caching.Memory;
using Microsoft.Extensions.Options;

namespace Cae.Backend.Endpoints;

public static class DocumentEndpoints
{
    public static readonly HashSet<string> AllowedExtensions = new(StringComparer.OrdinalIgnoreCase)
    {
        ".pdf", ".png", ".jpg", ".jpeg", ".tif", ".tiff", ".bmp", ".webp", ".docx", ".doc", ".rtf", ".odt", ".xlsx", ".xlsm",
        ".xls", ".ods", ".csv", ".tsv", ".pptx", ".ppt", ".odp", ".txt", ".md", ".markdown", ".html", ".htm", ".xml", ".json",
        ".eml", ".msg", ".zip",
    };

    /// <summary>Formats served inline for the in-app preview (browser-native, no script execution).</summary>
    public static readonly Dictionary<string, string> InlineTypes = new(StringComparer.OrdinalIgnoreCase)
    {
        [".pdf"] = "application/pdf", [".png"] = "image/png", [".jpg"] = "image/jpeg", [".jpeg"] = "image/jpeg",
        [".gif"] = "image/gif", [".webp"] = "image/webp", [".bmp"] = "image/bmp",
    };

    public static void MapDocuments(this IEndpointRouteBuilder app)
    {
        var g = app.MapGroup("/api/documents").WithTags("Documents");

        g.MapGet("/", async (CaeDbContext db, CancellationToken ct) =>
            Results.Ok(await db.Documents.Where(d => !d.Deleted).OrderByDescending(d => d.CreatedAt)
                .Select(d => new { d.Id, d.FileName, d.Sha256, d.ContentType, d.SizeBytes, d.CreatedAt, d.UploadedBy })
                .ToListAsync(ct)));

        g.MapPost("/", async (HttpRequest request, CaeDbContext db, IBlobStore blobs, CurrentUser cu, Audit audit,
            IOptions<CaeOptions> opts, CancellationToken ct) =>
        {
            if (!request.HasFormContentType) return Results.BadRequest(new { error = "multipart/form-data expected" });
            var form = await request.ReadFormAsync(ct);
            var results = new List<object>();
            foreach (var file in form.Files)
            {
                var name = Path.GetFileName(file.FileName);
                var ext = Path.GetExtension(name);
                if (!AllowedExtensions.Contains(ext)) { results.Add(new { fileName = name, error = $"Extension {ext} not supported" }); continue; }
                if (file.Length == 0) { results.Add(new { fileName = name, error = "Empty file" }); continue; }
                if (file.Length > opts.Value.MaxUploadBytes) { results.Add(new { fileName = name, error = "File too large" }); continue; }
                using var ms = new MemoryStream();
                await file.CopyToAsync(ms, ct);
                var bytes = ms.ToArray();
                var sha = Hashing.Sha256Hex(bytes);
                var existing = await db.Documents.FirstOrDefaultAsync(d => d.Sha256 == sha && !d.Deleted, ct);
                if (existing is not null)
                {
                    results.Add(new { existing.Id, existing.FileName, existing.Sha256, existing.SizeBytes, duplicate = true });
                    continue;
                }
                var doc = new Document
                {
                    FileName = name, Sha256 = sha, SizeBytes = bytes.Length, UploadedBy = cu.Login,
                    ContentType = string.IsNullOrEmpty(file.ContentType) ? "application/octet-stream" : file.ContentType,
                };
                doc.BlobKey = $"documents/{doc.Id:N}/{sha}{ext.ToLowerInvariant()}";
                await blobs.PutAsync(doc.BlobKey, new MemoryStream(bytes), doc.ContentType, ct);
                db.Documents.Add(doc);
                audit.Add(cu.Login, "document.upload", "Document", doc.Id.ToString(), new { name, sha, bytes.Length });
                results.Add(new { doc.Id, doc.FileName, doc.Sha256, doc.SizeBytes, duplicate = false });
            }
            await db.SaveChangesAsync(ct);
            return Results.Ok(results);
        }).DisableAntiforgery();

        g.MapGet("/{id:guid}/content", async (Guid id, bool? inline, HttpContext http, CaeDbContext db, IBlobStore blobs, CancellationToken ct) =>
        {
            var d = await db.Documents.FindAsync([id], ct);
            if (d is null) return Results.NotFound();
            http.Response.Headers.XContentTypeOptions = "nosniff";
            var ext = Path.GetExtension(d.FileName).ToLowerInvariant();
            if (inline == true && InlineTypes.TryGetValue(ext, out var inlineType))
            {
                // Shown inside the UI preview. Only formats the browser renders without running scripts (no HTML/SVG).
                http.Response.Headers.ContentDisposition =
                    new System.Net.Http.Headers.ContentDispositionHeaderValue("inline") { FileNameStar = d.FileName }.ToString();
                return Results.File(await blobs.OpenReadAsync(d.BlobKey, ct), inlineType, enableRangeProcessing: true);
            }
            return Results.File(await blobs.OpenReadAsync(d.BlobKey, ct), d.ContentType, d.FileName, enableRangeProcessing: true);
        });

        // Text the agent reads (OCR included), for the preview of formats the browser can't display (docx, xlsx, eml, tiff…).
        g.MapGet("/{id:guid}/text", async (Guid id, CaeDbContext db, IBlobStore blobs, WorkerClient worker, IMemoryCache cache,
            CancellationToken ct) =>
        {
            var d = await db.Documents.FindAsync([id], ct);
            if (d is null) return Results.NotFound();
            var key = $"preview-text:{d.Sha256}";
            if (cache.TryGetValue(key, out JsonObject? hit)) return Results.Ok(hit);
            using var ms = new MemoryStream();
            await using (var s = await blobs.OpenReadAsync(d.BlobKey, ct)) await s.CopyToAsync(ms, ct);
            try
            {
                var (result, error) = await worker.PreviewAsync(new { file_name = d.FileName, content_b64 = Convert.ToBase64String(ms.ToArray()) }, ct);
                if (result is null) return Results.UnprocessableEntity(new { error = error ?? "The AI worker could not read this document" });
                cache.Set(key, result, TimeSpan.FromHours(1));
                return Results.Ok(result);
            }
            catch (HttpRequestException)
            {
                return Results.Json(new { error = "The AI worker is not reachable; extracted text is unavailable" }, statusCode: 503);
            }
        });

        g.MapDelete("/{id:guid}", async (Guid id, CaeDbContext db, CurrentUser cu, Audit audit, CancellationToken ct) =>
        {
            var d = await db.Documents.FindAsync([id], ct);
            if (d is null) return Results.NotFound();
            d.Deleted = true; // soft delete: runs keep their audit trail
            audit.Add(cu.Login, "document.delete", "Document", id.ToString());
            await db.SaveChangesAsync(ct);
            return Results.NoContent();
        });
    }
}

public static class GoldenEndpoints
{
    public static void MapGolden(this IEndpointRouteBuilder app)
    {
        var g = app.MapGroup("/api/golden-sets").WithTags("Golden records");

        g.MapGet("/", async (CaeDbContext db, CancellationToken ct) =>
            Results.Ok(await db.GoldenSets.OrderByDescending(s => s.CreatedAt)
                .Select(s => new { s.Id, s.Name, s.Version, s.Sha256, s.IsDefault, s.IsActive, s.UploadedBy, s.CreatedAt, rows = s.Records.Count })
                .ToListAsync(ct)));

        g.MapGet("/{id:guid}/records", async (Guid id, CaeDbContext db, CancellationToken ct) =>
            Results.Ok(await db.GoldenRecords.Where(r => r.GoldenSetId == id).OrderBy(r => r.Emissor)
                .Select(r => new { r.Emissor, r.Cnpj, r.Isin, r.Ticker, r.Classe, r.SegmentoListagem, r.Status }).ToListAsync(ct)));

        g.MapPost("/validate", async (HttpRequest request, CancellationToken ct) =>
        {
            var form = await request.ReadFormAsync(ct);
            var file = form.Files.FirstOrDefault();
            if (file is null) return Results.BadRequest(new { error = "file required" });
            using var ms = new MemoryStream();
            await file.CopyToAsync(ms, ct);
            var parsed = GoldenCsv.Parse(ms.ToArray());
            return Results.Ok(new { valid = parsed.Errors.Count == 0, errors = parsed.Errors, rows = parsed.Records.Count });
        }).DisableAntiforgery();

        g.MapPost("/", async (HttpRequest request, CaeDbContext db, CurrentUser cu, Audit audit, CancellationToken ct) =>
        {
            var form = await request.ReadFormAsync(ct);
            var file = form.Files.FirstOrDefault();
            if (file is null) return Results.BadRequest(new { error = "file required" });
            using var ms = new MemoryStream();
            await file.CopyToAsync(ms, ct);
            var parsed = GoldenCsv.Parse(ms.ToArray());
            if (parsed.Errors.Count > 0) return Results.UnprocessableEntity(new { valid = false, errors = parsed.Errors });
            var name = form["name"].FirstOrDefault() is { Length: > 0 } n ? n : Path.GetFileNameWithoutExtension(file.FileName);
            var version = await db.GoldenSets.CountAsync(s => s.Name == name, ct) + 1;
            await db.GoldenSets.Where(s => s.IsActive).ExecuteUpdateAsync(s => s.SetProperty(x => x.IsActive, false), ct);
            var set = new GoldenSet
            {
                Name = name, Version = version, Sha256 = parsed.Sha256, CsvContent = parsed.Csv, IsActive = true,
                UploadedBy = cu.Login, Records = parsed.Records,
            };
            db.GoldenSets.Add(set);
            audit.Add(cu.Login, "golden.upload", "GoldenSet", set.Id.ToString(), new { name, version, rows = parsed.Records.Count });
            await db.SaveChangesAsync(ct);
            return Results.Ok(new { set.Id, set.Name, set.Version, rows = parsed.Records.Count, valid = true });
        }).DisableAntiforgery();

        g.MapPost("/{id:guid}/activate", async (Guid id, CaeDbContext db, CurrentUser cu, Audit audit, CancellationToken ct) =>
        {
            if (!await db.GoldenSets.AnyAsync(s => s.Id == id, ct)) return Results.NotFound();
            await db.GoldenSets.ExecuteUpdateAsync(s => s.SetProperty(x => x.IsActive, x => x.Id == id), ct);
            audit.Add(cu.Login, "golden.activate", "GoldenSet", id.ToString());
            await db.SaveChangesAsync(ct);
            return Results.Ok(new { id, active = true });
        });
    }
}
