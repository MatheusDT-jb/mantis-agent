using System.Net;
using System.Net.Http.Json;
using System.Text;
using System.Text.Json.Nodes;
using Cae.Backend.Infrastructure.Security;
using Cae.Data;
using Microsoft.EntityFrameworkCore;
using Microsoft.Extensions.DependencyInjection;

namespace Cae.Backend.Tests;

/// <summary>Existing plaintext data is encrypted at the next start; the job is idempotent; a wrong key fails fast.</summary>
[Collection("api")]
public class EncryptionMigrationTests
{
    private const string Csv = "emissor,cnpj,isin,ticker,classe,status\nBANCO MERIDIONAL,12.345.678/0001-90,BRBMRDACNPR7,BMRD4,PN,ATIVO\n";
    private static readonly byte[] Notice = Encoding.UTF8.GetBytes("AVISO AOS ACIONISTAS - Juros sobre o Capital Proprio " + new string('y', 100_000));

    private static byte[] ReadShared(string path)
    {
        using var fs = new FileStream(path, FileMode.Open, FileAccess.Read, FileShare.ReadWrite | FileShare.Delete);
        using var ms = new MemoryStream();
        fs.CopyTo(ms);
        return ms.ToArray();
    }

    private static string AllData(string dir)
    {
        Microsoft.Data.Sqlite.SqliteConnection.ClearAllPools();
        var sb = new StringBuilder();
        foreach (var f in Directory.EnumerateFiles(dir, "*", SearchOption.AllDirectories)) sb.Append(Encoding.UTF8.GetString(ReadShared(f)));
        return sb.ToString();
    }

    /// <summary>The password hashes as stored, bypassing the column converter.</summary>
    internal static Task<List<string>> RawPasswordHashesAsync(CaeDbContext db) =>
        db.Database.SqlQueryRaw<string>("SELECT \"PasswordHash\" AS \"Value\" FROM \"Users\" WHERE \"PasswordHash\" IS NOT NULL").ToListAsync();

    [Fact]
    public async Task Plaintext_data_is_encrypted_at_the_next_start_and_the_job_is_idempotent()
    {
        var dir = Path.Combine(Path.GetTempPath(), "mantis-test-mig-" + Guid.NewGuid().ToString("N")[..8]);
        try
        {
            string docId;
            using (var plain = new ApiHost(new() { ["Cae__Encryption__Enabled"] = "false" }, dir))
            {
                var (token, userId) = await plain.CreateTokenAsync("documents:write documents:read golden:write golden:read");
                var runId = await plain.CreateRunAsync(userId);
                using var c = plain.Client(token);
                var up = await c.PostAsync($"/api/runs/{runId}/documents", new MultipartFormDataContent { { new ByteArrayContent(Notice), "files", "aviso.txt" } });
                docId = (await up.Content.ReadFromJsonAsync<JsonArray>())![0]!["id"]!.GetValue<string>();
                await c.PostAsync("/api/golden-sets", new MultipartFormDataContent { { new ByteArrayContent(Encoding.UTF8.GetBytes(Csv)), "file", "g.csv" } });

                // A stored GitHub token, protected with a (plaintext) Data Protection key.
                using var scope = plain.Factory.Services.CreateScope();
                var db = scope.ServiceProvider.GetRequiredService<CaeDbContext>();
                var protector = scope.ServiceProvider.GetRequiredService<Cae.Backend.Infrastructure.TokenProtector>();
                db.Credentials.Add(new Credential { UserId = (await db.Users.FirstAsync()).Id, Kind = "PAT", TokenEncrypted = protector.Protect("github_pat_example") });
                await db.SaveChangesAsync();
                Assert.All(await RawPasswordHashesAsync(db), h => Assert.False(FieldEncryption.IsEncrypted(h)));
            }
            var before = AllData(dir);
            Assert.Contains("AVISO AOS ACIONISTAS", before);
            Assert.Contains("BRBMRDACNPR7", before);
            Assert.DoesNotContain("encryptedSecret", before); // Data Protection keys written in plaintext

            using (var host = new ApiHost(dataDir: dir))
            {
                var after = AllData(dir);
                Assert.DoesNotContain("AVISO AOS ACIONISTAS", after);
                Assert.DoesNotContain("BRBMRDACNPR7", after);
                Assert.Contains("encryptedSecret", after);

                var (token, _) = await host.CreateTokenAsync("documents:read golden:read");
                using var c = host.Client(token);
                Assert.Equal(Notice, await c.GetByteArrayAsync($"/api/documents/{docId}/content"));
                var sets = await c.GetFromJsonAsync<JsonArray>("/api/golden-sets");
                var rows = await c.GetFromJsonAsync<JsonArray>($"/api/golden-sets/{sets![0]!["id"]}/records");
                Assert.Equal("BRBMRDACNPR7", rows![0]!["isin"]!.GetValue<string>());

                using var scope = host.Factory.Services.CreateScope();
                var job = scope.ServiceProvider.GetRequiredService<EncryptionMigration>();
                Assert.Equal(0, await job.EncryptColumnsAsync(default));
                Assert.Equal(0, await job.UpdateHmacsAsync(default));
                Assert.Equal(0, await job.EncryptBlobsAsync(default));
                Assert.Equal(0, await job.ProtectDataProtectionKeysAsync(Path.Combine(dir, "keys"), default));

                var db = scope.ServiceProvider.GetRequiredService<CaeDbContext>();
                var doc = await db.Documents.SingleAsync();
                Assert.Equal(EncryptionMigration.DocumentBlobKey(doc.Id, ".txt"), doc.BlobKey); // no content hash in the path
                var cred = await db.Credentials.SingleAsync();
                Assert.Null(cred.RevokedAt);
                Assert.Equal("github_pat_example", scope.ServiceProvider.GetRequiredService<Cae.Backend.Infrastructure.TokenProtector>().Unprotect(cred.TokenEncrypted));
                // The password hash was encrypted too, and the sign-in above (CreateTokenAsync) still verified it.
                var hashes = await RawPasswordHashesAsync(db);
                Assert.NotEmpty(hashes);
                Assert.All(hashes, h => Assert.StartsWith(FieldEncryption.Prefix, h));
            }

            var wrong = Assert.ThrowsAny<Exception>(() => new ApiHost(new() { ["Cae__Encryption__MasterKey"] = EncryptionTests.Key + "-wrong" }, dir));
            Assert.Contains("master key", (wrong.InnerException ?? wrong).Message + wrong.Message);
        }
        finally
        {
            Microsoft.Data.Sqlite.SqliteConnection.ClearAllPools();
            ApiHost.DeleteData(dir);
        }
    }
}
