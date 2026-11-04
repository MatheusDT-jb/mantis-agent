using System.Net.Http.Headers;
using System.Text.Json;
using System.Text.Json.Serialization;
using Microsoft.AspNetCore.DataProtection;
using Microsoft.Extensions.Options;

namespace Cae.Backend.Infrastructure;

/// <summary>Encrypts GitHub tokens at rest with ASP.NET Data Protection (keys persisted under the data directory).</summary>
public sealed class TokenProtector(IDataProtectionProvider provider)
{
    private readonly IDataProtector _p = provider.CreateProtector("cae.github-token.v1");
    public string Protect(string token) => _p.Protect(token);
    public string Unprotect(string protectedToken) => _p.Unprotect(protectedToken);
}

public record DeviceCodeResponse(
    [property: JsonPropertyName("device_code")] string DeviceCode,
    [property: JsonPropertyName("user_code")] string UserCode,
    [property: JsonPropertyName("verification_uri")] string VerificationUri,
    [property: JsonPropertyName("expires_in")] int ExpiresIn,
    [property: JsonPropertyName("interval")] int Interval);

public record GitHubUser(
    [property: JsonPropertyName("id")] long Id,
    [property: JsonPropertyName("login")] string Login,
    [property: JsonPropertyName("name")] string? Name,
    [property: JsonPropertyName("avatar_url")] string? AvatarUrl);

public record DevicePollResult(string Status, string? AccessToken, int? Interval, string? Error);

/// <summary>GitHub OAuth Device Flow + user lookup.</summary>
public sealed class GitHubClient(HttpClient http, IOptions<GitHubOptions> options)
{
    public bool DeviceFlowEnabled => !string.IsNullOrWhiteSpace(options.Value.ClientId);

    public async Task<DeviceCodeResponse> StartDeviceFlowAsync(CancellationToken ct)
    {
        using var req = new HttpRequestMessage(HttpMethod.Post, "https://github.com/login/device/code")
        {
            Content = new FormUrlEncodedContent(new Dictionary<string, string>
            {
                ["client_id"] = options.Value.ClientId!,
                ["scope"] = options.Value.Scopes,
            }),
        };
        req.Headers.Accept.Add(new MediaTypeWithQualityHeaderValue("application/json"));
        using var resp = await http.SendAsync(req, ct);
        resp.EnsureSuccessStatusCode();
        return (await resp.Content.ReadFromJsonAsync<DeviceCodeResponse>(ct))!;
    }

    public async Task<DevicePollResult> PollAsync(string deviceCode, CancellationToken ct)
    {
        using var req = new HttpRequestMessage(HttpMethod.Post, "https://github.com/login/oauth/access_token")
        {
            Content = new FormUrlEncodedContent(new Dictionary<string, string>
            {
                ["client_id"] = options.Value.ClientId!,
                ["device_code"] = deviceCode,
                ["grant_type"] = "urn:ietf:params:oauth:grant-type:device_code",
            }),
        };
        req.Headers.Accept.Add(new MediaTypeWithQualityHeaderValue("application/json"));
        using var resp = await http.SendAsync(req, ct);
        var json = await resp.Content.ReadFromJsonAsync<JsonElement>(ct);
        if (json.TryGetProperty("access_token", out var tok)) return new("authorized", tok.GetString(), null, null);
        var error = json.TryGetProperty("error", out var e) ? e.GetString() : "unknown_error";
        int? interval = json.TryGetProperty("interval", out var i) ? i.GetInt32() : null;
        return error switch
        {
            "authorization_pending" => new("pending", null, interval, null),
            "slow_down" => new("slow_down", null, interval, null),
            "expired_token" => new("expired", null, null, "The code expired. Start again."),
            "access_denied" => new("denied", null, null, "Access was denied on GitHub."),
            _ => new("error", null, null, error),
        };
    }

    public async Task<GitHubUser?> GetUserAsync(string token, CancellationToken ct)
    {
        using var req = new HttpRequestMessage(HttpMethod.Get, "https://api.github.com/user");
        req.Headers.Authorization = new AuthenticationHeaderValue("Bearer", token);
        req.Headers.UserAgent.ParseAdd("cae-backend/1.0");
        req.Headers.Accept.Add(new MediaTypeWithQualityHeaderValue("application/vnd.github+json"));
        using var resp = await http.SendAsync(req, ct);
        return resp.IsSuccessStatusCode ? await resp.Content.ReadFromJsonAsync<GitHubUser>(ct) : null;
    }
}
