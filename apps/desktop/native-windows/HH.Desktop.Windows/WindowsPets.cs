using System;
using System.Collections.Generic;
using System.IO;
using System.Linq;
using System.Net.Http;
using System.Net.Http.Headers;
using System.Net.Http.Json;
using System.Security.Cryptography;
using System.Text.Json;
using System.Threading;
using System.Threading.Tasks;
using System.Windows.Threading;
using Microsoft.Win32;

namespace HH.Desktop.Windows;

internal sealed class WindowsPets : IDisposable
{
    private sealed record Preferences(string? Desired = null, double Scale = 1, bool LabelAutoHide = false,
        DateTimeOffset? MutedUntil = null, string[]? ReadResults = null, bool PreviewReplies = true, string[]? SeenActions = null);
    private readonly InstalledRuntime? runtime;
    private readonly string data;
    private readonly DesktopWindow owner;
    private readonly PetAppearance bundled;
    private readonly SemaphoreSlim serial = new(1);
    private readonly DispatcherTimer refresh = new() { Interval = TimeSpan.FromSeconds(30) };
    private readonly DispatcherTimer attentionTimer;
    private readonly Func<string, JsonElement, PetOutputs.Target?>? prepareToast;
    private PetAttention? attention;
    private CancellationTokenSource scope = new();
    private Preferences preferences = new();
    private string? identity, file;
    private JsonElement? catalog;
    private string revision = Guid.NewGuid().ToString("N");
    private bool disposed;
    internal PetAppearance Appearance { get; private set; }
    internal double Scale => preferences.Scale;
    internal bool LabelAutoHide => preferences.LabelAutoHide;
    internal string? Identity => identity;
    internal bool IsMuted => preferences.MutedUntil > DateTimeOffset.UtcNow;
    internal bool PreviewReplies => preferences.PreviewReplies;
    internal void SetPreviewReplies(bool enabled) => Save(preferences with { PreviewReplies = enabled });
    internal PetChat Chat { get; private set; } = new();
    internal Task<bool> SendChat(string expected) =>
        disposed || identity != expected ? Task.FromResult(false) :
            Chat.Send(scope.Token, (path, token, body) => Request(path, expected, token, body));
    internal void InterruptDelivery() => attention?.InterruptDelivery();
    internal async void ToastPreferenceChanged(bool enabled)
    {
        if (attention != null && !disposed) await attention.ToastPreferenceChanged(enabled);
    }
    internal void SetMuted(bool muted)
    {
        Save(preferences with { MutedUntil = muted ? DateTimeOffset.UtcNow.AddHours(1) : null });
        if (muted) InterruptDelivery();
    }
    internal bool IsResultRead(JsonElement item) => PetSnapshot.IsResultRead(item, preferences.ReadResults);
    internal bool IsSeen(JsonElement item) => PetSnapshot.IsSeen(item, preferences.ReadResults, preferences.SeenActions);
    private bool MarkSeen(IEnumerable<JsonElement> items)
    {
        if (identity == null) return false;
        var unread = items.Where(item => !IsSeen(item)).ToLookup(item => item.GetProperty("requiresAction").GetBoolean(),
            item => Field(item, "key"));
        if (unread.Count == 0) return false;
        try {
            Save(preferences with {
                ReadResults = [.. preferences.ReadResults ?? [], .. unread[false]],
                SeenActions = [.. preferences.SeenActions ?? [], .. unread[true]]
            });
            return true;
        } catch (Exception error) when (error is IOException or UnauthorizedAccessException) {
            Console.Error.WriteLine("pet_mark_read: " + error.GetType().Name);
            return false;
        }
    }
    internal event Action? Changed;
    internal event Action<string>? SelectionChanged;
    internal event Action<JsonElement?, bool, bool>? AttentionChanged;
    internal event Action? ApprovalChanged;
    internal JsonElement? Attention => attention?.Snapshot;
    private readonly Dictionary<PetApproval, string> decisions = new();
    internal PetApproval? Confirming { get; private set; }
    internal string? ApprovalStatus(PetApproval approval) =>
        approval == Confirming ? "pet.approving" : decisions.GetValueOrDefault(approval);

    internal WindowsPets(InstalledRuntime? runtime, DesktopWindow owner, string data, string assets,
        Func<string, JsonElement, PetOutputs.Target?>? prepareToast)
    {
        this.runtime = runtime;
        this.owner = owner;
        this.data = data;
        Appearance = bundled = PetAppearance.Bundled(assets);
        this.prepareToast = prepareToast;
        if (runtime != null) runtime.ScopeChanged += Reset;
        attentionTimer = new() { Interval = TimeSpan.FromSeconds(runtime == null ? 2 : 5) };
        attentionTimer.Tick += (_, _) => RefreshAttention();
        attentionTimer.Start();
        refresh.Tick += (_, _) => Refresh();
        refresh.Start();
        if (runtime != null) Refresh();
    }

    internal void DevIdentity(string? requested)
    {
        if (runtime == null && (requested == null || requested != identity)) Reset(false);
    }

    private async Task<byte[]> Read(string path, string? expected, int limit, CancellationToken token, object? body = null)
    {
        var address = new Uri(runtime == null ? owner.PetOrigin : InstalledRuntime.Backend, path);
        using var request = new HttpRequestMessage(body == null ? HttpMethod.Get : HttpMethod.Post, address);
        if (body != null) request.Content = JsonContent.Create(body);
        if (expected != null) request.Headers.Add("x-hh-identity", expected);
        if (runtime != null) request.Headers.TryAddWithoutValidation("Cookie", runtime.Cookies.GetCookieHeader(address));
        using var response = runtime != null
            ? await runtime.Http.SendAsync(request, HttpCompletionOption.ResponseHeadersRead, token)
            : await owner.SendDevRequest(request, token);
        response.EnsureSuccessStatusCode();
        using var input = await response.Content.ReadAsStreamAsync(token);
        using var output = new MemoryStream();
        var buffer = new byte[8192];
        int count;
        while ((count = await input.ReadAsync(buffer, token)) > 0)
        {
            if (output.Length + count > limit) throw new InvalidDataException("pet_response_too_large");
            output.Write(buffer, 0, count);
        }
        return output.ToArray();
    }

    private async Task<JsonElement> Request(string path, string? expected, CancellationToken token, object? body = null) =>
        runtime != null ? await runtime.Request(path, expected, body, token) :
            JsonSerializer.Deserialize<JsonElement>(await Read(path, expected, 4 * 1024 * 1024, token, body));

    internal async Task<PetQuota[]> ReadQuotas(string expected, CancellationToken token)
    {
        if (disposed || identity != expected) throw new OperationCanceledException();
        using var read = CancellationTokenSource.CreateLinkedTokenSource(scope.Token, token);
        read.CancelAfter(TimeSpan.FromSeconds(7));
        var result = await Request("/hh-api/v1/runtime-profiles/quotas", expected, read.Token);
        read.Token.ThrowIfCancellationRequested();
        return result.Deserialize<PetQuota[]>(JsonSerializerOptions.Web) ?? [];
    }

    internal async Task<JsonElement> ApprovalRequest(PetApproval approval, string expected,
        CancellationToken token, bool confirm = false)
    {
        if (disposed || identity != expected) throw new OperationCanceledException();
        using var request = CancellationTokenSource.CreateLinkedTokenSource(scope.Token, token);
        request.CancelAfter(TimeSpan.FromSeconds(8));
        var path = confirm ? approval.Path : approval.Lookup;
        var body = confirm ? approval.AllowOnce : null;
        var result = await Request(path, expected, request.Token, body);
        request.Token.ThrowIfCancellationRequested();
        return result;
    }

    internal void RefreshViewedConversation()
    {
        if (owner.IsMainForeground) AttentionUpdated();
    }

    private void AttentionUpdated(bool notify = false)
    {
        if (Attention is { } live && decisions.Count > 0) {
            var pending = live.GetProperty("items").EnumerateArray().Select(PetApproval.FromItem).ToHashSet();
            foreach (var key in decisions.Keys.Where(key => !pending.Contains(key)).ToArray()) decisions.Remove(key);
        }
        var readChanged = attention?.MarkViewed(owner.ViewedCompanionConversation, MarkSeen) == true;
        AttentionChanged?.Invoke(Attention, notify, readChanged);
    }

    private PetOutputs.Target? SelectOutput(string expected, JsonElement item)
    {
        if (identity != expected || IsMuted || owner.IsMainForeground || owner.PetReading || IsSeen(item)) return null;
        if (!owner.PetVisible) return prepareToast?.Invoke(expected, item);
        if (!PetBubble.Eligible(item)) return null;
        return new("companion_bubble", (current, preview) => owner.ShowPetBubble(current, expected, preview));
    }

    internal void Hidden()
    {
        if (prepareToast == null) attention?.Disconnect();
    }

    internal async void RefreshAttention()
    {
        if (disposed || attention == null || (!owner.PetVisible && prepareToast == null) ||
            (runtime == null && owner.PetCore == null)) return;
        await attention.Refresh();
    }

    // Decisions belong to the signed-in pet, including while its window is hidden or recreated.
    internal async Task ConfirmOnce(PetApproval approval, string expected)
    {
        if (disposed || identity != expected || Confirming != null || decisions.ContainsKey(approval) ||
            Attention is not { } current ||
            !current.GetProperty("items").EnumerateArray().Any(item => PetApproval.FromItem(item) == approval)) return;
        var token = scope.Token;
        Confirming = approval;
        ApprovalChanged?.Invoke();
        var accepted = false;
        try {
            var result = await ApprovalRequest(approval, expected, token, confirm: true);
            accepted = result.TryGetProperty("status", out var status) && status.GetString() == "accepted";
        } catch (Exception) { /* Never retry an uncertain outcome. */ }
        if (token.IsCancellationRequested || expected != identity) return;
        Confirming = null;
        if (Attention is not { } live || live.GetProperty("items").EnumerateArray().Any(item => PetApproval.FromItem(item) == approval))
            decisions[approval] = accepted ? "pet.submitted" : "pet.unconfirmed";
        ApprovalChanged?.Invoke();
        RefreshAttention();
    }

    private void Reset(bool disconnected)
    {
        if (!disconnected) StartupPetCache.Save(data, null);
        scope.Cancel();
        scope.Dispose();
        scope = new();
        identity = file = null;
        Chat = new();
        catalog = null;
        preferences = new();
        revision = Guid.NewGuid().ToString("N");
        Appearance = bundled;
        decisions.Clear();
        Confirming = null;
        attention = null;
        AttentionUpdated();
        Changed?.Invoke();
        if (!disposed) owner.Dispatcher.BeginInvoke(Refresh);
    }

    private async Task<bool> Bind(string? requested, CancellationToken token)
    {
        if (identity == null)
        {
            var result = await Request("/hh-account/session", null, token);
            token.ThrowIfCancellationRequested();
            var session = result.GetProperty("session");
            if (session.ValueKind == JsonValueKind.Null) return false;
            var account = session.GetProperty("account");
            var scopeParts = new[] { account.GetProperty("tenantId").GetString(),
                account.GetProperty("accountId").GetString(), session.GetProperty("agent").GetProperty("agentId").GetString() };
            var key = Convert.ToHexStringLower(SHA256.HashData(JsonSerializer.SerializeToUtf8Bytes(
                new[] { result.GetProperty("serviceId").GetString() }.Concat(scopeParts))));
            var path = Path.Combine(data, "pet-" + key + ".json");
            preferences = File.Exists(path) ? JsonSerializer.Deserialize<Preferences>(File.ReadAllBytes(path))
                ?? throw new InvalidDataException("invalid_pet_preferences") : new();
            if (runtime == null && !File.Exists(path))
            {
                var legacyKey = Convert.ToHexStringLower(SHA256.HashData(JsonSerializer.SerializeToUtf8Bytes(scopeParts)));
                var legacy = Path.Combine(data, "pet-selection-" + legacyKey + ".json");
                if (File.Exists(legacy))
                {
                    using var saved = JsonDocument.Parse(File.ReadAllBytes(legacy));
                    preferences = new(Desired: Field(saved.RootElement, "Id"));
                }
            }
            file = path;
            var expected = result.GetProperty("revision").GetString() ?? throw new InvalidDataException("missing_revision");
            identity = expected;
            attention = new PetAttention((route, body, ct) => Request(route, expected, ct, body),
                item => SelectOutput(expected, item), () => !IsMuted && !owner.IsMainForeground && !owner.PetReading,
                AttentionUpdated, scope.Token, async ct => {
                    var current = await Request("/hh-account/session", null, ct);
                    ct.ThrowIfCancellationRequested();
                    if (!PetJson.MatchesSession(current, expected)) Reset(false);
                });
            Changed?.Invoke();
            AttentionUpdated();
            RefreshAttention();
        }
        if (requested != null && identity != requested) throw new InvalidOperationException("identity_changed");
        return true;
    }

    private void Save(Preferences next)
    {
        File.WriteAllBytes(file + ".tmp", JsonSerializer.SerializeToUtf8Bytes(next));
        File.Move(file + ".tmp", file!, true);
        preferences = next;
    }

    private static string Field(JsonElement value, string key) => value.GetProperty(key).GetString()!;
    private JsonElement Find(string? id) => catalog!.Value.GetProperty("items").EnumerateArray()
        .FirstOrDefault(item => Field(item, "id") == id && Field(item, "status") == "available");

    private async Task SetAppearance(JsonElement item, bool select, CancellationToken token)
    {
        var next = bundled;
        if (item.ValueKind == JsonValueKind.Object)
        {
            var digest = Field(item, "contentDigest");
            if (digest == Field(Appearance.Item, "contentDigest") && Field(item, "id") == Field(Appearance.Item, "id")) next = Appearance;
            else if (digest != Field(bundled.Item, "contentDigest") || Field(item, "id") != Field(bundled.Item, "id"))
                next = await PetAppearance.Load(runtime?.Resources, item, (path, signal) =>
                    Read($"/hh-pets/{identity}/{Field(item, "id")}/{Field(item, "version")}/{digest}/{path}",
                        identity, 20 * 1024 * 1024, signal), token);
        }
        token.ThrowIfCancellationRequested();
        if (select && runtime == null)
        {
            var status = await Request("/hh-account/session", null, token);
            if (Field(status, "revision") != identity) throw new OperationCanceledException();
            token.ThrowIfCancellationRequested();
        }
        if (select) Save(preferences with { Desired = Field(item, "id") });
        if (next == bundled) StartupPetCache.Save(data, null);
        if (next == Appearance) return;
        if (next != bundled) StartupPetCache.Save(data, next);
        Appearance = next;
        revision = Guid.NewGuid().ToString("N");
        Changed?.Invoke();
        SelectionChanged?.Invoke(identity!);
    }

    private async Task Reconcile(CancellationToken token)
    {
        var next = await Request("/hh-api/v1/pets?petApiVersion=1", identity, token);
        token.ThrowIfCancellationRequested();
        catalog = next;
        var item = Find(preferences.Desired);
        if (item.ValueKind == JsonValueKind.Undefined) item = Find(next.GetProperty("defaultPetId").GetString());
        await SetAppearance(item, false, token);
    }

    private async void Refresh()
    {
        if (disposed || (runtime == null && owner.PetCore == null) || !serial.Wait(0)) return;
        var token = scope.Token;
        try { if (await Bind(null, token)) await Reconcile(token); }
        catch (OperationCanceledException) when (token.IsCancellationRequested) { }
        catch (Exception error) { Console.Error.WriteLine("pet_refresh: " + error.GetType().Name); }
        finally { serial.Release(); }
    }

    internal async Task<string?> Handle(string input)
    {
        using var json = JsonDocument.Parse(input);
        var args = json.RootElement;
        var requested = Field(args, "identity") ?? throw new InvalidDataException();
        var token = scope.Token;
        // WebView2 must return from its message callback before opening a modal file dialog.
        if (Field(args, "method") is "petChooseArchive" or "petExport")
            await Dispatcher.Yield(DispatcherPriority.Background);
        await serial.WaitAsync(token);
        try
        {
            if (!await Bind(requested, token)) throw new InvalidOperationException("signed_out");
            switch (Field(args, "method"))
            {
                case "petState":
                    if (catalog == null || args.GetProperty("refresh").GetBoolean()) await Reconcile(token);
                    return JsonSerializer.Serialize(new { catalog, currentPetId = Field(Appearance.Item, "id"),
                        currentContentDigest = Field(Appearance.Item, "contentDigest"), desiredPetId = preferences.Desired,
                        selectionRevision = revision, notice = "", scale = Scale, labelAutoHide = LabelAutoHide });
                case "petSelect":
                    await Reconcile(token);
                    var item = Find(Field(args, "id"));
                    if (Field(args, "expectedSelectionRevision") != revision || item.ValueKind != JsonValueKind.Object ||
                        Field(item, "contentDigest") != Field(args, "contentDigest") || Field(item, "version") != Field(args, "version"))
                        throw new InvalidOperationException("pet_changed");
                    await SetAppearance(item, true, token);
                    break;
                case "petScale":
                    var scale = args.GetProperty("scale").GetDouble();
                    if (!double.IsFinite(scale) || scale < 0.25 || scale > 5) throw new InvalidDataException();
                    Save(preferences with { Scale = Math.Round(scale, 2) });
                    Changed?.Invoke();
                    break;
                case "petLabelAutoHide":
                    Save(preferences with { LabelAutoHide = args.GetProperty("enabled").GetBoolean() });
                    Changed?.Invoke();
                    break;
                case "petChooseArchive":
                    var open = new OpenFileDialog { Filter = "ZIP (*.zip)|*.zip" };
                    if (open.ShowDialog(owner) != true) return null;
                    token.ThrowIfCancellationRequested();
                    using (var source = open.OpenFile())
                    {
                        if (source.Length > 9 * 1024 * 1024) throw new InvalidDataException();
                        var bytes = new byte[checked((int)source.Length)];
                        await source.ReadExactlyAsync(bytes, token);
                        token.ThrowIfCancellationRequested();
                        return JsonSerializer.Serialize(Convert.ToBase64String(bytes));
                    }
                case "petExport" when runtime != null:
                {
                    await Reconcile(token);
                    var export = Find(Field(args, "id"));
                    if (export.ValueKind != JsonValueKind.Object || Field(export, "contentDigest") != Field(args, "contentDigest"))
                        throw new InvalidOperationException("pet_changed");
                    var address = new Uri(InstalledRuntime.Backend, $"/hh-pet-archive/{Field(export, "id")}/export");
                    using var request = new HttpRequestMessage(HttpMethod.Post, address);
                    request.Headers.TryAddWithoutValidation("Cookie", runtime.Cookies.GetCookieHeader(address));
                    request.Headers.Add("x-hh-identity", identity);
                    request.Content = new ByteArrayContent(JsonSerializer.SerializeToUtf8Bytes(new { contentDigest = Field(export, "contentDigest") }));
                    request.Content.Headers.ContentType = new MediaTypeHeaderValue("application/json");
                    using var response = await runtime.Http.SendAsync(request, token);
                    response.EnsureSuccessStatusCode();
                    var archive = await response.Content.ReadAsByteArrayAsync(token);
                    token.ThrowIfCancellationRequested();
                    var save = new SaveFileDialog { Filter = "ZIP (*.zip)|*.zip", DefaultExt = ".zip",
                        FileName = Field(export, "id") + ".zip" };
                    if (save.ShowDialog(owner) != true) return null;
                    token.ThrowIfCancellationRequested();
                    var temp = Path.Combine(Path.GetDirectoryName(save.FileName)!, Path.GetRandomFileName());
                    try
                    {
                        await File.WriteAllBytesAsync(temp, archive, token);
                        token.ThrowIfCancellationRequested();
                        File.Move(temp, save.FileName, true);
                    }
                    finally { File.Delete(temp); }
                    break;
                }
                default: throw new InvalidDataException("unknown_pet_action");
            }
            return null;
        }
        finally { serial.Release(); }
    }

    public void Dispose()
    {
        disposed = true;
        refresh.Stop();
        attentionTimer.Stop();
        if (runtime != null) runtime.ScopeChanged -= Reset;
        scope.Cancel();
        scope.Dispose();
    }
}
