using System.Net.Http.Headers;
using System.Text;
using System.Text.Json;
using System.Text.Json.Nodes;
using Microsoft.Extensions.Options;

namespace Cae.Backend.Infrastructure;

/// <summary>HTTP client for the Python AI worker (service discovery name "worker").</summary>
public sealed class WorkerClient(HttpClient http, IOptions<CaeOptions> options)
{
    private HttpRequestMessage Req(HttpMethod m, string path, string? githubToken = null)
    {
        var req = new HttpRequestMessage(m, path);
        req.Headers.Add("X-Internal-Key", options.Value.InternalKey);
        if (!string.IsNullOrEmpty(githubToken)) req.Headers.Add("X-GitHub-Token", githubToken);
        return req;
    }

    public async Task<JsonObject?> HealthAsync(CancellationToken ct)
    {
        try { return await http.GetFromJsonAsync<JsonObject>("/health", ct); }
        catch { return null; }
    }

    public async Task<(bool Ok, string Detail, string[] Models)> CopilotCheckAsync(string token, CancellationToken ct)
    {
        using var req = Req(HttpMethod.Post, "/v1/auth/copilot-check", token);
        using var resp = await http.SendAsync(req, ct);
        if (!resp.IsSuccessStatusCode) return (false, $"worker returned {(int)resp.StatusCode}", []);
        var j = await resp.Content.ReadFromJsonAsync<JsonObject>(ct);
        var models = j?["models"]?.AsArray().Select(x => x!.GetValue<string>()).ToArray() ?? [];
        return (j?["ok"]?.GetValue<bool>() ?? false, j?["detail"]?.GetValue<string>() ?? "", models);
    }

    public async Task StartRunAsync(object payload, string? token, CancellationToken ct)
    {
        using var req = Req(HttpMethod.Post, "/v1/runs", token);
        req.Content = JsonContent.Create(payload);
        using var resp = await http.SendAsync(req, ct);
        if (!resp.IsSuccessStatusCode)
            throw new InvalidOperationException($"Worker rejected run: {(int)resp.StatusCode} {await resp.Content.ReadAsStringAsync(ct)}");
    }

    public async Task CancelRunAsync(string runId, CancellationToken ct)
    {
        using var req = Req(HttpMethod.Post, $"/v1/runs/{runId}/cancel");
        using var _ = await http.SendAsync(req, ct);
    }

    public async Task<(JsonObject? Record, string? Error)> RevalidateAsync(object payload, CancellationToken ct)
    {
        using var req = Req(HttpMethod.Post, "/v1/records/revalidate");
        req.Content = JsonContent.Create(payload);
        using var resp = await http.SendAsync(req, ct);
        var body = await resp.Content.ReadAsStringAsync(ct);
        return resp.IsSuccessStatusCode ? (JsonNode.Parse(body)!.AsObject(), null) : (null, body);
    }

    public async Task<JsonObject?> ReportsAsync(object payload, CancellationToken ct)
    {
        using var req = Req(HttpMethod.Post, "/v1/reports");
        req.Content = JsonContent.Create(payload);
        using var resp = await http.SendAsync(req, ct);
        return resp.IsSuccessStatusCode ? await resp.Content.ReadFromJsonAsync<JsonObject>(ct) : null;
    }

    /// <summary>Extracted text of a document for the UI preview (worker parsers + OCR).</summary>
    public async Task<(JsonObject? Result, string? Error)> PreviewAsync(object payload, CancellationToken ct)
    {
        using var req = Req(HttpMethod.Post, "/v1/preview");
        req.Content = JsonContent.Create(payload);
        using var resp = await http.SendAsync(req, ct);
        if (resp.IsSuccessStatusCode) return (await resp.Content.ReadFromJsonAsync<JsonObject>(ct), null);
        var body = await resp.Content.ReadAsStringAsync(ct);
        try { return (null, JsonNode.Parse(body)?["detail"]?.GetValue<string>() ?? body); }
        catch (JsonException) { return (null, body); }
    }

    /// <summary>Review assistant: analyst instruction → proposal (approve / reject / correct). Never applies anything.</summary>
    public async Task<(JsonObject? Proposal, string? Error)> ReviewAssistAsync(object payload, string token, CancellationToken ct)
    {
        using var req = Req(HttpMethod.Post, "/v1/reviews/assist", token);
        req.Content = JsonContent.Create(payload);
        using var resp = await http.SendAsync(req, ct);
        var body = await resp.Content.ReadAsStringAsync(ct);
        if (resp.IsSuccessStatusCode) return (JsonNode.Parse(body)!.AsObject(), null);
        string? detail = null;
        try { detail = (JsonNode.Parse(body) as JsonObject)?["detail"]?.ToString(); } catch (JsonException) { }
        return (null, detail ?? $"worker returned {(int)resp.StatusCode}");
    }

    /// <summary>Streams the worker's SSE chat response (raw lines) to the caller.</summary>
    public async Task<HttpResponseMessage> ChatAsync(object payload, string token, CancellationToken ct)
    {
        var req = Req(HttpMethod.Post, "/v1/chat", token);
        req.Content = new StringContent(JsonSerializer.Serialize(payload), Encoding.UTF8, "application/json");
        req.Headers.Accept.Add(new MediaTypeWithQualityHeaderValue("text/event-stream"));
        return await http.SendAsync(req, HttpCompletionOption.ResponseHeadersRead, ct);
    }

    // ------------------------------------------------------------------ MCP delegation (planning/11 §3)

    /// <summary>Continue a paused document with the client's answer → {status: done, record} | {status: pending, delegation}.</summary>
    public Task<(JsonObject? Result, string? Error)> ResumeAsync(Guid runId, object payload, string? token, CancellationToken ct) =>
        PostJsonAsync($"/v1/runs/{runId}/resume", payload, token, ct);

    /// <summary>Every document is finished: the worker writes the run outputs (record JSONs, reports, manifest).</summary>
    public Task<(JsonObject? Result, string? Error)> FinalizeAsync(Guid runId, object payload, CancellationToken ct) =>
        PostJsonAsync($"/v1/runs/{runId}/finalize", payload, null, ct);

    /// <summary>An investigation tool over a paused document's snapshot.</summary>
    public Task<(JsonObject? Result, string? Error)> ToolAsync(string name, object payload, CancellationToken ct) =>
        PostJsonAsync($"/v1/tools/{Uri.EscapeDataString(name)}", payload, null, ct);

    /// <summary>Deterministic verification of results an MCP client produced with its own model (planning/13 §8.3).</summary>
    public Task<(JsonObject? Result, string? Error)> VerifyAsync(object payload, CancellationToken ct) =>
        PostJsonAsync("/v1/records/verify", payload, null, ct);

    /// <summary>One page of a document as PNG.</summary>
    public Task<(JsonObject? Result, string? Error)> PageAsync(object payload, CancellationToken ct) =>
        PostJsonAsync("/v1/pages", payload, null, ct);

    /// <summary>What an MCP client needs to execute a run locally: record schema, instructions, fields, policy (planning/13 §8.3).</summary>
    public Task<(JsonObject? Result, string? Error)> KitAsync(object payload, CancellationToken ct) =>
        PostJsonAsync("/v1/kit", payload, null, ct);

    private async Task<(JsonObject? Result, string? Error)> PostJsonAsync(string path, object payload, string? token, CancellationToken ct)
    {
        using var req = Req(HttpMethod.Post, path, token);
        req.Content = JsonContent.Create(payload);
        using var resp = await http.SendAsync(req, ct);
        var body = await resp.Content.ReadAsStringAsync(ct);
        if (resp.IsSuccessStatusCode) return (JsonNode.Parse(body)!.AsObject(), null);
        string? detail = null;
        try { detail = (JsonNode.Parse(body) as JsonObject)?["detail"]?.ToString(); } catch (JsonException) { }
        return (null, detail ?? $"worker returned {(int)resp.StatusCode}");
    }
}
