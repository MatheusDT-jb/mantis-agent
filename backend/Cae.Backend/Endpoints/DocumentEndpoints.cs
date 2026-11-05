using Cae.Backend.Infrastructure;
using Cae.Backend.Infrastructure.Security;
using Cae.Data;
using System.Text.Json.Nodes;
using Microsoft.EntityFrameworkCore;
using Microsoft.Extensions.Caching.Memory;
using Microsoft.AspNetCore.WebUtilities;
using Microsoft.Extensions.Options;
using Microsoft.Net.Http.Headers;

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
        // Documents belong to runs (planning/13): they are listed, uploaded and removed under /api/runs/{id}/documents.
        // Reading one stays here (and under the run); the owner filter makes another account's document a 404.
        var g = app.MapGroup("/api/documents").WithTags("Documents");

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
        }).RequireScope(Scopes.DocumentsRead);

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
        }).RequireScope(Scopes.DocumentsRead);
    }

    /// <summary>
    /// Multipart upload into a run. Streams each file part straight to the (encrypting) blob store: nothing is buffered
    /// whole, and an oversized request is rejected from its Content-Length before any byte is read (planning/10 §3).
    /// </summary>
    public static async Task<IResult> UploadAsync(HttpRequest request, Run run, DocumentService docs, CaeDbContext db, string login,
        CaeOptions limits, CancellationToken ct)
    {
        if (request.ContentLength is long total && total > limits.MaxUploadRequestBytes)
            return TooLarge(limits.MaxDocumentBytes, total, $"The upload is {FileTooLargeException.SizeText(total)}; the limit is "
                + $"{FileTooLargeException.SizeText(limits.MaxDocumentBytes)} per document and {limits.MaxDocumentsPerUpload} documents per upload");
        if (!MediaTypeHeaderValue.TryParse(request.ContentType, out var media) || !media.MediaType.Equals("multipart/form-data", StringComparison.OrdinalIgnoreCase))
            return Results.BadRequest(new { error = "multipart/form-data expected" });
        var reader = new MultipartReader(HeaderUtilities.RemoveQuotes(media.Boundary).Value!, request.Body);
        var results = new List<object>();
        var files = 0;
        var tooLarge = 0;
        MultipartSection? section;
        while ((section = await reader.ReadNextSectionAsync(ct)) is not null)
        {
            if (!ContentDispositionHeaderValue.TryParse(section.ContentDisposition, out var cd) || !cd.IsFileDisposition()) continue;
            var name = Path.GetFileName(HeaderUtilities.RemoveQuotes(cd.FileNameStar.HasValue ? cd.FileNameStar : cd.FileName).Value ?? "");
            if (++files > limits.MaxDocumentsPerUpload)
            {
                results.Add(new { fileName = name, code = "TOO_MANY_FILES", error = $"At most {limits.MaxDocumentsPerUpload} documents per upload" });
                continue;
            }
            try
            {
                var r = await docs.StoreAsync(section.Body, name, section.ContentType, login, run, ct);
                results.Add(new { r.Document.Id, r.Document.FileName, r.Document.Sha256, r.Document.SizeBytes, duplicate = r.Duplicate });
            }
            catch (FileTooLargeException e)
            {
                tooLarge++;
                results.Add(new { fileName = name, code = "FILE_TOO_LARGE", error = $"Larger than the {FileTooLargeException.SizeText(e.LimitBytes)} limit", limitBytes = e.LimitBytes });
            }
            catch (DocumentRejectedException e)
            {
                results.Add(new { fileName = name, code = e.Code, error = e.Message });
            }
        }
        run.UpdatedAt = DateTime.UtcNow;
        await db.SaveChangesAsync(ct);
        if (files == 1 && tooLarge == 1)
            return TooLarge(limits.MaxDocumentBytes, null, $"Larger than the {FileTooLargeException.SizeText(limits.MaxDocumentBytes)} limit");
        return Results.Ok(results);
    }

    public static IResult TooLarge(long limitBytes, long? sizeBytes, string message) =>
        Results.Json(new { error = "FILE_TOO_LARGE", message, limitBytes, sizeBytes }, statusCode: StatusCodes.Status413PayloadTooLarge);
}

public static class GoldenEndpoints
{
    public static void MapGolden(this IEndpointRouteBuilder app)
    {
        var g = app.MapGroup("/api/golden-sets").WithTags("Golden records");

        g.MapGet("/", async (CaeDbContext db, CancellationToken ct) =>
            Results.Ok(await db.GoldenSets.OrderByDescending(s => s.CreatedAt)
                .Select(s => new
                {
                    s.Id, s.Name, s.Version, s.Sha256, s.IsDefault, s.IsActive, isDefaultForNewRuns = s.IsActive, s.UploadedBy, s.CreatedAt,
                    rows = s.Records.Count, runs = db.Runs.Count(r => r.GoldenSetId == s.Id && r.ArchivedAt == null),
                })
                .ToListAsync(ct))).RequireScope(Scopes.GoldenRead);

        // Golden columns are encrypted: sorted in memory (a set has at most a few thousand rows). Another account's set is a 404.
        g.MapGet("/{id:guid}/records", async (Guid id, CaeDbContext db, CancellationToken ct) =>
            !await db.GoldenSets.AnyAsync(s => s.Id == id, ct) ? Results.NotFound() :
            Results.Ok((await db.GoldenRecords.Where(r => r.GoldenSetId == id).ToListAsync(ct)).OrderBy(r => r.Emissor, StringComparer.CurrentCulture)
                .Select(r => new { r.Emissor, r.Cnpj, r.Isin, r.Ticker, r.Classe, r.SegmentoListagem, r.Status })))
            .RequireScope(Scopes.GoldenRead);

        g.MapPost("/validate", async (HttpRequest request, IOptions<CaeOptions> o, CancellationToken ct) =>
        {
            var (bytes, error) = await ReadCsvAsync(request, o.Value, ct);
            if (error is not null) return error;
            var parsed = Parse(bytes!, o.Value);
            return Results.Ok(new { valid = parsed.Errors.Count == 0, errors = parsed.Errors, rows = parsed.Records.Count });
        }).DisableAntiforgery().RequireScope(Scopes.GoldenRead);

        g.MapPost("/", async (HttpRequest request, CaeDbContext db, CurrentUser cu, Audit audit, IOptions<CaeOptions> o, CancellationToken ct) =>
        {
            var (bytes, error) = await ReadCsvAsync(request, o.Value, ct);
            if (error is not null) return error;
            var parsed = Parse(bytes!, o.Value);
            if (parsed.Errors.Count > 0) return Results.UnprocessableEntity(new { valid = false, errors = parsed.Errors });
            var form = await request.ReadFormAsync(ct);
            var name = form["name"].FirstOrDefault() is { Length: > 0 } n ? n : Path.GetFileNameWithoutExtension(form.Files[0].FileName);
            // makeDefault: the default for new runs (true unless told otherwise, as before runs owned documents);
            // runId: also use the new set in that run (planning/13 §6).
            var makeDefault = !bool.TryParse(form["makeDefault"].FirstOrDefault(), out var md) || md;
            Run? run = null;
            if (Guid.TryParse(form["runId"].FirstOrDefault(), out var runId)
                && (run = await RunCatalog.FindAsync(db, runId, ct)) is null)
                return Results.NotFound(new { error = "Run not found" });
            var set = await GoldenService.AddAsync(db, audit, parsed, name, cu.Login, activate: makeDefault, ct);
            if (run is not null)
                try { await RunCatalog.SetGoldenAsync(db, audit, cu.Login, run, set.Id, ct); }
                catch (RunCatalog.RunRuleException e) { return RunContainerEndpoints.Problem(e); }
            return Results.Ok(new { set.Id, set.Name, set.Version, rows = parsed.Records.Count, valid = true, isDefaultForNewRuns = set.IsActive, runId = run?.Id });
        }).DisableAntiforgery().RequireScope(Scopes.GoldenWrite);

        // The default golden set for the caller's new runs (planning/13 §7; /activate kept for older clients).
        foreach (var path in new[] { "/{id:guid}/default", "/{id:guid}/activate" })
            g.MapPost(path, async (Guid id, CaeDbContext db, CurrentUser cu, Audit audit, CancellationToken ct) =>
            {
                if (!await db.GoldenSets.AnyAsync(s => s.Id == id, ct)) return Results.NotFound();
                await db.GoldenSets.ExecuteUpdateAsync(s => s.SetProperty(x => x.IsActive, x => x.Id == id), ct);
                audit.Add(cu.Login, "golden.default", "GoldenSet", id.ToString());
                await db.SaveChangesAsync(ct);
                return Results.Ok(new { id, active = true, isDefaultForNewRuns = true });
            }).RequireScope(Scopes.GoldenWrite);

        g.MapDelete("/{id:guid}", async (Guid id, CaeDbContext db, CurrentUser cu, Audit audit, CancellationToken ct) =>
        {
            var set = await db.GoldenSets.FirstOrDefaultAsync(s => s.Id == id, ct);
            if (set is null) return Results.NotFound();
            if (await db.Runs.AnyAsync(r => r.GoldenSetId == id, ct))
                return Results.Conflict(new { error = "golden_in_use", message = "A run uses this golden set: pick another set for it first" });
            if (await db.Executions.AnyAsync(e => e.GoldenSetId == id, ct))
                return Results.Conflict(new { error = "golden_in_use", message = "Executions were validated against this golden set: it is kept for their history" });
            db.GoldenSets.Remove(set);
            audit.Add(cu.Login, "golden.delete", "GoldenSet", id.ToString(), new { set.Name, set.Version });
            await db.SaveChangesAsync(ct);
            if (set.IsActive)
            {
                var next = await db.GoldenSets.OrderByDescending(s => s.CreatedAt).Select(s => (Guid?)s.Id).FirstOrDefaultAsync(ct);
                if (next is { } nid) await db.GoldenSets.Where(s => s.Id == nid).ExecuteUpdateAsync(s => s.SetProperty(x => x.IsActive, true), ct);
            }
            return Results.NoContent();
        }).RequireScope(Scopes.GoldenWrite);
    }

    private static async Task<(byte[]? Bytes, IResult? Error)> ReadCsvAsync(HttpRequest request, CaeOptions o, CancellationToken ct)
    {
        if (request.ContentLength is long len && len > o.MaxGoldenBytes + 64 * 1024)
            return (null, DocumentEndpoints.TooLarge(o.MaxGoldenBytes, len, $"Golden records CSV larger than the {FileTooLargeException.SizeText(o.MaxGoldenBytes)} limit"));
        var form = await request.ReadFormAsync(ct);
        var file = form.Files.FirstOrDefault();
        if (file is null) return (null, Results.BadRequest(new { error = "file required" }));
        if (file.Length > o.MaxGoldenBytes)
            return (null, DocumentEndpoints.TooLarge(o.MaxGoldenBytes, file.Length, $"Golden records CSV larger than the {FileTooLargeException.SizeText(o.MaxGoldenBytes)} limit"));
        using var ms = new MemoryStream();
        await file.CopyToAsync(ms, ct);
        return (ms.ToArray(), null);
    }

    /// <summary>Parses and checks the row limit (planning/10 §3.9).</summary>
    public static GoldenCsv.Result Parse(byte[] bytes, CaeOptions o)
    {
        var parsed = GoldenCsv.Parse(bytes);
        if (parsed.Records.Count > o.MaxGoldenRows)
            parsed.Errors.Insert(0, $"Too many rows: {parsed.Records.Count} (limit {o.MaxGoldenRows})");
        return parsed;
    }
}

/// <summary>Golden-record sets, shared by the REST API, the demo and MCP.</summary>
public static class GoldenService
{
    /// <summary>Adds a new version of a set (or returns the existing one with the same content and name).</summary>
    public static async Task<GoldenSet> AddAsync(CaeDbContext db, Audit audit, GoldenCsv.Result parsed, string name, string by,
        bool activate, CancellationToken ct)
    {
        var same = await db.GoldenSets.FirstOrDefaultAsync(s => s.Name == name && s.Sha256 == parsed.Sha256, ct);
        if (same is not null)
        {
            if (activate && !same.IsActive) await db.GoldenSets.ExecuteUpdateAsync(s => s.SetProperty(x => x.IsActive, x => x.Id == same.Id), ct);
            return same;
        }
        var version = await db.GoldenSets.CountAsync(s => s.Name == name, ct) + 1;
        if (activate) await db.GoldenSets.Where(s => s.IsActive).ExecuteUpdateAsync(s => s.SetProperty(x => x.IsActive, false), ct);
        var set = new GoldenSet
        {
            Name = name, Version = version, Sha256 = parsed.Sha256, CsvContent = parsed.Csv, IsActive = activate,
            UploadedBy = by, Records = parsed.Records,
        };
        db.GoldenSets.Add(set);
        audit.Add(by, "golden.upload", "GoldenSet", set.Id.ToString(), new { name, version, rows = parsed.Records.Count, activate });
        await db.SaveChangesAsync(ct);
        return set;
    }
}