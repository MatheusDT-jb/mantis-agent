using System.Text.Json;
using System.Text.Json.Nodes;

namespace Cae.Backend.Infrastructure.Mcp;

/// <summary>
/// The subset of JSON Schema used by the task packets' <c>result_schema</c> (type incl. unions, required, properties,
/// additionalProperties: false, enum, items). Answers that don't match are returned to the MCP client with the errors
/// and the task stays pending (planning/11 §5).
/// </summary>
public static class JsonSchemaLite
{
    public static List<string> Validate(JsonNode? value, JsonNode? schema, int maxErrors = 20)
    {
        var errors = new List<string>();
        if (schema is JsonObject s) Check(value, s, "$", errors, maxErrors);
        return errors;
    }

    private static void Check(JsonNode? v, JsonObject s, string path, List<string> errors, int max)
    {
        if (errors.Count >= max) return;
        var types = s["type"] switch
        {
            JsonValue t => [t.GetValue<string>()],
            JsonArray a => a.Select(x => x!.GetValue<string>()).ToArray(),
            _ => Array.Empty<string>(),
        };
        var kind = KindOf(v);
        if (types.Length > 0 && !types.Any(t => t == kind || (t == "number" && kind == "integer")))
        {
            errors.Add($"{path}: expected {string.Join(" | ", types)}, got {kind}");
            return;
        }
        if (s["enum"] is JsonArray en && !en.Any(e => JsonNode.DeepEquals(e, v)))
            errors.Add($"{path}: must be one of {en.ToJsonString()}");
        if (v is JsonObject o)
        {
            var props = s["properties"] as JsonObject;
            if (s["required"] is JsonArray req)
                foreach (var r in req.Select(x => x!.GetValue<string>()).Where(r => !o.ContainsKey(r)))
                    errors.Add($"{path}: missing required property '{r}'");
            foreach (var (k, child) in o)
            {
                if (props?[k] is JsonObject ps) Check(child, ps, $"{path}.{k}", errors, max);
                else if (s["additionalProperties"] is JsonValue ap && ap.TryGetValue<bool>(out var allowed) && !allowed)
                    errors.Add($"{path}: unexpected property '{k}'");
            }
        }
        else if (v is JsonArray arr && s["items"] is JsonObject items)
        {
            for (var i = 0; i < arr.Count && errors.Count < max; i++) Check(arr[i], items, $"{path}[{i}]", errors, max);
        }
    }

    private static string KindOf(JsonNode? v) => v switch
    {
        null => "null",
        JsonObject => "object",
        JsonArray => "array",
        JsonValue x => x.GetValueKind() switch
        {
            JsonValueKind.String => "string",
            JsonValueKind.True or JsonValueKind.False => "boolean",
            JsonValueKind.Number => x.TryGetValue<long>(out _) || (x.TryGetValue<double>(out var d) && Math.Floor(d) == d) ? "integer" : "number",
            JsonValueKind.Null => "null",
            _ => "unknown",
        },
        _ => "unknown",
    };
}
