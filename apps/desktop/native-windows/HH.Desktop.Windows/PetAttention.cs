using System;
using System.Collections.Generic;
using System.IO;
using System.Linq;
using System.Net;
using System.Net.Http;
using System.Text.Json;
using System.Threading;
using System.Threading.Tasks;

namespace HH.Desktop.Windows;

// One feed per signed-in identity. Device pairing only enables an extra delivery channel.
internal sealed class PetAttention(
    Func<string, object?, CancellationToken, Task<JsonElement>> request,
    Func<JsonElement, PetOutputs.Target?> select,
    Func<bool> canNotify,
    Action<bool> changed,
    CancellationToken scope,
    Func<CancellationToken, Task> verifyIdentity)
{
    private bool reading;
    private bool needsVerification;
    private bool allowAlerts;
    private bool allowToasts;
    private bool needsToastBaseline;
    private int interval;
    private readonly PetOutputs outputs = new();
    internal JsonElement? Snapshot { get; private set; }

    // The foreground conversation and the feed can change in either order.
    // Neither requires an open pet window.
    internal bool MarkViewed(string? conversation, Func<IEnumerable<JsonElement>, bool> markRead)
    {
        if (scope.IsCancellationRequested || conversation == null || Snapshot is not { } snapshot) return false;
        return markRead(snapshot.GetProperty("items").EnumerateArray().Where(item =>
            item.GetProperty("conversationId").GetString() == conversation));
    }

    // Keep the feed and its baseline when muting or entering the foreground.
    internal void InterruptDelivery()
    {
        allowAlerts = false;
        outputs.Interrupt();
    }

    // Capture offers received between polls while notifications were disabled.
    // A read already in progress cannot serve as the post-enable baseline.
    internal Task ToastPreferenceChanged(bool enabled)
    {
        allowToasts = false;
        outputs.InterruptToasts();
        needsToastBaseline = enabled;
        return enabled ? Refresh() : Task.CompletedTask;
    }

    internal void Disconnect()
    {
        interval++;
        InterruptDelivery();
        if (Snapshot == null) return;
        Snapshot = null;
        changed(false);
    }

    internal async Task Refresh()
    {
        if (reading || scope.IsCancellationRequested) return;
        var current = interval;
        allowToasts = !needsToastBaseline;
        needsToastBaseline = false;
        JsonElement snapshot;
        // A read started under mute stays silent even if the timer expires mid-request.
        allowAlerts = canNotify();
        reading = true;
        try {
            using var read = CancellationTokenSource.CreateLinkedTokenSource(scope);
            read.CancelAfter(TimeSpan.FromSeconds(8));
            if (needsVerification) {
                await verifyIdentity(read.Token);
                read.Token.ThrowIfCancellationRequested();
                if (current != interval) return;
                needsVerification = false;
            }
            snapshot = await request("/windows-host/attention", null, read.Token);
            read.Token.ThrowIfCancellationRequested();
            PetSnapshot.Validate(snapshot);
        }
        catch (Exception) when (scope.IsCancellationRequested || current != interval) { return; }
        catch (HttpRequestException ex) when (ex.StatusCode is HttpStatusCode.Unauthorized
            or HttpStatusCode.Conflict or HttpStatusCode.Forbidden) {
            // An attention endpoint can reject a still-valid session. Pause this feed alone
            // until the owner has verified the session, then establish a fresh baseline.
            needsVerification = true;
            Disconnect();
            return;
        }
        catch (Exception error) when (error is HttpRequestException or OperationCanceledException
            or IOException or JsonException or InvalidDataException or UnauthorizedAccessException) {
            Disconnect();
            Console.Error.WriteLine("pet_attention: " + error.GetType().Name);
            return;
        }
        finally { reading = false; }

        if (current != interval || scope.IsCancellationRequested) return;
        var previous = Snapshot;
        Snapshot = snapshot;
        var notify = previous != null && allowAlerts && canNotify();
        changed(notify);
        if (current != interval || scope.IsCancellationRequested) return;
        // Release the read lock before claiming. New snapshots can resolve approvals during a slow claim.
        try {
            var delivery = outputs.Deliver(snapshot, notify, select, request, scope, allowToasts);
            if (needsToastBaseline) await Refresh();
            await delivery;
        }
        catch (Exception ex) when (scope.IsCancellationRequested && ex is
            OperationCanceledException or HttpRequestException or IOException) { }
    }
}
