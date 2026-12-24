using System.Windows;
using System.Windows.Automation;
using System.Windows.Controls;
using System.Windows.Controls.Primitives;
using System.Windows.Input;
using System.Windows.Media;

namespace HH.Desktop.Windows;

internal sealed partial class CompanionWindow
{
    private readonly TextBox draft = new() {
        BorderThickness = new Thickness(0), Background = Brushes.Transparent, Foreground = PanelInk,
        FontSize = 13, VerticalContentAlignment = VerticalAlignment.Center
    };
    private readonly Button tools = PanelButton("+", 24, 24);
    private readonly Button sendChat = PanelButton("↑", 24, 24);
    private readonly TextBlock hint = PanelText("", 13, FontWeights.Normal, PanelMuted);
    private readonly TextBlock sendStatus = PanelText("", 11, FontWeights.Normal, Brushes.Firebrick);
    private PetChat? composer;

    private StackPanel BuildComposer()
    {
        var row = new DockPanel();
        var menu = PetMenu(fromPanel: true);
        tools.ContextMenu = menu;
        tools.Click += (_, _) => {
            menu.PlacementTarget = tools;
            menu.Placement = PlacementMode.Bottom;
            menu.IsOpen = true;
        };
        menu.Opened += (_, _) => panel.StaysOpen = true;
        menu.Closed += (_, _) => panel.StaysOpen = false;
        panel.Closed += (_, _) => { if (menu.IsOpen) menu.IsOpen = false; };
        sendChat.Click += (_, _) => SubmitChat();
        var send = new Border { Child = sendChat, Background = Brushes.RoyalBlue, CornerRadius = new CornerRadius(12),
            VerticalAlignment = VerticalAlignment.Center, Margin = new Thickness(8, 0, 0, 0) };
        DockPanel.SetDock(send, Dock.Right);
        row.Children.Add(new Border { Child = tools, Background = PanelLine, CornerRadius = new CornerRadius(12),
            VerticalAlignment = VerticalAlignment.Center, Margin = new Thickness(0, 0, 6, 0) });
        row.Children.Add(send);
        hint.IsHitTestVisible = false;
        hint.TextWrapping = TextWrapping.NoWrap;
        hint.TextTrimming = TextTrimming.CharacterEllipsis;
        hint.Margin = new Thickness(3, 0, 0, 0);
        row.Children.Add(new Grid { Children = { hint, draft } });
        draft.PreviewMouseDown += (_, _) => {
            // The pet normally declines WM_MOUSEACTIVATE. Only text entry needs keyboard focus.
            if (!IsActive) Activate();
        };
        draft.TextChanged += (_, _) => composer?.Edit(draft.Text);
        draft.KeyDown += (_, e) => {
            if (e.Key != Key.Enter || Keyboard.Modifiers != ModifierKeys.None) return;
            e.Handled = true;
            SubmitChat();
        };
        sendStatus.TextWrapping = TextWrapping.Wrap;
        sendStatus.Visibility = Visibility.Collapsed;
        sendStatus.Background = Brushes.White;
        sendStatus.Padding = new Thickness(8, 4, 8, 4);
        sendStatus.Margin = new Thickness(5, 0, 5, 6);
        return new StackPanel {
            Children = { sendStatus, new Border { Child = row, Background = Brushes.White, BorderBrush = PanelLine,
                BorderThickness = new Thickness(1), CornerRadius = new CornerRadius(20), Height = 40, Padding = new Thickness(7, 0, 7, 0) } }
        };
    }

    private void BindComposer(PetChat? chat)
    {
        if (composer != null) composer.Changed -= RefreshSend;
        composer = chat;
        if (composer != null) composer.Changed += RefreshSend;
        // Undo history must not survive an account switch.
        draft.IsUndoEnabled = false;
        RefreshSend();
        draft.IsUndoEnabled = true;
    }

    private void RefreshComposer(string name)
    {
        hint.Text = string.Format(main.PetText("pet.chatWith"), name);
        AutomationProperties.SetName(draft, hint.Text);
        AutomationProperties.SetName(tools, main.PetText("pet.more"));
        tools.ToolTip = main.PetText("pet.more");
        AutomationProperties.SetName(sendChat, main.PetText("pet.send"));
        sendChat.ToolTip = main.PetText("pet.send");
        RefreshSend();
    }

    private void RefreshSend()
    {
        var text = composer?.Draft ?? "";
        if (draft.Text != text) draft.Text = text;
        sendStatus.Text = composer?.Error switch {
            PetSendError.NotSent => main.PetText("pet.sendNotSent"),
            PetSendError.Rejected => main.PetText("pet.sendRejected"),
            PetSendError.Unconfirmed => main.PetText("pet.sendUnconfirmed"),
            _ => ""
        };
        sendStatus.Visibility = sendStatus.Text.Length == 0 ? Visibility.Collapsed : Visibility.Visible;
        hint.Visibility = text.Length == 0 ? Visibility.Visible : Visibility.Collapsed;
        draft.IsEnabled = composer is { Sending: false } && pets.Identity != null;
        sendChat.IsEnabled = draft.IsEnabled && !string.IsNullOrWhiteSpace(draft.Text);
        sendChat.Content = composer?.Sending == true ? "…" : "↑";
        sendChat.Foreground = Brushes.White;
        if (sendChat.Parent is Border send) send.Opacity = sendChat.IsEnabled ? 1 : 0.4;
    }

    private async void SubmitChat()
    {
        if (pets.Identity is not { } expected || !sendChat.IsEnabled || composer != pets.Chat) return;
        var chat = composer;
        if (await pets.SendChat(expected) && chat == composer && surface == PetSurface.Composer && panel.IsOpen && !panel.StaysOpen)
            draft.Focus();
    }
}
