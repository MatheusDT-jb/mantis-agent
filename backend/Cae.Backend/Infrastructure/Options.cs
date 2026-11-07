namespace Cae.Backend.Infrastructure;

public class CaeOptions
{
    /// <summary>Dev | Prod (set by the Aspire AppHost; Development's appsettings sets Dev, anything else defaults to Prod).</summary>
    public string Mode { get; set; } = "Prod";
    /// <summary>Dev data profile: Clean (empty, wiped at every start) | Initial (sample documents + default golden set).</summary>
    public string DataProfile { get; set; } = "Initial";
    /// <summary>Models profile: Local (Ollama + Laya + Copilot) | Copilot (no local models: only the Copilot-only pipeline).</summary>
    public string ModelsProfile { get; set; } = "Local";
    public string DbProvider { get; set; } = "Sqlite";
    public string DataDirectory { get; set; } = "../../data";
    /// <summary>Shared secret for backend ↔ worker calls. Set by the AppHost; empty, or the Development key, outside Development stops the startup (F7).</summary>
    public string InternalKey { get; set; } = "";
    /// <summary>
    /// New accounts confirm their email before signing in. Null: on in Development (the link goes to the log and to
    /// the data folder's dev-mail) and wherever real email is configured; off when the server can't send email.
    /// </summary>
    public bool? RequireEmailConfirmation { get; set; }
    /// <summary>Base URL the worker uses to call back into this backend (internal network).</summary>
    public string? InternalBaseUrl { get; set; }
    public string GoldenSeedPath { get; set; } = "../../golden_records/golden records.csv";
    /// <summary>Seed the default golden set on an empty database (false for the "no data" Dev environment).</summary>
    public bool SeedGoldenRecords { get; set; } = true;
    /// <summary>Seed the sample notices from <see cref="SampleDocumentsPath"/> once, on a database that never had documents.</summary>
    public bool SeedSampleDocuments { get; set; }
    public string SampleDocumentsPath { get; set; } = "../../documents";
    /// <summary>Largest accepted document (planning/10 §3, D1). Same value is passed to the worker (CAE_MAX_DOCUMENT_BYTES).</summary>
    public long MaxDocumentBytes { get; set; } = 20 * 1024 * 1024;
    /// <summary>Files per upload request; with <see cref="MaxDocumentBytes"/> it sets the request size limit.</summary>
    public int MaxDocumentsPerUpload { get; set; } = 10;
    /// <summary>Documents a run holds at most (planning/13 §11).</summary>
    public int MaxDocumentsPerRun { get; set; } = 500;
    public long MaxGoldenBytes { get; set; } = 5 * 1024 * 1024;
    public int MaxGoldenRows { get; set; } = 50_000;
    public string DefaultPolicyProfile { get; set; } = "case";
    /// <summary>Mark the session cookie Secure (on behind TLS, e.g. AWS). Plain-HTTP local environments keep it off.</summary>
    public bool SecureCookies { get; set; }
    public Security.EncryptionOptions Encryption { get; set; } = new();
    public McpOptions Mcp { get; set; } = new();

    public long MaxUploadRequestBytes => MaxDocumentBytes * MaxDocumentsPerUpload + 1024 * 1024;
    /// <summary>Development: write ~/.mantis/app.json so the mantis CLI can find this backend (see CliDiscovery).</summary>
    public bool WriteCliDiscovery { get; set; } = true;
    /// <summary>Overrides the discovery file location (default: $MANTIS_HOME/app.json or ~/.mantis/app.json).</summary>
    public string? CliDiscoveryPath { get; set; }
    /// <summary>
    /// The web UI's address as users see it (Aspire passes the frontend endpoint). Used for password reset links and the
    /// device-flow page <c>{PublicUrl}/device</c>; never taken from request headers.
    /// </summary>
    public string PublicUrl { get; set; } = "http://localhost:5173";
    /// <summary>
    /// OAuth issuer (planning/12 §4). Empty: the origin of <see cref="McpOptions.Url"/> when set (a fixed port in Dev,
    /// so CLI sign-ins survive restarts and MCP clients find the authorization server next to /mcp), else a fixed
    /// logical issuer in Development and <see cref="PublicUrl"/> elsewhere.
    /// </summary>
    public string? OAuthIssuer { get; set; }

    public string PublicBase => PublicUrl.TrimEnd('/');
}

/// <summary>MCP interface (planning/11). Bound from <c>Cae:Mcp</c>.</summary>
public class McpOptions
{
    public bool Enabled { get; set; } = true;
    /// <summary>Delegated tasks still pending after this resolve as unavailable (document → human review).</summary>
    public TimeSpan TaskTtl { get; set; } = TimeSpan.FromHours(24);
    /// <summary>Total decoded size of the documents of one execute-workflow call.</summary>
    public long MaxCallBytes { get; set; } = 40 * 1024 * 1024;
    public int MaxDocumentsPerCall { get; set; } = 50;
    /// <summary>Document text inlined in a task packet; longer documents are read with get-page-text.</summary>
    public int PacketTextLimit { get; set; } = 30_000;
    /// <summary>MCP tool calls per token per minute.</summary>
    public int CallsPerMinute { get; set; } = 120;
    /// <summary>Public base URL of the web UI (ui_url deep links); defaults to the request origin.</summary>
    public string? PublicBaseUrl { get; set; }
    /// <summary>MCP endpoint URL shown to users (fixed port in Dev, set by the AppHost); defaults to this origin + /mcp.
    /// It is also the OAuth resource (RFC 8707) MCP tokens are bound to, so it must be stable.</summary>
    public string? Url { get; set; }
    /// <summary>MCP clients identified by a Client ID Metadata Document URL (planning/12 §4.4) are registered on first use.</summary>
    public bool AllowClientMetadataDocuments { get; set; } = true;
    /// <summary>add-documents-from-paths / upload-golden-records csv_path: the server reads files from its own disk.</summary>
    public LocalFilesOptions LocalFiles { get; set; } = new();
}

/// <summary>
/// Files read by path for MCP clients (planning/11 §6.1). Only meaningful when the client and the server share a
/// disk: the Development environment on the user's machine. Bound from <c>Cae:Mcp:LocalFiles</c>.
/// </summary>
public class LocalFilesOptions
{
    /// <summary>Null: on in Development (Cae:Mode=Dev), off elsewhere (a container or a remote server can't see the client's files).</summary>
    public bool? Enabled { get; set; }
    /// <summary>Folders the paths must be inside. Empty: the user profile folder of the account running the backend.</summary>
    public List<string> Roots { get; set; } = [];
}

public class BlobOptions
{
    public string Provider { get; set; } = "FileSystem"; // FileSystem | S3
    public string? ServiceUrl { get; set; }
    public string Bucket { get; set; } = "cae";
    public string? AccessKey { get; set; }
    public string? SecretKey { get; set; }
}

public class GitHubOptions
{
    /// <summary>OAuth App client id with Device Flow enabled. Empty → only PAT sign-in is offered.</summary>
    public string? ClientId { get; set; }
    public string Scopes { get; set; } = "read:user";
}
