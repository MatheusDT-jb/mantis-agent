using Microsoft.AspNetCore.Identity;

namespace Cae.Data;

public static class RunStatus
{
    public const string Queued = "queued";
    public const string Running = "running";
    public const string Finalizing = "finalizing";
    public const string Completed = "completed";
    public const string Failed = "failed";
    public const string Cancelled = "cancelled";
    /// <summary>Every document is finished or paused on a step delegated to the MCP client (planning/11 §3.3).</summary>
    public const string AwaitingClient = "awaiting_client";
}

public static class ReviewStatus
{
    public const string Open = "open";
    public const string Resolved = "resolved";
    /// <summary>A newer execution of the same run processed the document again (planning/13 E10).</summary>
    public const string Superseded = "superseded";
}

/// <summary>
/// A Mantis account: email + password through ASP.NET Core Identity (planning/12 §2). GitHub is only linked, for
/// Copilot and the avatar (D1). Rows from before accounts have a GitHub id but no email and can't sign in; linking the
/// same GitHub account to a new account takes them over (§2.4).
/// </summary>
public class User : IdentityUser<Guid>
{
    public User()
    {
        Id = Guid.NewGuid();
        SecurityStamp = Guid.NewGuid().ToString("N");
    }

    /// <summary>Linked GitHub account (null until linked); one GitHub account per Mantis account.</summary>
    public long? GitHubId { get; set; }
    public string? GitHubLogin { get; set; }
    public string? Name { get; set; }
    /// <summary>The linked GitHub account's photo, shown at the top right.</summary>
    public string? AvatarUrl { get; set; }
    public DateTime CreatedAt { get; set; } = DateTime.UtcNow;
    public DateTime LastLoginAt { get; set; } = DateTime.UtcNow;
    /// <summary>Run settings (pipeline mode, models per step, policy, Copilot double-check) shared by the UI and the mantis CLI.</summary>
    public string? SettingsJson { get; set; }
    public List<Credential> Credentials { get; set; } = [];
}

public class Credential
{
    public Guid Id { get; set; } = Guid.NewGuid();
    public Guid UserId { get; set; }
    public User? User { get; set; }
    public string Kind { get; set; } = "DEVICE"; // DEVICE | PAT
    public string TokenEncrypted { get; set; } = "";
    public string? Scopes { get; set; }
    public DateTime CreatedAt { get; set; } = DateTime.UtcNow;
    public DateTime? RevokedAt { get; set; }
}

public class GoldenSet
{
    public Guid Id { get; set; } = Guid.NewGuid();
    /// <summary>Owner of this library entry (planning/13: golden records are a library per account).</summary>
    public Guid? OwnerId { get; set; }
    public string Name { get; set; } = "";
    public int Version { get; set; } = 1;
    public string Sha256 { get; set; } = "";
    public string CsvContent { get; set; } = "";
    /// <summary>Copied from the seeded golden records file.</summary>
    public bool IsDefault { get; set; }
    /// <summary>The owner's default set, preselected for new runs (one per owner).</summary>
    public bool IsActive { get; set; }
    public string? UploadedBy { get; set; }
    public DateTime CreatedAt { get; set; } = DateTime.UtcNow;
    public List<GoldenRecord> Records { get; set; } = [];
}

public class GoldenRecord
{
    public Guid Id { get; set; } = Guid.NewGuid();
    public Guid GoldenSetId { get; set; }
    public string Emissor { get; set; } = "";
    public string Cnpj { get; set; } = "";
    public string Isin { get; set; } = "";
    public string Ticker { get; set; } = "";
    public string Classe { get; set; } = "";
    public string? SegmentoListagem { get; set; }
    public string Status { get; set; } = "";
}

public class Document
{
    public Guid Id { get; set; } = Guid.NewGuid();
    /// <summary>The run that owns the document (planning/13: each run has its own document set).</summary>
    public Guid? RunId { get; set; }
    public Guid? OwnerId { get; set; }
    public string FileName { get; set; } = "";
    /// <summary>SHA-256 of the content (encrypted column; shown to users, never queried).</summary>
    public string Sha256 { get; set; } = "";
    /// <summary>Keyed HMAC of <see cref="Sha256"/>: duplicate detection without storing a plain hash (planning/10 D4).</summary>
    public string ContentHmac { get; set; } = "";
    public string ContentType { get; set; } = "";
    public long SizeBytes { get; set; }
    public string BlobKey { get; set; } = "";
    public string? UploadedBy { get; set; }
    public DateTime CreatedAt { get; set; } = DateTime.UtcNow;
    /// <summary>Removed from its run; kept while an execution still refers to it.</summary>
    public bool Deleted { get; set; }
}

/// <summary>
/// A run (planning/13 §1): a named container that owns its documents, picks a golden set from the owner's library and
/// is executed as many times as needed. Archived runs are hidden and can be restored (E9).
/// </summary>
public class Run
{
    public Guid Id { get; set; } = Guid.NewGuid();
    public Guid? OwnerId { get; set; }
    public string Name { get; set; } = "";
    public string ShortId { get; set; } = "";
    /// <summary>The golden set this run validates against (a version in the owner's library).</summary>
    public Guid? GoldenSetId { get; set; }
    public GoldenSet? GoldenSet { get; set; }
    public Guid? LastExecutionId { get; set; }
    public DateTime CreatedAt { get; set; } = DateTime.UtcNow;
    public DateTime UpdatedAt { get; set; } = DateTime.UtcNow;
    public DateTime? ArchivedAt { get; set; }
    public List<Document> Documents { get; set; } = [];
    public List<Execution> Executions { get; set; } = [];
}

/// <summary>
/// One execution of a <see cref="Run"/> (planning/13 §1): the documents processed, the settings and golden set used,
/// steps, records, outputs, reviews, chat, AI usage and MCP delegations. Executions are numbered per run.
/// </summary>
public class Execution
{
    public Guid Id { get; set; } = Guid.NewGuid();
    public string ShortId { get; set; } = "";
    /// <summary>The run this execution belongs to (null only before the planning/13 data migration).</summary>
    public Guid? RunId { get; set; }
    public Run? Run { get; set; }
    /// <summary>1, 2, … per run.</summary>
    public int Number { get; set; } = 1;
    public Guid? OwnerId { get; set; }
    public string Status { get; set; } = RunStatus.Queued;
    public string PolicyProfile { get; set; } = "case";
    public bool UseCopilot { get; set; }
    /// <summary>hybrid (Laya + Ollama + Copilot) | copilot (Copilot classifies, extracts and investigates)</summary>
    public string PipelineMode { get; set; } = "hybrid";
    /// <summary>Models chosen per step: classify / extract / investigate (Copilot) and local_extract (Ollama).</summary>
    public string? ModelsJson { get; set; }
    /// <summary>Interface that started the execution: ui | mcp | mcp-local | cli.</summary>
    public string Source { get; set; } = "ui";
    /// <summary>Who double-checks uncertain documents: copilot | client (the MCP caller's provider) | none. Null = legacy (UseCopilot).</summary>
    public string? Investigator { get; set; }
    /// <summary>MCP client info (label, model) from execute-workflow, kept for the audit trail.</summary>
    public string? ClientInfoJson { get; set; }
    /// <summary>Delegated runs: input hashes + manifest metadata recorded by the worker, used to write the outputs at the end (encrypted).</summary>
    public string? WorkerStateJson { get; set; }
    public Guid GoldenSetId { get; set; }
    public GoldenSet? GoldenSet { get; set; }
    public string? StartedBy { get; set; }
    public string? Message { get; set; }
    public string? SummaryJson { get; set; }
    public DateTime CreatedAt { get; set; } = DateTime.UtcNow;
    public DateTime? StartedAt { get; set; }
    public DateTime? FinishedAt { get; set; }
    public List<ExecutionDocument> Documents { get; set; } = [];
    public List<ExecutionStep> Steps { get; set; } = [];
    public List<Record> Records { get; set; } = [];
    public List<Artifact> Artifacts { get; set; } = [];
}

public class ExecutionDocument
{
    public Guid Id { get; set; } = Guid.NewGuid();
    public Guid ExecutionId { get; set; }
    public Guid DocumentId { get; set; }
    public Document? Document { get; set; }
    public string FileName { get; set; } = "";
    public string Status { get; set; } = "queued";
    public string? Decision { get; set; }
    /// <summary>First pipeline stage started (telemetry: processing time).</summary>
    public DateTime? StartedAt { get; set; }
    /// <summary>Pipeline finished for the document (telemetry: processing time / time to done).</summary>
    public DateTime? FinishedAt { get; set; }
}

public class ExecutionStep
{
    public Guid Id { get; set; } = Guid.NewGuid();
    public Guid ExecutionId { get; set; }
    public string DocumentName { get; set; } = "";
    public string Stage { get; set; } = "";
    public int Order { get; set; }
    public string Status { get; set; } = "queued";
    public string? Message { get; set; }
    public int? DurationMs { get; set; }
    public DateTime? StartedAt { get; set; }
    public DateTime? FinishedAt { get; set; }
    public string Log { get; set; } = "";
}

public class Record
{
    public Guid Id { get; set; } = Guid.NewGuid();
    public Guid ExecutionId { get; set; }
    public string RecordId { get; set; } = "";
    public string DocumentName { get; set; } = "";
    public string? EventType { get; set; }
    public string Decision { get; set; } = "";
    public string? Priority { get; set; }
    public double DocumentConfidence { get; set; }
    public string ReviewState { get; set; } = "none"; // none | pending | approved_by_human | rejected_by_human | superseded
    /// <summary>Applicable fields (NOT_APPLICABLE excluded). Confident/uncertain follow planning/06-telemetry.md §2.</summary>
    public int FieldsTotal { get; set; }
    public int FieldsConfident { get; set; }
    public int FieldsUncertain { get; set; }
    public string PayloadJson { get; set; } = "{}";
    public int Version { get; set; } = 1;
    public DateTime UpdatedAt { get; set; } = DateTime.UtcNow;
}

public class ReviewTask
{
    public Guid Id { get; set; } = Guid.NewGuid();
    public Guid ExecutionId { get; set; }
    public Guid RecordRowId { get; set; }
    public string RecordId { get; set; } = "";
    public string DocumentName { get; set; } = "";
    public string Priority { get; set; } = "MEDIUM";
    public string ReasonsJson { get; set; } = "[]";
    public string Status { get; set; } = ReviewStatus.Open;
    public string? Resolution { get; set; }
    public string? ResolvedBy { get; set; }
    public string? Justification { get; set; }
    public DateTime CreatedAt { get; set; } = DateTime.UtcNow;
    public DateTime? ResolvedAt { get; set; }
    public List<Correction> Corrections { get; set; } = [];
}

public class Correction
{
    public Guid Id { get; set; } = Guid.NewGuid();
    public Guid ReviewTaskId { get; set; }
    public string Field { get; set; } = "";
    public string? OldValue { get; set; }
    public string? NewValue { get; set; }
    public string Justification { get; set; } = "";
    public string By { get; set; } = "";
    public DateTime At { get; set; } = DateTime.UtcNow;
}

public class ChatMessage
{
    public Guid Id { get; set; } = Guid.NewGuid();
    public Guid ExecutionId { get; set; }
    public string Role { get; set; } = "user"; // user | assistant | system
    public string Content { get; set; } = "";
    public string? MetaJson { get; set; }
    public string? Author { get; set; }
    public DateTime At { get; set; } = DateTime.UtcNow;
}

public class Artifact
{
    public Guid Id { get; set; } = Guid.NewGuid();
    public Guid ExecutionId { get; set; }
    public string Name { get; set; } = "";
    public string Kind { get; set; } = "record"; // record | exceptions | manifest | other
    public string BlobKey { get; set; } = "";
    public string Sha256 { get; set; } = "";
    public long SizeBytes { get; set; }
    public int Version { get; set; } = 1;
    public DateTime CreatedAt { get; set; } = DateTime.UtcNow;
}

public class AuditEvent
{
    public long Id { get; set; }
    public DateTime At { get; set; } = DateTime.UtcNow;
    public string Actor { get; set; } = "system";
    public string Action { get; set; } = "";
    public string? EntityType { get; set; }
    public string? EntityId { get; set; }
    public string? DataJson { get; set; }
}

/// <summary>One LLM call (telemetry). Copilot reports premium requests and AI credits; local models (Ollama, Laya) cost 0.</summary>
public class AiUsage
{
    public Guid Id { get; set; } = Guid.NewGuid();
    public Guid? ExecutionId { get; set; }
    public string? DocumentName { get; set; }
    public string Purpose { get; set; } = "investigate"; // classify | extract | investigate | chat
    public string Provider { get; set; } = "copilot";     // copilot | ollama | laya
    public string? Model { get; set; }
    public long InputTokens { get; set; }
    public long OutputTokens { get; set; }
    public long CacheReadTokens { get; set; }
    public long CacheWriteTokens { get; set; }
    public double PremiumRequests { get; set; }
    public double NanoAiu { get; set; }
    public int DurationMs { get; set; }
    public string? User { get; set; }
    /// <summary>Worker event id, so retried event batches are not counted twice.</summary>
    public string? EventId { get; set; }
    public DateTime At { get; set; } = DateTime.UtcNow;
}

/// <summary>
/// Personal access token for scripts and MCP clients (planning/10 §2.2). Only a SHA-256 of the secret is stored; the token
/// itself (<c>cae_pat_…</c>) is shown once at creation.
/// </summary>
public class AccessToken
{
    public Guid Id { get; set; } = Guid.NewGuid();
    public Guid UserId { get; set; }
    public User? User { get; set; }
    public string Name { get; set; } = "";
    /// <summary>First characters of the token, for display ("cae_pat_7Hq4").</summary>
    public string Prefix { get; set; } = "";
    public string SecretHash { get; set; } = "";
    /// <summary>Space-separated scopes (documents:read runs:write …).</summary>
    public string Scopes { get; set; } = "";
    public DateTime CreatedAt { get; set; } = DateTime.UtcNow;
    public DateTime ExpiresAt { get; set; }
    public DateTime? LastUsedAt { get; set; }
    public DateTime? RevokedAt { get; set; }
}

/// <summary>Master key ids that have encrypted data in this database: a wrong master key fails at startup, not at read time.</summary>
public class EncryptionKeyCheck
{
    public string KeyId { get; set; } = "";
    public DateTime CreatedAt { get; set; } = DateTime.UtcNow;
    public DateTime? RetiredAt { get; set; }
}

public static class DelegatedTaskStatus
{
    public const string Pending = "pending";
    public const string Applied = "applied";
    public const string Skipped = "skipped";
    public const string Expired = "expired";
    public const string Cancelled = "cancelled";
}

/// <summary>
/// A pipeline step handed to the MCP client (planning/11 §3, §5): the packet it was given, the paused document state, and
/// its answer verbatim. Packet, snapshot, answer and tool calls carry document values and are encrypted at rest.
/// </summary>
public class DelegatedTask
{
    public Guid Id { get; set; } = Guid.NewGuid();
    public Guid ExecutionId { get; set; }
    public string DocumentName { get; set; } = "";
    public string RecordId { get; set; } = "";
    /// <summary>investigate | classify | extract</summary>
    public string Kind { get; set; } = "";
    /// <summary>Pipeline stage the document resumes from.</summary>
    public string Stage { get; set; } = "";
    public string Status { get; set; } = DelegatedTaskStatus.Pending;
    public string PacketJson { get; set; } = "{}";
    public string SnapshotJson { get; set; } = "{}";
    public string? AnswerJson { get; set; }
    public string? UsageJson { get; set; }
    /// <summary>Investigation tool calls the client made for this task (MCP tools), stored in the record's investigation.</summary>
    public string? ToolCallsJson { get; set; }
    public string? Error { get; set; }
    public DateTime CreatedAt { get; set; } = DateTime.UtcNow;
    public DateTime ExpiresAt { get; set; }
    public DateTime? ResolvedAt { get; set; }
    public string? ResolvedBy { get; set; }
}
