using Microsoft.AspNetCore.Identity.EntityFrameworkCore;
using Microsoft.EntityFrameworkCore;

namespace Cae.Data;

/// <summary>
/// Application data plus the account tables: Identity (users, without roles) and OpenIddict (OAuth clients, grants and
/// tokens of planning/12 §4).
/// </summary>
/// <summary>
/// Who the current request acts for (planning/13 §4). <see cref="Bypass"/> is true for code that must see every
/// account's rows: worker callbacks (/internal, guarded by the internal key), startup jobs and background services.
/// </summary>
public interface IOwnerScope
{
    Guid? OwnerId { get; }
    bool Bypass { get; }
}

/// <summary>A row of another account was about to be written (planning/13 §4.3).</summary>
public sealed class OwnershipViolationException(string message) : InvalidOperationException(message);

/// <summary>
/// Application data plus the account tables: Identity (users, without roles) and OpenIddict (OAuth clients, grants and
/// tokens of planning/12 §4). Runs, executions, documents and golden sets are filtered per owner (planning/13 §4).
/// </summary>
public class CaeDbContext : IdentityUserContext<User, Guid>
{
    private readonly IOwnerScope? _scope;

    /// <summary>Without an owner scope (design time, tools): every row is visible.</summary>
    public CaeDbContext(DbContextOptions<CaeDbContext> options) : base(options) { }

    public CaeDbContext(DbContextOptions<CaeDbContext> options, IOwnerScope scope) : base(options) => _scope = scope;

    /// <summary>Read by the query filters (EF parameterizes context members per query).</summary>
    public bool OwnerBypass => _scope?.Bypass ?? true;
    public Guid OwnerFilterId => _scope?.OwnerId ?? Guid.Empty;

    public DbSet<Credential> Credentials => Set<Credential>();
    public DbSet<GoldenSet> GoldenSets => Set<GoldenSet>();
    public DbSet<GoldenRecord> GoldenRecords => Set<GoldenRecord>();
    public DbSet<Document> Documents => Set<Document>();
    public DbSet<Run> Runs => Set<Run>();
    public DbSet<Execution> Executions => Set<Execution>();
    public DbSet<ExecutionDocument> ExecutionDocuments => Set<ExecutionDocument>();
    public DbSet<ExecutionStep> ExecutionSteps => Set<ExecutionStep>();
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

    public override int SaveChanges(bool acceptAllChangesOnSuccess)
    {
        ApplyOwnership();
        return base.SaveChanges(acceptAllChangesOnSuccess);
    }

    public override Task<int> SaveChangesAsync(bool acceptAllChangesOnSuccess, CancellationToken cancellationToken = default)
    {
        ApplyOwnership();
        return base.SaveChangesAsync(acceptAllChangesOnSuccess, cancellationToken);
    }

    /// <summary>New owned rows get the current owner; rows of another account can't be added, changed or deleted.</summary>
    private void ApplyOwnership()
    {
        if (OwnerBypass) return;
        foreach (var e in ChangeTracker.Entries())
        {
            if (e.State is not (EntityState.Added or EntityState.Modified or EntityState.Deleted)) continue;
            var prop = e.Entity switch { Run or Execution or Document or GoldenSet => e.Property("OwnerId"), _ => null };
            if (prop is null) continue;
            if (e.State == EntityState.Added && prop.CurrentValue is null) prop.CurrentValue = OwnerFilterId;
            var owner = e.State == EntityState.Added ? prop.CurrentValue : prop.OriginalValue;
            if (owner is not Guid g || g != OwnerFilterId || OwnerFilterId == Guid.Empty)
                throw new OwnershipViolationException($"{e.Entity.GetType().Name} belongs to another account");
        }
    }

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
        b.Entity<GoldenSet>().HasIndex(g => g.OwnerId);
        b.Entity<GoldenRecord>().HasIndex(r => r.GoldenSetId);

        b.Entity<Document>().HasIndex(d => new { d.RunId, d.ContentHmac });
        b.Entity<Document>().HasIndex(d => d.OwnerId);
        b.Entity<Document>().Property(d => d.ContentHmac).HasMaxLength(64);
        b.Entity<Document>().Property(d => d.FileName).HasMaxLength(400);

        // Runs (containers) and their executions (planning/13 §2).
        b.Entity<Run>().HasIndex(r => r.ShortId).IsUnique();
        b.Entity<Run>().HasIndex(r => r.OwnerId);
        b.Entity<Run>().Property(r => r.Name).HasMaxLength(200);
        b.Entity<Run>().Property(r => r.ShortId).HasMaxLength(20);
        b.Entity<Run>().HasOne(r => r.GoldenSet).WithMany().HasForeignKey(r => r.GoldenSetId).OnDelete(DeleteBehavior.Restrict);
        b.Entity<Run>().HasMany(r => r.Documents).WithOne().HasForeignKey(d => d.RunId).OnDelete(DeleteBehavior.Restrict);
        b.Entity<Run>().HasMany(r => r.Executions).WithOne(e => e.Run).HasForeignKey(e => e.RunId).OnDelete(DeleteBehavior.Restrict);

        b.Entity<Execution>().HasIndex(r => r.ShortId).IsUnique();
        b.Entity<Execution>().HasIndex(r => new { r.RunId, r.Number });
        b.Entity<Execution>().HasIndex(r => r.OwnerId);
        b.Entity<Execution>().HasOne(r => r.GoldenSet).WithMany().HasForeignKey(r => r.GoldenSetId).OnDelete(DeleteBehavior.Restrict);
        b.Entity<Execution>().HasMany(r => r.Documents).WithOne().HasForeignKey(d => d.ExecutionId).OnDelete(DeleteBehavior.Cascade);
        b.Entity<Execution>().HasMany(r => r.Steps).WithOne().HasForeignKey(s => s.ExecutionId).OnDelete(DeleteBehavior.Cascade);
        b.Entity<Execution>().HasMany(r => r.Records).WithOne().HasForeignKey(s => s.ExecutionId).OnDelete(DeleteBehavior.Cascade);
        b.Entity<Execution>().HasMany(r => r.Artifacts).WithOne().HasForeignKey(s => s.ExecutionId).OnDelete(DeleteBehavior.Cascade);
        b.Entity<ExecutionDocument>().HasOne(d => d.Document).WithMany().HasForeignKey(d => d.DocumentId).OnDelete(DeleteBehavior.Restrict);

        b.Entity<ExecutionStep>().HasIndex(s => new { s.ExecutionId, s.DocumentName, s.Stage }).IsUnique();
        b.Entity<Record>().HasIndex(r => new { r.ExecutionId, r.RecordId }).IsUnique();
        b.Entity<ReviewTask>().HasIndex(t => new { t.ExecutionId, t.Status });
        b.Entity<ReviewTask>().HasMany(t => t.Corrections).WithOne().HasForeignKey(c => c.ReviewTaskId).OnDelete(DeleteBehavior.Cascade);
        b.Entity<ChatMessage>().HasIndex(m => new { m.ExecutionId, m.At });
        b.Entity<Artifact>().HasIndex(a => new { a.ExecutionId, a.Name });
        b.Entity<AuditEvent>().HasIndex(a => a.At);
        b.Entity<AiUsage>().HasIndex(u => u.At);
        b.Entity<AiUsage>().HasIndex(u => new { u.ExecutionId, u.DocumentName });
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
        b.Entity<Execution>().Property(r => r.Source).HasMaxLength(10);
        b.Entity<Execution>().Property(r => r.Investigator).HasMaxLength(10);
        b.Entity<DelegatedTask>().HasIndex(t => new { t.ExecutionId, t.Status });
        b.Entity<DelegatedTask>().HasIndex(t => new { t.Status, t.ExpiresAt });
        b.Entity<DelegatedTask>().HasOne<Execution>().WithMany().HasForeignKey(t => t.ExecutionId).OnDelete(DeleteBehavior.Cascade);
        b.Entity<DelegatedTask>().Property(t => t.Kind).HasMaxLength(20);
        b.Entity<DelegatedTask>().Property(t => t.Stage).HasMaxLength(20);
        b.Entity<DelegatedTask>().Property(t => t.Status).HasMaxLength(20);

        // Per-account isolation (planning/13 §4): owned roots filter on their owner, children through their execution
        // (or golden set). Someone else's row is simply not found (404).
        b.Entity<Run>().HasQueryFilter(r => OwnerBypass || r.OwnerId == OwnerFilterId);
        b.Entity<Execution>().HasQueryFilter(r => OwnerBypass || r.OwnerId == OwnerFilterId);
        b.Entity<Document>().HasQueryFilter(d => OwnerBypass || d.OwnerId == OwnerFilterId);
        b.Entity<GoldenSet>().HasQueryFilter(g => OwnerBypass || g.OwnerId == OwnerFilterId);
        b.Entity<GoldenRecord>().HasQueryFilter(r => OwnerBypass || GoldenSets.Any(g => g.Id == r.GoldenSetId));
        b.Entity<ExecutionDocument>().HasQueryFilter(x => OwnerBypass || Executions.Any(e => e.Id == x.ExecutionId));
        b.Entity<ExecutionStep>().HasQueryFilter(x => OwnerBypass || Executions.Any(e => e.Id == x.ExecutionId));
        b.Entity<Record>().HasQueryFilter(x => OwnerBypass || Executions.Any(e => e.Id == x.ExecutionId));
        b.Entity<ReviewTask>().HasQueryFilter(x => OwnerBypass || Executions.Any(e => e.Id == x.ExecutionId));
        b.Entity<ChatMessage>().HasQueryFilter(x => OwnerBypass || Executions.Any(e => e.Id == x.ExecutionId));
        b.Entity<Artifact>().HasQueryFilter(x => OwnerBypass || Executions.Any(e => e.Id == x.ExecutionId));
        b.Entity<DelegatedTask>().HasQueryFilter(x => OwnerBypass || Executions.Any(e => e.Id == x.ExecutionId));
        b.Entity<AiUsage>().HasQueryFilter(x => OwnerBypass || (x.ExecutionId != null && Executions.Any(e => e.Id == x.ExecutionId)));
    // Encryption at rest (planning/10 §1.1, D3): crucial data and every derived copy of the same values.
        // These columns can't be filtered, sorted or indexed in SQL; the code only loads and parses them.
        Encrypt(b.Entity<GoldenSet>().Property(x => x.CsvContent), DataClass.Golden);
        foreach (var p in new[] { "Emissor", "Cnpj", "Isin", "Ticker", "Classe", "SegmentoListagem", "Status" })
            b.Entity<GoldenRecord>().Property<string>(p).HasConversion(new EncryptedConverter(DataClass.Golden));
        Encrypt(b.Entity<Document>().Property(x => x.Sha256), DataClass.Documents);
        Encrypt(b.Entity<Record>().Property(x => x.PayloadJson), DataClass.Outputs);
        Encrypt(b.Entity<Execution>().Property(x => x.SummaryJson!), DataClass.Derived);
        Encrypt(b.Entity<ReviewTask>().Property(x => x.ReasonsJson), DataClass.Derived);
        Encrypt(b.Entity<ReviewTask>().Property(x => x.Justification!), DataClass.Derived);
        Encrypt(b.Entity<Correction>().Property(x => x.OldValue!), DataClass.Derived);
        Encrypt(b.Entity<Correction>().Property(x => x.NewValue!), DataClass.Derived);
        Encrypt(b.Entity<Correction>().Property(x => x.Justification), DataClass.Derived);
        Encrypt(b.Entity<ChatMessage>().Property(x => x.Content), DataClass.Derived);
        Encrypt(b.Entity<ChatMessage>().Property(x => x.MetaJson!), DataClass.Derived);
        Encrypt(b.Entity<ExecutionStep>().Property(x => x.Log), DataClass.Derived);
        Encrypt(b.Entity<AuditEvent>().Property(x => x.DataJson!), DataClass.Audit);
        Encrypt(b.Entity<Execution>().Property(x => x.WorkerStateJson!), DataClass.Mcp);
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
        (typeof(Execution), ["SummaryJson", "WorkerStateJson"]),
        (typeof(ReviewTask), ["ReasonsJson", "Justification"]),
        (typeof(Correction), ["OldValue", "NewValue", "Justification"]),
        (typeof(ChatMessage), ["Content", "MetaJson"]),
        (typeof(ExecutionStep), ["Log"]),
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
