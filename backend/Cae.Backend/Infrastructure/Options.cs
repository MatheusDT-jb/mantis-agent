namespace Cae.Backend.Infrastructure;

public class CaeOptions
{
    /// <summary>Dev | Prod (set by the Aspire AppHost).</summary>
    public string Mode { get; set; } = "Dev";
    /// <summary>Dev data profile: Clean (empty, wiped at every start) | Initial (sample documents + default golden set).</summary>
    public string DataProfile { get; set; } = "Initial";
    /// <summary>Models profile: Local (Ollama + Laya + Copilot) | Copilot (no local models: only the Copilot-only pipeline).</summary>
    public string ModelsProfile { get; set; } = "Local";
    public string DbProvider { get; set; } = "Sqlite";
    public string DataDirectory { get; set; } = "../../data";
    public string InternalKey { get; set; } = "dev-internal-key";
    /// <summary>Base URL the worker uses to call back into this backend (internal network).</summary>
    public string? InternalBaseUrl { get; set; }
    public string GoldenSeedPath { get; set; } = "../../golden_records/golden records.csv";
    /// <summary>Seed the default golden set on an empty database (false for the "no data" Dev environment).</summary>
    public bool SeedGoldenRecords { get; set; } = true;
    /// <summary>Seed the sample notices from <see cref="SampleDocumentsPath"/> once, on a database that never had documents.</summary>
    public bool SeedSampleDocuments { get; set; }
    public string SampleDocumentsPath { get; set; } = "../../documents";
    public long MaxUploadBytes { get; set; } = 50 * 1024 * 1024;
    public string DefaultPolicyProfile { get; set; } = "case";
    /// <summary>Development: write ~/.mantis/app.json so the mantis CLI can find this backend (see CliDiscovery).</summary>
    public bool WriteCliDiscovery { get; set; } = true;
    /// <summary>Overrides the discovery file location (default: $MANTIS_HOME/app.json or ~/.mantis/app.json).</summary>
    public string? CliDiscoveryPath { get; set; }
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
