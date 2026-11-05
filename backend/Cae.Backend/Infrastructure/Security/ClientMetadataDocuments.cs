using System.Net;
using System.Net.Sockets;
using System.Text.Json;
using Microsoft.Extensions.Options;
using OpenIddict.Abstractions;

namespace Cae.Backend.Infrastructure.Security;

/// <summary>
/// Client ID Metadata Documents (planning/12 §4.4, draft-ietf-oauth-client-id-metadata-document): an MCP client whose
/// client_id is an https URL is registered from the JSON document at that URL the first time it shows up (and again a
/// day later), as a public client limited to the redirect URIs the document lists. No Dynamic Client Registration.
/// The fetch is the server reaching a URL chosen by the caller, so it is guarded: https only, public IP addresses only
/// (checked on the connected socket, so DNS rebinding can't point it inside), no redirects, 5 seconds, 64 KB.
/// </summary>
public sealed class ClientMetadataDocuments(IHttpClientFactory http, IOpenIddictApplicationManager apps, IOptions<CaeOptions> options,
    ILogger<ClientMetadataDocuments> log)
{
    public const string HttpClientName = "client-metadata";
    public const int MaxBytes = 64 * 1024;
    public static readonly TimeSpan Refresh = TimeSpan.FromDays(1);

    /// <summary>Paths where a client_id may first appear.</summary>
    public static readonly string[] Paths = ["/" + MantisOAuth.AuthorizePath, "/" + MantisOAuth.AuthorizeApiPath, "/oauth/token", "/oauth/revoke"];

    public static bool IsDocumentUrl(string? clientId) =>
        Uri.TryCreate(clientId, UriKind.Absolute, out var u) && u.Scheme == Uri.UriSchemeHttps && u.AbsolutePath.Length > 1
        && string.IsNullOrEmpty(u.Fragment) && string.IsNullOrEmpty(u.UserInfo);

    /// <summary>Registers or refreshes the client; leaves it unknown (OpenIddict answers invalid_client) when the document is unusable.</summary>
    public async Task EnsureRegisteredAsync(string clientId, CancellationToken ct)
    {
        if (!options.Value.Mcp.AllowClientMetadataDocuments || !IsDocumentUrl(clientId)) return;
        var existing = await apps.FindByClientIdAsync(clientId, ct);
        if (existing is not null)
        {
            var props = await apps.GetPropertiesAsync(existing, ct);
            if (props.TryGetValue(MantisOAuth.SourceProperty, out var src) && src.GetString() == "seeded") return;
            if (props.TryGetValue(MantisOAuth.RegisteredAtProperty, out var at) && DateTime.TryParse(at.GetString(), null,
                    System.Globalization.DateTimeStyles.RoundtripKind, out var when) && DateTime.UtcNow - when < Refresh) return;
        }
        var doc = await FetchAsync(clientId, ct);
        if (doc is null) return;
        var descriptor = MantisOAuth.McpClientDescriptor(clientId, doc.Value.Name, doc.Value.RedirectUris, MantisOAuth.McpResource(options.Value), "client-metadata");
        if (existing is null) await apps.CreateAsync(descriptor, ct);
        else await apps.UpdateAsync(existing, descriptor, ct);
        log.LogInformation("MCP client {ClientId} ({Name}) registered from its metadata document", clientId, doc.Value.Name);
    }

    private async Task<(string Name, string[] RedirectUris)?> FetchAsync(string url, CancellationToken ct)
    {
        try
        {
            using var client = http.CreateClient(HttpClientName);
            using var req = new HttpRequestMessage(HttpMethod.Get, url);
            req.Headers.Accept.ParseAdd("application/json");
            using var res = await client.SendAsync(req, HttpCompletionOption.ResponseHeadersRead, ct);
            if (!res.IsSuccessStatusCode) { log.LogWarning("Client metadata {Url}: HTTP {Status}", url, (int)res.StatusCode); return null; }
            if (res.Content.Headers.ContentLength > MaxBytes) { log.LogWarning("Client metadata {Url}: too large", url); return null; }
            await using var stream = await res.Content.ReadAsStreamAsync(ct);
            var buffer = new MemoryStream();
            var chunk = new byte[8192];
            int n;
            while ((n = await stream.ReadAsync(chunk, ct)) > 0)
            {
                buffer.Write(chunk, 0, n);
                if (buffer.Length > MaxBytes) { log.LogWarning("Client metadata {Url}: too large", url); return null; }
            }
            return Parse(url, buffer.ToArray(), out var error) ?? Warn(url, error);
        }
        catch (Exception e) when (e is HttpRequestException or TaskCanceledException or OperationCanceledException or JsonException)
        {
            log.LogWarning("Client metadata {Url} could not be read: {Error}", url, e.Message);
            return null;
        }
    }

    private (string, string[])? Warn(string url, string? error)
    {
        log.LogWarning("Client metadata {Url} refused: {Error}", url, error);
        return null;
    }

    /// <summary>Checks the document: same client_id, a public client, the code grant, and only https or loopback redirect URIs.</summary>
    public static (string Name, string[] RedirectUris)? Parse(string url, byte[] json, out string? error)
    {
        error = null;
        using var doc = JsonDocument.Parse(json);
        var root = doc.RootElement;
        if (root.ValueKind != JsonValueKind.Object) { error = "not a JSON object"; return null; }
        string? Str(string name) => root.TryGetProperty(name, out var v) && v.ValueKind == JsonValueKind.String ? v.GetString() : null;
        if (Str("client_id") != url) { error = "client_id differs from the document URL"; return null; }
        if (Str("token_endpoint_auth_method") is { } auth && auth != "none") { error = $"token_endpoint_auth_method {auth} (only public clients)"; return null; }
        if (root.TryGetProperty("grant_types", out var grants) && grants.ValueKind == JsonValueKind.Array
            && !grants.EnumerateArray().Any(g => g.GetString() == "authorization_code")) { error = "no authorization_code grant"; return null; }
        if (!root.TryGetProperty("redirect_uris", out var uris) || uris.ValueKind != JsonValueKind.Array) { error = "no redirect_uris"; return null; }
        var redirects = new List<string>();
        foreach (var u in uris.EnumerateArray())
        {
            if (u.GetString() is not { } s || !Uri.TryCreate(s, UriKind.Absolute, out var r) || !string.IsNullOrEmpty(r.Fragment)
                || !(r.Scheme == Uri.UriSchemeHttps || (r.Scheme == Uri.UriSchemeHttp && r.IsLoopback)))
            { error = $"redirect URI {u} is not https or http loopback"; return null; }
            redirects.Add(s);
        }
        if (redirects.Count is 0 or > 10) { error = "1 to 10 redirect URIs"; return null; }
        var name = Str("client_name") is { Length: > 0 } n ? n.Trim() : new Uri(url).Host;
        if (name.Length > 80) name = name[..80];
        return (name, redirects.ToArray());
    }

    /// <summary>Addresses the fetch may connect to: public unicast only.</summary>
    public static bool IsPublic(IPAddress ip)
    {
        if (ip.IsIPv4MappedToIPv6) ip = ip.MapToIPv4();
        if (IPAddress.IsLoopback(ip) || ip.Equals(IPAddress.Any) || ip.Equals(IPAddress.IPv6Any)) return false;
        if (ip.AddressFamily == AddressFamily.InterNetworkV6)
            return !(ip.IsIPv6LinkLocal || ip.IsIPv6SiteLocal || ip.IsIPv6Multicast || ip.IsIPv6UniqueLocal);
        var b = ip.GetAddressBytes();
        return !(b[0] == 10 || b[0] == 0 || b[0] == 127 || (b[0] == 172 && b[1] >= 16 && b[1] <= 31) || (b[0] == 192 && b[1] == 168)
            || (b[0] == 169 && b[1] == 254) || (b[0] == 100 && b[1] >= 64 && b[1] <= 127) || b[0] >= 224);
    }

    /// <summary>The HTTP client of the fetch: no redirects, no proxy, and a connect step that refuses non-public addresses.</summary>
    public static void AddHttpClient(IServiceCollection services) =>
        services.AddHttpClient(HttpClientName, c => c.Timeout = TimeSpan.FromSeconds(5))
            .ConfigurePrimaryHttpMessageHandler(() => new SocketsHttpHandler
            {
                AllowAutoRedirect = false,
                UseProxy = false,
                ConnectCallback = async (ctx, ct) =>
                {
                    var addresses = await Dns.GetHostAddressesAsync(ctx.DnsEndPoint.Host, ct);
                    var target = addresses.FirstOrDefault(IsPublic)
                        ?? throw new HttpRequestException($"{ctx.DnsEndPoint.Host} does not resolve to a public address");
                    var socket = new Socket(target.AddressFamily, SocketType.Stream, ProtocolType.Tcp) { NoDelay = true };
                    try
                    {
                        await socket.ConnectAsync(new IPEndPoint(target, ctx.DnsEndPoint.Port), ct);
                        return new NetworkStream(socket, ownsSocket: true);
                    }
                    catch
                    {
                        socket.Dispose();
                        throw;
                    }
                },
            });

    /// <summary>Before OpenIddict reads the request: register the client of a client_id that is a metadata document URL.</summary>
    public static IApplicationBuilder UseClientMetadataDocuments(IApplicationBuilder app) => app.Use(async (ctx, next) =>
    {
        if (Paths.Any(p => ctx.Request.Path.Equals(p, StringComparison.OrdinalIgnoreCase)))
        {
            string? clientId = ctx.Request.Query["client_id"];
            if (clientId is null && ctx.Request.HasFormContentType)
                clientId = (await ctx.Request.ReadFormAsync(ctx.RequestAborted))["client_id"];
            if (IsDocumentUrl(clientId))
                await ctx.RequestServices.GetRequiredService<ClientMetadataDocuments>().EnsureRegisteredAsync(clientId!, ctx.RequestAborted);
        }
        await next();
    });
}
