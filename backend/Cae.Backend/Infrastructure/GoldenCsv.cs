using System.Text;
using System.Text.RegularExpressions;
using Cae.Data;

namespace Cae.Backend.Infrastructure;

/// <summary>Golden-records CSV parsing and validation (same rules as the worker's core/golden.py).</summary>
public static partial class GoldenCsv
{
    public static readonly string[] RequiredColumns = ["emissor", "cnpj", "isin", "ticker", "classe", "status"];

    public record Result(List<GoldenRecord> Records, List<string> Errors, string Csv, string Sha256);

    public static Result Parse(byte[] bytes)
    {
        var text = Encoding.UTF8.GetString(bytes).TrimStart('\uFEFF');
        var errors = new List<string>();
        var records = new List<GoldenRecord>();
        var lines = text.Replace("\r\n", "\n").Split('\n').Where(l => !string.IsNullOrWhiteSpace(l)).ToList();
        if (lines.Count == 0) return new(records, ["CSV is empty"], text, Hashing.Sha256Hex(bytes));
        var sep = lines[0].Count(c => c == ';') > lines[0].Count(c => c == ',') ? ';' : ',';
        var header = SplitLine(lines[0], sep).Select(h => h.Trim().ToLowerInvariant()).ToList();
        var missing = RequiredColumns.Where(c => !header.Contains(c)).ToList();
        if (missing.Count > 0)
            return new(records, [$"Missing required columns: {string.Join(", ", missing)}"], text, Hashing.Sha256Hex(bytes));
        int Col(string n) => header.IndexOf(n);
        var seenIsin = new HashSet<string>();
        var seenTicker = new HashSet<string>();
        for (var i = 1; i < lines.Count; i++)
        {
            var cells = SplitLine(lines[i], sep);
            string Get(string n) => Col(n) >= 0 && Col(n) < cells.Count ? cells[Col(n)].Trim() : "";
            var r = new GoldenRecord
            {
                Emissor = Get("emissor"), Cnpj = Get("cnpj"), Isin = Get("isin").ToUpperInvariant(),
                Ticker = Get("ticker").ToUpperInvariant(), Classe = Get("classe").ToUpperInvariant(),
                SegmentoListagem = Get("segmento_listagem"), Status = Get("status"),
            };
            var line = i + 1;
            if (!IsinRx().IsMatch(r.Isin)) errors.Add($"Line {line}: invalid ISIN format '{r.Isin}'");
            if (!TickerRx().IsMatch(r.Ticker)) errors.Add($"Line {line}: invalid ticker '{r.Ticker}'");
            if (Regex.Replace(r.Cnpj, @"\D", "").Length != 14) errors.Add($"Line {line}: invalid CNPJ '{r.Cnpj}'");
            if (string.IsNullOrWhiteSpace(r.Emissor)) errors.Add($"Line {line}: empty emissor");
            if (!seenIsin.Add(r.Isin)) errors.Add($"Line {line}: duplicate ISIN {r.Isin}");
            if (!seenTicker.Add(r.Ticker)) errors.Add($"Line {line}: duplicate ticker {r.Ticker}");
            records.Add(r);
        }
        if (records.Count == 0) errors.Add("CSV has no data rows");
        return new(records, errors, text, Hashing.Sha256Hex(bytes));
    }

    private static List<string> SplitLine(string line, char sep)
    {
        var res = new List<string>();
        var sb = new StringBuilder();
        var quoted = false;
        foreach (var ch in line)
        {
            if (ch == '"') { quoted = !quoted; continue; }
            if (ch == sep && !quoted) { res.Add(sb.ToString()); sb.Clear(); continue; }
            sb.Append(ch);
        }
        res.Add(sb.ToString());
        return res;
    }

    [GeneratedRegex(@"^[A-Z]{2}[A-Z0-9]{9}\d$")] private static partial Regex IsinRx();
    [GeneratedRegex(@"^[A-Z]{4}\d{1,2}$")] private static partial Regex TickerRx();
}
