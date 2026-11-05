using Cae.Backend.Endpoints;
using Cae.Backend.Infrastructure;

namespace Cae.Backend.Mcp;

/// <summary>
/// Files an MCP client points to by path (add-documents-from-paths, upload-golden-records csv_path), read by the server
/// from its own disk (planning/11 §6.1). Only works when client and server share a disk, so it is on in Development
/// only (<see cref="LocalFilesOptions"/>). The server reads on behalf of a signed-in caller who could name any path, so:
/// absolute paths only; no network shares, device paths or alternate data streams; inside the allowed roots (the user
/// profile by default); no hidden or system folder or file on the way (.ssh, .mantis, AppData, ...); no symbolic link
/// or junction; never the Mantis data folder; supported extensions and the usual size limits.
/// </summary>
public sealed class LocalFiles(CaeOptions options, string dataDirectory)
{
    public sealed record Entry(string FullPath, string Name, long Size);

    public sealed record Problem(string Path, string Error, string Message);

    public bool Enabled => options.Mcp.LocalFiles.Enabled ?? options.Mode.Equals("Dev", StringComparison.OrdinalIgnoreCase);

    public static string DisabledMessage =>
        "This Mantis server can't read files on your computer (it runs in a container or on another machine). " +
        "Send the files with add-documents (content_base64 or text), or use the mantis command line: " +
        "mantis -r -d <files or folder> -in <run>.";

    private static readonly StringComparison PathComparison =
        OperatingSystem.IsWindows() ? StringComparison.OrdinalIgnoreCase : StringComparison.Ordinal;

    public IReadOnlyList<string> Roots
    {
        get
        {
            var roots = options.Mcp.LocalFiles.Roots is { Count: > 0 } r ? r
                : [Environment.GetFolderPath(Environment.SpecialFolder.UserProfile)];
            return roots.Where(x => !string.IsNullOrWhiteSpace(x)).Select(x => Path.TrimEndingDirectorySeparator(Path.GetFullPath(x))).ToList();
        }
    }

    /// <summary>
    /// The files behind <paramref name="paths"/> (a folder: the supported files directly inside it, not its subfolders),
    /// with the problems of the paths that can't be used. <paramref name="extensions"/> limits the accepted types.
    /// </summary>
    public (List<Entry> Files, List<Problem> Problems, List<string> Skipped) Resolve(IEnumerable<string> paths, IReadOnlySet<string>? extensions = null)
    {
        extensions ??= DocumentEndpoints.AllowedExtensions;
        var files = new List<Entry>();
        var problems = new List<Problem>();
        var skipped = new List<string>();
        foreach (var raw in paths)
        {
            var (full, error) = Check(raw);
            if (error is not null) { problems.Add(error); continue; }
            if (Directory.Exists(full))
            {
                foreach (var f in new DirectoryInfo(full!).EnumerateFiles().OrderBy(f => f.Name, StringComparer.OrdinalIgnoreCase))
                {
                    if (Hidden(f) || f.LinkTarget is not null) continue;
                    if (!extensions.Contains(f.Extension)) { skipped.Add(f.Name); continue; }
                    if (f.Length == 0) { problems.Add(new(f.FullName, "EMPTY_FILE", "Empty file")); continue; }
                    files.Add(new(f.FullName, f.Name, f.Length));
                }
                continue;
            }
            var file = new FileInfo(full!);
            if (!file.Exists) { problems.Add(new(raw, "NOT_FOUND", "No file or folder at this path (on the machine running Mantis)")); continue; }
            if (!extensions.Contains(file.Extension))
            { problems.Add(new(raw, "UNSUPPORTED_TYPE", $"Extension {(file.Extension.Length > 0 ? file.Extension : "(none)")} not supported")); continue; }
            if (file.Length == 0) { problems.Add(new(raw, "EMPTY_FILE", "Empty file")); continue; }
            files.Add(new(file.FullName, file.Name, file.Length));
        }
        var unique = files.GroupBy(f => f.FullPath, OperatingSystem.IsWindows() ? StringComparer.OrdinalIgnoreCase : StringComparer.Ordinal)
            .Select(g => g.First()).ToList();
        return (unique, problems, skipped);
    }

    /// <summary>The full path when <paramref name="raw"/> may be read, else the reason.</summary>
    public (string? Full, Problem? Error) Check(string raw)
    {
        Problem Bad(string code, string message) => new(raw, code, message);
        if (string.IsNullOrWhiteSpace(raw)) return (null, Bad("INVALID_PATH", "Empty path"));
        var path = raw.Trim().Trim('"');
        if (path == "~" || path.StartsWith("~/") || path.StartsWith("~\\"))
            path = Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.UserProfile), path.Length > 2 ? path[2..] : "");
        if (path.StartsWith(@"\\") || path.StartsWith("//"))
            return (null, Bad("PATH_NOT_ALLOWED", "Network shares and device paths are not read"));
        if (path.IndexOf('\0') >= 0 || (OperatingSystem.IsWindows() && path.IndexOf(':', 2) >= 0))
            return (null, Bad("INVALID_PATH", "Not a plain file path"));
        if (!Path.IsPathFullyQualified(path))
            return (null, Bad("INVALID_PATH", "Give an absolute path (the server does not know your current folder)"));
        string full;
        try { full = Path.TrimEndingDirectorySeparator(Path.GetFullPath(path)); }
        catch (Exception e) when (e is ArgumentException or NotSupportedException or PathTooLongException)
        { return (null, Bad("INVALID_PATH", "Not a valid path")); }

        var root = Roots.FirstOrDefault(r => full.Equals(r, PathComparison) || full.StartsWith(r + Path.DirectorySeparatorChar, PathComparison));
        if (root is null)
            return (null, Bad("PATH_NOT_ALLOWED", $"Only files inside {string.Join(" or ", Roots)} can be read"));
        var data = Path.TrimEndingDirectorySeparator(dataDirectory);
        if (full.Equals(data, PathComparison) || full.StartsWith(data + Path.DirectorySeparatorChar, PathComparison))
            return (null, Bad("PATH_NOT_ALLOWED", "Mantis's own data folder is not read"));

        // Every step below the root: no hidden or system entry, no link (a link could lead anywhere).
        var current = root;
        foreach (var segment in full[root.Length..].Split(Path.DirectorySeparatorChar, StringSplitOptions.RemoveEmptyEntries))
        {
            current = Path.Combine(current, segment);
            FileSystemInfo info = Directory.Exists(current) ? new DirectoryInfo(current) : new FileInfo(current);
            if (!info.Exists) break;
            if (Hidden(info)) return (null, Bad("PATH_NOT_ALLOWED", $"Hidden or system files and folders are not read ({segment})"));
            if (info.LinkTarget is not null) return (null, Bad("PATH_NOT_ALLOWED", $"Links are not followed ({segment})"));
        }
        return (full, null);
    }

    private static bool Hidden(FileSystemInfo info) =>
        info.Name.StartsWith('.') || (info.Attributes & (FileAttributes.Hidden | FileAttributes.System)) != 0;

    public static FileStream Open(string fullPath) =>
        new(fullPath, FileMode.Open, FileAccess.Read, FileShare.ReadWrite | FileShare.Delete, 81920, FileOptions.Asynchronous | FileOptions.SequentialScan);
}
