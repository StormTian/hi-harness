using System;
using System.ComponentModel;
using System.Drawing;
using System.IO;
using System.Linq;
using System.Net.Http;
using System.Net.Http.Json;
using System.Windows;
using System.Windows.Input;
using System.Windows.Interop;
using System.Runtime.InteropServices;
using System.Threading;
using System.Threading.Tasks;
using System.Windows.Threading;
using System.Security.Principal;
using System.Text.Json;
using System.Text.RegularExpressions;
using Microsoft.Web.WebView2.Core;
using Microsoft.Web.WebView2.Wpf;
using Forms = System.Windows.Forms;

namespace HH.Desktop.Windows;

internal static class Program
{
    [STAThread]
    private static int Main(string[] args)
    {
        if (args is [var operation, var scope] && Regex.IsMatch(scope, @"\A[0-9a-f]{64}\z"))
        {
            if (operation == "--prepare-workspace")
            {
                Console.OutputEncoding = new System.Text.UTF8Encoding(false);
                Console.WriteLine(PrivateStorage.PrepareWorkspace(scope));
                return 0;
            }
            if (operation is "--protect-secret" or "--unprotect-secret")
                return PrivateStorage.Transform(operation == "--protect-secret", scope);
        }
        if (args is ["--dev-worker", var node, var gate, var entry, var data, var resources, var nonce])
            return RuntimeWorker.Run(node, gate, entry, data, resources, nonce).GetAwaiter().GetResult();
        if (args is ["--dev-server", var profile, var petDirectory, .. var tools] && Regex.IsMatch(profile, @"\A[0-9a-f]{64}\z")
            && Path.IsPathFullyQualified(petDirectory) && (tools.Length == 0 || (tools.Length == 2 && tools.All(Path.IsPathFullyQualified))))
        {
            PrivateStorage.EnsureProcessTempEnvironment();
            return new Application().Run(new DesktopWindow(profile, devPetAssets: petDirectory, devTools: tools));
        }
        string? descriptor = null;
        string? descriptorHash = null;
        JsonElement? connection = null;
        var profileId = WindowsEdition.Workspace;
        var localHost = File.Exists(Path.Combine(AppContext.BaseDirectory, "Resources", "installed-entry.mjs"));
        if (args is ["--connection", _] || !localHost) {
            var preferences = PrivateStorage.PrepareWorkspace("desktop-connections", installed: true);
            var recent = Path.Combine(preferences, "last-connection");
            descriptor = args is ["--connection", var explicitFile] ? Path.GetFullPath(explicitFile)
                : File.Exists(recent) ? File.ReadAllText(recent) : null;
            if (descriptor == null || !File.Exists(descriptor)) {
                var picker = new Microsoft.Win32.OpenFileDialog { Filter = "Runtime connection files (*.json)|*.json" };
                if (picker.ShowDialog() != true) return 0;
                descriptor = picker.FileName;
            }
            try {
                if (new FileInfo(descriptor).Length > 65536) throw new InvalidDataException();
                var bytes = File.ReadAllBytes(descriptor);
                using var document = JsonDocument.Parse(bytes);
                connection = document.RootElement.Clone();
                descriptorHash = Convert.ToHexStringLower(System.Security.Cryptography.SHA256.HashData(bytes));
                var fields = new[] { "url", "token", "agentId", "connectionId", "deviceId" }
                    .Select(name => document.RootElement.TryGetProperty(name, out var field) ? field.GetString() : null)
                    .ToArray();
                profileId = Convert.ToHexStringLower(System.Security.Cryptography.SHA256.HashData(JsonSerializer.SerializeToUtf8Bytes(fields)));
            } catch (Exception e) when (e is IOException or JsonException or InvalidOperationException or UnauthorizedAccessException) {
                if (File.Exists(recent) && File.ReadAllText(recent) == descriptor) File.Delete(recent);
                System.Windows.MessageBox.Show("Could not read the runtime connection file. Choose a valid JSON connection file.");
                return 1;
            }
            if (args is ["--connection", _]) args = [];
        }
        string? address = args is [var uri] ? uri : null;
        if (args.Length > 1 || (address != null && WindowsLink.Parse(address) == null)) return 2;
        using var identity = WindowsIdentity.GetCurrent();
        var appIdentity = WindowsEdition.Identity + (descriptor == null ? "" : ".Client." + profileId);
        using var activation = new EventWaitHandle(false, EventResetMode.AutoReset,
            $@"Local\{appIdentity}." + identity.User!.Value, out var first);
        var pipe = appIdentity + ".Links." + identity.User.Value;
        if (!first) {
            if (address == null) activation.Set();
            else try { WindowsLink.Forward(pipe, address); } catch (Exception e) when (e is IOException or TimeoutException) { return 1; }
            return 0;
        }
        var installedData = PrivateStorage.PrepareWorkspace(profileId, installed: true);
        var log = new RuntimeLog(installedData);
        log.Event("desktop.starting");
        try { PrivateStorage.EnsureProcessTempEnvironment(); }
        catch (IOException error)
        {
            log.Event($"desktop.temp_dir_unavailable {error.Message}");
            System.Windows.MessageBox.Show(
                "The system user temporary directory (%LOCALAPPDATA%\\Temp) is unavailable or not writable. Check folder permissions and try again.",
                "hi harness",
                MessageBoxButton.OK,
                MessageBoxImage.Error);
            return 1;
        }
        try { return RunInstalled(installedData, log, address, pipe, activation, identity.User.Value, appIdentity, profileId, descriptor, descriptorHash, connection); }
        catch (Exception error)
        {
            log.Event($"desktop.host_failed {error.GetType().Name} 0x{error.HResult:X8}");
            throw;
        }
    }

    private static int RunInstalled(string data, RuntimeLog log, string? address, string pipe, EventWaitHandle activation, string userSid, string appIdentity, string profileId, string? descriptor, string? descriptorHash, JsonElement? connection)
    {
        using var installerQuit = new EventWaitHandle(false, EventResetMode.AutoReset, $@"Local\{appIdentity}.Quit." + userSid);
        using var runtime = new InstalledRuntime(data, log, descriptor, descriptorHash, connection);
        var app = new Application();
        var window = new DesktopWindow(profileId, runtime);
        using var stop = new CancellationTokenSource();
        if (address != null) window.QueueLink(WindowsLink.Parse(address)!);
        var listener = WindowsLink.Listen(pipe, link => window.Dispatcher.BeginInvoke(() => window.QueueLink(link)), stop.Token);
        var activate = ThreadPool.RegisterWaitForSingleObject(activation,
            (_, _) => window.Dispatcher.BeginInvoke(window.RestoreWindow), null, Timeout.Infinite, false);
        var quit = ThreadPool.RegisterWaitForSingleObject(installerQuit,
            (_, _) => window.Dispatcher.BeginInvoke(window.QuitForInstaller), null, Timeout.Infinite, true);
        try { return app.Run(window); }
        finally { stop.Cancel(); activate.Unregister(null); quit.Unregister(null); try { listener.GetAwaiter().GetResult(); } catch (OperationCanceledException) { } }
    }

}

internal enum PetPage { MainChat, Settings }

internal sealed class DesktopWindow : Window
{
    private bool starting = true;
    // Keep the HWND available to WebView2 while excluding the entire window from composition.
    private const int DwmwaCloak = 13;
    [DllImport("dwmapi.dll")]
    private static extern int DwmSetWindowAttribute(IntPtr window, int attribute, ref int value, int size);

    private void CloakStartupWindow(bool cloak)
    {
        int value = cloak ? 1 : 0;
        Marshal.ThrowExceptionForHR(DwmSetWindowAttribute(
            new WindowInteropHelper(this).Handle, DwmwaCloak, ref value, sizeof(int)));
    }
    private Window? startupPet;
    private DispatcherTimer? startupAnimation;
    private System.Windows.Controls.TextBlock? startupPetLabel;
    private bool storageStartupPetShown;

    private void ShowStartupPet(bool forStorageRestart = false)
    {
        var image = new System.Windows.Controls.Image { Source = Icon, Width = 164, Height = 164 };
        var content = new System.Windows.Controls.StackPanel();
        content.Children.Add(image);
        startupPetLabel = new System.Windows.Controls.TextBlock { Text = PetText("startup.loading"),
            Foreground = System.Windows.Media.Brushes.White, FontSize = 13, TextWrapping = TextWrapping.Wrap };
        content.Children.Add(new System.Windows.Controls.Border {
            Background = new System.Windows.Media.SolidColorBrush(System.Windows.Media.Color.FromArgb(210, 35, 42, 52)),
            CornerRadius = new CornerRadius(12), Padding = new Thickness(12, 4, 12, 4),
            HorizontalAlignment = HorizontalAlignment.Center,
            Child = startupPetLabel
        });
        startupPet = new Window {
            Width = 184, SizeToContent = SizeToContent.Height, WindowStyle = WindowStyle.None, ResizeMode = ResizeMode.NoResize,
            AllowsTransparency = true, Background = System.Windows.Media.Brushes.Transparent,
            ShowInTaskbar = false, ShowActivated = false, WindowStartupLocation = WindowStartupLocation.CenterScreen,
            Content = content
        };
        if (forStorageRestart && IsVisible) startupPet.Owner = this;
        try {
            var frames = StartupPetCache.Read(petData) ?? PetAppearance.Bundled(petAssets).Clip("waiting");
            image.Source = frames[0].Image;
            if (SystemParameters.ClientAreaAnimation && frames.Length >= 2) {
                var index = 0;
                startupAnimation = new DispatcherTimer { Interval = TimeSpan.FromMilliseconds(frames[0].Ms) };
                startupAnimation.Tick += (_, _) => {
                    index = (index + 1) % frames.Length;
                    image.Source = frames[index].Image;
                    startupAnimation.Interval = TimeSpan.FromMilliseconds(frames[index].Ms);
                };
            }
        } catch (Exception error) when (error is IOException or UnauthorizedAccessException or
            JsonException or NotSupportedException or FormatException) {
            image.Source = Icon;
        }
        startupPet.Show();
        startupAnimation?.Start();
    }

    private void CloseStartupPet()
    {
        startupAnimation?.Stop();
        startupAnimation = null;
        startupPet?.Close();
        startupPet = null;
        startupPetLabel = null;
        storageStartupPetShown = false;
    }

    private void UpdateStorageStartupProgress(InstalledRuntime.StorageMigrationProgress? progress)
    {
        if (closed) return;
        if (!Dispatcher.CheckAccess())
        {
            _ = Dispatcher.BeginInvoke(() => UpdateStorageStartupProgress(progress));
            return;
        }
        if (progress == null)
        {
            if (storageStartupPetShown) CloseStartupPet();
            else if (startupPetLabel != null) startupPetLabel.Text = PetText("startup.loading");
            return;
        }
        if (startupPet == null)
        {
            ShowStartupPet(forStorageRestart: true);
            storageStartupPetShown = true;
        }
        if (startupPetLabel != null && runtime != null)
            startupPetLabel.Text = runtime.FormatStorageProgress(progress);
    }
    private readonly Uri entry;
    private readonly InstalledRuntime? runtime;
    private InstalledTransport? transport;
    private WebView2? web;
    private readonly string profileFolder;
    private DesktopActions? actions;
    private WindowsNotifications? notifications;
    internal WindowsPets? Pets { get; private set; }
    private CompanionWindow? pet;
    private readonly Forms.ToolStripItem togglePet;
    private readonly DispatcherTimer releaseTimer = new() { Interval = TimeSpan.FromMinutes(5) };
    private int visibilityRevision;
    private bool ready;
    private sealed record Draft(string revision, string text);
    private Draft? hiddenDraft;

    internal string? TakeMainDraft(string? revision)
    {
        var draft = hiddenDraft;
        hiddenDraft = null;
        return draft?.revision == revision ? draft?.text : null;
    }

    private readonly Forms.NotifyIcon tray = new();
    private readonly Icon trayIcon;
    private readonly Forms.ContextMenuStrip menu = new();
    private readonly Forms.ToolStripItem open;
    private readonly Forms.ToolStripItem quit;
    private bool english;
    private bool exiting;
    private bool closed;

    private readonly string petData, petAssets;
    internal Uri PetOrigin => entry;
    internal Microsoft.Web.WebView2.Core.CoreWebView2? PetCore => web?.CoreWebView2;
    internal string PetLanguage => runtime?.Language ?? (english ? "en" : "zh-CN");
    internal string PetText(string key) => InstalledRuntime.Text(key, PetLanguage);

    internal WindowsCodex? Codex { get; }
    private readonly HttpClient? devHttp;

    internal async Task<HttpResponseMessage> SendDevRequest(HttpRequestMessage request,
        CancellationToken token)
    {
        var cookies = await web!.CoreWebView2.CookieManager.GetCookiesAsync(entry.AbsoluteUri);
        request.Headers.TryAddWithoutValidation("Cookie", string.Join("; ", cookies
            .Where(c => c.Name == "hh_desktop_session").Select(c => c.Name + "=" + c.Value)));
        return await devHttp!.SendAsync(request, HttpCompletionOption.ResponseHeadersRead, token);
    }

    private async Task RequireDevIdentity(string? identity, CancellationToken token)
    {
        using var request = new HttpRequestMessage(HttpMethod.Get, new Uri(entry, "/hh-account/session"));
        using var response = await SendDevRequest(request, token);
        response.EnsureSuccessStatusCode();
        var session = await response.Content.ReadFromJsonAsync<JsonElement>(token);
        if (identity == null || session.GetProperty("revision").GetString() != identity)
            throw new OperationCanceledException("identity_changed");
    }

    public DesktopWindow(string profile, InstalledRuntime? runtime = null, string? devPetAssets = null,
        string[]? devTools = null)
    {
        this.runtime = runtime;
        petData = runtime?.Data ?? PrivateStorage.PrepareWorkspace(profile);
        petAssets = runtime == null ? devPetAssets! : Path.Combine(runtime.Resources, "web", "hh-default-pet");
        entry = runtime == null ? new Uri("http://127.0.0.1:4318/") : InstalledRuntime.Origin;
        if (runtime?.OwnsLocalRuntime == true) {
            Codex = new WindowsCodex(runtime.Data, runtime.Resources, Path.Combine(runtime.Resources, "bin", "node.exe"),
                Path.Combine(runtime.Resources, "app", "dist", "desktop.js"), runtime.RequireIdentity, runtime.ApplyCodex);
            runtime.ScopeChanged += Codex.Reset;
            runtime.CodexReady += NotifyCodexReady;
            runtime.EmbeddingReady += NotifyEmbeddingReady;
            runtime.StorageReady += NotifyStorageReady;
            runtime.StorageRecovered += NotifyStorageRecovered;
            runtime.StorageDesktopRestart += HandleStorageDesktopRestart;
            runtime.StorageStartupProgress += UpdateStorageStartupProgress;
        } else if (runtime == null) {
            devHttp = new(new SocketsHttpHandler { UseProxy = false, UseCookies = false, AllowAutoRedirect = false });
            if (devTools is [var node, var hostEntry])
                Codex = new WindowsCodex(petData, Path.Combine(petData, "resources"), node, hostEntry, RequireDevIdentity);
        }
        profileFolder = Path.Combine(PrivateStorage.Root(runtime != null), "WebView2", profile);
        Title = "hi harness";
        ShowActivated = false;
        ShowInTaskbar = false;
        SourceInitialized += (_, _) => CloakStartupWindow(true);
        Width = 1100;
        Height = 800;
        MinWidth = 580;
        MinHeight = 540;
        releaseTimer.Tick += (_, _) => ReleaseHiddenView();
        IsVisibleChanged += (_, _) => UpdateDeadline();
        StateChanged += (_, _) => UpdateDeadline();

        open = menu.Items.Add("", null, (_, _) => RestoreWindow());
        togglePet = menu.Items.Add("", null, (_, _) => SetPetVisibility(!PetVisible));
        quit = menu.Items.Add("", null, (_, _) => Exit(0));
        SetMenuLanguage(runtime?.Language == "en");
        var appIcon = new Uri("pack://application:,,,/Assets/HH.ico");
        Icon = System.Windows.Media.Imaging.BitmapFrame.Create(appIcon);
        using (var stream = Application.GetResourceStream(appIcon).Stream)
        using (var decoded = new System.Drawing.Icon(stream, Forms.SystemInformation.SmallIconSize))
            trayIcon = (System.Drawing.Icon)decoded.Clone();
        tray.Icon = trayIcon;
        tray.Text = "hi harness";
        tray.ContextMenuStrip = menu;
        tray.DoubleClick += (_, _) => RestoreWindow();
        if (runtime != null) {
            var toast = new Forms.ToolStripMenuItem();
            menu.Items.Insert(menu.Items.IndexOf(quit), toast);
            menu.Opening += (_, _) => {
                toast.Text = runtime.Text("tray.outputNotifications");
                toast.Enabled = notifications?.Revision != null;
                toast.Checked = notifications?.ToastEnabled == true;
            };
            toast.Click += (_, _) => notifications?.SetToastEnabled(!toast.Checked);
        }
        Activated += (_, _) => {
            if (!IsMainForeground) return;
            // A system toast may be in flight even if the pet window is hidden.
            Pets?.InterruptDelivery();
            Pets?.RefreshViewedConversation();
        };
        PreviewKeyDown += CloseOnShortcut;
        Loaded += Start;
    }

    private async void Start(object sender, RoutedEventArgs e)
    {
        Loaded -= Start;
        try
        {
            ShowStartupPet();
            if (runtime == null) _ = ObserveOwner();
            else
            {
                await runtime.Start();
                if (closed) return;
                _ = ObserveInstalledRuntime();
                runtime.ScopeChanged += ClearHiddenDraft;
                if (runtime.PairedDevice != null) notifications = new WindowsNotifications(runtime, this);
            }
            Pets = new WindowsPets(runtime, this, petData, petAssets,
                notifications == null ? null : notifications.PrepareToast);
            Pets.SelectionChanged += identity => PetCore?.PostWebMessageAsJson(JsonSerializer.Serialize(new { petChanged = identity }));
            ready = true;
            InitializeWebView();
        }
        catch (Exception error) { StartupFailed(error); }
    }

    private WindowsLink? pendingLink;
    private PetPage? pendingPage;
    internal void QueueLink(WindowsLink link)
    {
        bool chat = link is { PetId: null, LocalPath: null };
        pendingLink = chat ? null : link;
        OpenPetPage(chat ? PetPage.MainChat : PetPage.Settings);
    }
    internal void OpenPetPage(PetPage page, Action? placeWindow = null)
    {
        if (page == PetPage.MainChat && Pets?.Identity is { } identity) {
            OpenPetAttention(null, identity, placeWindow);
            return;
        }
        // Invalidate the previous view before restoring the window. The
        // current account may still be loading for a cold-start app link.
        companionContext.ClearUnless(null);
        notifications?.ClearContext();
        pendingPage = page;
        DispatchPetPage();
        placeWindow?.Invoke();
        if (IsLoaded) RestoreWindow();
    }

    internal void OpenPetAttention(JsonElement? item, string identity, Action? placeWindow = null)
    {
        // A replay can outlive the snapshot that owned this JsonElement.
        var reminder = item?.Clone();
        string? Field(string name) => reminder is { } target && target.TryGetProperty(name, out var value) ? value.GetString() : null;
        // Even moving a minimized window between screens can activate it.
        companionContext.QueueNavigation(identity, deliveryId => JsonSerializer.Serialize(new { petAttention = new {
            identity, deliveryId, kind = Field("kind"), conversationId = Field("conversationId"),
            conversationPurpose = Field("conversationPurpose"), goalId = Field("goalId"),
            runId = Field("runId"), messageId = Field("messageId"), approvalId = Field("approvalId")
        } }));
        notifications?.ClearContext();
        pendingPage = null;
        // Queue the renderer's read suspension before any focus events.
        DispatchPetPage();
        placeWindow?.Invoke();
        if (IsLoaded) RestoreWindow();
    }
    internal void OnLaunchContentReady()
    {
        if (closed || !starting || web == null) return;
        starting = false;
        runtime?.Log.Event("desktop.page_ready", ready: true);
        ShowActivated = true;
        ShowInTaskbar = true;
        CloakStartupWindow(false);
        CloseStartupPet();
        RestoreWindow();
    }
    internal void OnPetPageReady()
    {
        OnLaunchContentReady();
        if (companionContext.MarkReady()) {
            if (!File.Exists(Path.Combine(petData, "pet-hidden"))) SetPetVisibility(true);
            // Recover an unconsumed link once per document, never over a newer selection.
            if (pendingLink != null && companionContext.QueuedMessage == null)
                pendingPage ??= PetPage.Settings;
        }
        ReportPetPanel();
        DispatchPetPage();
    }
    private void DispatchPetPage()
    {
        if (!companionContext.Ready || PetCore == null) return;
        // A visibility report posted before opening settings can arrive after
        // activation. Only the document returning from settings has this ID.
        if (companionContext.QueuedMessage == null && pendingPage == PetPage.Settings &&
            Pets?.Identity is { } identity)
            companionContext.QueueNavigation(identity, deliveryId =>
                JsonSerializer.Serialize(new { petOpen = true, deliveryId }), replayUntilHandled: false);
        var message = companionContext.QueuedMessage;
        if (message == null && pendingPage == null) return;
        PetCore.PostWebMessageAsJson(message ??
            (pendingPage == PetPage.MainChat ? "{\"petOpenMain\":true}" : "{\"petOpen\":true}"));
        companionContext.DidDispatch();
        pendingPage = null;
    }
    internal string? TakeLink()
    {
        if (pendingLink?.LocalPath != null) return "{\"local\":true}";
        if (pendingLink?.PetId == null) return null;
        var value = JsonSerializer.Serialize(new { petId = pendingLink.PetId, releaseId = pendingLink.ReleaseId });
        pendingLink = null;
        return value;
    }
    internal string? TakeLocalPetPath()
    {
        var path = pendingLink?.LocalPath;
        if (path != null) pendingLink = null;
        return path;
    }
    private void ClearHiddenDraft(bool disconnected)
    {
        hiddenDraft = null; pendingLink = null; pendingPage = null;
        companionContext.ClearUnless(null);
    }

    private readonly PetConversationContext companionContext = new();

    internal void ClearCompanionConversation() => companionContext.DocumentChanged();

    internal void ClearCompanionConversationUnless(string? identity) => companionContext.ClearUnless(identity);

    internal void AcknowledgeCompanionNavigation(string? identity, string? deliveryId)
    {
        if (companionContext.Ready) companionContext.Acknowledge(identity, deliveryId);
    }

    internal bool SetCompanionConversation(string? identity, string? conversation, string? deliveryId)
    {
        // The outgoing document can still post a pagehide report after
        // NavigationStarting has invalidated its delivery token.
        if (!companionContext.Ready || !companionContext.Report(identity, conversation, deliveryId)) return false;
        Pets?.RefreshViewedConversation();
        return true;
    }

    internal string? ViewedCompanionConversation => companionContext.Viewed(Pets?.Identity, IsMainForeground);

    internal bool PetVisible => pet?.IsVisible == true;
    internal void NotificationConnectionChanged(bool disconnected) => notifications?.Reset(disconnected);
    internal bool PetReading => pet?.Reading == true;
    internal bool ShowPetBubble(JsonElement item, string identity, string? preview) =>
        pet?.ShowBubble(item, identity, preview) == true;
    internal void SetPetVisibility(bool visible)
    {
        if (Pets == null || closed) return;
        var file = Path.Combine(petData, "pet-hidden");
        if (visible)
        {
            pet ??= new CompanionWindow(petData, this, Pets);
            pet.Show();
            if (Pets.Attention == null) Pets.RefreshAttention();
            File.Delete(file);
        }
        else
        {
            if (pet != null)
            {
                pet.Close();
                pet = null;
            }
            Pets.Hidden();
            File.WriteAllText(file, "");
        }
        SetMenuLanguage(english);
        web?.CoreWebView2?.PostWebMessageAsJson(JsonSerializer.Serialize(new { petVisible = visible }));
    }

    private bool Hidden => !IsVisible || WindowState == WindowState.Minimized;
    // A non-activating WPF popup can own keyboard input while both IsActive
    // and WebView2 document.hasFocus() still describe the underlying window.
    internal bool IsMainForeground => !Hidden && IsActive && pet?.PanelOpen != true;
    internal void ReportPetPanel()
    {
        if (!closed && companionContext.Ready)
            PetCore?.PostWebMessageAsJson(JsonSerializer.Serialize(new { petPanelOpen = pet?.PanelOpen == true }));
    }
    private void UpdateDeadline()
    {
        visibilityRevision++;
        releaseTimer.Stop();
        if (!closed && runtime != null && ready && web != null && Hidden) releaseTimer.Start();
        if (!closed && ready && web == null && !Hidden) InitializeWebView();
    }

    private async void ReleaseHiddenView()
    {
        var view = web;
        if (view?.CoreWebView2 == null || !Hidden) return;
        var revision = visibilityRevision;
        var generation = runtime!.Generation;
        try
        {
            var snapshot = await view.CoreWebView2.ExecuteScriptAsync("window.__hhWindowsChatDraft?.() ?? null");
            if (!closed && revision == visibilityRevision && runtime.Generation == generation && Hidden && view == web &&
                JsonSerializer.Deserialize<Draft>(snapshot) is { } draft)
            {
                hiddenDraft = draft.text.Length == 0 ? null : draft;
                releaseTimer.Stop();
                DisposeWebView();
            }
        }
        catch (InvalidOperationException) { /* The document may already be navigating or closing. */ }
        catch (System.Runtime.InteropServices.COMException) { /* Retry at the next idle deadline. */ }
    }

    private void DisposeWebView()
    {
        actions?.OnNavigation();
        actions = null;
        transport?.Dispose();
        transport = null;
        var view = web;
        web = null;
        Content = null;
        view?.Dispose();
    }

    private async void InitializeWebView()
    {
        if (!ready || closed || web != null) return;
        var view = new WebView2 { CreationProperties = new CoreWebView2CreationProperties { UserDataFolder = profileFolder } };
        web = view;
        // Leave the WebView visible inside the cloaked window so it can render before reveal.
        Content = view;
        try
        {
            await view.EnsureCoreWebView2Async();
            if (closed || web != view) return;
            var core = view.CoreWebView2;
            core.Settings.AreHostObjectsAllowed = false;
            var pageActions = actions = new DesktopActions(this, entry, runtime, notifications);
            if (runtime != null)
            {
                transport = new InstalledTransport(runtime, core, this);
                transport.Bind();
                core.WebMessageReceived += transport.Receive;
            }
            core.Settings.IsWebMessageEnabled = true;
            core.WebMessageReceived += pageActions.Receive;
            core.NavigationStarting += (_, args) =>
            {
                args.Cancel = !DesktopActions.IsApplicationPage(args.Uri, entry);
                if (args.Cancel && args.IsUserInitiated && !args.IsRedirected &&
                    DesktopActions.IsApplicationPage(core.Source, entry) &&
                    Uri.TryCreate(args.Uri, UriKind.Absolute, out var link) &&
                    link.Scheme is "http" or "https" && link.UserInfo.Length == 0)
                {
                    try { System.Diagnostics.Process.Start(new System.Diagnostics.ProcessStartInfo(link.AbsoluteUri) { UseShellExecute = true })?.Dispose(); }
                    catch (Win32Exception) { Console.Error.WriteLine("link_browser_unavailable"); }
                }
                if (!args.Cancel) { pageActions.OnNavigation(); transport?.Reset(); }
            };
            await core.AddScriptToExecuteOnDocumentCreatedAsync($$"""
                if (window === window.top && location.origin === {{JsonSerializer.Serialize(entry.GetLeftPart(UriPartial.Authority))}} &&
                    ['/', '/index.html'].includes(location.pathname))
                    {
                    Object.defineProperty(window, '__hhWindowsHost', { value: true });
                    window.addEventListener('keydown', event => {
                        if (!event.isTrusted || event.code !== 'KeyW' || !event.ctrlKey ||
                            event.altKey || event.shiftKey || event.metaKey) return;
                        event.preventDefault();
                        if (!event.repeat) window.chrome.webview.postMessage({
                            action: 'closeWindow', id: crypto.randomUUID()
                        });
                    }, true);
                    if ({{(Codex != null ? "true" : "false")}})
                        Object.defineProperty(window, '__hhWindowsCodex', { value: true });
                    if ({{(runtime != null ? "true" : "false")}}) {
                        Object.defineProperty(window, '__hhInstalledWindows', { value: true });
                        Object.defineProperty(window, '__hhWindowsNotifications', { value: {{(notifications != null ? "true" : "false")}} });
                        Object.defineProperty(window, '__hhChatPetImport', { value: true });
                        if ({{(hiddenDraft != null ? "true" : "false")}}) window.__hhHasMainDraft = true;
                    }
                    }
                """);
            if (closed || web != view) return;
            core.LaunchingExternalUriScheme += (_, args) => args.Cancel = true;
            core.NewWindowRequested += (_, args) => {
                args.Handled = true;
                if (args.IsUserInitiated && DesktopActions.IsApplicationPage(core.Source, entry) &&
                    (args.Uri == "https://lite.ego.app/" ||
                     (runtime != null && args.Uri == WindowsEdition.Gallery)))
                    try { System.Diagnostics.Process.Start(new System.Diagnostics.ProcessStartInfo(args.Uri) { UseShellExecute = true })?.Dispose(); }
                    catch (Win32Exception) { Console.Error.WriteLine("external_browser_unavailable"); }
            };
            core.DocumentTitleChanged += (_, _) =>
            {
                if (!string.IsNullOrWhiteSpace(core.DocumentTitle)) Title = core.DocumentTitle;
            };
            core.NavigationCompleted += async (_, args) =>
            {
                if (closed || web != view) return;
                if (!args.IsSuccess) {
                    if (starting && args.WebErrorStatus != CoreWebView2WebErrorStatus.OperationCanceled)
                        StartupFailed(new InvalidOperationException("desktop_navigation_failed"));
                    return;
                }
                try
                {
                    var language = await core.ExecuteScriptAsync("document.documentElement.lang");
                    if (!closed && web == view) SetMenuLanguage(language == "\"en\"");
                }
                catch (InvalidOperationException) when (closed || web != view) { }
            };
            core.Navigate(runtime == null ? entry.AbsoluteUri : new Uri(entry, "index.html").AbsoluteUri);
            tray.Visible = true;
            UpdateDeadline();
        }
        catch (Exception error)
        {
            if (!closed && web == view) StartupFailed(error);
        }
    }

    private void StartupFailed(Exception error)
    {
        if (closed) return;
        Console.Error.WriteLine($"Desktop startup failed: {error.GetType().Name}");
        runtime?.Log.Event($"desktop.startup_failed {error.GetType().Name} 0x{error.HResult:X8}");
        if (runtime != null) ShowStartupError(error is Microsoft.Web.WebView2.Core.WebView2RuntimeNotFoundException);
        Exit(1);
    }

    private async Task ObserveInstalledRuntime()
    {
        await runtime!.Exit;
        if (!closed) { runtime.Log.Event("runtime.exited_unexpectedly"); ShowStartupError(false); Exit(1); }
    }

    private async Task ObserveOwner()
    {
        // 启动器退出时收回本次窗口，即使窗口当前仅驻留托盘。
        await System.Threading.Tasks.Task.Run(() => Console.OpenStandardInput().ReadByte());
        if (!closed) Exit(0);
    }

    private void ShowStartupError(bool missingWebView)
    {
        CloseStartupPet();
        var key = missingWebView ? "startup.webviewMissing" : "startup.runtimeUnavailable";
        var message = (key, english) switch {
            ("startup.webviewMissing", true) => "Install Microsoft Edge WebView2 Runtime, then open hi harness again.",
            ("startup.webviewMissing", false) => "请安装 Microsoft Edge WebView2 Runtime，然后重新打开 hi harness。",
            (_, true) => "The local service is unavailable. Close hi harness and open it again.",
            _ => "本地服务不可用，请关闭 hi harness 后重新打开。"
        };
        MessageBox.Show(this, message, "hi harness", MessageBoxButton.OK, MessageBoxImage.Error);
    }

    internal void RefreshLanguage() => SetMenuLanguage(runtime?.Language == "en");

    private void SetMenuLanguage(bool english)
    {
        this.english = english;
        open.Text = english ? "Open hi harness" : "打开 hi harness";
        quit.Text = english ? "Quit hi harness" : "退出 hi harness";
        togglePet.Name = PetVisible ? "tray.hidePet" : "tray.showPet";
        togglePet.Text = PetText(togglePet.Name!);
        pet?.RefreshAppearance();
        open.Name = "tray.open";
        quit.Name = "tray.quit";
    }

    internal void RestoreWindow()
    {
        if (closed || starting) return;
        Show();
        if (WindowState == WindowState.Minimized) WindowState = WindowState.Normal;
        Activate();
    }

    private void NotifyEmbeddingReady()
    {
        if (!closed) PetCore?.PostWebMessageAsJson("{\"embeddingReady\":true}");
    }

    private void NotifyCodexReady()
    {
        if (!closed) PetCore?.PostWebMessageAsJson("{\"codexReady\":true}");
    }

    private void NotifyStorageReady()
    {
        if (closed) return;
        if (!Dispatcher.CheckAccess()) { _ = Dispatcher.BeginInvoke(NotifyStorageReady); return; }
        PetCore?.PostWebMessageAsJson("{\"storageReady\":true}");
    }

    private void NotifyStorageRecovered()
    {
        if (closed) return;
        if (!Dispatcher.CheckAccess()) { _ = Dispatcher.BeginInvoke(NotifyStorageRecovered); return; }
        PetCore?.PostWebMessageAsJson("{\"storageRecovered\":true}");
    }

    private void HandleStorageDesktopRestart()
    {
        if (closed || exiting) return;
        if (!Dispatcher.CheckAccess()) { _ = Dispatcher.BeginInvoke(HandleStorageDesktopRestart); return; }
        runtime?.Log.Event("desktop.reloading_for_storage");
        DisposeWebView();
        if (ready && !Hidden) InitializeWebView();
    }

    protected override void OnClosing(CancelEventArgs e)
    {
        if (!exiting && tray.Visible)
        {
            e.Cancel = true;
            Hide();
        }
        base.OnClosing(e);
    }

    internal static void CloseOnShortcut(object sender, KeyEventArgs e)
    {
        if (sender is not Window window || !window.IsActive || e.Key != Key.W ||
            Keyboard.Modifiers != ModifierKeys.Control) return;
        e.Handled = true;
        if (!e.IsRepeat) RequestClose(window);
    }

    internal static void RequestClose(Window window) => window.Dispatcher.BeginInvoke(() => {
        if (window.IsActive) window.Close();
    });

    private void Exit(int code)
    {
        exiting = true;
        Application.Current.Shutdown(code);
    }

    internal void QuitForInstaller()
    {
        if (closed || exiting) return;
        runtime?.Log.Event("desktop.quit_for_installation");
        Exit(0);
    }

    protected override void OnClosed(EventArgs e)
    {
        CloseStartupPet();
        closed = true;
        tray.Dispose();
        trayIcon.Dispose();
        menu.Dispose();
        releaseTimer.Stop();
        if (runtime != null) runtime.ScopeChanged -= ClearHiddenDraft;
        hiddenDraft = null;
        notifications?.Dispose();
        pet?.Close();
        Pets?.Dispose();
        if (runtime != null && Codex != null) runtime.ScopeChanged -= Codex.Reset;
        if (runtime != null) {
            runtime.CodexReady -= NotifyCodexReady;
            runtime.EmbeddingReady -= NotifyEmbeddingReady;
            runtime.StorageReady -= NotifyStorageReady;
            runtime.StorageRecovered -= NotifyStorageRecovered;
            runtime.StorageDesktopRestart -= HandleStorageDesktopRestart;
            runtime.StorageStartupProgress -= UpdateStorageStartupProgress;
        }
        Codex?.Dispose();
        devHttp?.Dispose();
        DisposeWebView();
        base.OnClosed(e);
    }
}
