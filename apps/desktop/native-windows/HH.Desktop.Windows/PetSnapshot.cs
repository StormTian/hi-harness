using System;
using System.IO;
using System.Linq;
using System.Text.Json;

namespace HH.Desktop.Windows;

// JsonElement checks the token type eagerly but only decodes escaped UTF-16 on GetString.
// Both attention snapshots and output claims come from this JSON boundary.
internal static class PetJson
{
    internal static bool MatchesSession(JsonElement result, string expected)
    {
        if (result.ValueKind != JsonValueKind.Object || !result.TryGetProperty("session", out var session))
            throw new InvalidDataException("invalid_pet_session");
        if (session.ValueKind == JsonValueKind.Null) return false;
        if (session.ValueKind != JsonValueKind.Object || !result.TryGetProperty("revision", out var revision) ||
            ReadString(revision) is not { Length: > 0 } value) throw new InvalidDataException("invalid_pet_session");
        return value == expected;
    }

    internal static string? ReadString(JsonElement value)
    {
        if (value.ValueKind != JsonValueKind.String) return null;
        try { return value.GetString(); }
        catch (InvalidOperationException) { return null; }
    }
}

// Validate the projection consumed by the native panel before crossing into WPF.
// A malformed response is a failed read, never a partial or empty list.
internal static class PetSnapshot
{
    private static void Require(bool valid)
    {
        if (!valid) throw new InvalidDataException("invalid_pet_snapshot");
    }

    private static void Text(JsonElement row, string field, bool optional = false)
    {
        if (row.TryGetProperty(field, out var value)) Require(PetJson.ReadString(value) != null);
        else Require(optional);
    }

    internal static void Validate(JsonElement snapshot)
    {
        Require(snapshot.ValueKind == JsonValueKind.Object);
        Text(snapshot, "cursor");
        foreach (var field in new[] { "runningCount", "queuedCount" })
            Require(snapshot.TryGetProperty(field, out var count) && count.ValueKind == JsonValueKind.Number
                && count.TryGetInt32(out var n) && n >= 0);
        Require(snapshot.TryGetProperty("activeWork", out var work) && work.ValueKind == JsonValueKind.Array);
        foreach (var row in work.EnumerateArray()) {
            Require(row.ValueKind == JsonValueKind.Object);
            Text(row, "id", optional: true);
            Text(row, "title");
            Text(row, "goalId", optional: true);
        }
        Require(snapshot.TryGetProperty("items", out var items) && items.ValueKind == JsonValueKind.Array);
        foreach (var item in items.EnumerateArray()) {
            Require(item.ValueKind == JsonValueKind.Object);
            Text(item, "key");
            Text(item, "kind");
            Text(item, "conversationId");
            Text(item, "title");
            Text(item, "summary");
            Require(item.TryGetProperty("createdAt", out var created) && PetJson.ReadString(created) != null
                && created.TryGetDateTimeOffset(out _));
            Require(item.TryGetProperty("requiresAction", out var action) && action.ValueKind is JsonValueKind.True or JsonValueKind.False);
            Require(item.TryGetProperty("systemNotification", out var system) && system.ValueKind is JsonValueKind.True or JsonValueKind.False);
            if (item.TryGetProperty("seen", out var seen)) Require(seen.ValueKind is JsonValueKind.True or JsonValueKind.False);
            foreach (var name in OptionalFields) Text(item, name, optional: true);
            if (item.TryGetProperty("presentation", out var copy)) {
                Require(copy.ValueKind == JsonValueKind.Object);
                Text(copy, "source");
                Text(copy, "variant");
                Text(copy, "conversationTitle", optional: true);
            }
            if (item.TryGetProperty("outputRequestId", out var id))
                Require(PetJson.ReadString(id) is { Length: 64 } value
                    && value.All(char.IsAsciiHexDigitLower));
            if (item.TryGetProperty("outputOffer", out var offer))
                Require(offer.ValueKind == JsonValueKind.Number && offer.TryGetInt32(out var number) && number > 0);
            if (item.TryGetProperty("outputChannels", out var channels))
                Require(channels.ValueKind == JsonValueKind.Array &&
                    channels.EnumerateArray().All(channel => PetJson.ReadString(channel) != null));
        }
    }

    private static readonly string[] OptionalFields = ["conversationPurpose", "goalId", "runId", "approvalId", "messageId", "sourceLabel"];

    internal static bool HasWork(JsonElement snapshot) =>
        snapshot.GetProperty("runningCount").GetInt32() > 0 ||
        snapshot.GetProperty("queuedCount").GetInt32() > 0 ||
        snapshot.GetProperty("activeWork").GetArrayLength() > 0;

    internal static bool Seen(JsonElement item) =>
        item.TryGetProperty("seen", out var seen) && seen.ValueKind == JsonValueKind.True;

    // Acknowledging an action clears the bell, but never resolves the action.
    internal static bool IsSeen(JsonElement item, string[]? results, string[]? actions) =>
        Seen(item) || (item.GetProperty("requiresAction").GetBoolean() ? actions : results)?
            .Contains(item.GetProperty("key").GetString(), StringComparer.Ordinal) == true;

    internal static bool IsResultRead(JsonElement item, string[]? local = null) =>
        !item.GetProperty("requiresAction").GetBoolean() && IsSeen(item, local, null);

    // Cross-device read receipts can change without advancing the conversation cursor.
    internal static bool Changed(JsonElement? before, JsonElement? after) =>
        before?.GetProperty("cursor").GetString() != after?.GetProperty("cursor").GetString() ||
        (before is { } old && after is { } current &&
            !JsonElement.DeepEquals(old.GetProperty("items"), current.GetProperty("items")));
}
