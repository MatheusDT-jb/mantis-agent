using Cae.Backend.Endpoints;
using Cae.Backend.Infrastructure;
using Cae.Data;
using Microsoft.AspNetCore.Authentication.Cookies;
using Microsoft.AspNetCore.DataProtection;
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
var dataDir = Path.GetFullPath(Path.Combine(builder.Environment.ContentRootPath, cae.DataDirectory));
Directory.CreateDirectory(dataDir);

// Database: SQLite (Dev) or PostgreSQL (Production-style, connection string injected by Aspire as "appdb").
var connectionString = cae.DbProvider.Equals(DbProvider.Postgres, StringComparison.OrdinalIgnoreCase)
    ? builder.Configuration.GetConnectionString("appdb") ?? throw new InvalidOperationException("ConnectionStrings:appdb missing")
    : builder.Configuration.GetConnectionString("sqlite") ?? $"Data Source={Path.Combine(dataDir, "app.db")}";
builder.Services.AddDbContext<CaeDbContext>(o => DbProvider.Configure(o, cae.DbProvider, connectionString));

builder.Services.AddDataProtection().PersistKeysToFileSystem(new DirectoryInfo(Path.Combine(dataDir, "keys"))).SetApplicationName("cae");
builder.Services.AddAuthentication(CookieAuthenticationDefaults.AuthenticationScheme).AddCookie(o =>
{
    o.Cookie.Name = "cae.session";
    o.Cookie.HttpOnly = true;
    o.Cookie.SameSite = SameSiteMode.Strict;
    o.Cookie.SecurePolicy = CookieSecurePolicy.SameAsRequest;
    o.Events.OnRedirectToLogin = ctx => { ctx.Response.StatusCode = 401; return Task.CompletedTask; };
});
builder.Services.AddAuthorization();
builder.Services.AddHttpContextAccessor();
builder.Services.AddMemoryCache();
builder.Services.AddSignalR();
builder.Services.AddOpenApi(o => o.AddDocumentTransformer((doc, _, _) =>
{
    doc.Info.Title = "Mantis API";
    doc.Info.Description = "Mantis: auditable reading of corporate-action notices (documents, golden records, runs, reviews, chat, telemetry).";
    return Task.CompletedTask;
}));
builder.Services.AddProblemDetails();
builder.Services.Configure<Microsoft.AspNetCore.Http.Features.FormOptions>(o => o.MultipartBodyLengthLimit = 210 * 1024 * 1024);
builder.WebHost.ConfigureKestrel(k => k.Limits.MaxRequestBodySize = 210 * 1024 * 1024);

builder.Services.AddSingleton<TokenProtector>();
builder.Services.AddScoped<CurrentUser>();
builder.Services.AddScoped<Audit>();
builder.Services.AddScoped<RunService>();
if (builder.Configuration["Blob:Provider"] == "S3") builder.Services.AddSingleton<IBlobStore, S3BlobStore>();
else builder.Services.AddSingleton<IBlobStore, FileSystemBlobStore>();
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
}
await Seeder.SeedAsync(app.Services);
await TelemetryBackfill.RunAsync(app.Services);

app.UseExceptionHandler();
app.UseAuthentication();
app.UseAuthorization();

// CSRF guard: state-changing /api calls must carry a custom header (cannot be sent cross-site without CORS preflight).
// "web" is the browser UI, "cli" the mantis command line.
app.Use(async (ctx, next) =>
{
    if (ctx.Request.Path.StartsWithSegments("/api") && !HttpMethods.IsGet(ctx.Request.Method) && !HttpMethods.IsHead(ctx.Request.Method)
        && ctx.Request.Headers["X-CAE-Client"].ToString() is not ("web" or "cli"))
    {
        ctx.Response.StatusCode = 400;
        await ctx.Response.WriteAsJsonAsync(new { error = "Missing X-CAE-Client header" });
        return;
    }
    await next();
});

app.MapOpenApi();
app.MapScalarApiReference("/scalar", o => o.WithTitle("Mantis API"));
app.MapDefaultEndpoints();
app.MapGet("/api/status", async (WorkerClient worker, IOptions<CaeOptions> o, CancellationToken ct) =>
    Results.Ok(new { mode = o.Value.Mode, data = o.Value.DataProfile, models = o.Value.ModelsProfile, db = o.Value.DbProvider, blob = app.Configuration["Blob:Provider"] ?? "FileSystem", worker = await worker.HealthAsync(ct) }));
app.MapAuth();
app.MapMe();
app.MapDocuments();
app.MapGolden();
app.MapRuns();
app.MapTelemetry();
app.MapDemo();
app.MapInternal();
app.MapHub<RunHub>("/hubs/runs");
CliDiscovery.Register(app);

app.Run();
