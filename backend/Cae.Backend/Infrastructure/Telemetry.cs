namespace Cae.Backend.Infrastructure;

/// <summary>USD conversion for AI usage (planning/06-telemetry.md §2). Rates are configuration, never hardcoded in queries.</summary>
public class TelemetryOptions
{
    /// <summary>GitHub Copilot usage-based billing (June 2026+): 1 AI credit = US$ 0.01.</summary>
    public double UsdPerAiCredit { get; set; } = 0.01;
    /// <summary>Legacy premium-request billing; used only for calls that report no AI credits.</summary>
    public double UsdPerPremiumRequest { get; set; } = 0.04;
}

// ---------------------------------------------------------------- inputs (plain rows, so the maths is unit-testable)
/// <summary>A document of an execution; <paramref name="Source"/> is the execution's (ui | mcp | mcp-local | cli).</summary>
public sealed record TDoc(Guid ExecutionId, string RunShortId, DateTime RunCreatedAt, DateTime? RunStartedAt, string DocumentName,
    string Status, DateTime? StartedAt, DateTime? FinishedAt, string? Source = null);

public sealed record TRecord(Guid ExecutionId, string DocumentName, string RecordId, string? EventType, string Decision,
    string ReviewState, int FieldsTotal, int FieldsConfident, int FieldsUncertain);

public sealed record TReview(Guid ExecutionId, string RecordId, string DocumentName, string Status, string? Resolution,
    DateTime CreatedAt, DateTime? ResolvedAt, int CorrectedFields);

public sealed record TUsage(Guid? ExecutionId, string? DocumentName, string Purpose, string Provider, string? Model,
    long InputTokens, long OutputTokens, long CacheReadTokens, long CacheWriteTokens, double PremiumRequests,
    double NanoAiu, int DurationMs, DateTime At);

public sealed record TStep(string Stage, string Status, int? DurationMs);

public sealed record TelemetryInput(List<TDoc> Docs, List<TRecord> Records, List<TReview> Reviews, List<TUsage> Usage,
    List<TStep> Steps);

// ---------------------------------------------------------------- outputs
public sealed record Stat(int Count, double? AvgMs, double? P50Ms, double? P90Ms);

public sealed record UsageTotals(string Key, string? Provider, int Calls, long InputTokens, long OutputTokens,
    long CacheReadTokens, long CacheWriteTokens, double PremiumRequests, double AiCredits, double EstUsd, long DurationMs);

public sealed record DailyPoint(string Date, int Documents, double AiCredits, double EstUsd, long Tokens);

/// <summary>
/// <paramref name="Usage"/> says where the AI numbers come from: <c>measured</c> (Mantis's own model calls, Copilot or local
/// models), <c>client-reported</c> (executed locally by an MCP client that sent its token counts: no cost) or
/// <c>client-not-sent</c> (executed locally by an MCP client that sent nothing: the client's AI ran, Mantis can't see it).
/// </summary>
public sealed record DocumentRow(Guid RunId, string RunShortId, DateTime RunCreatedAt, string DocumentName, string Status,
    string? EventType, string? Decision, string? ReviewState, bool Done, int FieldsTotal, int FieldsConfident,
    int FieldsUncertain, int FieldsCorrected, int LlmCalls, long InputTokens, long OutputTokens, double PremiumRequests,
    double AiCredits, double EstUsd, bool Investigated, double? ProcessingMs, double? TimeToDoneMs,
    string? Source = null, string Usage = TelemetryCalculator.UsageMeasured);

public static class TelemetryCalculator
{
    public static readonly string[] Stages = ["parse", "classify", "extract", "validate", "investigate", "route"];
    private static readonly HashSet<string> FinalDecisions = ["AUTO_APPROVED", "APPROVED_WITH_NOTES", "REJECTED"];
    private static readonly HashSet<string> HumanFinal = ["approved_by_human", "rejected_by_human"];

    /// <summary>Executions run by the MCP client's own model (submit-local-results): their AI cost never reaches Mantis.</summary>
    public const string ClientSource = "mcp-local";
    public const string UsageMeasured = "measured";
    public const string UsageClientReported = "client-reported";
    public const string UsageClientNotSent = "client-not-sent";

    /// <summary>AI credits when the call reports them (current Copilot billing), else legacy premium requests.</summary>
    public static double Usd(TUsage u, TelemetryOptions rates) =>
        u.NanoAiu > 0 ? u.NanoAiu / 1e9 * rates.UsdPerAiCredit : u.PremiumRequests * rates.UsdPerPremiumRequest;

    private static (Guid?, string?) DocKey(Guid? runId, string? doc) => (runId, doc);

    public static bool IsFinal(TRecord r) => HumanFinal.Contains(r.ReviewState) || FinalDecisions.Contains(r.Decision);

    public static List<DocumentRow> Documents(TelemetryInput input, TelemetryOptions rates)
    {
        var recs = input.Records.ToLookup(r => (r.ExecutionId, r.DocumentName));
        var reviews = input.Reviews.ToLookup(r => (r.ExecutionId, r.DocumentName));
        var usage = input.Usage.Where(u => u.Purpose != "chat").ToLookup(u => DocKey(u.ExecutionId, u.DocumentName));
        var rows = new List<DocumentRow>();
        foreach (var d in input.Docs)
        {
            var rs = recs[(d.ExecutionId, d.DocumentName)].ToList();
            var rv = reviews[(d.ExecutionId, d.DocumentName)].ToList();
            var us = usage[DocKey(d.ExecutionId, d.DocumentName)].ToList();
            var done = d.Status == "done" && rs.Count > 0 && rs.All(IsFinal);
            double? processing = d.StartedAt is { } s && d.FinishedAt is { } f && f >= s ? (f - s).TotalMilliseconds : null;
            double? toDone = null;
            if (done && (d.RunStartedAt ?? d.StartedAt) is { } start)
            {
                var end = rv.Count > 0 && rv.All(t => t.ResolvedAt is not null) ? rv.Max(t => t.ResolvedAt) : d.FinishedAt;
                if (end is { } e && e >= start) toDone = (e - start).TotalMilliseconds;
            }
            rows.Add(new DocumentRow(
                d.ExecutionId, d.RunShortId, d.RunCreatedAt, d.DocumentName, d.Status,
                rs.Count == 0 ? null : string.Join(", ", rs.Select(r => r.EventType).Distinct()),
                rs.Count == 0 ? null : string.Join(", ", rs.Select(r => r.Decision).Distinct()),
                rs.Count == 0 ? null : string.Join(", ", rs.Select(r => r.ReviewState).Distinct()),
                done, rs.Sum(r => r.FieldsTotal), rs.Sum(r => r.FieldsConfident), rs.Sum(r => r.FieldsUncertain),
                rv.Sum(t => t.CorrectedFields), us.Count, us.Sum(u => u.InputTokens), us.Sum(u => u.OutputTokens),
                Math.Round(us.Sum(u => u.PremiumRequests), 4), Math.Round(us.Sum(u => u.NanoAiu) / 1e9, 6),
                Math.Round(us.Sum(u => Usd(u, rates)), 6),
                us.Any(u => u.Purpose == "investigate" && u.Provider == "copilot"), processing, toDone,
                d.Source, d.Source != ClientSource ? UsageMeasured : us.Count > 0 ? UsageClientReported : UsageClientNotSent));
        }
        return rows;
    }

    public static object Summary(TelemetryInput input, TelemetryOptions rates)
    {
        var docs = Documents(input, rates);
        var processed = docs.Where(d => d.Status == "done").ToList();
        var done = docs.Where(d => d.Done).ToList();

        // quality (field level)
        var fieldsTotal = input.Records.Sum(r => r.FieldsTotal);
        var confident = input.Records.Sum(r => r.FieldsConfident);
        var uncertain = input.Records.Sum(r => r.FieldsUncertain);
        var corrected = input.Reviews.Sum(r => r.CorrectedFields);
        var recordsById = input.Records.ToDictionary(r => (r.ExecutionId, r.RecordId));
        var confirmed = input.Reviews
            .Where(r => r.Status == "resolved" && r.Resolution == "approved" && r.CorrectedFields == 0)
            .Sum(r => recordsById.TryGetValue((r.ExecutionId, r.RecordId), out var rec) ? rec.FieldsUncertain : 0);

        // cost: documents executed locally by an MCP client have none Mantis can know (the client's provider doesn't send
        // it), so the averages are over the documents whose AI calls Mantis made itself.
        var pipeline = input.Usage.Where(u => u.Purpose != "chat").ToList();
        var chat = input.Usage.Where(u => u.Purpose == "chat").ToList();
        var pipelineUsd = pipeline.Sum(u => Usd(u, rates));
        var pipelineCredits = pipeline.Sum(u => u.NanoAiu) / 1e9;
        var investigated = docs.Count(d => d.Investigated);
        var clientDocs = docs.Where(d => d.Usage != UsageMeasured).ToList();
        var measured = processed.Count(d => d.Usage == UsageMeasured);

        return new
        {
            documents = new
            {
                total = docs.Count,
                processed = processed.Count,
                done = done.Count,
                inReview = processed.Count - done.Count,
                byDecision = input.Records.GroupBy(r => r.Decision).ToDictionary(g => g.Key, g => g.Count()),
                byReviewState = input.Records.GroupBy(r => r.ReviewState).ToDictionary(g => g.Key, g => g.Count()),
                byEventType = input.Records.GroupBy(r => r.EventType ?? "—").ToDictionary(g => g.Key, g => g.Count()),
                investigated,
            },
            quality = new
            {
                fieldsTotal, confident, uncertain, humanCorrected = corrected, humanConfirmed = confirmed,
                confidentPct = Pct(confident, fieldsTotal), uncertainPct = Pct(uncertain, fieldsTotal),
                correctedPct = Pct(corrected, fieldsTotal),
            },
            timing = new
            {
                processing = Stats(processed.Select(d => d.ProcessingMs)),
                timeToDone = Stats(done.Select(d => d.TimeToDoneMs)),
                reviewWait = Stats(input.Reviews.Where(r => r.ResolvedAt is not null)
                    .Select(r => (double?)(r.ResolvedAt!.Value - r.CreatedAt).TotalMilliseconds)),
                byStage = Stages.Select(s => new
                {
                    stage = s,
                    stat = Stats(input.Steps.Where(x => x.Stage == s && x.DurationMs is not null && x.Status != "skipped")
                        .Select(x => (double?)x.DurationMs)),
                }),
            },
            usage = new
            {
                since = input.Usage.Count == 0 ? (DateTime?)null : input.Usage.Min(u => u.At),
                total = Totals("all", null, input.Usage, rates),
                pipeline = Totals("pipeline", null, pipeline, rates),
                chat = Totals("chat", null, chat, rates),
                byModel = input.Usage.GroupBy(u => (u.Provider, u.Model ?? "default"))
                    .Select(g => Totals(g.Key.Item2, g.Key.Provider, g, rates)).OrderByDescending(t => t.EstUsd).ThenByDescending(t => t.Calls),
                byPurpose = input.Usage.GroupBy(u => u.Purpose)
                    .Select(g => Totals(g.Key, null, g, rates)).OrderByDescending(t => t.EstUsd).ThenByDescending(t => t.Calls),
                byProvider = input.Usage.GroupBy(u => u.Provider)
                    .Select(g => Totals(g.Key, g.Key, g, rates)).OrderByDescending(t => t.EstUsd),
            },
            costPerDocument = new
            {
                allDocuments = measured == 0 ? (double?)null : Math.Round(pipelineUsd / measured, 6),
                investigatedOnly = investigated == 0 ? (double?)null : Math.Round(pipelineUsd / investigated, 6),
                aiCreditsPerDocument = measured == 0 ? (double?)null : Math.Round(pipelineCredits / measured, 4),
                processedDocuments = processed.Count,
                measuredDocuments = measured,
                investigatedDocuments = investigated,
            },
            // Executed locally by an MCP client (MCP · local): its AI ran on the client's own provider, which doesn't send
            // token or cost data to Mantis. Not missing data: there is nothing Mantis could measure.
            clientSide = new
            {
                executions = clientDocs.Select(d => d.RunId).Distinct().Count(),
                documents = clientDocs.Count,
                tokensReported = clientDocs.Count(d => d.Usage == UsageClientReported),
                notSent = clientDocs.Count(d => d.Usage == UsageClientNotSent),
                inputTokens = clientDocs.Sum(d => d.InputTokens),
                outputTokens = clientDocs.Sum(d => d.OutputTokens),
            },
            daily = Daily(docs, input.Usage, rates),
            rates = new { rates.UsdPerAiCredit, rates.UsdPerPremiumRequest },
        };
    }

    public static UsageTotals Totals(string key, string? provider, IEnumerable<TUsage> rows, TelemetryOptions rates)
    {
        var l = rows as IList<TUsage> ?? rows.ToList();
        return new UsageTotals(key, provider, l.Count, l.Sum(u => u.InputTokens), l.Sum(u => u.OutputTokens),
            l.Sum(u => u.CacheReadTokens), l.Sum(u => u.CacheWriteTokens), Math.Round(l.Sum(u => u.PremiumRequests), 4),
            Math.Round(l.Sum(u => u.NanoAiu) / 1e9, 6), Math.Round(l.Sum(u => Usd(u, rates)), 6), l.Sum(u => (long)u.DurationMs));
    }

    public static Stat Stats(IEnumerable<double?> values)
    {
        var v = values.Where(x => x is not null).Select(x => x!.Value).OrderBy(x => x).ToList();
        if (v.Count == 0) return new Stat(0, null, null, null);
        return new Stat(v.Count, Math.Round(v.Average()), Percentile(v, 0.5), Percentile(v, 0.9));
    }

    /// <summary>Nearest-rank percentile on a sorted list.</summary>
    public static double Percentile(List<double> sorted, double p)
    {
        var rank = (int)Math.Ceiling(p * sorted.Count);
        return Math.Round(sorted[Math.Clamp(rank - 1, 0, sorted.Count - 1)]);
    }

    private static double? Pct(int part, int total) => total == 0 ? null : Math.Round(100.0 * part / total, 1);

    private static List<DailyPoint> Daily(List<DocumentRow> docs, List<TUsage> usage, TelemetryOptions rates)
    {
        var days = new SortedDictionary<string, (int Docs, double Credits, double Usd, long Tokens)>();
        foreach (var d in docs.Where(d => d.Status == "done"))
        {
            var key = d.RunCreatedAt.ToString("yyyy-MM-dd");
            days.TryGetValue(key, out var x);
            days[key] = (x.Docs + 1, x.Credits, x.Usd, x.Tokens);
        }
        foreach (var u in usage)
        {
            var key = u.At.ToString("yyyy-MM-dd");
            days.TryGetValue(key, out var x);
            days[key] = (x.Docs, x.Credits + u.NanoAiu / 1e9, x.Usd + Usd(u, rates), x.Tokens + u.InputTokens + u.OutputTokens);
        }
        return days.Select(kv => new DailyPoint(kv.Key, kv.Value.Docs, Math.Round(kv.Value.Credits, 6),
            Math.Round(kv.Value.Usd, 6), kv.Value.Tokens)).ToList();
    }
}
