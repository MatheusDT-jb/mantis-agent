using System.Data.Common;
using Cae.Data;
using Microsoft.AspNetCore.DataProtection.KeyManagement;
using Microsoft.EntityFrameworkCore;

namespace Cae.Backend.Infrastructure.Security;

/// <summary>
/// Startup job for encryption at rest (planning/10 §1.6). Idempotent and resumable: anything already encrypted with the
/// current master key is skipped, so it can run at every start.
/// <list type="number">
/// <item>Key check: data encrypted with a master key that isn't configured stops the startup with a clear error.</item>
/// <item>Columns: plaintext (or values under an older master key) are re-written encrypted with the current key.</item>
/// <item>Document HMACs for duplicate detection.</item>
/// <item>Blobs: documents and artifacts are encrypted; document blobs move to a path without the content hash.</item>
/// <item>Data Protection: plaintext key files are replaced by a key encrypted with the master key.</item>
/// </list>
/// </summary>
public sealed class EncryptionMigration(CaeDbContext db, MasterKeyring ring, IBlobStore blobs, ContentHasher hasher,
    TokenProtector tokens, IKeyManager keyManager, ILogger<EncryptionMigration> log)
{
    public const int Batch = 200;

    public async Task RunAsync(string keysDirectory, CancellationToken ct = default)
    {
        await CheckKeysAsync(ct);
        var columns = await EncryptColumnsAsync(ct);
        var hmacs = await UpdateHmacsAsync(ct);
        var files = await EncryptBlobsAsync(ct);
        var dp = await ProtectDataProtectionKeysAsync(keysDirectory, ct);
        await RetireOldKeysAsync(ct);
        if (columns + hmacs + files + dp > 0)
            log.LogInformation("Encryption at rest: {Columns} column value(s), {Hmacs} document hash(es), {Blobs} blob(s), {Dp} Data Protection key(s) migrated",
                columns, hmacs, files, dp);
    }

    /// <summary>Fails fast when the database holds data encrypted with a master key this process doesn't have.</summary>
    public async Task CheckKeysAsync(CancellationToken ct)
    {
        var known = await db.EncryptionKeyChecks.ToListAsync(ct);
        var missing = known.Where(k => k.RetiredAt is null && !ring.Has(k.KeyId)).Select(k => k.KeyId).ToList();
        if (missing.Count > 0)
            throw new InvalidOperationException(
                $"This database holds data encrypted with master key {string.Join(", ", missing)}, but the configured master key is "
                + $"{ring.CurrentId}. Restore the original key (AppHost user secrets, parameter 'cae-master-key') or, during a "
                + "rotation, list the old key in Cae:Encryption:PreviousMasterKeys.");
        if (known.All(k => k.KeyId != ring.CurrentId))
        {
            db.EncryptionKeyChecks.Add(new EncryptionKeyCheck { KeyId = ring.CurrentId });
            await db.SaveChangesAsync(ct);
        }
    }

    public async Task<int> EncryptColumnsAsync(CancellationToken ct)
    {
        var total = 0;
        foreach (var (clr, props) in CaeDbContext.EncryptedColumns)
        {
            var entity = db.Model.FindEntityType(clr)!;
            var table = entity.GetTableName()!;
            var key = entity.FindPrimaryKey()!.Properties[0];
            var cols = props.Select(p => entity.FindProperty(p)!.GetColumnName()).ToArray();
            var pending = new List<(object Id, string[] Props)>();

            var conn = db.Database.GetDbConnection();
            var opened = conn.State != System.Data.ConnectionState.Open;
            if (opened) await db.Database.OpenConnectionAsync(ct);
            try
            {
                await using var cmd = conn.CreateCommand();
                cmd.CommandText = $"SELECT \"{key.GetColumnName()}\", {string.Join(", ", cols.Select(c => $"\"{c}\""))} FROM \"{table}\"";
                await using DbDataReader r = await cmd.ExecuteReaderAsync(ct);
                while (await r.ReadAsync(ct))
                {
                    var stale = new List<string>();
                    for (var i = 0; i < props.Length; i++)
                    {
                        if (r.IsDBNull(i + 1)) continue;
                        var raw = r.GetString(i + 1);
                        if (raw.Length == 0) continue;
                        if (FieldCipher.KeyIdOf(raw) != ring.CurrentId) stale.Add(props[i]);
                    }
                    if (stale.Count > 0) pending.Add((ToKey(r.GetValue(0), key.ClrType), stale.ToArray()));
                }
            }
            finally { if (opened) await db.Database.CloseConnectionAsync(); }

            foreach (var chunk in pending.Chunk(Batch))
            {
                foreach (var (id, stale) in chunk)
                {
                    var row = await db.FindAsync(clr, [id], ct);
                    if (row is null) continue;
                    var entry = db.Entry(row);
                    foreach (var p in stale) entry.Property(p).IsModified = true;
                }
                total += chunk.Sum(c => c.Props.Length);
                await db.SaveChangesAsync(ct);
                db.ChangeTracker.Clear();
            }
        }
        return total;
    }

    private static object ToKey(object raw, Type clr) => clr == typeof(Guid)
        ? raw is Guid g ? g : Guid.Parse(Convert.ToString(raw)!)
        : Convert.ChangeType(raw, clr);

    public async Task<int> UpdateHmacsAsync(CancellationToken ct)
    {
        var n = 0;
        foreach (var d in await db.Documents.ToListAsync(ct))
        {
            var h = hasher.Hmac(d.Sha256);
            if (d.ContentHmac == h) continue;
            d.ContentHmac = h;
            n++;
        }
        if (n > 0) await db.SaveChangesAsync(ct);
        db.ChangeTracker.Clear();
        return n;
    }

    public async Task<int> EncryptBlobsAsync(CancellationToken ct)
    {
        if (blobs is not EncryptingBlobStore store) return 0;
        var n = 0;
        foreach (var d in await db.Documents.ToListAsync(ct))
        {
            var target = DocumentBlobKey(d.Id, Path.GetExtension(d.FileName));
            if (d.BlobKey == target && await KeyIdOrMissingAsync(store, d.BlobKey, ct) is var id && (id == ring.CurrentId || id == Missing)) continue;
            if (!await TryRewriteAsync(store, d.BlobKey, target, d.ContentType, ct)) continue;
            if (d.BlobKey != target) await store.DeleteAsync(d.BlobKey, ct);
            d.BlobKey = target;
            await db.SaveChangesAsync(ct);
            n++;
        }
        foreach (var a in await db.Artifacts.ToListAsync(ct))
        {
            if (await KeyIdOrMissingAsync(store, a.BlobKey, ct) is var id && (id == ring.CurrentId || id == Missing)) continue;
            if (await TryRewriteAsync(store, a.BlobKey, a.BlobKey, "application/octet-stream", ct)) n++;
        }
        db.ChangeTracker.Clear();
        return n;
    }

    private const string Missing = "\0missing";

    private async Task<string?> KeyIdOrMissingAsync(EncryptingBlobStore store, string key, CancellationToken ct)
    {
        try { return await store.KeyIdOfAsync(key, ct); }
        catch (Exception e) when (e is FileNotFoundException or DirectoryNotFoundException or Amazon.S3.AmazonS3Exception) { return Missing; }
    }

    private async Task<bool> TryRewriteAsync(EncryptingBlobStore store, string from, string to, string contentType, CancellationToken ct)
    {
        try
        {
            // Read fully first: the source and target can be the same key.
            var ms = new MemoryStream();
            await using (var s = await store.OpenReadAsync(from, ct)) await s.CopyToAsync(ms, ct);
            ms.Position = 0;
            await store.PutAsync(to, ms, contentType, ct);
            return true;
        }
        catch (Exception e) when (e is FileNotFoundException or DirectoryNotFoundException or Amazon.S3.AmazonS3Exception)
        {
            log.LogWarning("Blob {Key} is missing; skipped by the encryption migration", from);
            return false;
        }
    }

    public static string DocumentBlobKey(Guid id, string extension) => $"documents/{id:N}/content{extension.ToLowerInvariant()}";

    /// <summary>
    /// Data Protection key files written before this change are plaintext XML. A new key (encrypted with the master key)
    /// becomes the default, the stored GitHub tokens are re-protected with it, and the plaintext files are deleted.
    /// Session cookies signed with the old keys stop working, so users sign in again once.
    /// </summary>
    public async Task<int> ProtectDataProtectionKeysAsync(string keysDirectory, CancellationToken ct)
    {
        if (!Directory.Exists(keysDirectory)) return 0;
        var plaintext = Directory.GetFiles(keysDirectory, "key-*.xml")
            .Where(f => !File.ReadAllText(f).Contains("<encryptedSecret", StringComparison.Ordinal)).ToList();
        if (plaintext.Count == 0) return 0;

        var credentials = await db.Credentials.Where(c => c.RevokedAt == null).ToListAsync(ct);
        var tokensPlain = new Dictionary<Guid, string>();
        foreach (var c in credentials)
        {
            try { tokensPlain[c.Id] = tokens.Unprotect(c.TokenEncrypted); }
            catch (Exception e) { log.LogWarning(e, "Stored GitHub token {Id} could not be read; it will need a new sign-in", c.Id); }
        }
        keyManager.CreateNewKey(DateTimeOffset.UtcNow, DateTimeOffset.UtcNow.AddDays(90));
        foreach (var c in credentials)
            if (tokensPlain.TryGetValue(c.Id, out var t)) c.TokenEncrypted = tokens.Protect(t);
            else c.RevokedAt = DateTime.UtcNow;
        await db.SaveChangesAsync(ct);
        db.ChangeTracker.Clear();
        foreach (var f in plaintext) File.Delete(f);
        log.LogWarning("Data Protection keys are now encrypted with the master key; {Count} plaintext key file(s) removed. "
            + "Existing sessions end, so users sign in again once.", plaintext.Count);
        return plaintext.Count;
    }

    /// <summary>After a full pass nothing is left under older master keys: they can be removed from the configuration.</summary>
    private async Task RetireOldKeysAsync(CancellationToken ct)
    {
        var old = await db.EncryptionKeyChecks.Where(k => k.KeyId != ring.CurrentId && k.RetiredAt == null).ToListAsync(ct);
        if (old.Count == 0) return;
        foreach (var k in old) k.RetiredAt = DateTime.UtcNow;
        await db.SaveChangesAsync(ct);
        log.LogInformation("Master key(s) {Keys} retired: all data is now encrypted with {Current}", string.Join(", ", old.Select(k => k.KeyId)), ring.CurrentId);
    }
}
