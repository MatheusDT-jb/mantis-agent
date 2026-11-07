using System.Text.Json.Nodes;
using System.Threading.RateLimiting;
using Cae.Backend.Endpoints;
using Cae.Backend.Infrastructure;
using Cae.Backend.Infrastructure.Mcp;
using Cae.Backend.Infrastructure.Email;
using Cae.Backend.Infrastructure.Security;
using Cae.Backend.Mcp;
using Cae.Data;
using Microsoft.AspNetCore.DataProtection;
using Microsoft.AspNetCore.DataProtection.KeyManagement;
using Microsoft.AspNetCore.Identity;
using Microsoft.EntityFrameworkCore;
using Microsoft.Extensions.Options;
using Scalar.AspNetCore;

var builder = WebApplication.CreateBuilder(args);
builder.AddServiceDefaults();

builder.Services.Configure<CaeOptions>(builder.Configuration.GetSection("Cae"));
builder.Services.Configure<BlobOptions>(builder.Configuration.GetSection("Blob"));
builder.Services.Configure<GitHubOptions>(builder.Configuration.GetSection("GitHub"));
builder.Services.Configure<TelemetryOptions>(builder.Configuration.GetSection("Telemetry"));
var cae = builder.Configuration.GetSection("Cae").Get<CaeOptions>() ?? new CaeOptions();
var isDev = cae.Mode.Equals("Dev", StringComparison.OrdinalIgnoreCase);
var dataDir = Path.GetFullPath(Path.Combine(builder.Environment.ContentRootPath, cae.DataDirectory));
Directory.CreateDirectory(dataDir);

// Backend ↔ worker key (F7): the AppHost always sets a random one. Only Development may run without one (or with the
// well-known Development key): the /internal endpoints read every account's documents.
const string DevInternalKey = "dev-internal-key";
if (string.IsNullOrWhiteSpace(cae.InternalKey) || cae.InternalKey == DevInternalKey)
{
    if (!isDev) throw new InvalidOperationException("Cae:InternalKey is missing or is the Development key (the AppHost provides a random one); refusing to start");
    builder.Services.PostConfigure<CaeOptions>(o => o.InternalKey = DevInternalKey);
}

// Database: SQLite (Dev) or PostgreSQL (Production-style, connection string injected by Aspire as "appdb").
var connectionString = cae.DbProvider.Equals(DbProvider.Postgres, StringComparison.OrdinalIgnoreCase)
    ? builder.Configuration.GetConnectionString("appdb") ?? throw new InvalidOperationException("ConnectionStrings:appdb missing")
    : builder.Configuration.GetConnectionString("sqlite") ?? $"Data Source={Path.Combine(dataDir, "app.db")}";
builder.Services.AddDbContext<CaeDbContext>(o => DbProvider.Configure(o, cae.DbProvider, connectionString));
// Per-account isolation (planning/13 §4): the context filters on the request's account.
builder.Services.AddScoped<HttpOwnerScope>();
builder.Services.AddScoped<IOwnerScope>(sp => sp.GetRequiredService<HttpOwnerScope>());

// Encryption at rest (planning/10 §1): documents, golden records, outputs and every derived copy, keyed by the master key.
var keysDir = Path.Combine(dataDir, "keys");
builder.Services.AddDataProtection().PersistKeysToFileSystem(new DirectoryInfo(keysDir)).SetApplicationName("cae");
MasterKeyring? ring = null;
if (cae.Encryption.Enabled)
{
    ring = MasterKeyring.FromOptions(cae.Encryption);
    FieldEncryption.Cipher = new FieldCipher(ring);
    builder.Services.AddSingleton(ring);
    builder.Services.Configure<KeyManagementOptions>(o => o.XmlEncryptor = new MasterKeyXmlEncryptor(ring));
}
else
{
    FieldEncryption.Cipher = null;
}
builder.Services.AddSingleton(new ContentHasher(ring));

builder.Services.AddMantisAuthentication();
builder.Services.PostConfigure<Microsoft.AspNetCore.Authentication.Cookies.CookieAuthenticationOptions>(
    Microsoft.AspNetCore.Authentication.Cookies.CookieAuthenticationDefaults.AuthenticationScheme,
    o => o.Cookie.SecurePolicy = cae.SecureCookies ? CookieSecurePolicy.Always : CookieSecurePolicy.SameAsRequest);

// Accounts (planning/12 §2): Identity for passwords, lockout and reset tokens; the session itself is our cookie.
builder.Services.AddIdentityCore<User>(o =>
    {
        o.User.RequireUniqueEmail = true;
        o.User.AllowedUserNameCharacters = ""; // the user name is the email
        o.Password.RequiredLength = AccountRules.MinPassword;
        o.Password.RequireDigit = o.Password.RequireLowercase = o.Password.RequireUppercase = o.Password.RequireNonAlphanumeric = false;
        o.Password.RequiredUniqueChars = 1;
        o.Lockout.MaxFailedAccessAttempts = AccountRules.MaxFailedSignIns;
        o.Lockout.DefaultLockoutTimeSpan = AccountRules.Lockout;
        o.Lockout.AllowedForNewUsers = true;
        o.Tokens.EmailConfirmationTokenProvider = AccountRules.ConfirmTokenProvider;
    })
    .AddEntityFrameworkStores<CaeDbContext>()
    .AddDefaultTokenProviders()
    .AddTokenProvider<ConfirmEmailTokenProvider>(AccountRules.ConfirmTokenProvider)
    .AddPasswordValidator<PasswordRules>();
builder.Services.Configure<DataProtectionTokenProviderOptions>(o => o.TokenLifespan = AccountRules.ResetLinkLifetime);
// Older hashes (fewer iterations) are upgraded on the next successful sign-in.
builder.Services.Configure<PasswordHasherOptions>(o => o.IterationCount = AccountRules.HashIterations);
builder.Services.AddMantisOAuth(cae, isDev, dataDir);
builder.Services.AddScoped<ClientMetadataDocuments>();
ClientMetadataDocuments.AddHttpClient(builder.Services);
builder.Services.AddMantisEmail(builder.Configuration, isDev, dataDir);
builder.Services.AddSingleton(sp => new EmailConfirmation(cae.RequireEmailConfirmation ?? (isDev || sp.GetRequiredService<IEmailSender>().DeliversEmail)));
builder.Services.AddSingleton<EmailOutbox>();
builder.Services.AddHostedService(sp => sp.GetRequiredService<EmailOutbox>());
// Sign-in, sign-up and recovery per client IP; device-code lookups per signed-in user (planning/12 §2.1, §4.2).
var authPerMinute = builder.Configuration.GetValue("Cae:AuthRequestsPerMinute", 20);
builder.Services.AddRateLimiter(o =>
{
    o.RejectionStatusCode = StatusCodes.Status429TooManyRequests;
    o.OnRejected = (ctx, ct) => new ValueTask(ctx.HttpContext.Response.WriteAsJsonAsync(
        new { error = "Too many attempts. Wait a minute and try again.", code = "rate_limited" }, ct));
    o.AddPolicy(AuthEndpoints.RateLimitPolicy, http => RateLimitPartition.GetFixedWindowLimiter(
        http.Connection.RemoteIpAddress?.ToString() ?? "unknown",
        _ => new FixedWindowRateLimiterOptions { PermitLimit = authPerMinute, Window = TimeSpan.FromMinutes(1) }));
    o.AddPolicy(OAuthEndpoints.CodeRateLimitPolicy, http => RateLimitPartition.GetFixedWindowLimiter(
        UserClaims.UserId(http.User)?.ToString() ?? http.Connection.RemoteIpAddress?.ToString() ?? "unknown",
        _ => new FixedWindowRateLimiterOptions { PermitLimit = 10, Window = TimeSpan.FromMinutes(1) }));
});
builder.Services.AddHttpContextAccessor();
builder.Services.AddMemoryCache();
builder.Services.AddSignalR();
builder.Services.AddOpenApi(o => o.AddDocumentTransformer((doc, _, _) =>
{
    doc.Info.Title = "Mantis API";
    doc.Info.Description = "Mantis: auditable reading of corporate-action notices (documents, golden records, runs, reviews, chat, telemetry). "
        + "Authenticate with the browser session or a Mantis OAuth access token (device flow for scripts, authorization code + PKCE for MCP clients).";
    return Task.CompletedTask;
}));
builder.Services.AddProblemDetails();
// Request size limits (planning/10 §3): small by default; the upload endpoint raises it to its own limit.
builder.Services.Configure<Microsoft.AspNetCore.Http.Features.FormOptions>(o => o.MultipartBodyLengthLimit = cae.MaxUploadRequestBytes);
builder.WebHost.ConfigureKestrel(k => k.Limits.MaxRequestBodySize = 30 * 1024 * 1024);

builder.Services.AddSingleton<TokenProtector>();
builder.Services.AddScoped<CurrentUser>();
builder.Services.AddScoped<Audit>();
builder.Services.AddScoped<RunService>();
builder.Services.AddScoped<DocumentService>();
builder.Services.AddScoped<RunsMigration>();
builder.Services.AddScoped<DelegationService>();
builder.Services.AddHostedService<DelegationExpiryService>();
if (cae.Mcp.Enabled) builder.Services.AddMantisMcp(cae);
builder.Services.AddSingleton(sp => new LocalFiles(sp.GetRequiredService<IOptions<CaeOptions>>().Value, dataDir));
if (ring is not null) builder.Services.AddScoped<EncryptionMigration>();
if (builder.Configuration["Blob:Provider"] == "S3") builder.Services.AddSingleton<S3BlobStore>();
else builder.Services.AddSingleton<FileSystemBlobStore>();
builder.Services.AddSingleton<IBlobStore>(sp =>
{
    IBlobStore inner = builder.Configuration["Blob:Provider"] == "S3" ? sp.GetRequiredService<S3BlobStore>() : sp.GetRequiredService<FileSystemBlobStore>();
    return ring is null ? inner : new EncryptingBlobStore(inner, ring);
});
builder.Services.AddHttpClient<GitHubClient>();
// The worker client streams chat (SSE) and waits for long calls: no standard resilience timeouts on it.
#pragma warning disable EXTEXP0001 // RemoveAllResilienceHandlers is marked experimental
builder.Services.AddHttpClient<WorkerClient>(c =>
{
    c.BaseAddress = new Uri(builder.Configuration["Worker:BaseUrl"] ?? "http://worker");
    c.Timeout = TimeSpan.FromMinutes(10);
}).RemoveAllResilienceHandlers();
#pragma warning restore EXTEXP0001

var app = builder.Build();

// `--migrate-only`: used by the Production-style "migrator" container before the backend starts.
using (var scope = app.Services.CreateScope())
{
    var db = scope.ServiceProvider.GetRequiredService<CaeDbContext>();
    if (args.Contains("--migrate-only") || builder.Configuration.GetValue("Cae:MigrateOnStartup", true))
    {
        await db.Database.MigrateAsync();
        app.Logger.LogInformation("Database migrated ({Provider})", cae.DbProvider);
    }
    if (args.Contains("--migrate-only")) return;
    if (ring is not null) await scope.ServiceProvider.GetRequiredService<EncryptionMigration>().RunAsync(keysDir);
    else app.Logger.LogWarning("Encryption at rest is OFF (Cae:Encryption:Enabled=false): documents and outputs are stored in plaintext");
}
await using (var scope = app.Services.CreateAsyncScope())
    await scope.ServiceProvider.GetRequiredService<RunsMigration>().RunAsync();
await TelemetryBackfill.RunAsync(app.Services);
await MantisOAuth.SeedClientsAsync(app.Services);

app.UseExceptionHandler();
if (!isDev) app.UseHsts();

// Security headers (planning/10 §4). The API returns JSON and files only; the UI is served by Vite / nginx.
app.Use(async (ctx, next) =>
{
    var h = ctx.Response.Headers;
    h.XContentTypeOptions = "nosniff";
    h["Referrer-Policy"] = "no-referrer";
    if (!ctx.Request.Path.StartsWithSegments("/scalar"))
    {
        h.XFrameOptions = "DENY";
        h.ContentSecurityPolicy = "default-src 'none'; frame-ancestors 'none'; sandbox";
    }
    await next();
});

if (cae.Mcp.Enabled) app.UseMcpOriginCheck(cae);
ClientMetadataDocuments.UseClientMetadataDocuments(app);
app.UseAuthentication();
app.UseMcpTokenAudience(cae);
app.UseAuthorization();
app.UseRateLimiter();

// CSRF guard: cookie-authenticated, state-changing /api calls must carry a custom header (it can't be sent cross-site
// without a CORS preflight). Bearer requests are exempt: they carry no automatic credentials. "web" is the browser UI,
// "cli" the mantis command line.
app.Use(async (ctx, next) =>
{
    if (ctx.Request.Path.StartsWithSegments("/api") && !HttpMethods.IsGet(ctx.Request.Method) && !HttpMethods.IsHead(ctx.Request.Method)
        && !ctx.Request.Headers.Authorization.ToString().StartsWith("Bearer ", StringComparison.OrdinalIgnoreCase)
        && ctx.Request.Headers["X-CAE-Client"].ToString() is not ("web" or "cli"))
    {
        ctx.Response.StatusCode = 400;
        await ctx.Response.WriteAsJsonAsync(new { error = "Missing X-CAE-Client header" });
        return;
    }
    await next();
});

if (isDev)
{
    // API reference: Development only (planning/10 §4).
    app.MapOpenApi().AllowAnonymous();
    app.MapScalarApiReference("/scalar", o => o.WithTitle("Mantis API")).AllowAnonymous();
}
app.MapDefaultEndpoints();
app.MapGet("/api/status", async (WorkerClient worker, IOptions<CaeOptions> o, HttpContext http, CancellationToken ct) =>
    Results.Ok(new
    {
        mode = o.Value.Mode, data = o.Value.DataProfile, models = o.Value.ModelsProfile, db = o.Value.DbProvider,
        blob = app.Configuration["Blob:Provider"] ?? "FileSystem", encryption = ring is not null,
        limits = new
        {
            maxDocumentBytes = o.Value.MaxDocumentBytes, maxDocumentsPerUpload = o.Value.MaxDocumentsPerUpload,
            maxGoldenBytes = o.Value.MaxGoldenBytes, maxGoldenRows = o.Value.MaxGoldenRows,
        },
        // MCP endpoint for the "Connect via MCP" snippet: a fixed port in Dev (AppHost), else this origin + /mcp.
        mcp = o.Value.Mcp.Enabled
            ? new { url = o.Value.Mcp.Url ?? $"{http.Request.Scheme}://{http.Request.Host}{McpSetup.Path}" }
            : null,
        worker = WorkerStatus(await worker.HealthAsync(ct), http.User.Identity?.IsAuthenticated == true),
    })).AllowAnonymous();

// Public status: never other accounts' execution ids (active_runs); model details only for a signed-in caller.
static JsonObject? WorkerStatus(JsonObject? health, bool signedIn)
{
    if (health is null) return null;
    if (!signedIn) return new JsonObject { ["status"] = health["status"]?.DeepClone(), ["local_models"] = health["local_models"]?.DeepClone() };
    var copy = (JsonObject)health.DeepClone();
    copy.Remove("active_runs");
    return copy;
}
app.MapAuth();
app.MapGitHub();
app.MapOAuth();
app.MapMe();
app.MapDocuments();
app.MapGolden();
app.MapRuns();
app.MapRunContainers();
app.MapTelemetry();
app.MapDemo();
app.MapInternal();
app.MapHub<RunHub>("/hubs/runs").RequireScope(Scopes.RunsRead);
if (cae.Mcp.Enabled) app.MapMantisMcp(cae);
CliDiscovery.Register(app);

app.Run();

/// <summary>Entry point marker for integration tests (WebApplicationFactory).</summary>
public partial class Program;
