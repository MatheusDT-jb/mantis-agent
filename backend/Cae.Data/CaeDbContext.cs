using Microsoft.EntityFrameworkCore;

namespace Cae.Data;

public class CaeDbContext(DbContextOptions<CaeDbContext> options) : DbContext(options)
{
    public DbSet<User> Users => Set<User>();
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

    protected override void OnModelCreating(ModelBuilder b)
    {
        b.Entity<User>().HasIndex(u => u.GitHubId).IsUnique();
        b.Entity<User>().Property(u => u.GitHubLogin).HasMaxLength(100);
        b.Entity<Credential>().HasOne(c => c.User).WithMany(u => u.Credentials).HasForeignKey(c => c.UserId);

        b.Entity<GoldenSet>().HasMany(g => g.Records).WithOne().HasForeignKey(r => r.GoldenSetId).OnDelete(DeleteBehavior.Cascade);
        b.Entity<GoldenSet>().Property(g => g.Name).HasMaxLength(200);
        b.Entity<GoldenRecord>().HasIndex(r => new { r.GoldenSetId, r.Isin });

        b.Entity<Document>().HasIndex(d => d.Sha256);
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
    }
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
