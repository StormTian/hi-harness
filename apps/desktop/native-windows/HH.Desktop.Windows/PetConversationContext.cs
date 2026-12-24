using System;

namespace HH.Desktop.Windows;

// Window activation and WebView navigation are independent. While changing
// chats, only a report from the newly committed view can resume read tracking.
internal sealed class PetConversationContext
{
    private string? identity;
    private string? conversation;
    private string? navigation;

    // Only a confirmed navigation belongs to the current document. Keep the
    // intent across reloads, but never reuse a dispatched document's token.
    private Func<string, string>? pending;
    internal string? QueuedMessage { get; private set; }
    internal bool Ready { get; private set; }

    // The renderer may retry when only the reply to its ready request was lost.
    internal bool MarkReady()
    {
        if (Ready) return false;
        Ready = true;
        return true;
    }

    internal void QueueNavigation(string current, Func<string, string> encode, bool replayUntilHandled = true)
    {
        var token = Guid.NewGuid().ToString("N");
        QueuedMessage = encode(token);
        pending = replayUntilHandled ? encode : null;
        navigation = token;
        identity = current;
        conversation = null;
    }

    internal void DidDispatch() => QueuedMessage = null;

    internal void DocumentChanged()
    {
        Ready = false;
        if (QueuedMessage != null) return;
        if (pending != null && identity != null) QueueNavigation(identity, pending);
        else ClearUnless(null);
    }

    internal void Acknowledge(string? current, string? deliveryId)
    {
        if (QueuedMessage == null && current == identity && deliveryId == navigation)
            pending = null;
    }

    internal bool Report(string? current, string? id, string? deliveryId)
    {
        if (QueuedMessage != null || navigation != deliveryId || (navigation != null && identity != current))
            return false;
        identity = current;
        conversation = id is { Length: > 0 and <= 160 } ? id : null;
        // A matching visible report also confirms the selection. A null
        // report can just be pagehide while a lookup is still outstanding.
        if (conversation != null) pending = null;
        return true;
    }

    internal string? Viewed(string? current, bool foreground) =>
        foreground && current != null && identity == current ? conversation : null;

    internal void ClearUnless(string? current)
    {
        if (current != null && current == identity) return;
        pending = null;
        QueuedMessage = identity = conversation = navigation = null;
    }
}
