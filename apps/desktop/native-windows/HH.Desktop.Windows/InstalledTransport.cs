using System;
using System.IO;
using System.Linq;
using System.Reflection;
using System.Collections.Generic;
using System.Net.Http;
using System.Net.Http.Headers;
using System.Net.WebSockets;
using System.Text;
using System.Text.Json;
using System.Text.RegularExpressions;
using System.Threading;
using System.Threading.Tasks;
using Microsoft.Web.WebView2.Core;
using Microsoft.Win32;
using System.Windows.Threading;

namespace HH.Desktop.Windows;

internal sealed class InstalledTransport(InstalledRuntime runtime, CoreWebView2 core, DesktopWindow owner) : IDisposable
{
    private readonly SemaphoreSlim account = new(1);
    private readonly CancellationTokenSource lifetime = new();
    private readonly HttpMessageInvoker sockets = new(new SocketsHttpHandler {
        ConnectCallback = runtime.Connect, UseProxy = false, UseCookies = false, AllowAutoRedirect = false
    });
    private ClientWebSocket? current;
    private string? currentId;
    private static readonly string LaunchId = Guid.NewGuid().ToString();
    private static readonly string AnalyticsEndpoint = typeof(InstalledTransport).Assembly
        .GetCustomAttributes<AssemblyMetadataAttribute>()
        .SingleOrDefault(item => item.Key == "HHDesktopAnalyticsEndpoint")?.Value ?? "";
    private static readonly string AnalyticsSource = AnalyticsEndpoint.Length == 0 ? "" : " " + AnalyticsEndpoint;
    private const string ModelIconSource = WindowsEdition.ModelIconSource;

    private readonly Dictionary<string, string> assets = new(StringComparer.Ordinal);

    private static bool IsWebPreview(Uri url) =>
        url.Scheme is "https" or "http" && url.Host.Length > 0 && url.UserInfo.Length == 0 &&
        url.Authority != InstalledRuntime.Origin.Authority;

    public void Bind()
    {
        var web = Path.Combine(runtime.Resources, "web");
        foreach (var file in Directory.EnumerateFiles(web, "*", SearchOption.AllDirectories))
            assets.Add("/" + Path.GetRelativePath(web, file).Replace('\\', '/'), file);
        core.AddWebResourceRequestedFilter("*", CoreWebView2WebResourceContext.All,
            CoreWebView2WebResourceRequestSourceKinds.All);
        core.WebResourceRequested += Forward;
        core.Settings.AreDevToolsEnabled = false;
        core.FrameNavigationStarting += (_, args) => args.Cancel =
            args.Uri is not ("about:blank" or "about:srcdoc") &&
            (args.IsUserInitiated || !Uri.TryCreate(args.Uri, UriKind.Absolute, out var url) || !IsWebPreview(url));
        core.PermissionRequested += (_, args) => args.State = CoreWebView2PermissionState.Deny;
    }

    private CoreWebView2WebResourceResponse Asset(string path)
    {
        var type = Path.GetExtension(path) switch {
            ".html" when path == "/index.html" => "text/html; charset=utf-8",
            ".js" => "text/javascript", ".css" => "text/css", ".json" => "application/json",
            ".svg" => "image/svg+xml", ".png" => "image/png", ".gif" => "image/gif",
            ".webp" => "image/webp", ".woff2" => "font/woff2", _ => null
        };
        if (type == null || !assets.TryGetValue(path, out var file))
            return core.Environment.CreateWebResourceResponse(null, 404, "Not Found", "");
        var headers = "Content-Type: " + type + "\r\nX-Content-Type-Options: nosniff";
        if (path == "/index.html")
        {
            headers += $"\r\nContent-Security-Policy: default-src 'none'; media-src data:; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob: {ModelIconSource}; font-src 'self' data:; connect-src 'self'{AnalyticsSource}; frame-src 'self' blob: https: http:; object-src 'none'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'";
            // Set the saved host language before ES modules initialize renderer strings.
            var html = File.ReadAllText(file).Replace("<html lang=\"zh-CN\">", "<html lang=\"" + runtime.Language + "\">", StringComparison.Ordinal);
            html = html.Replace("<head>", $"<head><meta name=\"hh-launch-id\" content=\"{LaunchId}\">", StringComparison.Ordinal);
            return core.Environment.CreateWebResourceResponse(new MemoryStream(Encoding.UTF8.GetBytes(html)), 200, "OK", headers);
        }
        return core.Environment.CreateWebResourceResponse(File.OpenRead(file), 200, "OK", headers);
    }

    private async void Forward(object? sender, CoreWebView2WebResourceRequestedEventArgs e)
    {
        if (!Uri.TryCreate(e.Request.Uri, UriKind.Absolute, out var url)) return;
        var env = core.Environment;
        if (url.Scheme is "data" or "about" or "blob") return;
        if (AnalyticsSource.Length > 0 && e.Request.Method == "POST" &&
            e.ResourceContext == CoreWebView2WebResourceContext.XmlHttpRequest &&
            e.RequestedSourceKind == CoreWebView2WebResourceRequestSourceKinds.Document &&
            DesktopActions.IsApplicationPage(core.Source, InstalledRuntime.Origin) &&
            url.Scheme == "https" && url.UserInfo.Length == 0 && url.IsDefaultPort &&
            url.GetLeftPart(UriPartial.Path) == AnalyticsEndpoint)
            return;
        if (e.ResourceContext == CoreWebView2WebResourceContext.Image && e.Request.Method == "GET" &&
            e.RequestedSourceKind == CoreWebView2WebResourceRequestSourceKinds.Document &&
            DesktopActions.IsApplicationPage(core.Source, InstalledRuntime.Origin) &&
            ModelIconSource.Length > 0 && e.Request.Uri.StartsWith(ModelIconSource, StringComparison.Ordinal) &&
            Regex.IsMatch(e.Request.Uri[ModelIconSource.Length..], @"\A[a-zA-Z0-9_-]+\z"))
            return;
        // Web previews never use the authenticated application transport.
        if (e.Request.Method == "GET" && IsWebPreview(url) &&
            e.RequestedSourceKind == CoreWebView2WebResourceRequestSourceKinds.Document &&
            e.ResourceContext is (CoreWebView2WebResourceContext.Document or
                CoreWebView2WebResourceContext.Stylesheet or CoreWebView2WebResourceContext.Image) &&
            DesktopActions.IsApplicationPage(core.Source, InstalledRuntime.Origin))
            return;
        bool own = url.Scheme == "https" && url.UserInfo.Length == 0 && url.Authority == InstalledRuntime.Origin.Authority;
        string path = url.AbsolutePath;
        if (own && !path.StartsWith("/hh-account/") && !path.StartsWith("/hh-api/") &&
            !path.StartsWith("/hh-plugins/") && !path.StartsWith("/hh-pets/") && !path.StartsWith("/hh-theme-archive/") && !path.StartsWith("/hh-pet-archive/") && !path.StartsWith("/hh-attachments/"))
        {
            e.Response = e.Request.Method == "GET" ? Asset(path) : env.CreateWebResourceResponse(null, 405, "Method Not Allowed", "");
            return;
        }
        if (!own || !DesktopActions.IsApplicationPage(core.Source, InstalledRuntime.Origin) ||
            e.Request.Method is not ("GET" or "POST") ||
            e.RequestedSourceKind != CoreWebView2WebResourceRequestSourceKinds.Document ||
            e.ResourceContext == CoreWebView2WebResourceContext.Document ||
            (e.Request.Headers.Contains("Origin") && e.Request.Headers.GetHeader("Origin") != InstalledRuntime.Origin.GetLeftPart(UriPartial.Authority)))
        {
            e.Response = env.CreateWebResourceResponse(null, 403, "Forbidden", "");
            return;
        }
        using var deferral = e.GetDeferral();
        var isAccount = path.StartsWith("/hh-account/");
        bool held = false;
        try
        {
            if (path == "/hh-pet-archive/link" && url.Query.Length == 0 && e.Request.Method == "POST")
            {
                var identity = e.Request.Headers.Contains("x-hh-identity") ?
                    e.Request.Headers.GetHeader("x-hh-identity") : null;
                var token = lifetime.Token;
                await runtime.RequireIdentity(identity, token);
                var directory = owner.TakeLocalPetPath();
                if (directory == null)
                {
                    e.Response = env.CreateWebResourceResponse(null, 204, "No Content", "");
                    return;
                }
                await Dispatcher.Yield(DispatcherPriority.Background);
                var picker = new OpenFolderDialog { InitialDirectory = directory,
                    Title = runtime.Language == "en" ? "Choose a local pet folder" : "选择本地宠物目录" };
                if (picker.ShowDialog(owner) != true)
                {
                    e.Response = env.CreateWebResourceResponse(null, 204, "No Content", "");
                    return;
                }
                await runtime.RequireIdentity(identity, token);
                var archive = await Task.Run(() => LocalPetArchive.Read(picker.FolderName, token), token);
                await runtime.RequireIdentity(identity, token);
                e.Response = env.CreateWebResourceResponse(new MemoryStream(archive), 200, "OK",
                    "Content-Type: application/zip\r\nCache-Control: no-store\r\nX-Content-Type-Options: nosniff");
                return;
            }
            if (isAccount) { await account.WaitAsync(lifetime.Token); held = true; }
            var target = new Uri(InstalledRuntime.Backend, url.PathAndQuery);
            if (target.Authority != InstalledRuntime.Backend.Authority) throw new InvalidDataException();
            using var request = new HttpRequestMessage(new HttpMethod(e.Request.Method), target);
            request.Headers.TryAddWithoutValidation("Cookie", runtime.Cookies.GetCookieHeader(target));
            if (e.Request.Headers.Contains("x-hh-identity"))
                request.Headers.Add("x-hh-identity", e.Request.Headers.GetHeader("x-hh-identity"));
            if (e.Request.Method == "POST")
            {
                var zip = path is "/hh-pet-archive/inspect" or "/hh-pet-archive/import" or "/hh-theme-archive/import" or "/hh-theme-archive/preferences";
                var attachment = path == "/hh-attachments/import";
                var type = attachment ? "application/octet-stream" : zip ? "application/zip" : "application/json";
                if (!string.Equals(e.Request.Headers.GetHeader("Content-Type").Split(';')[0],
                    type, StringComparison.OrdinalIgnoreCase)) throw new InvalidDataException();
                var digestHeader = path == "/hh-theme-archive/import" ? "x-hh-asset-expected-digest" : "x-hh-pet-expected-digest";
                if ((path is "/hh-pet-archive/import" or "/hh-theme-archive/import") && e.Request.Headers.Contains(digestHeader))
                    request.Headers.Add(digestHeader, e.Request.Headers.GetHeader(digestHeader));
                var input = e.Request.Content ?? (attachment ? Stream.Null : throw new InvalidDataException());
                request.Content = InstalledRequestBody.Read(input, path, zip || attachment);
                if (request.Content == null)
                {
                    e.Response = env.CreateWebResourceResponse(new MemoryStream("{\"error\":\"too_large\"}"u8.ToArray()),
                        413, "Payload Too Large", "Content-Type: application/json\r\nCache-Control: no-store");
                    return;
                }
                request.Content.Headers.ContentType = new MediaTypeHeaderValue(type);
            }
            using var installClient = request.Method == HttpMethod.Post &&
                path == "/hh-api/v1/harness-installations/dsh/install"
                ? runtime.CreateHttpClient(TimeSpan.FromMinutes(50))
                : request.Method == HttpMethod.Post && path is
                    "/hh-api/v1/harness-installations/antigravity/install" or
                    "/hh-api/v1/harness-installations/gemini/install" or
                    "/hh-api/v1/harness-installations/claude-code/install"
                    ? runtime.CreateHttpClient(TimeSpan.FromMinutes(20))
                : null;
            using var response = await (installClient ?? runtime.Http).SendAsync(request, lifetime.Token);
            if (isAccount) runtime.AcceptCookies(response);
            if (response.IsSuccessStatusCode && path is "/hh-api/v1/connections/windows-local/start" or
                "/hh-api/v1/connections/windows-local/disconnect" or "/hh-api/v1/connections/windows-local/revoke")
                owner.NotificationConnectionChanged(disconnected: !path.EndsWith("/start", StringComparison.Ordinal));
            var body = await response.Content.ReadAsByteArrayAsync(lifetime.Token);
            // Open only an authorization URL issued by the authenticated local service.
            if (response.IsSuccessStatusCode && request.Method == HttpMethod.Post &&
                Regex.IsMatch(path, @"^/hh-api/v1/connections/[a-zA-Z0-9_-]+/start$")) {
                using var reply = JsonDocument.Parse(body);
                if (reply.RootElement.TryGetProperty("flow", out var flow) &&
                    flow.TryGetProperty("hosted", out var hosted) && hosted.ValueKind == JsonValueKind.True) {
                    await runtime.RequireIdentity(request.Headers.GetValues("x-hh-identity").Single(), lifetime.Token);
                    if (!Uri.TryCreate(flow.GetProperty("authorizationUrl").GetString(), UriKind.Absolute, out var urlToOpen) ||
                        urlToOpen.Scheme != "https" || !urlToOpen.IsDefaultPort || urlToOpen.UserInfo.Length != 0)
                        throw new InvalidDataException();
                    System.Diagnostics.Process.Start(new System.Diagnostics.ProcessStartInfo(urlToOpen.AbsoluteUri) { UseShellExecute = true });
                }
            }
            var content = new MemoryStream(body);
            var typeHeader = response.Content.Headers.ContentType?.ToString() ?? "application/json";
            var headers = "Content-Type: " + typeHeader +
                "\r\nCache-Control: no-store\r\nX-Content-Type-Options: nosniff";
            if (path.StartsWith("/hh-pets/")) headers += "\r\nContent-Security-Policy: sandbox; default-src 'none'";
            e.Response = env.CreateWebResourceResponse(content, (int)response.StatusCode, response.ReasonPhrase ?? "Response", headers);
        }
        catch (Exception) when (!lifetime.IsCancellationRequested)
        {
            e.Response = env.CreateWebResourceResponse(new MemoryStream("{\"error\":\"service_unavailable\"}"u8.ToArray()),
                503, "Unavailable", "Content-Type: application/json\r\nCache-Control: no-store");
        }
        catch (Exception) when (lifetime.IsCancellationRequested) { }
        finally {
            if (held) account.Release();
        }
    }

    public async void Receive(object? sender, CoreWebView2WebMessageReceivedEventArgs args)
    {
        if (!DesktopActions.IsApplicationPage(args.Source, InstalledRuntime.Origin) ||
            !DesktopActions.IsApplicationPage(core.Source, InstalledRuntime.Origin)) return;
        string? id = null;
        try
        {
            using var document = JsonDocument.Parse(args.WebMessageAsJson);
            var root = document.RootElement;
            if (root.ValueKind != JsonValueKind.Object || !root.TryGetProperty("method", out var method) ||
                !root.TryGetProperty("id", out var key) || !Guid.TryParseExact(id = key.GetString(), "D", out _)) return;
            switch (method.GetString())
            {
                case "chatSyncOpen":
                    var identity = root.GetProperty("identity").GetString();
                    if (identity == null || !System.Text.RegularExpressions.Regex.IsMatch(identity, @"\A[a-f0-9]{64}\z"))
                        throw new InvalidDataException();
                    string? cursor = root.TryGetProperty("cursor", out var value) ? value.GetString() : null;
                    if (cursor?.Length > 200) throw new InvalidDataException();
                    Reset();
                    var ws = current = new ClientWebSocket();
                    currentId = id;
                    ws.Options.SetRequestHeader("X-HH-Host", runtime.Key);
                    ws.Options.SetRequestHeader("Origin", InstalledRuntime.Backend.GetLeftPart(UriPartial.Authority));
                    ws.Options.SetRequestHeader("Cookie", runtime.Cookies.GetCookieHeader(InstalledRuntime.Backend));
                    await ws.ConnectAsync(new Uri("ws://hh-desktop.invalid/hh-sync?identity=" + identity), sockets, lifetime.Token);
                    var frame = cursor == null ? "{\"type\":\"auth\"}" : JsonSerializer.Serialize(new { type = "auth", cursor });
                    await ws.SendAsync(Encoding.UTF8.GetBytes(frame), WebSocketMessageType.Text, true, lifetime.Token);
                    await Pump(ws, id!);
                    break;
                case "chatSyncClose" when currentId == id: Reset(); break;
                case "chatSyncPing" when currentId == id && current?.State == WebSocketState.Open:
                    await current.SendAsync("{\"type\":\"ping\"}"u8.ToArray(), WebSocketMessageType.Text, true, lifetime.Token);
                    break;
            }
        }
        catch (Exception) when (!lifetime.IsCancellationRequested && id != null)
        {
            if (currentId == id) Reset();
            Post(new { id, type = "close" });
        }
        catch (Exception) when (lifetime.IsCancellationRequested) { }
        catch (JsonException) { }
        catch (InvalidOperationException) { }
    }

    private async Task Pump(ClientWebSocket ws, string id)
    {
        var chunk = new byte[8192];
        while (current == ws)
        {
            using var buffer = new MemoryStream();
            WebSocketReceiveResult result;
            do {
                result = await ws.ReceiveAsync(new ArraySegment<byte>(chunk), lifetime.Token);
                if (result.MessageType != WebSocketMessageType.Text || buffer.Length + result.Count > 16 * 1024 * 1024)
                    throw new InvalidDataException();
                buffer.Write(chunk, 0, result.Count);
            } while (!result.EndOfMessage);
            using var frame = JsonDocument.Parse(buffer.ToArray());
            if (current == ws) Post(new { id, type = "message", @event = frame.RootElement });
        }
    }

    private void Post(object value)
    {
        if (DesktopActions.IsApplicationPage(core.Source, InstalledRuntime.Origin))
            core.PostWebMessageAsJson(JsonSerializer.Serialize(new { sync = value }));
    }
    public void Reset() { currentId = null; current?.Dispose(); current = null; }
    public void Dispose() { lifetime.Cancel(); Reset(); sockets.Dispose(); }
}
