using System;
using System.ComponentModel;
using System.Diagnostics;
using System.IO;
using System.IO.Pipes;
using System.Net;
using System.Net.Http;
using System.Net.Http.Json;
using System.Text.Json;
using System.Runtime.InteropServices;
using System.Security.Cryptography;
using System.Text;
using System.Threading;
using System.Text.RegularExpressions;
using System.Threading.Tasks;
using Microsoft.Win32.SafeHandles;

namespace HH.Desktop.Windows;

internal sealed partial class InstalledRuntime : IDisposable
{
    internal static readonly Uri Origin = new("https://hh-desktop.invalid/");
    internal static readonly Uri Backend = new("http://hh-desktop.invalid/");
    internal readonly string Resources = Path.Combine(AppContext.BaseDirectory, "Resources");
    internal readonly string Data;
    internal RuntimeLog Log { get; }
    internal readonly string Key = Convert.ToHexStringLower(RandomNumberGenerator.GetBytes(32));
    internal readonly CookieContainer Cookies = new();
    private readonly string pipe = "hh-" + Guid.NewGuid().ToString("N");
    private readonly SafeFileHandle job = RuntimeWorker.CreateJob();
    private Process? service;
    private readonly object inputLock = new();
    private Task pendingInput = Task.CompletedTask;
    private bool stopping;
    private string sessionFile = null!;
    internal string Language { get; private set; }
    internal HttpClient Http { get; }
    internal Task Exit => service!.WaitForExitAsync();
    internal sealed record StorageMigrationProgress(string Phase, int? Completed, int? Total, int ElapsedSeconds);

    internal sealed class StorageBridgeException(string code) : Exception(code)
    {
        internal string Code { get; } = code;
    }

    internal event Action? CodexReady;
    internal event Action? EmbeddingReady;
    internal event Action? StorageReady;
    internal event Action? StorageRecovered;
    internal event Action? StorageDesktopRestart;
    internal event Action<StorageMigrationProgress?>? StorageStartupProgress;

    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern bool GetNamedPipeServerProcessId(SafePipeHandle pipe, out uint processId);

    private readonly string? descriptor;
    private readonly string? descriptorHash;
    internal bool OwnsLocalRuntime => descriptor == null;
    internal string? PairedDevice { get; private set; }
    internal string? PairedConnection { get; private set; }
    internal InstalledRuntime(string data, RuntimeLog log, string? descriptor, string? descriptorHash, JsonElement? connection)
    {
        this.descriptor = descriptor;
        this.descriptorHash = descriptorHash;
        if (connection is JsonElement selected) {
            if (selected.TryGetProperty("deviceId", out var device)) PairedDevice = device.GetString();
            if (selected.TryGetProperty("connectionId", out var binding)) PairedConnection = binding.GetString();
        }
        Data = data;
        Log = log;
        var preference = Path.Combine(Data, "desktop-language");
        var savedLanguage = File.Exists(preference) ? File.ReadAllText(preference) : null;
        Language = savedLanguage is "zh-CN" or "en" ? savedLanguage :
            System.Globalization.CultureInfo.CurrentUICulture.TwoLetterISOLanguageName == "zh" ? "zh-CN" : "en";
        Http = CreateHttpClient(TimeSpan.FromMinutes(10));
    }

    internal HttpClient CreateHttpClient(TimeSpan timeout)
    {
        var client = new HttpClient(new SocketsHttpHandler {
            ConnectCallback = Connect, UseProxy = false, AllowAutoRedirect = false, UseCookies = false
        }) { BaseAddress = Backend, Timeout = timeout };
        client.DefaultRequestHeaders.Add("X-HH-Host", Key);
        return client;
    }

    internal string Text(string key) => Text(key, Language);

    internal static string Text(string key, string language)
    {
        var english = language == "en";
        return key switch {
            "notifications.sources" => english ? "Choose notification apps" : "选择通知应用",
            "notifications.chooseSources" => english
                ? "Share new notifications with your assistant. You can choose apps before their first notification."
                : "助手将收到所选应用的新通知。还没发过通知的应用也可以选。",
            "notifications.search" => english ? "Search apps" : "搜索应用",
            "notifications.clear" => english ? "Clear search" : "清空搜索",
            "notifications.close" => english ? "Close" : "关闭",
            "notifications.count" => english ? "{0} selected" : "已选 {0} 个应用",
            "notifications.all" => english ? "All apps" : "全部应用",
            "notifications.selected" => english ? "Selected" : "已选",
            "notifications.noneSelected" => english ? "No apps selected yet." : "还没有选择应用。",
            "notifications.noMatches" => english ? "No matching apps." : "没有匹配的应用。",
            "notifications.noApps" => english ? "No apps found. Reopen this list after installing an app." : "未找到应用。安装应用后，请重新打开列表。",
            "notifications.unavailable" => english ? "Some apps could not be listed. Reopen to try again." : "部分应用加载失败，请重新打开列表重试。",
            "notifications.cancel" => english ? "Cancel" : "取消",
            "notifications.allow" => english ? "Save and request access" : "保存并申请权限",
            "notifications.saveSources" => english ? "Save" : "保存",
            "tray.outputNotifications" => english ? "Notify when pet is hidden" : "隐藏桌宠时发送系统提醒",
            "pet.title" => english ? "Desktop pet" : "桌宠",
            "startup.loading" => english ? "Starting…" : "启动中…",
            "startup.storageSchema" => english ? "Upgrading storage schema…" : "正在升级存储结构…",
            "startup.storageCopy" => english ? "Copying storage…" : "正在复制存储…",
            "startup.storageCheck" => english ? "Checking storage…" : "正在检查存储…",
            "startup.storageVerify" => english ? "Verifying storage data…" : "正在核对存储数据…",
            "startup.seconds" => english ? "{0}s" : "{0} 秒",
            "diagnostics.export" => english ? "Export diagnostics" : "导出问题记录",
            "pet.panelSettings" => english ? "Pet settings" : "伙伴设置",
            "pet.usage" => english ? "Subscription remaining" : "订阅剩余额度",
            "pet.usageLoading" => english ? "Checking limits…" : "正在查询额度…",
            "pet.noQuota" => english ? "Unavailable" : "暂不可用",
            "pet.allRuntimes" => english ? "All runtimes" : "全部运行时",
            "pet.usageUpdated" => english ? "Updated {0}" : "更新于 {0}",
            "pet.usageLeft" => english ? "{0:0}% left" : "剩余 {0:0}%",
            "pet.closePanel" => english ? "Close panel" : "收起面板",
            "pet.empty" => english ? "No updates right now" : "暂时没有新动态",
            "pet.unavailable" => english ? "Updates unavailable" : "暂时无法获取动态",
            "pet.work" => english ? "Working" : "正在处理",
            "pet.queued" => english ? "Queued" : "排队中",
            "pet.action" => english ? "Needs attention" : "待处理",
            "pet.review" => english ? "Review request" : "查看请求",
            "pet.approve" => english ? "Approve once" : "确认一次",
            "pet.approving" => english ? "Approving…" : "确认中…",
            "pet.submitted" => english ? "Submitted" : "已提交",
            "pet.unconfirmed" => english ? "Could not verify approval. Review the request." : "未能确认结果，请查看请求。",
            "pet.result" => english ? "Updates" : "新消息",
            "pet.compose" => english ? "Write a message" : "写消息",
            "pet.more" => english ? "More actions" : "更多操作",
            "pet.viewMessages" => english ? "View messages" : "查看消息",
            "pet.open" => english ? "Open Main Chat" : "打开主聊",
            "pet.openMainConversation" => english ? "Open Main Chat" : "打开主会话",
            "pet.openMainTitle" => english ? "Main Chat" : "主聊",
            "pet.chatWith" => english ? "Chat with {0}" : "和 {0} 聊聊",
            "pet.send" => english ? "Send to Main Chat" : "发送到主聊",
            "pet.sendNotSent" => english ? "Couldn’t open Main Chat. Try again." : "未能连接主聊，请重试。",
            "pet.sendRejected" => english ? "Message rejected. Check content or permissions." : "消息被拒绝，请检查内容或权限。",
            "pet.sendUnconfirmed" => english ? "Send unconfirmed. Check Main Chat." : "未确认是否已发送，请到主聊核对。",
            "pet.previewReplies" => english ? "Show previews in pet bubbles" : "桌宠气泡显示消息预览",
            "pet.hidePreviews" => english ? "Hide previews in pet bubbles" : "桌宠气泡隐藏消息预览",
            "pet.newReply" => english ? "New reply" : "收到了新回复",
            "pet.newMessages" => english ? "{0} new messages" : "有 {0} 条新消息",
            "pet.openConversation" => english ? "Open conversation" : "打开会话查看详情",
            "pet.closeBubble" => english ? "Dismiss pet reminder" : "收起桌宠提醒",
            "pet.mute" => english ? "Mute for one hour" : "安静一小时",
            "pet.resume" => english ? "Resume notifications" : "恢复提醒",
            "pet.manage" => english ? "Manage pets…" : "管理宠物…",
            "pet.preferenceSaveFailed" => english ? "Could not save the pet preference." : "无法保存桌宠偏好。",
            "tray.hidePet" => english ? "Hide desktop pet" : "隐藏桌宠",
            "tray.showPet" => english ? "Show desktop pet" : "显示桌宠",
            _ => throw new ArgumentOutOfRangeException(nameof(key))
        };
    }

    internal string FormatStorageProgress(StorageMigrationProgress progress)
    {
        var label = progress.Phase switch {
            "schema" => Text("startup.storageSchema"),
            "copy" => Text("startup.storageCopy"),
            "check" => Text("startup.storageCheck"),
            "verify" => Text("startup.storageVerify"),
            _ => Text("startup.loading")
        };
        if (progress.Completed is int completed && progress.Total is int total && total > 0)
            return $"{label} {Math.Min(completed, total)}/{total}";
        var count = progress.Completed is int done ? $" {done}" : "";
        var time = string.Format(System.Globalization.CultureInfo.InvariantCulture, Text("startup.seconds"), Math.Max(0, progress.ElapsedSeconds));
        return $"{label}{count} · {time}";
    }

    private static bool TryParseStorageProgress(string line, out StorageMigrationProgress? progress)
    {
        progress = null;
        const string prefix = "storage-progress ";
        if (!line.StartsWith(prefix, StringComparison.Ordinal)) return false;
        var payload = line[prefix.Length..];
        if (payload == "null") return true;
        try
        {
            using var doc = JsonDocument.Parse(payload);
            var root = doc.RootElement;
            if (root.ValueKind != JsonValueKind.Object) return false;
            if (!root.TryGetProperty("phase", out var phaseProp) || phaseProp.ValueKind != JsonValueKind.String)
                return false;
            var phase = phaseProp.GetString();
            if (phase is not ("schema" or "copy" or "check" or "verify")) return false;
            int? completed = root.TryGetProperty("completed", out var compProp) &&
                compProp.ValueKind == JsonValueKind.Number && compProp.TryGetInt32(out var c) ? c : null;
            int? total = root.TryGetProperty("total", out var totalProp) &&
                totalProp.ValueKind == JsonValueKind.Number && totalProp.TryGetInt32(out var t) ? t : null;
            int elapsed = root.TryGetProperty("elapsed", out var elapsedProp) &&
                elapsedProp.ValueKind == JsonValueKind.Number && elapsedProp.TryGetInt32(out var e) ? e : 0;
            progress = new StorageMigrationProgress(phase, completed, total, elapsed);
            return true;
        }
        catch (JsonException) { return false; }
    }

    internal static (string Title, string? Summary) AttentionCopy(JsonElement item, string language)
    {
        var title = item.GetProperty("title").GetString()!;
        var summary = item.GetProperty("summary").GetString();
        if (!item.TryGetProperty("presentation", out var copy) || copy.ValueKind != JsonValueKind.Object ||
            !copy.TryGetProperty("variant", out var variant)) return (title, summary);
        return (language == "en", variant.GetString()) switch {
            (true, "approval") => ("Approval required", "Review the request and decide whether to approve it."),
            (true, "failed") => ("Run failed", "Open the conversation for details."),
            (true, "reply") => ("Reply ready", summary),
            (true, "result") => ("Result ready", summary),
            (true, "goal-update") => ("Goal updated", summary),
            (true, "message") => ("New message", summary),
            (false, "approval") => ("需要你确认", "查看审批请求，然后决定是否允许。"),
            (false, "failed") => ("这次处理没有完成", "打开会话查看失败原因。"),
            (false, "reply") => ("回复已准备好", summary),
            (false, "result") => ("结果已准备好", summary),
            (false, "goal-update") => ("目标有新进展", summary),
            (false, "message") => ("有新消息", summary),
            _ => (title, summary)
        };
    }

    internal void SaveLanguage(string language)
    {
        var preference = Path.Combine(Data, "desktop-language");
        File.WriteAllText(preference + ".tmp", language);
        File.Move(preference + ".tmp", preference, true);
        Language = language;
    }

    internal async ValueTask<Stream> Connect(SocketsHttpConnectionContext _, CancellationToken token)
    {
        var client = new NamedPipeClientStream(".", pipe, PipeDirection.InOut, PipeOptions.Asynchronous,
            System.Security.Principal.TokenImpersonationLevel.Identification);
        try
        {
            await client.ConnectAsync(5000, token).ConfigureAwait(false);
            if (!GetNamedPipeServerProcessId(client.SafePipeHandle, out var pid) ||
                service == null || service.HasExited || pid != service.Id)
                throw new IOException("unexpected_pipe_owner");
            return client;
        }
        catch { client.Dispose(); throw; }
    }

    public async Task Start()
    {
        Log.Event("runtime.starting");
        var start = new ProcessStartInfo(Path.Combine(Resources, "bin", "node.exe")) {
            UseShellExecute = false, CreateNoWindow = true, RedirectStandardInput = true,
            RedirectStandardOutput = true, RedirectStandardError = true, WorkingDirectory = Data,
            StandardErrorEncoding = Encoding.UTF8
        };
        start.Environment.Remove("NODE_OPTIONS");
        start.Environment.Remove("NODE_PATH");
        PrivateStorage.ApplySystemTempEnvironment(start);
        start.Environment["PATH"] = Path.Combine(Resources, "bin") + Path.PathSeparator + Environment.GetEnvironmentVariable("PATH");
        start.Environment["HH_WINDOWS_SECRET_HELPER"] = Environment.ProcessPath;
        start.Environment["HH_WINDOWS_PIPE_KEY"] = Key;
        start.ArgumentList.Add("--import");
        start.ArgumentList.Add(new Uri(Path.Combine(Resources, "worker-gate.mjs")).AbsoluteUri);
        var entryArgs = descriptor == null
            ? new[] { Path.Combine(Resources, "installed-entry.mjs"), Data, Resources, pipe, WindowsEdition.Workspace }
            : new[] { Path.Combine(Resources, "client-entry.mjs"), Data, pipe, descriptor, descriptorHash! };
        foreach (var arg in entryArgs)
            start.ArgumentList.Add(arg);
        service = Process.Start(start) ?? throw new IOException("runtime_start_failed");
        service.ErrorDataReceived += (_, entry) => { if (entry.Data != null) Log.Write(entry.Data); };
        service.BeginErrorReadLine();
        if (!RuntimeWorker.AssignProcessToJobObject(job, service.SafeHandle))
            throw new Win32Exception(Marshal.GetLastWin32Error());
        await service.StandardInput.BaseStream.WriteAsync(new byte[] { 1 });
        await service.StandardInput.BaseStream.FlushAsync();
        Log.Event("runtime.waiting_for_ready");
        var startedAt = DateTime.UtcNow;
        var extended = false;
        string? ready = null;
        try
        {
            while (true)
            {
                var timeout = TimeSpan.FromSeconds(extended ? 620 : 110);
                var remaining = startedAt + timeout - DateTime.UtcNow;
                if (remaining <= TimeSpan.Zero)
                    throw new TimeoutException("runtime_ready_timeout");
                var line = await service.StandardOutput.ReadLineAsync().WaitAsync(remaining);
                if (line == null) break;
                if (TryParseStorageProgress(line, out var progress))
                {
                    if (progress != null) extended = true;
                    StorageStartupProgress?.Invoke(progress);
                    continue;
                }
                ready = line;
                break;
            }
        }
        finally
        {
            if (extended) StorageStartupProgress?.Invoke(null);
        }
        if (ready == null || !Regex.IsMatch(ready, @"\Aready [a-f0-9]{64}\z"))
        {
            Log.Event("runtime.invalid_ready_response");
            throw new IOException("runtime_not_ready");
        }
        if (OwnsLocalRuntime) {
            using var config = JsonDocument.Parse(File.ReadAllBytes(Path.Combine(Data, "ingestion.json")));
            var windows = config.RootElement.GetProperty("windows");
            PairedDevice = windows.GetProperty("deviceId").GetString();
            PairedConnection = windows.TryGetProperty("connectionId", out var id) ? id.GetString() : "windows-local";
        }
        Log.Event("runtime.ready");
        if (descriptor != null) {
            var preferences = PrivateStorage.PrepareWorkspace("desktop-connections", installed: true);
            File.WriteAllText(Path.Combine(preferences, "last-connection"), descriptor);
        }
        sessionFile = Path.Combine(Data, "account-" + ready[6..] + ".dpapi");
        if (File.Exists(sessionFile))
        {
            var saved = ProtectedData.Unprotect(File.ReadAllBytes(sessionFile), null, DataProtectionScope.CurrentUser);
            Cookies.SetCookies(Backend, Encoding.UTF8.GetString(saved));
        }
        _ = ObserveCodexRestarts(ready[6..]);
    }

    internal Task ApplyCodex() => SendWorkerCommand("{\"kind\":\"apply_codex_account\"}");
    internal Task ApplyEmbedding() => !OwnsLocalRuntime ? Task.FromException(new InvalidOperationException("unavailable")) : SendWorkerCommand("{\"kind\":\"apply_embedding_settings\"}");
    private Task SendWorkerCommand(string command)
    {
        lock (inputLock) {
            if (stopping) throw new InvalidOperationException("runtime_stopping");
            var writer = service!.StandardInput;
            return pendingInput = pendingInput.ContinueWith(_ => {
                writer.WriteLine(command);
                writer.Flush();
            }, TaskScheduler.Default);
        }
    }

    private async Task ObserveCodexRestarts(string serviceId)
    {
        try
        {
            while (await service!.StandardOutput.ReadLineAsync() is { } line)
            {
                if (TryParseStorageProgress(line, out var progress)) { StorageStartupProgress?.Invoke(progress); continue; }
                if (line == "storage-ready " + serviceId)
                {
                    Log.Event("runtime.storage_ready");
                    StorageStartupProgress?.Invoke(null);
                    StorageReady?.Invoke();
                    continue;
                }
                if (line == "storage-recovered " + serviceId)
                {
                    Log.Event("runtime.storage_recovered");
                    StorageStartupProgress?.Invoke(null);
                    StorageRecovered?.Invoke();
                    continue;
                }
                if (line == "storage-desktop-restart " + serviceId)
                {
                    Log.Event("runtime.storage_desktop_restart");
                    StorageStartupProgress?.Invoke(null);
                    EndInterval(disconnected: false);
                    StorageDesktopRestart?.Invoke();
                    continue;
                }
                if (line == "embedding-ready " + serviceId) { EmbeddingReady?.Invoke(); continue; }
                if (line != "codex-ready " + serviceId) continue;
                Log.Event("runtime.codex_ready");
                CodexReady?.Invoke();
            }
        }
        catch (Exception error) when (error is IOException or ObjectDisposedException)
        {
            Log.Event($"runtime.codex_status_stream_closed {error.GetType().Name}");
        }
    }

    internal async Task<string> StorageInstances(string identity, string commandJson, CancellationToken token)
    {
        if (!OwnsLocalRuntime) throw new StorageBridgeException("storage_not_managed");
        if (Encoding.UTF8.GetByteCount(commandJson) > 64 * 1024)
            throw new StorageBridgeException("too_large");
        var generation = Generation;
        var address = new Uri(Backend, "/windows-host/storage-instances");
        using var request = new HttpRequestMessage(HttpMethod.Post, address);
        request.Headers.TryAddWithoutValidation("Cookie", Cookies.GetCookieHeader(address));
        request.Headers.Add("x-hh-identity", identity);
        request.Content = new StringContent(commandJson, Encoding.UTF8, "application/json");
        using var timeout = CancellationTokenSource.CreateLinkedTokenSource(token);
        timeout.CancelAfter(TimeSpan.FromSeconds(65));
        try
        {
            using var response = await Http.SendAsync(request, HttpCompletionOption.ResponseHeadersRead, timeout.Token);
            if (generation != Generation) throw new StorageBridgeException("identity_changed");
            var bytes = await ReadBoundedBytesAsync(response.Content, 4 * 1024 * 1024, timeout.Token);
            if (generation != Generation) throw new StorageBridgeException("identity_changed");
            var text = Encoding.UTF8.GetString(bytes);
            if (response.StatusCode == HttpStatusCode.OK)
            {
                using var parsed = JsonDocument.Parse(text);
                if (parsed.RootElement.ValueKind != JsonValueKind.Object)
                    throw new StorageBridgeException("invalid_response");
                return text;
            }
            var errorCode = TryReadErrorCode(text);
            throw new StorageBridgeException(response.StatusCode switch {
                HttpStatusCode.BadRequest => "invalid_request",
                HttpStatusCode.Unauthorized => "identity_changed",
                HttpStatusCode.Forbidden => "forbidden",
                HttpStatusCode.NotFound => "storage_not_managed",
                HttpStatusCode.Conflict => errorCode == "identity_changed" ? "identity_changed" : "conflict",
                HttpStatusCode.RequestEntityTooLarge => "too_large",
                HttpStatusCode.BadGateway when errorCode == "invalid_response" => "invalid_response",
                _ => "runtime_unavailable"
            });
        }
        catch (StorageBridgeException) { throw; }
        catch (JsonException) { throw new StorageBridgeException("invalid_response"); }
        catch (OperationCanceledException) when (!token.IsCancellationRequested)
        {
            throw new StorageBridgeException("runtime_unavailable");
        }
        catch (Exception ex) when (ex is HttpRequestException or IOException or ObjectDisposedException or TimeoutException)
        {
            throw new StorageBridgeException("runtime_unavailable");
        }
    }

    private static async Task<byte[]> ReadBoundedBytesAsync(HttpContent content, int maxBytes, CancellationToken token)
    {
        await using var stream = await content.ReadAsStreamAsync(token);
        using var buffer = new MemoryStream();
        var chunk = new byte[8192];
        int read;
        while ((read = await stream.ReadAsync(chunk, token)) > 0)
        {
            if (buffer.Length + read > maxBytes) throw new StorageBridgeException("invalid_response");
            buffer.Write(chunk, 0, read);
        }
        return buffer.ToArray();
    }

    private static string? TryReadErrorCode(string json)
    {
        try
        {
            using var doc = JsonDocument.Parse(json);
            return doc.RootElement.ValueKind == JsonValueKind.Object &&
                doc.RootElement.TryGetProperty("error", out var field) &&
                field.ValueKind == JsonValueKind.String
                ? field.GetString() : null;
        }
        catch (JsonException) { return null; }
    }

    internal event Action<bool>? ScopeChanged;
    internal long Generation { get; private set; }
    internal void EndInterval(bool disconnected = false)
    {
        Generation++;
        ScopeChanged?.Invoke(disconnected);
    }

    internal async Task<JsonElement> Request(string path, string? revision, object? body, CancellationToken token)
    {
        var address = new Uri(Backend, path);
        using var request = new HttpRequestMessage(body == null ? HttpMethod.Get : HttpMethod.Post, address);
        request.Headers.TryAddWithoutValidation("Cookie", Cookies.GetCookieHeader(address));
        if (revision != null) request.Headers.Add("x-hh-identity", revision);
        if (body != null) request.Content = JsonContent.Create(body);
        var generation = Generation;
        using var response = await Http.SendAsync(request, token);
        if (path == "/hh-account/session" && generation == Generation && !token.IsCancellationRequested)
            AcceptCookies(response);
        response.EnsureSuccessStatusCode();
        return await response.Content.ReadFromJsonAsync<JsonElement>(token);
    }

    // The SSO proof is short-lived and stays in memory. Persist only the selected account.
    internal void AcceptCookies(HttpResponseMessage response)
    {
        if (!response.Headers.TryGetValues("Set-Cookie", out var headers)) return;
        foreach (var header in headers)
        {
            if (!header.StartsWith("hh_desktop_session=", StringComparison.Ordinal))
            {
                Cookies.SetCookies(response.RequestMessage!.RequestUri!, header);
                continue;
            }
            var parsed = new CookieContainer();
            parsed.SetCookies(Backend, header);
            var session = parsed.GetCookies(Backend)["hh_desktop_session"] ?? throw new InvalidDataException();
            var value = session.Name + "=" + session.Value + "; Path=/; HttpOnly; Expires=" + session.Expires.ToUniversalTime().ToString("R");
            var bytes = ProtectedData.Protect(Encoding.UTF8.GetBytes(value),
                null, DataProtectionScope.CurrentUser);
            File.WriteAllBytes(sessionFile + ".tmp", bytes);
            File.Move(sessionFile + ".tmp", sessionFile, true);
            Cookies.SetCookies(Backend, header);
            EndInterval();
        }
    }

    public void Dispose()
    {
        Http.Dispose();
        try
        {
            if (service != null && !service.HasExited)
            {
                lock (inputLock) {
                    stopping = true;
                    var writer = service.StandardInput;
                    _ = pendingInput.ContinueWith(_ => {
                        try { writer.Close(); }
                        catch (IOException) { Log.Event("runtime.input_closed"); }
                    }, TaskScheduler.Default);
                }
                service.WaitForExit(10_000);
            }
        }
        finally { job.Dispose(); service?.Dispose(); }
    }
}
