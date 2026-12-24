using System;
using System.Linq;
using System.Drawing;
using System.Collections.Generic;
using System.Text.Json;
using HH.Desktop.Windows;

static void Check(bool condition) { if (!condition) throw new Exception("Unexpected pet bubble policy"); }
Check(PetSurface.Inbox.Reading());
foreach (var surface in new[] { PetSurface.Closed, PetSurface.Composer, PetSurface.Usage, PetSurface.Stack })
    Check(!surface.Reading());
Check(PetSurface.Composer.ShowWork(true) && !PetSurface.Composer.ShowWork(false));
Check(!PetSurface.Stack.ShowWork(true) && !PetSurface.Closed.ShowWork(true));

// Recompute after the bubble opens. Include negative monitor origins and a
// tall stack that only fits beside the pet once the second popup is visible.
var screen = new Rectangle(-1920, -120, 1920, 1080);
foreach (var dpi in new[] { 1.0, 1.5, 2.0 }) {
    Size Pixels(int width, int height) => new((int)(width * dpi), (int)(height * dpi));
    foreach (var top in new[] { screen.Top, screen.Top + 560, screen.Bottom - Pixels(104, 136).Height }) {
        var pet = new Rectangle(new Point(-250, top), Pixels(104, 136));
        var bubble = PetPresentation.Place(screen, pet, Pixels(346, 72), false);
        Check(screen.Contains(bubble) && !bubble.IntersectsWith(pet));
        foreach (var height in new[] { 40, 272 }) {
            var panel = PetPresentation.Place(screen, pet, Pixels(330, height), height == 40, bubble);
            Check(screen.Contains(panel) && !panel.IntersectsWith(pet) && !panel.IntersectsWith(bubble));
        }
    }
}
var center = new Rectangle(-1000, 320, 104, 136);
Check(PetPresentation.Place(screen, center, new Size(330, 40), true).Top > center.Bottom);
Check(PetPresentation.Place(screen, center, new Size(346, 72), false).Bottom < center.Top);

// A folded reply group can become a scrolling list while the editor is open.
// The sibling may arrive or disappear without moving the pet.
var desktop = new Rectangle(0, 0, 1920, 1128);
var bottomRight = new Rectangle(1764, 924, 156, 204);
Check(PetPresentation.Place(desktop, bottomRight, new Size(495, 408), false)
    == new Rectangle(1425, 510, 495, 408));
var small = new Rectangle(-1366, 0, 1366, 696);
var topPet = new Rectangle(-761, 0, 156, 204);
var incoming = new Rectangle(-942, 210, 519, 108);
Check(PetPresentation.Place(small, topPet, new Size(495, 408), false, incoming, minimumHeight: 84)
    == new Rectangle(-930, 324, 495, 372));
Check(PetPresentation.Place(small, topPet, new Size(495, 408), false, minimumHeight: 84).Height == 408);

foreach (var scale in new[] { 1.0, 1.25, 1.5, 2.0 }) {
    Size Px(int width, int height) => new((int)Math.Ceiling(width * scale), (int)Math.Ceiling(height * scale));
    var petSize = Px(104, 136);
    var listSize = Px(330, 272);
    foreach (var width in new[] { 1366, 1920, 2560 }) {
        int height = width switch { 1366 => 768, 1920 => 1080, _ => 1440 };
        var area = new Rectangle(-width, -height, width, height - Px(1, 48).Height);
        int dx = width - petSize.Width, dy = area.Height - petSize.Height;
        foreach (int x in new[] { 0, dx / 2, dx })
        foreach (int y in new[] { 0, dy / 2, dy }) {
            var pet = new Rectangle(new Point(area.X + x, area.Y + y), petSize);
            var reminder = PetPresentation.Place(area, pet, Px(346, 72), false);
            Check(area.Contains(reminder) && !pet.IntersectsWith(reminder));
            foreach (var sibling in new Rectangle?[] { null, reminder }) {
                var cap = PetPresentation.Place(area, pet, listSize, false, sibling,
                    minimumHeight: Px(0, PetPresentation.MinimumListHeight).Height);
                Check(cap.Width == listSize.Width && cap.Height <= listSize.Height &&
                    Math.Floor(cap.Height / scale) >= PetPresentation.MinimumListHeight);
                // The WPF callback receives the measured content, which can be shorter than the cap.
                foreach (int h in new[] { cap.Height, cap.Height - 1, cap.Height / 2 }) {
                    var frame = PetPresentation.Place(area, pet, new Size(listSize.Width, h), false, sibling);
                    Check(area.Contains(frame) && !pet.IntersectsWith(frame)
                        && !(sibling?.IntersectsWith(frame) ?? false));
                }
            }
        }
    }
}

// A long quota card at 150% includes a header and an update timestamp.
// The entire card must fit the available viewport, not just its balances.
var laptop = new Rectangle(0, 0, 1280, 648);
var lowPet = new Rectangle(562, 382, 156, 204);
var quotaAlert = PetPresentation.Place(laptop, lowPet, new Size(519, 108), false);
var quotaCap = PetPresentation.Place(laptop, lowPet, new Size(495, 408), false, quotaAlert, 84);
Check(quotaCap.Height >= 84 && quotaCap.Height < 408 && laptop.Contains(quotaCap)
    && !quotaCap.IntersectsWith(quotaAlert) && !quotaCap.IntersectsWith(lowPet));
var quotaCard = PetPresentation.Place(laptop, lowPet,
    new Size(495, (int)Math.Ceiling(Math.Floor(quotaCap.Height / 1.5) * 1.5)), false, quotaAlert);
Check(laptop.Contains(quotaCard) && !quotaCard.IntersectsWith(quotaAlert) && !quotaCard.IntersectsWith(lowPet));

// At 200% DPI a 365-367% pet leaves just 5, 3 or 1 px below the pet.
// When overlap is unavoidable, keep the bubble and at least one row usable.
var crowded = new Rectangle(0, 0, 1920, 984);
foreach (var width in new[] { 759, 761, 763 }) {
    var pet = new Rectangle((crowded.Width - width) / 2, 150, width, width + 64);
    var alert = PetPresentation.Place(crowded, pet, new Size(692, 144), false);
    var full = new Size(660, 544);
    int minimum = PetPresentation.MinimumListHeight * 2;
    var without = PetPresentation.Place(crowded, pet, full, false, minimumHeight: minimum);
    var limit = PetPresentation.Place(crowded, pet, full, false, alert, minimum);
    Check(without.Height == 144 && limit.Height / 2 >= 56);
    var measured = PetPresentation.Place(crowded, pet, new Size(660, limit.Height / 2 * 2), false, alert);
    Check(crowded.Contains(measured) && !measured.IntersectsWith(alert));
}

var history = new PetBubble.History();
static JsonElement Snapshot(params object[] items) => JsonSerializer.SerializeToElement(new { items });
var old = new { key = "old", kind = "result", requiresAction = false, createdAt = DateTimeOffset.UnixEpoch };
Check(history.Receive(Snapshot(old)).Count == 0);
var time = DateTimeOffset.UnixEpoch.AddMinutes(2);
var items = JsonSerializer.SerializeToElement(new object[] {
    old,
    new { key = "short", kind = "result", requiresAction = false, createdAt = time, systemNotification = false },
    new { key = "read", kind = "result", requiresAction = false, createdAt = time, seen = true },
    new { key = "pending", kind = "approval", requiresAction = true, systemNotification = true },
    new { key = "quiet", kind = "approval", requiresAction = true, systemNotification = false },
    new { key = "claimed", kind = "result", requiresAction = false, createdAt = time, outputRequestId = "r1", outputChannels = new[] { "companion_bubble" } },
    new { key = "toast", kind = "result", requiresAction = false, createdAt = time, outputRequestId = "r2", outputChannels = new[] { "desktop_notification" } },
    new { key = "withdrawn", kind = "result", requiresAction = false, createdAt = time, outputChannels = Array.Empty<string>() }
});
var eligible = items.EnumerateArray().Where(PetBubble.Eligible).ToArray();
Check(eligible.Length == 4);
var local = history.Receive(Snapshot(items.EnumerateArray().Cast<object>().ToArray()));
Check(local.Select(i => i.GetProperty("key").GetString()).SequenceEqual(new[] { "short", "pending" }));

var silent = new PetBubble.History();
silent.Receive(Snapshot());
Check(silent.Receive(Snapshot(local[0], local[1]), notify: false).Count == 0);
Check(silent.Receive(Snapshot(local[0], local[1])).Count == 0);
var later = new { key = "new", kind = "result", requiresAction = false, createdAt = time.AddSeconds(1) };
Check(silent.Receive(Snapshot(local[0], local[1], later)).Single().GetProperty("key").GetString() == "new");

var stack = new PetBubble.Group([
    (items[0], null), (local[0], null), (JsonSerializer.SerializeToElement(later), null), (items[2], null)
]);
var liveStack = Snapshot(old, later, local[0], items[2], new {
    key = "unrelated", requiresAction = true, createdAt = time
});
string[] VisibleKeys(PetBubble.Group? keys) => PetBubble.VisibleItems(liveStack, keys, i => PetSnapshot.IsResultRead(i))
    .Select(i => i.GetProperty("key").GetString()!).ToArray();
Check(VisibleKeys(stack).SequenceEqual(new[] { "new", "short", "old" }));
Check(VisibleKeys(null).SequenceEqual(new[] { "unrelated", "new", "short", "old" }));
Check(!PetBubble.VisibleItems(Snapshot(items[2]), stack, i => PetSnapshot.IsResultRead(i)).Any());

var reply = JsonSerializer.SerializeToElement(new {
    kind = "result", summary = "Line 1\nLine 2",
    presentation = new { source = "side", conversationTitle = "  检查链接\n可访问性  " }
});
Check(PetBubble.ReplyDetails(reply, true, "  New\n text   ", "Result ready") == ("检查链接 可访问性", "New text"));
Check(PetBubble.ReplyDetails(reply, true, null, "Result ready").Summary == "Line 1 Line 2");
Check(PetBubble.ReplyDetails(reply, false, "private", "Result ready") == ("", ""));
Check(PetBubble.ReplyDetails(local.Last(), true, "private", "Approval") == ("", ""));
var main = JsonSerializer.SerializeToElement(new { kind = "result", summary = "   ", presentation = new { source = "main" } });
Check(PetBubble.ReplyDetails(main, true, null, "Reply ready") == ("", ""));
Check(PetBubble.ReplyDetails(main, true, "New text", "Reply ready") == ("", "New text"));
Check(PetBubble.ReplyDetails(main, true, "[PR #527](https://example.com/pull/527) 还有两项", "Main Chat") == ("", "PR #527 还有两项"));
Check(PetBubble.ReplyDetails(main, true, "看[文档](https://e.io/a(b(c)))，见[另一个](http://e.io/ok)！", "Main Chat") == ("", "看文档，见另一个！"));
Check(PetBubble.ReplyDetails(main, true, "[项目](https://e.io/a\\)b) suffix", "Main Chat") == ("", "项目 suffix"));
Check(PetBubble.ReplyDetails(main, true, "[主页](https://e.io/path(truncated…", "Main Chat") == ("", "主页"));
Check(PetBubble.ReplyDetails(main, true, "[帮助](https://e.io/partial 后文", "Main Chat") == ("", "帮助 后文"));
Check(PetBubble.ReplyDetails(main, true, "[注](relative) https://e.io/a(b)", "Main Chat") == ("", "[注](relative) https://e.io/a(b)"));
Check(PetBubble.ReplyDetails(main, false, "private", "Reply ready") == ("", ""));
var legacy = JsonSerializer.SerializeToElement(new { kind = "result", summary = "主聊原文" });
Check(PetBubble.ReplyDetails(legacy, true, null, "主聊") == ("", "主聊原文"));
Check(PetBubble.ReplyDetails(legacy, true, null, "Custom title") == ("", "主聊原文"));
var goal = JsonSerializer.SerializeToElement(new { kind = "result", summary = "text", goalId = "goal" });
Check(PetBubble.ReplyDetails(goal, true, null, "Main Chat") == ("Main Chat", "text"));
var side = JsonSerializer.SerializeToElement(new { kind = "result", summary = "text", conversationPurpose = "history" });
Check(PetBubble.ReplyDetails(side, true, null, "Main Chat") == ("Main Chat", "text"));
Check(PetBubble.ReplyDetails(reply, true, new string('x', 200), "Result ready").Summary.Length == 120);

// Late claims must not replace the latest reply or pair its preview with another item.
var first = JsonSerializer.SerializeToElement(old);
var newest = JsonSerializer.SerializeToElement(old with { key = "newest", createdAt = old.createdAt.AddMilliseconds(1) });
var delayed = JsonSerializer.SerializeToElement(new {
    key = "delayed", requiresAction = false, createdAt = "1970-01-01T07:59:59+08:00", outputRequestId = "claim"
});
var reminders = new OrderedDictionary<string, (JsonElement Item, string? Preview)> {
    ["first"] = (first, null), ["newest"] = (newest, "latest preview"), ["delayed"] = (delayed, "old preview")
};
Check(PetBubble.Lead(reminders.Values).Preview == "latest preview");
reminders.Remove("newest");
Check(PetBubble.Lead(reminders.Values).Item.Equals(first));
var tiedReply = JsonSerializer.SerializeToElement(old with { key = "tied" });
reminders["tied"] = (tiedReply, "later arrival");
Check(PetBubble.Lead(reminders.Values).Preview == "later arrival");
var urgent = JsonSerializer.SerializeToElement(new { requiresAction = true, createdAt = old.createdAt });
reminders["approval"] = (urgent, null);
reminders["newest"] = (newest, "latest preview");
Check(PetBubble.Lead(reminders.Values).Item.Equals(urgent));
reminders.Remove("approval");
Check(PetBubble.Lead(reminders.Values).Preview == "latest preview");

var backfilled = old with { key = "backfill", createdAt = time.AddMinutes(-1) };
var next = old with { key = "next", createdAt = time.AddMinutes(1) };
Check(history.Receive(Snapshot(backfilled)).Count == 0);
Check(history.Receive(Snapshot(next, local.First(), old)).Single().GetProperty("key").GetString() == "next");
Check(history.Receive(Snapshot(next)).Count == 0);

Check(history.Receive(Snapshot(next with { createdAt = time.AddMinutes(2) })).Count == 0);
var tied = next with { key = "tied", createdAt = time.AddMinutes(2) };
Check(history.Receive(Snapshot(tied)).Count == 1);
Check(history.Receive(Snapshot(next with { createdAt = time.AddMinutes(2) })).Count == 0);

var consumed = JsonSerializer.SerializeToElement(new {
    key = "output:claimed", kind = "result", requiresAction = false, outputRequestId = "claimed",
    outputChannels = Array.Empty<string>(), systemNotification = false
});
Check(!PetBubble.Eligible(consumed) && PetBubble.CanDisplay(consumed));
var read = JsonSerializer.SerializeToElement(new { key = "read", kind = "result", requiresAction = false, seen = true });
Check(PetSnapshot.IsResultRead(read) && !PetBubble.CanDisplay(read));
var action = JsonSerializer.SerializeToElement(new { key = "request", kind = "approval", requiresAction = true, seen = true });
Check(!PetSnapshot.IsResultRead(action, ["request"]) && !PetBubble.CanDisplay(action));

// A zero badge can still leave a pending approval or work in the inbox.
static JsonElement Inbox(JsonElement[] items, int runningCount = 0, int queuedCount = 0, int active = 0) =>
    JsonSerializer.SerializeToElement(new { items, runningCount, queuedCount, activeWork = new object[active] });
static bool IsRead(JsonElement item) => PetSnapshot.IsResultRead(item);
Check(!PetBubble.InboxIsEmpty(null, IsRead));
Check(PetBubble.InboxIsEmpty(Inbox([]), IsRead));
Check(PetBubble.InboxIsEmpty(Inbox([read]), IsRead));
Check(!PetBubble.InboxIsEmpty(Inbox([read, action]), IsRead));
Check(!PetBubble.InboxIsEmpty(Inbox([consumed]), IsRead));
Check(PetBubble.InboxIsEmpty(Inbox([consumed]), item => PetSnapshot.IsResultRead(item, ["output:claimed"])));
Check(!PetBubble.InboxIsEmpty(Inbox([], runningCount: 1), IsRead));
Check(!PetBubble.InboxIsEmpty(Inbox([], queuedCount: 1), IsRead));
Check(!PetBubble.InboxIsEmpty(Inbox([], active: 1), IsRead));

Check(PetBubble.Retains(consumed, consumed));
var replacement = JsonSerializer.SerializeToElement(new {
    key = "output:claimed", kind = "result", requiresAction = false, outputRequestId = "different"
});
Check(!PetBubble.Retains(consumed, replacement));

// Batch membership, order and claimed previews survive a single refresh.
var batch = new OrderedDictionary<string, (JsonElement Item, string? Preview)> {
    ["output:claimed"] = (consumed, "claimed preview"), ["old"] = (JsonSerializer.SerializeToElement(old), null)
};
Check(PetBubble.UpdateReminders(batch, Snapshot(consumed, local[0], local[1]), local, _ => false));
Check(batch.Keys.SequenceEqual(new[] { "output:claimed", "short", "pending" }));
Check(batch["output:claimed"].Preview == "claimed preview");
var expanded = new PetBubble.Group(batch.Values);
var live = JsonSerializer.SerializeToElement(new {
    key = "output:claimed", kind = "result", requiresAction = false, outputRequestId = "claimed",
    summary = "obsolete actions", createdAt = time, outputChannels = Array.Empty<string>()
});
var projected = PetBubble.VisibleItems(Snapshot(live, later), expanded, _ => false).Single();
Check(PetBubble.ReplyDetails(projected, true, expanded.Preview(projected), "").Summary == "claimed preview");
var reissued = JsonSerializer.SerializeToElement(new {
    key = "output:claimed", kind = "result", requiresAction = false, outputRequestId = "claimed", outputOffer = 2
});
Check(!expanded.Contains(reissued) && !expanded.Contains(replacement) && !PetBubble.Retains(consumed, reissued));
Check(!PetBubble.UpdateReminders(batch, Snapshot(local[0], replacement), [],
    item => PetSnapshot.IsResultRead(item, ["short"])));
Check(batch.Count == 0);
Check(!PetBubble.UpdateReminders(batch, Snapshot(local[0]), [local[0]], _ => true));
Check(batch.Count == 0);
