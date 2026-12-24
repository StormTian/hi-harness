using System;
using System.Collections.Generic;
using System.Globalization;
using System.Linq;
using System.Text.Json;

namespace HH.Desktop.Windows;

internal static class PetBubble
{
    private static string SingleLine(string? text, int limit)
    {
        var line = string.Join(" ", (text ?? "").Split((char[]?)null, StringSplitOptions.RemoveEmptyEntries));
        var characters = new StringInfo(line);
        return characters.LengthInTextElements <= limit ? line : characters.SubstringByTextElements(0, limit - 1) + "…";
    }

    // A claim can finish after a newer reply. Arrival order only breaks timestamp ties.
    internal static (JsonElement Item, string? Preview) Lead(IEnumerable<(JsonElement Item, string? Preview)> reminders) =>
        reminders.OrderBy(r => r.Item.GetProperty("requiresAction").GetBoolean())
            .ThenBy(r => r.Item.GetProperty("createdAt").GetDateTimeOffset()).Last();

    // The bell shows all outstanding items. An expanded stack keeps only its live members.
    internal sealed class Group(IEnumerable<(JsonElement Item, string? Preview)> reminders)
    {
        private readonly Dictionary<string, (JsonElement Item, string? Preview)> members =
            reminders.ToDictionary(r => r.Item.GetProperty("key").GetString()!, StringComparer.Ordinal);

        internal bool Contains(JsonElement item) =>
            members.TryGetValue(item.GetProperty("key").GetString()!, out var held) && SameOffer(held.Item, item);

        internal string? Preview(JsonElement item) => members[item.GetProperty("key").GetString()!].Preview;
    }

    internal static bool InboxIsEmpty(JsonElement? snapshot, Func<JsonElement, bool> isResultRead) =>
        snapshot is { } current && !PetSnapshot.HasWork(current) &&
        current.GetProperty("items").EnumerateArray().All(isResultRead);

    internal static IEnumerable<JsonElement> VisibleItems(JsonElement snapshot,
        Group? expanded, Func<JsonElement, bool> isRead) =>
        snapshot.GetProperty("items").EnumerateArray()
            .Where(item => !isRead(item) && (expanded == null || expanded.Contains(item)))
            .Reverse()
            .OrderByDescending(item => item.GetProperty("requiresAction").GetBoolean())
            .ThenByDescending(item => item.GetProperty("createdAt").GetDateTimeOffset());

    internal static (string Title, string Summary) ReplyDetails(JsonElement item, bool enabled, string? preview,
        string fallbackTitle)
    {
        if (!enabled || item.GetProperty("kind").GetString() != "result") return ("", "");
        var title = fallbackTitle;
        if (item.TryGetProperty("presentation", out var presentation) && presentation.ValueKind == JsonValueKind.Object) {
            if (presentation.TryGetProperty("source", out var source) && source.GetString() == "main")
                title = "";
            else if (presentation.TryGetProperty("conversationTitle", out var name) && !string.IsNullOrWhiteSpace(name.GetString()))
                title = name.GetString()!;
        } else if (!item.TryGetProperty("goalId", out _) &&
            (!item.TryGetProperty("conversationPurpose", out var purpose) || purpose.GetString() != "history")) {
            title = "";
        }
        var summary = preview ?? item.GetProperty("summary").GetString() ?? "";
        return (SingleLine(title, 20), SingleLine(LinkText(summary), 120));
    }

    // Server excerpts can end inside a URL, including a nested parenthesis.
    private static string LinkText(string text)
    {
        var result = new System.Text.StringBuilder();
        int cursor = 0;
        foreach (System.Text.RegularExpressions.Match link in
            System.Text.RegularExpressions.Regex.Matches(text, @"\[([^\[\]]+)\]\(https?://")) {
            if (link.Index < cursor) continue;
            result.Append(text, cursor, link.Index - cursor).Append(link.Groups[1].Value);
            cursor = link.Index + link.Length;
            int depth = 1;
            bool escaped = false;
            while (cursor < text.Length && depth > 0 && !char.IsWhiteSpace(text[cursor])) {
                char character = text[cursor++];
                if (!escaped) {
                    if (character == '(') depth++;
                    if (character == ')') depth--;
                }
                escaped = !escaped && character == '\\';
            }
        }
        return result.Append(text, cursor, text.Length - cursor).ToString();
    }

    internal static bool Eligible(JsonElement item)
    {
        if (item.TryGetProperty("outputChannels", out var channels) &&
            !channels.EnumerateArray().Any(channel => channel.GetString() == "companion_bubble")) return false;
        return CanDisplay(item);
    }

    // The delivery worker has already obtained permission for managed bubbles.
    internal static bool CanDisplay(JsonElement item) =>
        !PetSnapshot.Seen(item) && (item.GetProperty("requiresAction").GetBoolean()
            ? item.GetProperty("systemNotification").GetBoolean()
            : item.GetProperty("kind").GetString() == "result");

    private static bool SameOffer(JsonElement held, JsonElement current)
    {
        static string? Request(JsonElement row) => row.TryGetProperty("outputRequestId", out var id) ? id.GetString() : null;
        static int Offer(JsonElement row) => row.TryGetProperty("outputOffer", out var value) ? value.GetInt32() : 0;
        return Request(held) == Request(current) && Offer(held) == Offer(current);
    }

    internal static bool Retains(JsonElement held, JsonElement current) =>
        held.GetProperty("key").GetString() == current.GetProperty("key").GetString() && SameOffer(held, current) &&
        (held.TryGetProperty("outputRequestId", out _) ? CanDisplay(current) : Eligible(current));

    // Merge a whole snapshot before touching WPF. Only newly added items restart the timer.
    internal static bool UpdateReminders(
        OrderedDictionary<string, (JsonElement Item, string? Preview)> reminders,
        JsonElement snapshot, List<JsonElement> fresh, Func<JsonElement, bool> isRead)
    {
        if (reminders.Count != 0) {
            var live = new Dictionary<string, JsonElement>();
            foreach (var item in snapshot.GetProperty("items").EnumerateArray())
                live.TryAdd(item.GetProperty("key").GetString()!, item);
            foreach (var (key, reminder) in reminders.ToArray()) {
                if (!live.TryGetValue(key, out var current) || !Retains(reminder.Item, current) || isRead(current))
                    reminders.Remove(key);
                else reminders[key] = (current, reminder.Preview);
            }
        }
        var added = false;
        foreach (var item in fresh) {
            if (isRead(item)) continue;
            reminders[item.GetProperty("key").GetString()!] = (item, null);
            added = true;
        }
        return added;
    }

    // The server exposes a moving window. An older result entering the window is not a new message.
    internal sealed class History
    {
        private DateTimeOffset latest;
        private HashSet<string>? previous;
        private readonly HashSet<string> atLatest = new();

        internal List<JsonElement> Receive(JsonElement snapshot, bool notify = true)
        {
            var fresh = new List<JsonElement>();
            var keys = new HashSet<string>();
            var cutoff = latest;
            foreach (var item in snapshot.GetProperty("items").EnumerateArray()) {
                // Managed results have their own delivery protocol and independent timestamps.
                if (item.TryGetProperty("outputRequestId", out _) || item.TryGetProperty("outputChannels", out _)) continue;
                var key = item.GetProperty("key").GetString()!;
                if (!keys.Add(key)) continue;
                if (!item.GetProperty("requiresAction").GetBoolean()) {
                    var time = item.GetProperty("createdAt").GetDateTimeOffset();
                    if (time < cutoff || (time == cutoff && atLatest.Contains(key))) continue;
                    if (time > latest) latest = time;
                }
                if (notify && previous != null && !previous.Contains(key) && Eligible(item)) fresh.Add(item);
            }
            if (latest > cutoff) atLatest.Clear();
            foreach (var item in snapshot.GetProperty("items").EnumerateArray()) {
                var key = item.GetProperty("key").GetString()!;
                if (keys.Contains(key) && !item.GetProperty("requiresAction").GetBoolean() &&
                    item.GetProperty("createdAt").GetDateTimeOffset() == latest) atLatest.Add(key);
            }
            previous = keys;
            return fresh;
        }
    }
}
