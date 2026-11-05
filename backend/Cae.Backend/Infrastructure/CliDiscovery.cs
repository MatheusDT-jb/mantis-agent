using System.Text.Json;
using Microsoft.Extensions.Options;

namespace Cae.Backend.Infrastructure;

/// <summary>
/// Development only: writes this backend's URL to <c>~/.mantis/app.json</c> so the mantis CLI finds the app from any
/// folder. The URL is the fixed MCP port's origin when there is one (the AppHost's 8765, the same backend through
/// Aspire's proxy), so it stays valid across restarts and the CLI's sign-in (bound to the URL) keeps working; else the
/// backend's own address (random at every start under Aspire). Removed again on shutdown if it still points to this
/// process. Production-style runs in a container, where the CLI uses the frontend's fixed port instead.
/// </summary>
public static class CliDiscovery
{
    public static string DefaultPath =>
        Path.Combine(Environment.GetEnvironmentVariable("MANTIS_HOME") is { Length: > 0 } home ? home
            : Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.UserProfile), ".mantis"), "app.json");

    /// <summary>The address written: the MCP URL's origin, else the first http address this process listens on.</summary>
    public static string? Url(CaeOptions opts, IEnumerable<string> listening)
    {
        if (Uri.TryCreate(opts.Mcp.Url, UriKind.Absolute, out var mcp)) return mcp.GetLeftPart(UriPartial.Authority);
        var url = listening.FirstOrDefault(u => u.StartsWith("http://", StringComparison.OrdinalIgnoreCase)) ?? listening.FirstOrDefault();
        return url?.TrimEnd('/').Replace("://[::]", "://localhost").Replace("://0.0.0.0", "://localhost").Replace("://+", "://localhost").Replace("://*", "://localhost");
    }

    public static void Register(WebApplication app)
    {
        var opts = app.Services.GetRequiredService<IOptions<CaeOptions>>().Value;
        if (!opts.Mode.Equals("Dev", StringComparison.OrdinalIgnoreCase) || !opts.WriteCliDiscovery) return;
        var path = opts.CliDiscoveryPath is { Length: > 0 } p ? p : DefaultPath;
        var log = app.Logger;

        app.Lifetime.ApplicationStarted.Register(() =>
        {
            var url = Url(opts, app.Urls);
            if (url is null) return;
            try
            {
                Directory.CreateDirectory(Path.GetDirectoryName(path)!);
                File.WriteAllText(path, JsonSerializer.Serialize(new
                {
                    url,
                    mode = opts.Mode, data = opts.DataProfile, models = opts.ModelsProfile, pid = Environment.ProcessId,
                    startedAt = DateTime.UtcNow,
                }, new JsonSerializerOptions { WriteIndented = true }));
                log.LogInformation("mantis CLI discovery file written to {Path} ({Url})", path, url);
            }
            catch (Exception e) { log.LogWarning(e, "Could not write the mantis CLI discovery file {Path}", path); }
        });

        app.Lifetime.ApplicationStopping.Register(() =>
        {
            try
            {
                if (!File.Exists(path)) return;
                using var doc = JsonDocument.Parse(File.ReadAllText(path));
                if (doc.RootElement.TryGetProperty("pid", out var pid) && pid.GetInt32() == Environment.ProcessId) File.Delete(path);
            }
            catch { /* best effort */ }
        });
    }
}
