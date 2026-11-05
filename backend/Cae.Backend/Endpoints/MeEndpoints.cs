using System.Text.Json;
using System.Text.RegularExpressions;
using Cae.Backend.Infrastructure;
using Cae.Data;

namespace Cae.Backend.Endpoints;

/// <summary>Per-user run settings, shared by the web UI (Run settings) and the mantis CLI.</summary>
public static partial class MeEndpoints
{
    public static readonly string[] ModelKeys = ["classify", "extract", "investigate", "local_extract", "chat", "review"];

    public record UserSettings(string PipelineMode, bool UseCopilot, string PolicyProfile, Dictionary<string, string> Models);

    public static UserSettings Defaults(CaeOptions o) =>
        new(o.ModelsProfile.Equals("Copilot", StringComparison.OrdinalIgnoreCase) ? "copilot" : "hybrid", true,
            o.DefaultPolicyProfile, ModelKeys.ToDictionary(k => k, _ => ""));

    /// <summary>Validates and normalizes settings sent by a client; returns the errors when invalid.</summary>
    public static (UserSettings? Settings, List<string> Errors) Normalize(JsonElement body, CaeOptions o)
    {
        var errors = new List<string>();
        var d = Defaults(o);
        if (body.ValueKind != JsonValueKind.Object) return (null, ["A JSON object is expected"]);

        var mode = Str(body, "pipelineMode") ?? d.PipelineMode;
        if (mode is not ("hybrid" or "copilot")) errors.Add("pipelineMode must be hybrid or copilot");

        var useCopilot = d.UseCopilot;
        if (body.TryGetProperty("useCopilot", out var uc))
        {
            if (uc.ValueKind is JsonValueKind.True or JsonValueKind.False) useCopilot = uc.GetBoolean();
            else errors.Add("useCopilot must be true or false");
        }

        var policy = Str(body, "policyProfile") ?? d.PolicyProfile;
        if (!PolicyRx().IsMatch(policy)) errors.Add("policyProfile must be 1-40 letters, digits, '-' or '_'");

        var models = new Dictionary<string, string>(d.Models);
        if (body.TryGetProperty("models", out var m) && m.ValueKind != JsonValueKind.Null)
        {
            if (m.ValueKind != JsonValueKind.Object) errors.Add("models must be an object");
            else
                foreach (var p in m.EnumerateObject())
                {
                    if (!ModelKeys.Contains(p.Name)) { errors.Add($"Unknown model step '{p.Name}'"); continue; }
                    var v = p.Value.ValueKind == JsonValueKind.Null ? "" : p.Value.ValueKind == JsonValueKind.String ? p.Value.GetString()!.Trim() : null;
                    if (v is null || v.Length > 100) errors.Add($"models.{p.Name} must be a model id of up to 100 characters");
                    else models[p.Name] = v;
                }
        }
        return errors.Count > 0 ? (null, errors) : (new UserSettings(mode, useCopilot, policy, models), errors);
    }

    public static UserSettings Load(User user, CaeOptions o)
    {
        if (string.IsNullOrEmpty(user.SettingsJson)) return Defaults(o);
        try
        {
            using var doc = JsonDocument.Parse(user.SettingsJson);
            return Normalize(doc.RootElement, o).Settings ?? Defaults(o);
        }
        catch (JsonException) { return Defaults(o); }
    }

    public static void MapMe(this IEndpointRouteBuilder app)
    {
        var g = app.MapGroup("/api/me").WithTags("Me");

        g.MapGet("/settings", async (CurrentUser cu, CaeDbContext db, Microsoft.Extensions.Options.IOptions<CaeOptions> o, CancellationToken ct) =>
        {
            if (cu.UserId is not { } id || await db.Users.FindAsync([id], ct) is not { } user) return Results.Unauthorized();
            return Results.Ok(new { saved = !string.IsNullOrEmpty(user.SettingsJson), settings = Load(user, o.Value) });
        });

        g.MapPut("/settings", async (JsonElement body, CurrentUser cu, CaeDbContext db, Audit audit,
            Microsoft.Extensions.Options.IOptions<CaeOptions> o, CancellationToken ct) =>
        {
            if (cu.UserId is not { } id || await db.Users.FindAsync([id], ct) is not { } user) return Results.Unauthorized();
            var (settings, errors) = Normalize(body, o.Value);
            if (settings is null) return Results.BadRequest(new { error = string.Join("; ", errors), errors });
            var json = JsonSerializer.Serialize(settings, JsonSerializerOptions.Web);
            if (json != user.SettingsJson)
            {
                user.SettingsJson = json;
                audit.Add(cu.Login, "settings.update", "User", id.ToString(), settings);
                await db.SaveChangesAsync(ct);
            }
            return Results.Ok(new { saved = true, settings });
        });
    }

    private static string? Str(JsonElement e, string name) =>
        e.TryGetProperty(name, out var v) && v.ValueKind == JsonValueKind.String ? v.GetString()!.Trim() : null;

    [GeneratedRegex("^[A-Za-z0-9_-]{1,40}$")]
    private static partial Regex PolicyRx();
}
