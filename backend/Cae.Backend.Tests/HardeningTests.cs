using System.Net;
using System.Net.Http.Json;
using System.Text;
using System.Text.Json.Nodes;
using Microsoft.Extensions.DependencyInjection;

namespace Cae.Backend.Tests;

/// <summary>Findings of the security review: the Development internal key, the public status and its worker details.</summary>
[Collection("api")]
public class HardeningTests
{
    [Theory]
    [InlineData("dev-internal-key")]
    [InlineData("")]
    public void Outside_development_the_backend_refuses_the_development_or_a_missing_internal_key(string key)
    {
        var e = Assert.ThrowsAny<Exception>(() => new ApiHost(new() { ["Cae__Mode"] = "Prod", ["Cae__InternalKey"] = key }));
        Assert.Contains("Cae:InternalKey", (e.InnerException?.Message ?? "") + e.Message);
    }

    /// <summary>The worker's /health, with the execution ids of every account in active_runs.</summary>
    private sealed class FakeWorker : HttpMessageHandler
    {
        protected override Task<HttpResponseMessage> SendAsync(HttpRequestMessage request, CancellationToken ct) =>
            Task.FromResult(new HttpResponseMessage(HttpStatusCode.OK)
            {
                Content = new StringContent("""
                    {"status":"ok","local_models":true,"ollama":"ok","model":"llama3.1:8b","ollama_models":["llama3.1:8b"],
                     "laya":{"enabled":true},"copilot_preference":["gpt-5"],"active_runs":["3f0c1a52-0000-0000-0000-000000000001"]}
                    """, Encoding.UTF8, "application/json"),
            });
    }

    [Fact]
    public async Task Public_status_never_lists_running_executions_and_shows_model_details_only_when_signed_in()
    {
        using var host = new ApiHost(services: s => s.AddHttpClient<Infrastructure.WorkerClient>().ConfigurePrimaryHttpMessageHandler(() => new FakeWorker()));
        using var anonymous = host.Client();
        var publicWorker = (await anonymous.GetFromJsonAsync<JsonObject>("/api/status"))!["worker"]!.AsObject();
        Assert.Equal("ok", publicWorker["status"]!.GetValue<string>());
        Assert.True(publicWorker["local_models"]!.GetValue<bool>());
        Assert.Equal(["local_models", "status"], publicWorker.Select(p => p.Key).Order());

        var (browser, _) = await host.BrowserAsync();
        var worker = (await browser.GetFromJsonAsync<JsonObject>("/api/status"))!["worker"]!.AsObject();
        Assert.Equal("llama3.1:8b", worker["ollama_models"]![0]!.GetValue<string>());
        Assert.False(worker.ContainsKey("active_runs"));
    }
}
