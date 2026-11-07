// Mantis — Aspire AppHost.
// Mode is chosen at startup: `--mode Dev|Prod` (or APP_MODE env). If missing and the console is interactive, it asks.
//   Dev  → SQLite + local blob folder, services run natively (dotnet run / uvicorn via uv / npm start), host Ollama.
//          Data: `--data Clean|Initial` (or APP_DATA). Clean = empty, recreated every start under data/clean/;
//          Initial = data/ with the sample notices and default golden records seeded once.
//          Models: `--models Local|Copilot` (or APP_MODELS). Copilot = no Ollama / Laya: Copilot-only pipeline.
//   Prod → everything in containers: PostgreSQL, SeaweedFS (S3 API), Ollama container (GPU), migrator, backend, worker, nginx.

var builder = DistributedApplication.CreateBuilder(args);

var mode = ResolveMode(builder.Configuration["mode"] ?? builder.Configuration["APP_MODE"]);
Console.WriteLine($"[cae] Starting in {(mode == "Prod" ? "Production-style (containers + PostgreSQL)" : "Development (SQLite, native services)")} mode");
// Dev data profile: `--data Clean|Initial` (or APP_DATA). Clean = empty environment, recreated at every start.
var dataProfile = mode == "Dev" ? ResolveDataProfile(builder.Configuration["data"] ?? builder.Configuration["APP_DATA"]) : "Initial";
if (mode == "Dev")
    Console.WriteLine($"[cae] Data: {(dataProfile == "Clean" ? "no data (empty database, no documents, no golden records)" : "initial data (sample documents + default golden records)")}");
// Dev models profile: `--models Local|Copilot` (or APP_MODELS). Copilot = no Ollama / Laya on this machine: the worker
// skips them and only the Copilot-only pipeline can run. Production-style always runs its own Ollama container.
var modelsProfile = mode == "Dev" && (builder.Configuration["models"] ?? builder.Configuration["APP_MODELS"] ?? "")
    .Trim().StartsWith("copilot", StringComparison.OrdinalIgnoreCase) ? "Copilot" : "Local";
if (mode == "Dev")
    Console.WriteLine($"[cae] Models: {(modelsProfile == "Copilot" ? "Copilot only (no local models)" : "local models (Ollama + Laya) + Copilot")}");

var internalKey = builder.AddParameter("internal-key", () => Guid.NewGuid().ToString("N"), secret: true);
// Encryption at rest (planning/10 §1.2, D2): generated once and kept in this AppHost's user secrets, never in data/.
// Losing it means losing the encrypted data; scripts/destroy.* removes it on purpose (crypto-shredding).
var masterKey = builder.AddParameter("cae-master-key",
    new GenerateParameterDefault { MinLength = 64, Special = false }, secret: true, persist: true);
// Largest accepted document in MB (planning/10 §3, D1), passed to the backend and the worker so they can't disagree.
var maxDocumentBytes = (long.TryParse(builder.Configuration["max-document-mb"] ?? builder.Configuration["MAX_DOCUMENT_MB"], out var mb) && mb > 0
    ? mb : 20) * 1024 * 1024;
// GitHub OAuth App client id (Device Flow enabled). Empty → the UI offers PAT sign-in only.
var githubClientId = builder.AddParameter("github-client-id", () => builder.Configuration["GitHub:ClientId"] ?? "");
var llmModel = builder.Configuration["LlmModel"] ?? "llama3.1:8b";
// MCP endpoint (planning/11): a fixed port in Dev so MCP client configs keep working across restarts (`--mcp-port`).
var mcpPort = int.TryParse(builder.Configuration["mcp-port"] ?? builder.Configuration["CAE_MCP_PORT"], out var mp) && mp > 0 ? mp : 8765;

if (mode == "Prod") BuildProduction(); else BuildDevelopment();

builder.Build().Run();

// Account emails (planning/12 §2.2): Gmail when its parameters are in the user secrets. Otherwise Development writes them
// (with their links) to the backend log and to data/dev-mail; Production-style starts anyway but sends nothing and never
// logs a link: password recovery is off and new accounts work without confirming their email.
//   dotnet user-secrets set "Parameters:gmail-address" "mantis.notices@gmail.com" --project aspire/AppHost
//   dotnet user-secrets set "Parameters:gmail-app-password" "abcd efgh ijkl mnop" --project aspire/AppHost
// Google Workspace mailboxes use XOAUTH2 instead of the App Password: gmail-oauth-client-id, -client-secret, -refresh-token.
void ConfigureEmail<T>(IResourceBuilder<T> backend) where T : IResourceWithEnvironment
{
    if (string.IsNullOrWhiteSpace(builder.Configuration["Parameters:gmail-address"]))
    {
        Console.WriteLine(mode == "Prod"
            ? "[cae] Account emails: not sent (no Gmail configured, see the README): no password recovery, no email confirmation"
            : "[cae] Account emails: written to the backend log and data/dev-mail (no Gmail configured, see the README)");
        if (mode == "Prod") backend.WithEnvironment("Email__AllowLogFallback", "true");
        return;
    }
    backend.WithEnvironment("Email__Gmail__Address", builder.AddParameter("gmail-address"));
    if (!string.IsNullOrWhiteSpace(builder.Configuration["Parameters:gmail-oauth-refresh-token"]))
        backend.WithEnvironment("Email__Gmail__OAuthClientId", builder.AddParameter("gmail-oauth-client-id"))
            .WithEnvironment("Email__Gmail__OAuthClientSecret", builder.AddParameter("gmail-oauth-client-secret", secret: true))
            .WithEnvironment("Email__Gmail__OAuthRefreshToken", builder.AddParameter("gmail-oauth-refresh-token", secret: true));
    else
        backend.WithEnvironment("Email__Gmail__AppPassword", builder.AddParameter("gmail-app-password", secret: true));
    Console.WriteLine("[cae] Account emails (confirmation, password recovery): sent through Gmail");
}

void BuildDevelopment()
{
    var ollamaUrl = builder.Configuration["OllamaUrl"] ?? "http://localhost:11434"; // Ollama for Windows/WSL on the host (GPU)

    var worker = builder.AddUvicornApp("worker", "../../ai-worker", "app.main:app")
        .WithUv()
        // Hot reload only on our sources: watching the whole folder includes .venv, where OneDrive sync activity on
        // thousands of torch files triggers endless restarts.
        .WithArgs("--reload-dir", "app", "--reload-dir", "core", "--reload-dir", "agents", "--reload-dir", "ports")
        .WithEnvironment("CAE_INTERNAL_KEY", internalKey)
        .WithEnvironment("OLLAMA_HOST", ollamaUrl)
        .WithEnvironment("CAE_LLM_MODEL", llmModel)
        .WithEnvironment("CAE_MAX_DOCUMENT_BYTES", maxDocumentBytes.ToString())
        .WithEnvironment("PYTHONIOENCODING", "utf-8")
        .WithHttpHealthCheck("/alive");
    if (modelsProfile == "Copilot")
        worker.WithEnvironment("CAE_LOCAL_MODELS", "0").WithEnvironment("CAE_LAYA", "0");

    var backend = builder.AddProject<Projects.Cae_Backend>("backend")
        .WithEnvironment("Cae__Mode", "Dev")
        .WithEnvironment("Cae__DbProvider", "Sqlite")
        .WithEnvironment("Cae__DataProfile", dataProfile)
        .WithEnvironment("Cae__ModelsProfile", modelsProfile)
        .WithEnvironment("Cae__InternalKey", internalKey)
        .WithEnvironment("Cae__Encryption__MasterKey", masterKey)
        .WithEnvironment("Cae__MaxDocumentBytes", maxDocumentBytes.ToString())
        .WithEnvironment("Blob__Provider", "FileSystem")
        .WithEnvironment("GitHub__ClientId", githubClientId)
        .WithEnvironment("Worker__BaseUrl", worker.GetEndpoint("http"))
        .WithHttpEndpoint(port: mcpPort, name: "mcp")
        .WithEnvironment("Cae__Mcp__Url", "http://localhost:" + mcpPort.ToString(System.Globalization.CultureInfo.InvariantCulture) + "/mcp")
        .WithExternalHttpEndpoints()
        .WithHttpHealthCheck("/alive");

    if (dataProfile == "Clean")
    {
        // Paths are relative to the backend content root (backend/Cae.Backend), like the default "../../data".
        var folder = PrepareCleanDataFolder(Path.GetFullPath(Path.Combine(builder.AppHostDirectory, "..", "..", "data", "clean")));
        backend.WithEnvironment("Cae__DataDirectory", $"../../data/clean/{folder}")
            .WithEnvironment("Cae__SeedGoldenRecords", "false")
            .WithEnvironment("Cae__SeedSampleDocuments", "false");
    }
    else
    {
        backend.WithEnvironment("Cae__SeedGoldenRecords", "true")
            .WithEnvironment("Cae__SeedSampleDocuments", "true");
    }

    worker.WithEnvironment("CAE_BACKEND_URL", backend.GetEndpoint("http"));
    ConfigureEmail(backend);

    var frontend = builder.AddJavaScriptApp("frontend", "../../frontend", "start")
        .WithNpm(install: true)
        .WithReference(backend)
        .WaitFor(backend)
        .WithHttpEndpoint(env: "PORT")
        .WithExternalHttpEndpoints();
    // Deep links returned to MCP clients (ui_url) point at the web UI.
    backend.WithEnvironment("Cae__Mcp__PublicBaseUrl", frontend.GetEndpoint("http"));
    // Reset links and the device-flow page (/device) point at the web UI.
    backend.WithEnvironment("Cae__PublicUrl", frontend.GetEndpoint("http"));
}

void BuildProduction()
{
    // No explicit password: Aspire generates one and persists it in the AppHost user secrets, so the data volume keeps working across runs.
    var postgres = builder.AddPostgres("pg").WithDataVolume("cae-pg-data");
    var appdb = postgres.AddDatabase("appdb");

    // S3-compatible object store (SeaweedFS, Apache-2.0). MinIO community images are no longer published on Docker Hub.
    // Same AWS SDK code path as Amazon S3 on AWS. Local-only container: anonymous S3 access inside the app network.
    // Pinned (version and digest): a moved tag must not change what holds the encrypted documents.
    var s3 = builder.AddContainer("s3", "chrislusf/seaweedfs", "4.50")
        .WithImageSHA256("c2658820e763294a9e9de7b36c81e59b879e3459148351aee4e31a126ca64860")
        .WithArgs("server", "-s3", "-dir=/data", "-s3.port=8333")
        .WithHttpEndpoint(targetPort: 8333, name: "http")
        .WithVolume("cae-s3-data", "/data");

    var ollama = builder.AddOllama("ollama").WithDataVolume("cae-ollama-models");
    if (!string.Equals(builder.Configuration["Gpu"], "none", StringComparison.OrdinalIgnoreCase))
        ollama.WithGPUSupport();
    var model = ollama.AddModel("llm", llmModel);

    var migrator = builder.AddDockerfile("migrator", "../..", "backend/Cae.Backend/Dockerfile")
        .WithArgs("--migrate-only")
        .WithEnvironment("Cae__DbProvider", "Postgres")
        .WithEnvironment("Cae__Encryption__MasterKey", masterKey)
        .WithReference(appdb)
        .WaitFor(appdb);

    var worker = builder.AddDockerfile("worker", "../../ai-worker")
        .WithHttpEndpoint(targetPort: 8000)
        .WithEnvironment("CAE_INTERNAL_KEY", internalKey)
        .WithEnvironment("OLLAMA_HOST", ollama.GetEndpoint("http"))
        .WithEnvironment("CAE_LLM_MODEL", llmModel)
        .WithEnvironment("CAE_MAX_DOCUMENT_BYTES", maxDocumentBytes.ToString())
        .WithVolume("cae-copilot-home", "/home/cae/.cae")
        // Plaintext working copies (downloaded documents, OCR images) only ever live in memory (planning/10 §1.5).
        .WithContainerRuntimeArgs("--tmpfs", "/tmp:rw,noexec,nosuid,size=1g")
        .WaitFor(model)
        .WithHttpHealthCheck("/alive");

    var backend = builder.AddDockerfile("backend", "../..", "backend/Cae.Backend/Dockerfile")
        .WithHttpEndpoint(targetPort: 8080)
        .WithEnvironment("Cae__Mode", "Prod")
        .WithEnvironment("Cae__DbProvider", "Postgres")
        .WithEnvironment("Cae__MigrateOnStartup", "false")
        .WithEnvironment("Cae__InternalKey", internalKey)
        .WithEnvironment("Cae__Encryption__MasterKey", masterKey)
        .WithEnvironment("Cae__MaxDocumentBytes", maxDocumentBytes.ToString())
        .WithEnvironment("Blob__Provider", "S3")
        .WithEnvironment("Blob__ServiceUrl", s3.GetEndpoint("http"))
        .WithEnvironment("Blob__AccessKey", "cae")
        .WithEnvironment("Blob__SecretKey", "cae-local-secret")
        .WithEnvironment("GitHub__ClientId", githubClientId)
        .WithEnvironment("Worker__BaseUrl", worker.GetEndpoint("http"))
        // MCP goes through nginx (same origin as the UI): http://localhost:8088/mcp
        .WithEnvironment("Cae__Mcp__Url", "http://localhost:8088/mcp")
        .WithEnvironment("Cae__Mcp__PublicBaseUrl", "http://localhost:8088")
        .WithEnvironment("Cae__PublicUrl", "http://localhost:8088") // the nginx frontend below
        .WithVolume("cae-backend-data", "/data")
        .WithReference(appdb)
        .WaitForCompletion(migrator)
        .WaitFor(s3)
        .WithHttpHealthCheck("/alive");

    worker.WithEnvironment("CAE_BACKEND_URL", backend.GetEndpoint("http"));
    ConfigureEmail(backend);

    builder.AddDockerfile("frontend", "../../frontend")
        .WithHttpEndpoint(port: 8088, targetPort: 80)
        .WithEnvironment("BACKEND_URL", backend.GetEndpoint("http"))
        .WaitFor(backend)
        .WithExternalHttpEndpoints();

    // Tag every container so scripts/start.* can remove a previous environment's leftovers (volumes are kept).
    foreach (var container in builder.Resources.OfType<ContainerResource>().ToList())
        builder.CreateResourceBuilder(container).WithContainerRuntimeArgs("--label", "cae.app=corporate-actions-agent");
}

static string ResolveMode(string? configured)
{
    if (!string.IsNullOrWhiteSpace(configured))
        return configured.Trim().StartsWith("prod", StringComparison.OrdinalIgnoreCase) ? "Prod" : "Dev";
    if (Console.IsInputRedirected) return "Dev";
    Console.WriteLine();
    Console.WriteLine("Which environment do you want to start?");
    Console.WriteLine("  [1] Development       — SQLite, services run natively, host Ollama (fast inner loop)");
    Console.WriteLine("  [2] Production-style  — everything in Docker containers (WSL2), PostgreSQL, S3 store (SeaweedFS), Ollama container");
    Console.Write("Choose 1 or 2 [1]: ");
    var answer = Console.ReadLine()?.Trim();
    return answer == "2" ? "Prod" : "Dev";
}

static string ResolveDataProfile(string? configured)
{
    if (!string.IsNullOrWhiteSpace(configured))
        return configured.Trim().StartsWith("clean", StringComparison.OrdinalIgnoreCase)
            || configured.Trim().StartsWith("empty", StringComparison.OrdinalIgnoreCase)
            || configured.Trim().StartsWith("none", StringComparison.OrdinalIgnoreCase) ? "Clean" : "Initial";
    if (Console.IsInputRedirected) return "Initial";
    Console.WriteLine();
    Console.WriteLine("Which data do you want in the Development environment?");
    Console.WriteLine("  [1] No data       — empty database: no documents, no golden records, no runs (recreated at every start)");
    Console.WriteLine("  [2] Initial data  — the 8 sample notices + default golden records (persistent, keeps your previous work)");
    Console.Write("Choose 1 or 2 [2]: ");
    return Console.ReadLine()?.Trim() == "1" ? "Clean" : "Initial";
}

// A fresh folder per start (never reuses files a previous instance may still hold open); older ones are pruned.
static string PrepareCleanDataFolder(string root)
{
    Directory.CreateDirectory(root);
    foreach (var old in Directory.EnumerateDirectories(root))
    {
        try { Directory.Delete(old, recursive: true); }
        catch (Exception e) when (e is IOException or UnauthorizedAccessException)
        {
            Console.WriteLine($"[cae] Could not remove old clean data folder {Path.GetFileName(old)} (still in use?); it will be retried next start");
        }
    }
    var name = DateTime.Now.ToString("yyyyMMdd-HHmmss");
    Directory.CreateDirectory(Path.Combine(root, name));
    return name;
}
