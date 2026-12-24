using System;
using System.Collections.Generic;
using System.Linq;
using System.Text.Json;
using System.Windows;
using System.Windows.Automation;
using System.Windows.Controls;
using System.Windows.Controls.Primitives;
using System.Windows.Documents;
using System.Windows.Media;
using System.Windows.Threading;

namespace HH.Desktop.Windows;

internal sealed partial class CompanionWindow
{
    private readonly Popup bubble = new() {
        StaysOpen = true, AllowsTransparency = true
    };
    private readonly DispatcherTimer timeout = new() { Interval = TimeSpan.FromSeconds(12) };
    private readonly OrderedDictionary<string, (JsonElement Item, string? Preview)> reminders = new();
    private readonly TextBlock bubbleText = PanelText("", 13, FontWeights.Normal);
    private readonly Border bubbleStack = new() {
        Background = Brushes.White, CornerRadius = new CornerRadius(24), IsHitTestVisible = false,
        BorderBrush = PanelLine, BorderThickness = new Thickness(1), Margin = new Thickness(21, 14, 21, 2)
    };
    private readonly TextBlock bubbleIcon = PanelText("", 11, FontWeights.Bold, Brushes.White);
    private readonly Border bubbleBadge = new() { Width = 16, Height = 16, CornerRadius = new CornerRadius(8) };
    private readonly TextBlock workTitle = PanelText("", 13, FontWeights.SemiBold);
    private readonly TextBlock workStatus = PanelText("", 13, FontWeights.Normal, PanelMuted);
    private readonly Button bubbleMessage = PanelButton("", 280, 44);
    private readonly PetPopupPress bubblePress = new();
    private readonly Button closeBubble = PanelButton("×", 28, 32);

    private void SetupBubble(Grid anchor)
    {
        bubble.PlacementTarget = anchor;
        bubble.Placement = PlacementMode.Custom;
        bubbleIcon.HorizontalAlignment = HorizontalAlignment.Center;
        bubbleBadge.Child = bubbleIcon;
        bubbleBadge.Margin = new Thickness(0, 1, 6, 0);
        bubbleBadge.VerticalAlignment = VerticalAlignment.Top;
        bubbleText.LineHeight = 18;
        bubbleText.LineStackingStrategy = LineStackingStrategy.BlockLineHeight;
        bubbleText.MaxHeight = 36;
        bubbleText.TextTrimming = TextTrimming.CharacterEllipsis;
        workTitle.TextWrapping = TextWrapping.NoWrap;
        workTitle.TextTrimming = TextTrimming.CharacterEllipsis;
        var lines = new StackPanel { Children = { workTitle, workStatus, bubbleText } };
        bubbleMessage.Content = new DockPanel { Width = 274, Children = { bubbleBadge, lines } };
        bubbleMessage.Click += (_, _) => OpenBubble();
        closeBubble.Click += (_, _) => CloseReminder();
        var card = new Border {
            Width = 330, Background = Brushes.White, BorderBrush = PanelLine, BorderThickness = new Thickness(1),
            CornerRadius = new CornerRadius(28), Padding = new Thickness(12, 5, 8, 5), Margin = new Thickness(8),
            Child = new StackPanel { Orientation = Orientation.Horizontal, Children = { bubbleMessage, closeBubble } },
            Effect = new System.Windows.Media.Effects.DropShadowEffect { BlurRadius = 12, ShadowDepth = 2, Opacity = 0.16 }
        };
        bubble.Child = new Grid { Children = { bubbleStack, card } };
        card.MouseEnter += (_, _) => timeout.Stop();
        card.MouseLeave += (_, _) => UpdateBubbleTimeout();
        timeout.Tick += (_, _) => {
            UpdateBubbleTimeout();
            if (timeout.IsEnabled) CloseReminder();
        };
        bubble.Opened += (_, _) => UpdateBubbleTimeout();
    }

    // A captured mouse never enters the sibling popup in WPF's input tree.
    // Use the same physical hit test for native moves and the expiry check.
    private void UpdateBubbleTimeout()
    {
        var cursor = System.Windows.Forms.Cursor.Position;
        timeout.IsEnabled = bubble.IsOpen && reminders.Count > 0 &&
            !bubblePress.PauseTimeout(bubble.Child, new Point(cursor.X, cursor.Y));
    }

    private void OpenBubble()
    {
        if (reminders.Count == 0) ShowMessages();
        else if (reminders.Count == 1 && pets.Identity is { } identity) {
            var item = reminders.First().Value.Item;
            panel.IsOpen = false;
            DismissBubble();
            OpenMainWindow(PetPage.MainChat, item, identity);
        } else if (reminders.Count > 1) ShowMessages(new PetBubble.Group(reminders.Values));
    }

    private bool HandleCapturedBubbleClick(System.Drawing.Point cursor, bool released)
    {
        if (!bubble.IsOpen || !bubblePress.Handle(new Point(cursor.X, cursor.Y), released, bubbleMessage, closeBubble))
            return false;
        UpdateBubbleTimeout();
        return true;
    }

    private void CloseReminder()
    {
        ClearReminders();
        RefreshBubble();
    }

    private void ClearReminders()
    {
        timeout.Stop();
        bubblePress.Cancel();
        reminders.Clear();
        bubbleText.Inlines.Clear();
    }

    private void DismissBubble()
    {
        ClearReminders();
        bubble.IsOpen = false;
    }

    private bool CanRemind => IsVisible && !Reading && !main.IsMainForeground && !pets.IsMuted && pets.Identity != null;

    internal bool ShowBubble(JsonElement item, string identity, string? preview)
    {
        if (!CanRemind || pets.Identity != identity || pets.IsSeen(item) || !PetBubble.CanDisplay(item)) return false;
        reminders[item.GetProperty("key").GetString()!] = (item, preview);
        RefreshBubble(added: true);
        return true;
    }

    private void RefreshBubble(bool added = false)
    {
        if (!CanRemind && reminders.Count > 0) ClearReminders();
        if (reminders.Count > 0) {
            RenderBubble();
            layout.ShowBubble();
            if (added) {
                bubblePress.Cancel();
                timeout.Stop();
            }
            UpdateBubbleTimeout();
            return;
        }
        timeout.Stop();
        if (!IsVisible || pets.IsMuted || pets.Identity == null || snapshot is not { } current ||
            !surface.ShowWork(current.GetProperty("activeWork").GetArrayLength() > 0)) {
            bubblePress.Cancel();
            bubble.IsOpen = false;
            return;
        }
        var work = current.GetProperty("activeWork").EnumerateArray().Last();
        workTitle.Text = pets.PreviewReplies && work.TryGetProperty("goalId", out _)
            ? work.GetProperty("title").GetString() : appearance?.Name(main.PetLanguage) ?? main.PetText("pet.title");
        workStatus.Text = main.PetText("pet.work");
        workTitle.Visibility = workStatus.Visibility = Visibility.Visible;
        bubbleText.Visibility = bubbleBadge.Visibility = bubbleStack.Visibility = closeBubble.Visibility = Visibility.Collapsed;
        layout.ShowBubble();
    }

    private void RenderBubble()
    {
        workTitle.Visibility = workStatus.Visibility = Visibility.Collapsed;
        bubbleText.Visibility = bubbleBadge.Visibility = closeBubble.Visibility = Visibility.Visible;
        var (item, preview) = PetBubble.Lead(reminders.Values);
        var action = item.GetProperty("requiresAction").GetBoolean();
        var copy = PetBubble.ReplyDetails(item, pets.PreviewReplies, preview,
            InstalledRuntime.AttentionCopy(item, main.PetLanguage).Title);
        bubbleStack.Visibility = reminders.Count > 1 ? Visibility.Visible : Visibility.Collapsed;
        var title = reminders.Count > 1 ? string.Format(main.PetText("pet.newMessages"), reminders.Count) :
            copy.Title.Length > 0 || copy.Summary.Length > 0 ? copy.Title : main.PetText(action ? "pet.action" : "pet.newReply");
        var summary = copy.Summary.Length > 0 ? copy.Summary : main.PetText(reminders.Count > 1 ? "pet.viewMessages" : "pet.openConversation");
        bubbleBadge.Background = action ? Brushes.DarkOrange : Brushes.MediumSeaGreen;
        bubbleIcon.Text = action ? "!" : "✓";
        bubbleText.Inlines.Clear();
        if (title.Length == 0) {
            bubbleText.Inlines.Add(new Run(summary));
        } else {
            bubbleText.Inlines.Add(new Run(title) { FontWeight = FontWeights.SemiBold });
            bubbleText.Inlines.Add(new Run("\n" + summary) { Foreground = PanelMuted });
        }
        AutomationProperties.SetName(closeBubble, main.PetText("pet.closeBubble"));
    }

    private PetBubble.History bubbleHistory = new();

    private void UpdateBubble(JsonElement? next, bool notify)
    {
        if (next == null) {
            bubbleHistory = new();
            DismissBubble();
            return;
        }
        var fresh = bubbleHistory.Receive(next.Value, notify);
        int before = reminders.Count;
        var added = PetBubble.UpdateReminders(reminders, next.Value, fresh, pets.IsSeen);
        if (before != reminders.Count) bubblePress.Cancel();
        RefreshBubble(added);
    }
}
