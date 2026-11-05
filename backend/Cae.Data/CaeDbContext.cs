using Microsoft.AspNetCore.Identity.EntityFrameworkCore;
using Microsoft.EntityFrameworkCore;

namespace Cae.Data;

/// <summary>
/// Application data plus the account tables: Identity (users, without roles) and OpenIddict (OAuth clients, grants and
/// tokens of planning/12 §4).
/// </summary>
public class CaeDbContext(DbContextOptions<CaeDbContext> options) : IdentityUserContext<User, Guid>(options)
{
    public DbSet<Credential> Credentials => Set<Credential>();
    public DbSet<GoldenSet> GoldenSets => Set<GoldenSet>();
    public DbSet<GoldenRecord> GoldenRecords => Set<GoldenRecord>();
    public DbSet<Document> Documents => Set<Document>();
    public DbSet<Run> Runs => Set<Run>();
    public DbSet<RunDocument> RunDocuments => Set<RunDocument>();
    public DbSet<RunStep> RunSteps => Set<RunStep>();
    public DbSet<Record> Records => Set<Record>();
    public DbSet<ReviewTask> ReviewTasks => Set<ReviewTask>();
    public DbSet<Correction> Corrections => Set<Correction>();
    public DbSet<ChatMessage> ChatMessages => Set<ChatMessage>();
    public DbSet<Artifact> Artifacts => Set<Artifact>();
    public DbSet<AuditEvent> AuditEvents => Set<AuditEvent>();
    public DbSet<AiUsage> AiUsages => Set<AiUsage>();
    public DbSet<AccessToken> AccessTokens => Set<AccessToken>();
    public DbSet<EncryptionKeyCheck> EncryptionKeyChecks => Set<EncryptionKeyCheck>();
    public DbSet<DelegatedTask> DelegatedTasks => Set<DelegatedTask>();

    protected override void OnModelCreating(ModelBuilder b)
    {
        base.OnModelCreating(b);
        b.UseOpenIddict();
        b.Entity<User>().ToTable("Users");
        b.Entity<User>().HasIndex(u => u.GitHubId).IsUnique();
        b.Entity<User>().Property(u => u.GitHubLogin).HasMaxLength(100);
        b.Entity<Credential>().HasOne(c => c.User).WithMany(u => u.Credentials).HasForeignKey(c => c.UserId);

        b.Entity<GoldenSet>().HasMany(g => g.Records).WithOne().HasForeignKey(r => r.GoldenSetId).OnDelete(DeleteBehavior.Cascade);
        b.Entity<GoldenSet>().Property(g => g.Name).HasMaxLength(200);
        b.Entity<GoldenRecord>().HasIndex(r => r.GoldenSetId);

        b.Entity<Document>().HasIndex(d => d.ContentHmac);
        b.Entity<Document>().Property(d => d.ContentHmac).HasMaxLength(64);
        b.Entity<Document>().Property(d => d.FileName).HasMaxLength(400);

        b.Entity<Run>().HasIndex(r => r.ShortId).IsUnique();
        b.Entity<Run>().HasOne(r => r.GoldenSet).WithMany().HasForeignKey(r => r.GoldenSetId).OnDelete(DeleteBehavior.Restrict);
        b.Entity<Run>().HasMany(r => r.Documents).WithOne().HasForeignKey(d => d.RunId).OnDelete(DeleteBehavior.Cascade);
        b.Entity<Run>().HasMany(r => r.Steps).WithOne().HasForeignKey(s => s.RunId).OnDelete(DeleteBehavior.Cascade);
        b.Entity<Run>().HasMany(r => r.Records).WithOne().HasForeignKey(s => s.RunId).OnDelete(DeleteBehavior.Cascade);
        b.Entity<Run>().HasMany(r => r.Artifacts).WithOne().HasForeignKey(s => s.RunId).OnDelete(DeleteBehavior.Cascade);
        b.Entity<RunDocument>().HasOne(d => d.Document).WithMany().HasForeignKey(d => d.DocumentId).OnDelete(DeleteBehavior.Restrict);

        b.Entity<RunStep>().HasIndex(s => new { s.RunId, s.DocumentName, s.Stage }).IsUnique();
        b.Entity<Record>().HasIndex(r => new { r.RunId, r.RecordId }).IsUnique();
        b.Entity<ReviewTask>().HasIndex(t => new { t.RunId, t.Status });
        b.Entity<ReviewTask>().HasMany(t => t.Corrections).WithOne().HasForeignKey(c => c.ReviewTaskId).OnDelete(DeleteBehavior.Cascade);
        b.Entity<ChatMessage>().HasIndex(m => new { m.RunId, m.At });
        b.Entity<Artifact>().HasIndex(a => new { a.RunId, a.Name });
        b.Entity<AuditEvent>().HasIndex(a => a.At);
        b.Entity<AiUsage>().HasIndex(u => u.At);
        b.Entity<AiUsage>().HasIndex(u => new { u.RunId, u.DocumentName });
        b.Entity<AiUsage>().HasIndex(u => u.EventId).IsUnique();
        b.Entity<AiUsage>().Property(u => u.Purpose).HasMaxLength(40);
        b.Entity<AiUsage>().Property(u => u.Provider).HasMaxLength(40);
        b.Entity<AiUsage>().Property(u => u.Model).HasMaxLength(200);
        b.Entity<AiUsage>().Property(u => u.EventId).HasMaxLength(120);

        b.Entity<AccessToken>().HasIndex(t => t.SecretHash).IsUnique();
        b.Entity<AccessToken>().HasIndex(t => t.UserId);
        b.Entity<AccessToken>().HasOne(t => t.User).WithMany().HasForeignKey(t => t.UserId).OnDelete(DeleteBehavior.Cascade);
        b.Entity<AccessToken>().Property(t => t.Name).HasMaxLength(100);
        b.Entity<AccessToken>().Property(t => t.Prefix).HasMaxLength(20);
        b.Entity<AccessToken>().Property(t => t.SecretHash).HasMaxLength(64);
        b.Entity<AccessToken>().Property(t => t.Scopes).HasMaxLength(500);
        b.Entity<EncryptionKeyCheck>().HasKey(k => k.KeyId);
        b.Entity<EncryptionKeyCheck>().Property(k => k.KeyId).HasMaxLength(32);
        b.Entity<Run>().Property(r => r.Source).HasMaxLength(10);
        b.Entity<Run>().Property(r => r.Investigator).HasMaxLength(10);
        b.Entity<DelegatedTask>().HasIndex(t => new { t.RunId, t.Status });
        b.Entity<DelegatedTask>().HasIndex(t => new { t.Status, t.ExpiresAt });
        b.Entity<DelegatedTask>().HasOne<Run>().WithMany().HasForeignKey(t => t.RunId).OnDelete(DeleteBehavior.Cascade);
        b.Entity<DelegatedTask>().Property(t => t.Kind).HasMaxLength(20);
        b.Entity<DelegatedTask>().Property(t => t.Stage).HasMaxLength(20);
        b.Entity<DelegatedTask>().Property(t => t.Status).HasMaxLength(20);

        // Encryption at rest (planning/10 §1.1, D3): crucial data and every derived copy of the same values.
        // These columns can't be filtered, sorted or indexed in SQL; the code only loads and parses them.
        Encrypt(b.Entity<GoldenSet>().Property(x => x.CsvContent), DataClass.Golden);
        foreach (var p in new[] { "Emissor", "Cnpj", "Isin", "Ticker", "Classe", "SegmentoListagem", "Status" })
            b.Entity<GoldenRecord>().Property<string>(p).HasConversion(new EncryptedConverter(DataClass.Golden));
        Encrypt(b.Entity<Document>().Property(x => x.Sha256), DataClass.Documents);
        Encrypt(b.Entity<Record>().Property(x => x.PayloadJson), DataClass.Outputs);
        Encrypt(b.Entity<Run>().Property(x => x.SummaryJson!), DataClass.Derived);
        Encrypt(b.Entity<ReviewTask>().Property(x => x.ReasonsJson), DataClass.Derived);
        Encrypt(b.Entity<ReviewTask>().Property(x => x.Justification!), DataClass.Derived);
        Encrypt(b.Entity<Correction>().Property(x => x.OldValue!), DataClass.Derived);
        Encrypt(b.Entity<Correction>().Property(x => x.NewValue!), DataClass.Derived);
        Encrypt(b.Entity<Correction>().Property(x => x.Justification), DataClass.Derived);
        Encrypt(b.Entity<ChatMessage>().Property(x => x.Content), DataClass.Derived);
        Encrypt(b.Entity<ChatMessage>().Property(x => x.MetaJson!), DataClass.Derived);
        Encrypt(b.Entity<RunStep>().Property(x => x.Log), DataClass.Derived);
        Encrypt(b.Entity<AuditEvent>().Property(x => x.DataJson!), DataClass.Audit);
        Encrypt(b.Entity<Run>().Property(x => x.WorkerStateJson!), DataClass.Mcp);
        foreach (var p in new[] { "PacketJson", "SnapshotJson", "AnswerJson", "ToolCallsJson" })
            b.Entity<DelegatedTask>().Property<string>(p).HasConversion(new EncryptedConverter(DataClass.Mcp));
    }

    private static void Encrypt(Microsoft.EntityFrameworkCore.Metadata.Builders.PropertyBuilder<string> p, string purpose) =>
        p.HasConversion(new EncryptedConverter(purpose));

    /// <summary>Every encrypted column, for the migration job (entity type → properties).</summary>
    public static readonly (Type Entity, string[] Properties)[] EncryptedColumns =
    [
        (typeof(GoldenSet), ["CsvContent"]),
        (typeof(GoldenRecord), ["Emissor", "Cnpj", "Isin", "Ticker", "Classe", "SegmentoListagem", "Status"]),
        (typeof(Document), ["Sha256"]),
        (typeof(Record), ["PayloadJson"]),
        (typeof(Run), ["SummaryJson", "WorkerStateJson"]),
        (typeof(ReviewTask), ["ReasonsJson", "Justification"]),
        (typeof(Correction), ["OldValue", "NewValue", "Justification"]),
        (typeof(ChatMessage), ["Content", "MetaJson"]),
        (typeof(RunStep), ["Log"]),
        (typeof(AuditEvent), ["DataJson"]),
        (typeof(DelegatedTask), ["PacketJson", "SnapshotJson", "AnswerJson", "ToolCallsJson"]),
    ];
}

public static class DbProvider
{
    public const string Sqlite = "Sqlite";
    public const string Postgres = "Postgres";

    public static void Configure(DbContextOptionsBuilder options, string provider, string connectionString)
    {
        if (provider.Equals(Postgres, StringComparison.OrdinalIgnoreCase))
            options.UseNpgsql(connectionString, o => o.MigrationsAssembly("Cae.Migrations.Postgres"));
        else
            options.UseSqlite(connectionString, o => o.MigrationsAssembly("Cae.Migrations.Sqlite"));
    }
}
