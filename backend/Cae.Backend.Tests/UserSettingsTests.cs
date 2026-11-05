using System.Text.Json;
using Cae.Backend.Endpoints;
using Cae.Backend.Infrastructure;
using Cae.Data;

namespace Cae.Backend.Tests;

/// <summary>Run settings saved per user (shared by the UI and the mantis CLI): validation, defaults and loading.</summary>
public class UserSettingsTests
{
    private static JsonElement Json(string json) => JsonDocument.Parse(json).RootElement;

    [Fact]
    public void Valid_settings_are_normalized()
    {
        var (s, errors) = MeEndpoints.Normalize(Json("""
            { "pipelineMode": "copilot", "useCopilot": false, "policyProfile": "strict",
              "models": { "classify": " gpt-6-sol ", "investigate": null } }
            """), new CaeOptions());
        Assert.Empty(errors);
        Assert.NotNull(s);
        Assert.Equal("copilot", s.PipelineMode);
        Assert.False(s.UseCopilot);
        Assert.Equal("strict", s.PolicyProfile);
        Assert.Equal("gpt-6-sol", s.Models["classify"]);
        Assert.Equal("", s.Models["investigate"]);
        Assert.Equal(MeEndpoints.ModelKeys.Order(), s.Models.Keys.Order()); // every step present
    }

    [Theory]
    [InlineData("""{ "pipelineMode": "turbo" }""", "pipelineMode")]
    [InlineData("""{ "useCopilot": "yes" }""", "useCopilot")]
    [InlineData("""{ "policyProfile": "../etc" }""", "policyProfile")]
    [InlineData("""{ "models": { "summarize": "x" } }""", "summarize")]
    [InlineData("""{ "models": { "extract": 5 } }""", "models.extract")]
    [InlineData("""[1, 2]""", "JSON object")]
    public void Invalid_settings_are_rejected(string json, string expected)
    {
        var (s, errors) = MeEndpoints.Normalize(Json(json), new CaeOptions());
        Assert.Null(s);
        Assert.Contains(errors, e => e.Contains(expected));
    }

    [Fact]
    public void Defaults_follow_the_environment()
    {
        Assert.Equal("hybrid", MeEndpoints.Defaults(new CaeOptions()).PipelineMode);
        Assert.Equal("copilot", MeEndpoints.Defaults(new CaeOptions { ModelsProfile = "Copilot" }).PipelineMode);
        Assert.Equal("case", MeEndpoints.Defaults(new CaeOptions()).PolicyProfile);
    }

    [Fact]
    public void Loading_falls_back_to_defaults()
    {
        var o = new CaeOptions();
        Assert.Equal("hybrid", MeEndpoints.Load(new User(), o).PipelineMode);
        Assert.Equal("hybrid", MeEndpoints.Load(new User { SettingsJson = "{not json" }, o).PipelineMode);
        var saved = new User { SettingsJson = """{"pipelineMode":"copilot","useCopilot":true,"policyProfile":"case","models":{}}""" };
        Assert.Equal("copilot", MeEndpoints.Load(saved, o).PipelineMode);
    }
}
