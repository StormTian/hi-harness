using System;
using System.ComponentModel;
using System.Diagnostics;
using System.IO;
using System.Linq;
using System.Net;
using System.Net.Http;
using System.Text;
using System.Text.Json;
using System.Threading.Tasks;
using System.Windows;
using Microsoft.Web.WebView2.Core;
using Microsoft.Win32;

namespace HH.Desktop.Windows;

internal sealed class DesktopActions(DesktopWindow owner, Uri entry, InstalledRuntime? runtime, WindowsNotifications? notifications)
{
    private long documentGeneration;
    private bool choosing;
    private readonly WindowsUpdate updates = new();
    private readonly WindowsEgoLite? egoLite = runtime == null ? null : new WindowsEgoLite(runtime.Data);
    private readonly WindowsStorage? storage = runtime == null ? null : new WindowsStorage(runtime.Data);
    private (Guid Id, string Identity, WindowsStorage.Archive[] Archives)? storagePreview;
    private bool storageBusy;

    private async Task<string> Storage(string action, string value, Func<bool> current)
    {
        if (storageBusy) throw new InvalidOperationException("conflict");
        storageBusy = true;
        try
        {
            using var input = JsonDocument.Parse(value);
            var identity = ReadString(input.RootElement, "identity");
            await CheckIdentity(identity, current);
            if (action == "storageSpace")
            {
                storagePreview = null;
                var snapshot = await Task.Run(storage!.Scan);
                await CheckIdentity(identity, current);
                var id = Guid.NewGuid();
                storagePreview = (id, identity!, snapshot.Archives);
                return JsonSerializer.Serialize(new { id, usage = snapshot.Usage,
                    cleanable = new { logs = snapshot.Archives.Sum(file => file.Length), packages = 0 } });
            }
            if (storagePreview is not { } preview || preview.Identity != identity ||
                ReadString(input.RootElement, "kind") != "logs" ||
                !Guid.TryParse(ReadString(input.RootElement, "id"), out var confirmed) || confirmed != preview.Id)
                throw new InvalidOperationException("conflict");
            storagePreview = null;
            return JsonSerializer.Serialize(runtime!.Log.CleanArchives(storage!, preview.Archives));
        }
        finally { storageBusy = false; }
    }

    private async Task<string> StorageInstances(string value, Func<bool> current)
    {
        using var input = JsonDocument.Parse(value);
        var root = input.RootElement;
        if (root.ValueKind != JsonValueKind.Object ||
            ReadString(root, "method") != "storageInstances" ||
            !root.TryGetProperty("command", out var command) ||
            command.ValueKind != JsonValueKind.Object)
            throw new InvalidDataException();
        var identity = ReadString(root, "identity");
        if (string.IsNullOrEmpty(identity)) throw new OperationCanceledException("identity_changed");
        var commandJson = command.GetRawText();
        if (Encoding.UTF8.GetByteCount(commandJson) > 64 * 1024)
            throw new InstalledRuntime.StorageBridgeException("too_large");
        await CheckIdentity(identity, current);
        var response = await runtime!.StorageInstances(identity, commandJson, default);
        if (!current()) throw new OperationCanceledException("identity_changed");
        return response;
    }

    private async Task CheckIdentity(string? identity, Func<bool> current)
    {
        await runtime!.RequireIdentity(identity, default);
        if (!current()) throw new OperationCanceledException();
    }

    private async Task<string> ExportDiagnostics(string value, Func<bool> current)
    {
        using var input = JsonDocument.Parse(value);
        var identity = ReadString(input.RootElement, "identity");
        var from = ReadString(input.RootElement, "from");
        var to = ReadString(input.RootElement, "to");
        if (from is not { Length: <= 40 } || to is not { Length: <= 40 }) throw new InvalidDataException();
        await CheckIdentity(identity, current);
        var archive = await runtime!.Request("/hh-api/v1/diagnostics/export", identity, new { from, to }, default);
        await CheckIdentity(identity, current);
        var filename = ReadString(archive, "filename");
        var encoded = ReadString(archive, "archiveBase64");
        if (filename == null || filename != Path.GetFileName(filename) ||
            encoded is not { Length: <= 280 * 1024 * 1024 }) throw new InvalidDataException();
        var bytes = await Task.Run(() => Convert.FromBase64String(encoded));
        if (bytes.Length > 200 * 1024 * 1024) throw new InvalidDataException();
        await CheckIdentity(identity, current);
        var save = new SaveFileDialog { FileName = filename, DefaultExt = ".zip", Filter = "ZIP (*.zip)|*.zip",
            Title = runtime.Text("diagnostics.export") };
        if (save.ShowDialog(owner) != true) return JsonSerializer.Serialize(new { cancelled = true });
        await CheckIdentity(identity, current);
        var temp = Path.Combine(Path.GetDirectoryName(save.FileName)!, Path.GetRandomFileName());
        bool created = false;
        try
        {
            await using (var file = new FileStream(temp, FileMode.CreateNew, FileAccess.Write, FileShare.None,
                64 * 1024, useAsync: true))
            {
                created = true;
                await file.WriteAsync(bytes);
            }
            await CheckIdentity(identity, current);
            File.Move(temp, save.FileName, true);
        }
        finally { if (created) File.Delete(temp); }
        return JsonSerializer.Serialize(new { cancelled = false, filename = Path.GetFileName(save.FileName),
            warnings = archive.TryGetProperty("warnings", out var warnings) ? warnings.Deserialize<string[]>() : null,
            warningCodes = archive.TryGetProperty("warningCodes", out var codes) ? codes.Deserialize<string[]>() : null });
    }

    public void OnNavigation()
    {
        documentGeneration++;
        storagePreview = null;
        if (runtime == null) owner.Codex?.Reset(false);
        notifications?.ClearContext();
        owner.ClearCompanionConversation();
    }

    public static bool IsApplicationPage(string? address, Uri entry)
    {
        return Uri.TryCreate(address, UriKind.Absolute, out var url)
            && url.Scheme == entry.Scheme && url.Authority == entry.Authority
            && url.UserInfo.Length == 0 && url.AbsolutePath is "/" or "/index.html";
    }

    public async void Receive(object? sender, CoreWebView2WebMessageReceivedEventArgs args)
    {
        if (sender is not CoreWebView2 core || !IsApplicationPage(args.Source, entry)
            || !IsApplicationPage(core.Source, entry)) return;
        var generation = documentGeneration;
        Guid id;
        string? action;
        string? value;
        try
        {
            using var json = JsonDocument.Parse(args.WebMessageAsJson);
            var root = json.RootElement;
            if (root.ValueKind != JsonValueKind.Object || !root.TryGetProperty("action", out _) ||
                !root.TryGetProperty("id", out var key) || key.ValueKind != JsonValueKind.String ||
                !Guid.TryParseExact(key.GetString(), "D", out id)) return;
            action = ReadString(root, "action");
            value = ReadString(root, "value");
        }
        catch (JsonException) { return; }

        string? result = null;
        string? error = null;
        bool Current() => generation == documentGeneration && owner.IsLoaded;
        switch (action)
        {
            case "egoLiteStatus" or "egoLiteInstall" or "egoLiteOpen" when egoLite != null:
                try {
                    var state = action switch {
                        "egoLiteInstall" => await egoLite.Install(Current),
                        "egoLiteOpen" => await egoLite.Open(Current),
                        _ => egoLite.Status()
                    };
                    result = JsonSerializer.Serialize(state);
                }
                catch (IOException ex) when (ex.Message is "ego_signature_failed" or "ego_not_installed")
                { error = ex.Message; }
                catch (Exception ex) when (ex is IOException or HttpRequestException or Win32Exception or
                    UnauthorizedAccessException or OperationCanceledException)
                {
                    runtime!.Log.Event($"desktop.ego_lite_failed {action} {ex.GetType().Name}");
                    error = "ego_install_failed";
                }
                break;
            case "closeWindow":
                DesktopWindow.RequestClose(owner);
                break;
            case "storageSpace" or "cleanStorageSpace" or "exportDiagnostics" or "openDiagnosticLogs"
                when runtime != null && value != null:
                try {
                    if (action == "openDiagnosticLogs")
                    {
                        await CheckIdentity(value, Current);
                        Process.Start(new ProcessStartInfo(runtime.Data) { UseShellExecute = true })?.Dispose();
                    }
                    else if (action == "exportDiagnostics") result = await ExportDiagnostics(value, Current);
                    else result = await Storage(action, value, Current);
                }
                catch (OperationCanceledException) { error = "identity_changed"; }
                catch (InvalidOperationException ex) when (ex.Message == "conflict") { error = "conflict"; }
                catch (HttpRequestException ex) when (ex.StatusCode == HttpStatusCode.RequestEntityTooLarge) { error = "too_large"; }
                catch (Exception ex) when (ex is IOException or UnauthorizedAccessException or HttpRequestException or
                    JsonException or FormatException or Win32Exception) { error = "diagnostic_action_failed"; }
                break;
            case "storageInstances":
                if (runtime == null || !runtime.OwnsLocalRuntime)
                {
                    error = "storage_not_managed";
                    break;
                }
                if (value == null)
                {
                    error = "invalid_request";
                    break;
                }
                try { result = await StorageInstances(value, Current); }
                catch (OperationCanceledException) { error = "identity_changed"; }
                catch (InstalledRuntime.StorageBridgeException ex) { error = ex.Code; }
                catch (Exception ex) when (ex is JsonException or InvalidDataException) { error = "invalid_request"; }
                catch (Exception ex) when (ex is IOException or HttpRequestException or TimeoutException) { error = "runtime_unavailable"; }
                break;
            case "applyEmbeddingSettings" when runtime != null && value != null:
                try {
                    await runtime.RequireIdentity(value, default);
                    if (Current()) await runtime.ApplyEmbedding();
                    else error = "identity_changed";
                } catch (Exception ex) when (ex is IOException or InvalidOperationException or OperationCanceledException or HttpRequestException) { error = "runtime_unavailable"; }
                break;
            case "windowsFile" when runtime != null && value != null:
                try { await WindowsChatFiles.Act(runtime, value, () => generation == documentGeneration && owner.IsLoaded); }
                catch (Exception ex) { Console.Error.WriteLine("windows_file: " + ex.GetType().Name); error = "file_unavailable"; }
                break;
            case "configureNotificationSources" when notifications != null && value != null:
                try
                {
                    using var input = JsonDocument.Parse(value);
                    var identity = ReadString(input.RootElement, "identity") ?? throw new InvalidDataException();
                    await notifications.Configure(owner, identity, ReadString(input.RootElement, "colorMode") == "dark");
                }
                catch (OperationCanceledException) { error = "identity_changed"; }
                catch (Exception) { error = "notification_configuration_failed"; }
                break;
            case "windowsNotificationStatus" when notifications != null:
                result = JsonSerializer.Serialize(new {state = value == notifications.Revision ? notifications.Phase : "offline",
                    count = value == notifications.Revision ? notifications.SourceCount : 0});
                break;
            case "companionContext" when value != null:
                try {
                    using var context = JsonDocument.Parse(value);
                    var payload = context.RootElement;
                    if (payload.ValueKind != JsonValueKind.Object) { error = "invalid_request"; break; }
                    if (ReadString(payload, "method") == "companionNavigationHandled") {
                        owner.AcknowledgeCompanionNavigation(ReadString(payload, "identity"), ReadString(payload, "deliveryId"));
                        break;
                    }
                    if (ReadString(payload, "method") == "companionContext"
                        && !owner.SetCompanionConversation(ReadString(payload, "identity"),
                            ReadString(payload, "conversationId"), ReadString(payload, "deliveryId"))) break;
                    notifications?.SetContext(payload);
                } catch (JsonException) { error = "invalid_request"; }
                break;
            case "petLinkReady":
                owner.OnPetPageReady();
                break;
            case "launchContentReady":
                owner.OnLaunchContentReady();
                break;
            case "openLocalPetLink" when runtime != null && value != null &&
                WindowsLink.Parse(value) is {LocalPath: not null} local:
                owner.QueueLink(local);
                break;
            case "takePetLink" when runtime != null && value != null:
                try { await runtime.RequireIdentity(value, default); result = owner.TakeLink(); }
                catch (Exception) { error = "identity_changed"; }
                break;
            case "windowsUpdateStatus" or "windowsCheckUpdates" or "windowsOpenUpdate" when runtime != null:
                try {
                    if (action == "windowsOpenUpdate") updates.Open();
                    else result = await updates.Status(runtime.Resources, action == "windowsCheckUpdates");
                } catch (Exception ex) { Console.Error.WriteLine("windows_update: " + ex.GetType().Name); error = "update_failed"; }
                break;
            case "windowsCodex" when owner.Codex is { } codex && value != null:
                try { result = await codex.Handle(value, p => {
                    if (generation == documentGeneration && owner.IsLoaded) core.PostWebMessageAsJson(JsonSerializer.Serialize(new { codexProgress = p }));
                }); }
                catch (OperationCanceledException) { error = "identity_changed"; }
                catch (InvalidOperationException ex) when (ex.Message == "conflict") { error = "conflict"; }
                catch (Exception ex) { Console.Error.WriteLine("windows_codex: " + ex.GetType().Name); error = "codex_failed"; }
                break;
            case "restoreMainDraft" when runtime != null:
                result = owner.TakeMainDraft(value);
                break;
            case "petAction" when owner.Pets != null && value != null:
                try { result = await owner.Pets.Handle(value); }
                catch (OperationCanceledException) { error = "identity_changed"; }
                catch (Exception ex) { Console.Error.WriteLine("pet_action: " + ex.GetType().Name); error = "pet_action_failed"; }
                break;
            case "petIdentity" when owner.Pets != null:
                if (runtime == null) owner.Codex?.Reset(false);
                owner.Pets.DevIdentity(value);
                owner.ClearCompanionConversationUnless(value);
                break;
            case "petVisibility":
                result = owner.PetVisible ? "true" : "false";
                break;
            case "setPetVisibility" when value is "true" or "false":
                try { owner.SetPetVisibility(value == "true"); }
                catch (System.IO.IOException) { error = "pet_visibility_failed"; }
                catch (UnauthorizedAccessException) { error = "pet_visibility_failed"; }
                break;
            case "setDesktopLanguage" when runtime != null && value is "zh-CN" or "en":
                try { runtime.SaveLanguage(value); owner.RefreshLanguage(); }
                catch (System.IO.IOException) { error = "language_save_failed"; }
                catch (UnauthorizedAccessException) { error = "language_save_failed"; }
                break;
            case "chooseProjectDirectory" when !choosing:
                choosing = true;
                try
                {
                    var picker = new OpenFolderDialog();
                    if (picker.ShowDialog(owner) == true) result = picker.FolderName;
                }
                finally { choosing = false; }
                break;
            case "openAccountAuthorization":
            case "openFeishuAuthorization":
                var login = action == "openFeishuAuthorization" ? FeishuLogin(value) : AccountLogin(value);
                if (login == null) error = "invalid_request";
                else {
                    try { Process.Start(new ProcessStartInfo(login.AbsoluteUri) { UseShellExecute = true })?.Dispose(); }
                    catch (Win32Exception) { error = "browser_unavailable"; }
                }
                break;
            default:
                error = "invalid_request";
                break;
        }
        if (generation == documentGeneration && owner.IsLoaded && IsApplicationPage(core.Source, entry))
            core.PostWebMessageAsJson(JsonSerializer.Serialize(new { id, value = result, error }));
    }

    private static string? ReadString(JsonElement obj, string name) =>
        obj.ValueKind == JsonValueKind.Object &&
        obj.TryGetProperty(name, out var field) && field.ValueKind == JsonValueKind.String
            ? field.GetString() : null;

    // 只接受发行版指定的账号授权地址。
    private static Uri? AccountLogin(string? address) =>
        Uri.TryCreate(address, UriKind.Absolute, out var url) &&
        url.Scheme == "https" && url.IsDefaultPort && url.UserInfo.Length == 0 &&
        url.Fragment.Length == 0 && WindowsEdition.IsAccountAuthorization(url) ? url : null;

    private static Uri? FeishuLogin(string? address) =>
        Uri.TryCreate(address, UriKind.Absolute, out var url) &&
        url.Scheme == "https" && url.IsDefaultPort && url.UserInfo.Length == 0 &&
        url.Fragment.Length == 0 && url.Query.Length > 1 &&
        ((url.Host == "open.feishu.cn" && url.AbsolutePath == "/page/cli") ||
         (url.Host == "accounts.feishu.cn" && url.AbsolutePath == "/oauth/v1/device/verify"))
        ? url : null;
}
