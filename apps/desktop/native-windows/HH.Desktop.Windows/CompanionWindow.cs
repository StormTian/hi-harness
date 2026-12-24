using System;
using System.Collections.Generic;
using System.ComponentModel;
using System.Windows.Controls.Primitives;
using System.IO;
using System.Linq;
using System.Runtime.InteropServices;
using System.Text.Json;
using System.Threading;
using System.Threading.Tasks;
using System.Windows;
using System.Windows.Controls;
using System.Windows.Documents;
using System.Windows.Input;
using System.Windows.Interop;
using System.Windows.Media;
using System.Windows.Media.Imaging;
using System.Windows.Threading;
using Forms = System.Windows.Forms;

namespace HH.Desktop.Windows;

internal sealed partial class CompanionWindow : Window
{
    private static readonly Brush PanelInk = new SolidColorBrush(Color.FromRgb(43, 54, 71));
    private static readonly Brush PanelMuted = new SolidColorBrush(Color.FromRgb(122, 130, 143));
    private static readonly Brush PanelLine = new SolidColorBrush(Color.FromArgb(20, 43, 54, 71));
    private static readonly Brush PanelWhite = new SolidColorBrush(Color.FromArgb(217, 255, 255, 255));
    private readonly System.Windows.Controls.Image sprite = new() { IsHitTestVisible = false };
    private readonly ScaleTransform pointerScale = new(1, 1);
    private readonly TextBlock badge = new() { Foreground = Brushes.White, Margin = new Thickness(4,0,4,0) };
    private readonly Border counter;
    private readonly DispatcherTimer animation = new();
    private readonly DispatcherTimer hoverExit = new() { Interval = TimeSpan.FromMilliseconds(250) };
    private bool pointerInside;
    private readonly string preference;
    private readonly DesktopWindow main;
    private readonly WindowsPets pets;
    private readonly TextBlock label = new() { TextTrimming = TextTrimming.CharacterEllipsis };
    private readonly System.Windows.Shapes.Ellipse labelDot = new() {
        Width = 5, Height = 5, Margin = new Thickness(0, 0, 5, 0), VerticalAlignment = VerticalAlignment.Center
    };
    private readonly Border labelPill;
    private readonly Popup panel = new() {
        Placement = PlacementMode.Custom, StaysOpen = false, AllowsTransparency = true
    };
    private readonly Border actions;
    private readonly TextBlock unread = PanelText("", 9, FontWeights.Bold, Brushes.White);
    private readonly PetPopupLayout layout;
    private readonly ScrollViewer panelList = new() {
        VerticalScrollBarVisibility = ScrollBarVisibility.Auto,
        HorizontalScrollBarVisibility = ScrollBarVisibility.Disabled
    };
    private readonly StackPanel input;
    private PetSurface surface;
    private PetBubble.Group? expanded;
    private readonly StackPanel rows = new();
    private sealed record ApprovalRow(PetApproval Approval, TextBlock Caption, Button Allow, TextBlock Status);
    private readonly List<ApprovalRow> approvalRows = new();
    private CancellationTokenSource? lookup;
    private bool covered;
    internal bool Reading => surface.Reading();
    internal bool PanelOpen => panel.IsOpen;
    private HwndSource? panelSource;
    private JsonElement? snapshot;
    private PetAppearance? appearance;
    private PetAppearance.Frame[] clip = Array.Empty<PetAppearance.Frame>();
    private System.Drawing.Point press, lastClick;
    private long? lastClickAt;
    private RectI initial;
    private sealed record Position(int X, int Y);
    private string state = "idle";
    private int index;
    private bool dragging;
    private BitmapSource? lookFrame;
    private IntPtr handle;
    private Position? saved;

    [DllImport("user32.dll")] private static extern bool SetWindowPos(IntPtr hwnd, IntPtr after, int x, int y, int cx, int cy, uint flags);
    [DllImport("user32.dll")] private static extern IntPtr GetWindow(IntPtr hwnd, uint command);
    [DllImport("user32.dll")] private static extern IntPtr WindowFromPoint(System.Drawing.Point point);
    [DllImport("user32.dll")] private static extern IntPtr GetAncestor(IntPtr hwnd, uint flags);
    [DllImport("user32.dll")] private static extern bool GetWindowRect(IntPtr hwnd, out RectI bounds);
    [StructLayout(LayoutKind.Sequential)] private struct RectI { public int Left, Top, Right, Bottom; }

    internal CompanionWindow(string data, DesktopWindow main, WindowsPets pets)
    {
        this.main = main;
        this.pets = pets;
        preference = Path.Combine(data, "pet-position.json");
        if (File.Exists(preference))
        {
            try { saved = JsonSerializer.Deserialize<Position>(File.ReadAllBytes(preference)); }
            catch (JsonException) { /* Reposition an unreadable preference within the current work area. */ }
        }
        Width = Height = 104;
        WindowStyle = WindowStyle.None; AllowsTransparency = true; Background = Brushes.Transparent;
        ResizeMode = ResizeMode.NoResize; ShowInTaskbar = false; ShowActivated = false; Focusable = false; Topmost = true;
        Title = main.PetText("pet.title");
        counter = new Border { Child = badge, Background = Brushes.IndianRed, CornerRadius = new CornerRadius(8),
            HorizontalAlignment = HorizontalAlignment.Right, VerticalAlignment = VerticalAlignment.Top, Visibility = Visibility.Collapsed };
        // Layered windows pass fully transparent pixels to the window underneath.
        var grid = new Grid { Background = new SolidColorBrush(Color.FromArgb(1, 0, 0, 0)) };
        grid.Cursor = Cursors.Hand;
        sprite.RenderTransformOrigin = new Point(0.5, 0.5);
        sprite.RenderTransform = pointerScale;
        grid.RowDefinitions.Add(new RowDefinition());
        grid.RowDefinitions.Add(new RowDefinition { Height = GridLength.Auto });
        var labelContent = new StackPanel { Orientation = Orientation.Horizontal };
        label.Foreground = PanelInk;
        label.FontWeight = FontWeights.Medium;
        labelContent.Children.Add(labelDot);
        labelContent.Children.Add(label);
        labelPill = new Border { Child = labelContent, Background = PanelWhite, CornerRadius = new CornerRadius(12),
            Padding = new Thickness(9, 4, 9, 4), HorizontalAlignment = HorizontalAlignment.Center };
        actions = BuildActions();
        var controls = new Viewbox {
            Child = actions, StretchDirection = StretchDirection.DownOnly, MaxHeight = 32
        };
        Grid.SetRow(controls, 1);
        grid.Children.Add(controls);
        Grid.SetRow(labelPill, 1);
        grid.Children.Add(sprite); grid.Children.Add(counter); grid.Children.Add(labelPill);
        Content = grid;
        grid.ContextMenu = PetMenu();
        SetupBubble(grid);
        panel.PlacementTarget = grid;
        input = BuildComposer();
        panel.Child = BuildPanel();
        layout = new PetPopupLayout(this, panel, bubble, panelList, () => surface);
        MouseEnter += (_, e) => {
            hoverExit.Stop();
            pointerInside = true;
            RefreshLabel();
            FollowPointer(e.GetPosition(sprite));
        };
        MouseLeave += (_, _) => hoverExit.Start();
        hoverExit.Tick += (_, _) => {
            hoverExit.Stop();
            pointerInside = false;
            RefreshLabel();
            ResetPointer();
        };
        pets.Changed += RefreshAppearance;
        pets.AttentionChanged += Update;
        pets.ApprovalChanged += RefreshApprovals;
        RefreshAppearance();
        Update(pets.Attention);
        SourceInitialized += (_, _) => {
            handle = new WindowInteropHelper(this).Handle;
            HwndSource.FromHwnd(handle).AddHook(MouseActivate);
            Place();
        };
        DpiChanged += (_, _) => { if (!dragging) Dispatcher.BeginInvoke(Place); };
        panel.Opened += (_, _) => {
            main.ReportPetPanel();
            panelSource = PresentationSource.FromVisual(panel.Child) as HwndSource;
            panelSource?.AddHook(PanelMouse);
            RefreshLabel();
        };
        panel.Closed += (_, _) => {
            if (panelSource is { IsDisposed: false }) panelSource.RemoveHook(PanelMouse);
            panelSource = null;
            surface = PetSurface.Closed;
            // Let a click that opens a conversation queue its navigation before reads resume.
            Dispatcher.InvokeAsync(main.ReportPetPanel, DispatcherPriority.Background);
            bubblePress.Cancel();
            RefreshBubble();
            ClearPanel();
            expanded = null;
            lastClickAt = null;
            RefreshLabel();
        };
        IsVisibleChanged += (_, _) => {
            if (!IsVisible) { panel.IsOpen = false; DismissBubble(); }
            Restart();
        };
        animation.Tick += (_, _) => Advance();
        SystemParameters.StaticPropertyChanged += SettingsChanged;
        // A press only becomes a click when it ends without dragging.
        grid.MouseLeftButtonDown += (_, e) => {
            if (!GetWindowRect(handle, out initial)) return;
            e.Handled = true;
            press = Forms.Cursor.Position;
            dragging = false;
            grid.CaptureMouse();
            ResetPointer();
        };
        grid.MouseMove += (_, e) => {
            if (!grid.IsMouseCaptured) { FollowPointer(e.GetPosition(sprite)); return; }
            var cursor = Forms.Cursor.Position;
            int dx = cursor.X - press.X, dy = cursor.Y - press.Y;
            if (!dragging && Math.Abs(dx) < Forms.SystemInformation.DragSize.Width / 2 &&
                Math.Abs(dy) < Forms.SystemInformation.DragSize.Height / 2) return;
            dragging = true;
            lastClickAt = null;
            panel.IsOpen = false;
            Move(initial.Left + dx, initial.Top + dy, Forms.Screen.FromPoint(cursor));
        };
        grid.LostMouseCapture += (_, _) => ResetPointer();
        grid.MouseLeftButtonUp += (_, e) => {
            if (!grid.IsMouseCaptured) return;
            e.Handled = true;
            grid.ReleaseMouseCapture();
            if (dragging) {
                dragging = false;
                if (!GetWindowRect(handle, out var placed)) return;
                saved = new(placed.Left, placed.Top);
                File.WriteAllBytes(preference + ".tmp", JsonSerializer.SerializeToUtf8Bytes(saved));
                File.Move(preference + ".tmp", preference, true);
            } else if (IsDoubleClick(press)) {
                lastClickAt = null;
                panel.IsOpen = false;
                OpenMainWindow(PetPage.MainChat);
            } else {
                lastClick = press;
                lastClickAt = Environment.TickCount64;
                if (panel.IsOpen) panel.IsOpen = false;
                else ShowComposer();
            }
            if (IsMouseOver) FollowPointer(e.GetPosition(sprite));
        };
    }

    private bool IsDoubleClick(System.Drawing.Point point) =>
        lastClickAt is long previous &&
        Environment.TickCount64 - previous <= Forms.SystemInformation.DoubleClickTime &&
        Math.Abs(point.X - lastClick.X) <= Forms.SystemInformation.DoubleClickSize.Width / 2 &&
        Math.Abs(point.Y - lastClick.Y) <= Forms.SystemInformation.DoubleClickSize.Height / 2;

    private IntPtr PanelMouse(IntPtr hwnd, int message, IntPtr wParam, IntPtr lParam, ref bool handled)
    {
        // WPF routes moves and clicks outside the panel to the capture owner.
        const int mouseMove = 0x0200;
        if (message == mouseMove && reminders.Count > 0) UpdateBubbleTimeout();
        const int leftButtonDown = 0x0201, leftButtonUp = 0x0202, leftButtonDoubleClick = 0x0203;
        if (message is not (leftButtonDown or leftButtonDoubleClick or leftButtonUp)) return IntPtr.Zero;
        var point = Forms.Cursor.Position;
        if (HandleCapturedBubbleClick(point, message == leftButtonUp)) {
            handled = true;
            return IntPtr.Zero;
        }
        if (message == leftButtonUp) return IntPtr.Zero;
        if (GetAncestor(WindowFromPoint(point), 2) != handle || !IsDoubleClick(point)) return IntPtr.Zero;
        handled = true;
        lastClickAt = null;
        Dispatcher.BeginInvoke(() => {
            panel.IsOpen = false;
            OpenMainWindow(PetPage.MainChat);
        });
        return IntPtr.Zero;
    }

    private Border BuildActions()
    {
        Button Action(string glyph, string key, bool messages) {
            var icon = PanelText(glyph, 16, FontWeights.Normal);
            icon.FontFamily = new FontFamily("Segoe MDL2 Assets");
            var button = PanelButton(icon, 36, 30);
            void RefreshAction() {
                var text = main.PetText(messages && BellOpensMainChat ? "pet.openMainConversation" : key);
                button.ToolTip = text;
                System.Windows.Automation.AutomationProperties.SetName(button, text);
            }
            button.ToolTipOpening += (_, _) => RefreshAction();
            button.IsVisibleChanged += (_, _) => RefreshAction();
            RefreshAction();
            button.Click += (_, _) => {
                if (messages) ShowMessages();
                else ShowComposer();
            };
            return button;
        }
        var bell = Action("\uEA8F", "pet.viewMessages", true);
        unread.TextAlignment = TextAlignment.Center;
        var count = new Border {
            Background = Brushes.MediumSeaGreen, CornerRadius = new CornerRadius(8), IsHitTestVisible = false,
            MinWidth = 15, Height = 15, Padding = new Thickness(2, 0, 2, 0), Child = unread,
            BorderBrush = Brushes.White, BorderThickness = new Thickness(1),
            HorizontalAlignment = HorizontalAlignment.Right, VerticalAlignment = VerticalAlignment.Top
        };
        count.SetBinding(VisibilityProperty, new System.Windows.Data.Binding(nameof(Visibility)) { Source = unread });
        return new Border {
            Background = Brushes.White, CornerRadius = new CornerRadius(16), Padding = new Thickness(4, 0, 4, 0),
            BorderBrush = PanelLine, BorderThickness = new Thickness(1),
            Child = new StackPanel { Orientation = Orientation.Horizontal, Children = {
                Action("\uE70F", "pet.compose", false),
                new Border { Background = PanelLine, Width = 1, Height = 16 },
                new Grid { Children = { bell, count } }
            } }
        };
    }

    private void ShowComposer()
    {
        RefreshComposer(appearance?.Name(main.PetLanguage) ?? main.PetText("pet.title"));
        ShowSurface(PetSurface.Composer);
    }

    private bool BellOpensMainChat => PetBubble.InboxIsEmpty(snapshot, pets.IsResultRead);

    private void ShowMessages(PetBubble.Group? group = null)
    {
        if (group == null && BellOpensMainChat) {
            panel.IsOpen = false;
            OpenMainWindow(PetPage.MainChat);
            return;
        }
        ShowSurface(group == null ? PetSurface.Inbox : PetSurface.Stack, group);
    }

    private void ShowSurface(PetSurface next, PetBubble.Group? group = null)
    {
        surface = next;
        expanded = group;
        HideUsage();
        var listing = next is PetSurface.Inbox or PetSurface.Stack;
        panelList.Content = next == PetSurface.Usage ? usage : rows;
        panelList.Visibility = next == PetSurface.Composer ? Visibility.Collapsed : Visibility.Visible;
        input.Visibility = next == PetSurface.Composer ? Visibility.Visible : Visibility.Collapsed;
        if (listing) {
            DismissBubble();
            RenderPanel();
        } else {
            ClearPanel();
            RefreshBubble();
        }
        if (next == PetSurface.Usage) _ = ShowUsage();
        if (next != PetSurface.Composer) panelList.ScrollToTop();
        layout.ShowPanel();
        if (next == PetSurface.Composer && draft.IsEnabled) { Activate(); draft.Focus(); }
        else panel.Child.Focus();
    }

    private Border BuildPanel()
    {
        var card = new Border {
            Width = PetPopupLayout.PanelWidth, Focusable = true, FocusVisualStyle = null,
            Child = new Grid { Children = { panelList, input } }
        };
        card.PreviewKeyDown += (_, e) => {
            if (e.Key != Key.Escape) return;
            panel.IsOpen = false;
            e.Handled = true;
        };
        SetupUsage();
        return card;
    }

    private static TextBlock PanelText(string text, double size, FontWeight weight, Brush? color = null) => new() {
        Text = text, FontSize = size, FontWeight = weight, Foreground = color ?? PanelInk,
        VerticalAlignment = VerticalAlignment.Center, TextWrapping = TextWrapping.Wrap
    };

    private static Button PanelButton(object content, double width, double height, bool footer = false)
    {
        var border = new FrameworkElementFactory(typeof(Border));
        border.Name = "Chrome";
        border.SetValue(Border.CornerRadiusProperty, new CornerRadius(footer ? 23 : 9));
        border.SetValue(Border.BackgroundProperty, footer ? PanelWhite : Brushes.Transparent);
        if (footer) {
            border.SetValue(Border.BorderBrushProperty, PanelLine);
            border.SetValue(Border.BorderThicknessProperty, new Thickness(1));
            border.SetValue(Border.PaddingProperty, new Thickness(15, 0, 15, 0));
        }
        var presenter = new FrameworkElementFactory(typeof(ContentPresenter));
        presenter.SetValue(VerticalAlignmentProperty, VerticalAlignment.Center);
        presenter.SetValue(HorizontalAlignmentProperty, footer ? HorizontalAlignment.Stretch : HorizontalAlignment.Center);
        border.AppendChild(presenter);
        var template = new ControlTemplate(typeof(Button)) { VisualTree = border };
        var hover = new Trigger { Property = IsMouseOverProperty, Value = true };
        hover.Setters.Add(new Setter(Border.BackgroundProperty, PanelLine, "Chrome"));
        template.Triggers.Add(hover);
        return new Button { Content = content, Width = width, Height = height, Template = template,
            Foreground = PanelInk, FontSize = 17 };
    }

    internal void RefreshAppearance()
    {
        if (surface == PetSurface.Usage && usageIdentity != pets.Identity) panel.IsOpen = false;
        var chat = pets.Identity == null ? null : pets.Chat;
        if (composer != chat) {
            BindComposer(chat);
            panel.IsOpen = false;
            DismissBubble();
        }
        Title = main.PetText("pet.title");
        var size = 104 * pets.Scale;
        var textScale = Math.Min(1, pets.Scale);
        label.FontSize = Math.Max(6, 11 * textScale);
        Width = size;
        Height = size + Math.Max(17, 32 * textScale);
        if (appearance != pets.Appearance) { appearance = pets.Appearance; Restart(); }
        RefreshLabel();
        if (handle != IntPtr.Zero && !dragging) Dispatcher.BeginInvoke(Place);
    }

    private void RefreshLabel()
    {
        var hovered = pointerInside && !panel.IsOpen;
        actions.Visibility = hovered ? Visibility.Visible : Visibility.Hidden;
        labelDot.Fill = snapshot == null ? PanelMuted : Brushes.MediumSeaGreen;
        label.Text = state switch {
            "waiting" => main.PetText("pet.action"),
            "working" => main.PetText("pet.work"),
            _ when counter.Visibility == Visibility.Visible => main.PetText("pet.result"),
            _ => appearance!.Name(main.PetLanguage)
        };
        labelPill.Visibility = pets.LabelAutoHide || pointerInside || panel.IsOpen ? Visibility.Hidden : Visibility.Visible;
        counter.Opacity = hovered ? 0 : 1;
    }

    private void ClearPanel()
    {
        lookup?.Cancel();
        lookup?.Dispose();
        lookup = null;
        approvalRows.Clear();
        rows.Children.Clear();
    }

    private async Task LoadApprovals(string identity, CancellationToken token)
    {
        // Do not put request details in notification previews or the read ledger.
        foreach (var group in approvalRows.GroupBy(row => row.Approval.Lookup)) {
            if (token.IsCancellationRequested) return;
            JsonElement result;
            try { result = await pets.ApprovalRequest(group.First().Approval, identity, token); }
            catch (Exception) { continue; } // Older gateways retain the review action.
            if (token.IsCancellationRequested || pets.Identity != identity) return;
            foreach (var row in group) {
                if (row.Approval.Context(result, main.PetLanguage == "en") is not { } context) continue;
                row.Caption.Text = context;
                row.Caption.Foreground = PanelInk;
                row.Allow.Click += async (_, _) => {
                    if (!token.IsCancellationRequested && panel.IsOpen)
                        await pets.ConfirmOnce(row.Approval, identity);
                };
                if (pets.ApprovalStatus(row.Approval) == null) row.Allow.Visibility = Visibility.Visible;
            }
        }
    }

    private void RefreshApprovals()
    {
        foreach (var row in approvalRows) {
            row.Allow.IsEnabled = pets.Confirming == null;
            if (pets.ApprovalStatus(row.Approval) is not { } status) continue;
            row.Allow.Visibility = Visibility.Collapsed;
            row.Status.Text = main.PetText(status);
            row.Status.Foreground = status == "pet.unconfirmed" ? Brushes.Firebrick : PanelMuted;
            row.Status.Visibility = Visibility.Visible;
        }
    }

    private void RenderPanel()
    {
        ClearPanel();
        void Empty(string message, string icon) {
            var state = new StackPanel { Margin = new Thickness(0, 8, 0, 8) };
            var glyph = PanelText(icon, 24, FontWeights.Light, Brushes.SteelBlue);
            glyph.FontFamily = new FontFamily("Segoe MDL2 Assets");
            glyph.HorizontalAlignment = HorizontalAlignment.Center;
            var caption = PanelText(main.PetText(message), 12, FontWeights.Normal);
            caption.TextAlignment = TextAlignment.Center;
            caption.Margin = new Thickness(0, 12, 0, 0);
            state.Children.Add(glyph);
            state.Children.Add(caption);
            rows.Children.Add(new Border {
                Child = state, Background = Brushes.White, CornerRadius = new CornerRadius(18),
                BorderBrush = PanelLine, BorderThickness = new Thickness(1)
            });
        }
        Border ItemCard(UIElement child) => new() {
            Child = child, Background = PanelWhite, BorderBrush = PanelLine, BorderThickness = new Thickness(1),
            CornerRadius = new CornerRadius(14), Padding = new Thickness(14, 10, 14, 10), Margin = new Thickness(0, 0, 0, 6)
        };
        if (snapshot is not { } current) { Empty("pet.unavailable", "\uE871"); return; }
        var work = current.GetProperty("activeWork").EnumerateArray().ToArray();
        var running = current.GetProperty("runningCount").GetInt32();
        var queued = current.GetProperty("queuedCount").GetInt32();
        var identity = pets.Identity;
        foreach (var item in PetBubble.VisibleItems(current, expanded, pets.IsResultRead)) {
            var content = new StackPanel { Margin = new Thickness(0, 10, 0, 10), MinHeight = 32 };
            var (title, summary) = InstalledRuntime.AttentionCopy(item, main.PetLanguage);
            var kind = item.GetProperty("kind").GetString();
            var isApproval = kind == "approval";
            var caption = PanelText(summary ?? "", 12, FontWeights.Normal, PanelMuted);
            if (kind == "result") {
                var copy = PetBubble.ReplyDetails(item, true, expanded?.Preview(item) ?? summary, title);
                var text = PanelText("", 13, FontWeights.Normal);
                if (copy.Title.Length > 0) text.Inlines.Add(new Run(copy.Title + "\n") { FontWeight = FontWeights.SemiBold });
                text.Inlines.Add(new Run(copy.Summary.Length == 0 ? main.PetText("pet.newReply") : copy.Summary) {
                    Foreground = copy.Title.Length > 0 ? PanelMuted : PanelInk
                });
                text.LineHeight = 18;
                text.MaxHeight = 54;
                text.TextTrimming = TextTrimming.CharacterEllipsis;
                var check = PanelText("✓", 10, FontWeights.Bold, Brushes.White);
                check.TextAlignment = TextAlignment.Center;
                var statusIcon = new Border {
                    Child = check, Background = Brushes.MediumSeaGreen, CornerRadius = new CornerRadius(8),
                    Width = 16, Height = 16, VerticalAlignment = VerticalAlignment.Top, Margin = new Thickness(0, 1, 7, 0)
                };
                content.Children.Add(new DockPanel { Children = { statusIcon, text } });
                title = text.Text;
            } else {
                if (isApproval) content.Children.Add(PanelText(PetApproval.Source(item, main.PetLanguage == "en"), 11, FontWeights.Normal, PanelMuted));
                content.Children.Add(PanelText(title, 13, FontWeights.Medium));
                if (isApproval || !string.IsNullOrWhiteSpace(summary)) {
                    caption.Margin = new Thickness(0, 4, 0, 0);
                    content.Children.Add(caption);
                }
            }
            var message = PanelButton(content, double.NaN, double.NaN, footer: true);
            message.Margin = new Thickness(0, 0, 0, 6);
            System.Windows.Automation.AutomationProperties.SetName(message, title);
            message.Click += (_, _) => {
                panel.IsOpen = false;
                if (identity == null || identity != pets.Identity) return;
                // Only a confirmed foreground conversation marks its items seen.
                OpenMainWindow(PetPage.MainChat, item, identity);
            };
            if (!isApproval) { rows.Children.Add(message); continue; }
            var card = new StackPanel();
            var review = PanelText(main.PetText("pet.review") + " ↗", 12, FontWeights.Medium, Brushes.SteelBlue);
            review.Margin = new Thickness(0, 6, 0, 0);
            content.Children.Add(review);
            System.Windows.Automation.AutomationProperties.SetName(message, title + " " + review.Text);
            card.Children.Add(message);
            if (identity != null && PetApproval.FromItem(item) is { } approval) {
                var status = PanelText("", 12, FontWeights.Medium, PanelMuted);
                status.Visibility = Visibility.Collapsed;
                var allow = new Button { Content = main.PetText("pet.approve"), Visibility = Visibility.Collapsed,
                    HorizontalAlignment = HorizontalAlignment.Right, Padding = new Thickness(12, 5, 12, 5),
                    Background = Brushes.SteelBlue, Foreground = Brushes.White, BorderThickness = new Thickness(0) };
                approvalRows.Add(new(approval, caption, allow, status));
                card.Children.Add(allow);
                card.Children.Add(status);
            }
            rows.Children.Add(ItemCard(card));
        }
        if (identity != null && approvalRows.Count > 0) {
            RefreshApprovals();
            lookup = new();
            _ = LoadApprovals(identity, lookup.Token);
        }
        if (expanded != null) {
            if (rows.Children.Count == 0) panel.IsOpen = false;
            return;
        }
        if (PetSnapshot.HasWork(current)) {
            var content = new StackPanel();
            var section = PanelText(main.PetText("pet.work") + "   " + running, 11, FontWeights.Medium, PanelMuted);
            content.Children.Add(section);
            foreach (var item in work) {
                bool goal = item.TryGetProperty("goalId", out _);
                var row = new DockPanel { Margin = new Thickness(0, 7, 0, 0) };
                var glyph = PanelText(goal ? "\uE73A" : "\uE8F2", 15, FontWeights.Normal);
                glyph.FontFamily = new FontFamily("Segoe MDL2 Assets");
                glyph.HorizontalAlignment = HorizontalAlignment.Center;
                var icon = new Border { Width = 27, Height = 27, CornerRadius = new CornerRadius(14),
                    Background = PanelLine, Child = glyph, Margin = new Thickness(0, 8, 8, 0) };
                DockPanel.SetDock(icon, Dock.Left);
                row.Children.Add(icon);
                var title = goal ? "Goal · " + item.GetProperty("title").GetString() : main.PetText("pet.openMainTitle");
                row.Children.Add(PanelText(title, 12, FontWeights.SemiBold));
                content.Children.Add(row);
            }
            if (queued > 0) content.Children.Add(PanelText(main.PetText("pet.queued") + " · " + queued, 11, FontWeights.Normal, PanelMuted));
            rows.Children.Add(ItemCard(content));
        }
        if (rows.Children.Count == 0) Empty("pet.empty", "\uE73E");
    }

    private ContextMenu PetMenu(bool fromPanel = false)
    {
        var menu = new ContextMenu();
        if (!SystemParameters.HighContrast) StylePetMenu(menu);
        var chat = new MenuItem();
        var inbox = new MenuItem();
        var quotas = new MenuItem();
        var mute = new MenuItem();
        var previews = new MenuItem();
        var manage = new MenuItem();
        var hide = new MenuItem();
        menu.Items.Add(chat);
        menu.Items.Add(inbox);
        menu.Items.Add(quotas);
        menu.Items.Add(mute);
        menu.Items.Add(previews);
        menu.Items.Add(manage);
        menu.Items.Add(hide);
        string? identity = null;
        bool resume = false;
        menu.Opened += (_, _) => {
            lastClickAt = null;
            if (!fromPanel) panel.IsOpen = false;
            identity = pets.Identity;
            resume = pets.IsMuted;
            chat.Header = main.PetText("pet.openMainConversation");
            inbox.Header = main.PetText("pet.viewMessages");
            quotas.Header = main.PetText("pet.usage");
            mute.Header = main.PetText(resume ? "pet.resume" : "pet.mute");
            mute.IsEnabled = identity != null;
            previews.Header = main.PetText(pets.PreviewReplies ? "pet.hidePreviews" : "pet.previewReplies");
            previews.IsEnabled = identity != null;
            manage.Header = main.PetText("pet.manage");
            hide.Header = main.PetText("tray.hidePet");
        };
        inbox.Click += (_, _) => ShowMessages();
        quotas.Click += (_, _) => ShowSurface(PetSurface.Usage);
        chat.Click += (_, _) => { panel.IsOpen = false; OpenMainWindow(PetPage.MainChat); };
        manage.Click += (_, _) => { panel.IsOpen = false; OpenMainWindow(PetPage.Settings); };
        void SetPreference(object sender, RoutedEventArgs args) {
            if (identity == null || identity != pets.Identity) return;
            try {
                if (sender == previews) pets.SetPreviewReplies(!pets.PreviewReplies);
                else pets.SetMuted(!resume);
                DismissBubble();
                RefreshBubble();
            } catch (Exception error) when (error is IOException or UnauthorizedAccessException) {
                MessageBox.Show(this, main.PetText("pet.preferenceSaveFailed"), Title);
            }
        }
        mute.Click += SetPreference;
        previews.Click += SetPreference;
        hide.Click += (_, _) => main.SetPetVisibility(false);
        return menu;
    }

    private static void StylePetMenu(ContextMenu menu)
    {
        var surface = new FrameworkElementFactory(typeof(Border));
        surface.SetValue(Border.BackgroundProperty, Brushes.White);
        surface.SetValue(Border.BorderBrushProperty, PanelLine);
        surface.SetValue(Border.BorderThicknessProperty, new Thickness(1));
        surface.SetValue(Border.CornerRadiusProperty, new CornerRadius(12));
        surface.SetValue(Border.PaddingProperty, new Thickness(5));
        surface.SetValue(MarginProperty, new Thickness(8));
        surface.SetValue(EffectProperty, new System.Windows.Media.Effects.DropShadowEffect {
            Color = Color.FromRgb(43, 54, 71), BlurRadius = 13, ShadowDepth = 2, Opacity = 0.21
        });
        surface.AppendChild(new FrameworkElementFactory(typeof(ItemsPresenter)));
        menu.Template = new ControlTemplate(typeof(ContextMenu)) { VisualTree = surface };

        var row = new FrameworkElementFactory(typeof(Border));
        row.Name = "Row";
        row.SetValue(Border.BackgroundProperty, Brushes.Transparent);
        row.SetValue(Border.CornerRadiusProperty, new CornerRadius(7));
        row.SetValue(Border.PaddingProperty, new Thickness(12, 6, 12, 6));
        row.SetValue(MinHeightProperty, 32.0);
        row.SetValue(MinWidthProperty, 148.0);
        var caption = new FrameworkElementFactory(typeof(ContentPresenter));
        caption.SetValue(ContentPresenter.ContentSourceProperty, "Header");
        caption.SetValue(VerticalAlignmentProperty, VerticalAlignment.Center);
        caption.SetValue(TextElement.ForegroundProperty, PanelInk);
        row.AppendChild(caption);
        var template = new ControlTemplate(typeof(MenuItem)) { VisualTree = row };
        var highlight = new Trigger { Property = MenuItem.IsHighlightedProperty, Value = true };
        highlight.Setters.Add(new Setter(Border.BackgroundProperty,
            new SolidColorBrush(Color.FromRgb(234, 242, 253)), "Row"));
        template.Triggers.Add(highlight);
        var disabled = new Trigger { Property = IsEnabledProperty, Value = false };
        disabled.Setters.Add(new Setter(OpacityProperty, 0.45, "Row"));
        template.Triggers.Add(disabled);
        var items = new Style(typeof(MenuItem));
        items.Setters.Add(new Setter(Control.FontSizeProperty, 13.0));
        items.Setters.Add(new Setter(Control.TemplateProperty, template));
        menu.ItemContainerStyle = items;
    }

    private void OpenMainWindow(PetPage page, JsonElement? item = null, string? identity = null)
    {
        if (item is { } target && identity != null) main.OpenPetAttention(target, identity, PlaceMainWindow);
        else main.OpenPetPage(page, PlaceMainWindow);
        if (!main.IsActive)
        {
            // A non-activating pet can receive the click while another app owns the foreground.
            // Raise the restored window for this click without leaving it permanently on top.
            main.Topmost = true;
            main.Topmost = false;
            main.Activate();
        }
    }

    private void PlaceMainWindow()
    {
        var screen = Forms.Screen.FromHandle(handle);
        var mainHandle = new WindowInteropHelper(main).Handle;
        if (Forms.Screen.FromHandle(mainHandle).DeviceName != screen.DeviceName)
        {
            bool maximized = main.WindowState == WindowState.Maximized;
            main.WindowState = WindowState.Normal;
            if (GetWindowRect(mainHandle, out var bounds))
            {
                var area = screen.WorkingArea;
                var x = area.Left + Math.Max(0, (area.Width - (bounds.Right - bounds.Left)) / 2);
                var y = area.Top + Math.Max(0, (area.Height - (bounds.Bottom - bounds.Top)) / 2);
                SetWindowPos(mainHandle, IntPtr.Zero, x, y, 0, 0, 0x15);
            }
            if (maximized) main.WindowState = WindowState.Maximized;
        }
    }

    private static IntPtr MouseActivate(IntPtr hwnd, int message, IntPtr wParam, IntPtr lParam, ref bool handled)
    {
        if (message != 0x0021) return IntPtr.Zero; // WM_MOUSEACTIVATE
        handled = true;
        return new IntPtr(3); // MA_NOACTIVATE preserves the foreground application during drag.
    }

    private void Place()
    {
        var screen = saved == null ? Forms.Screen.FromPoint(Forms.Cursor.Position) :
            Forms.Screen.FromPoint(new(saved.X,saved.Y));
        Move(saved?.X ?? screen.WorkingArea.Right - 128, saved?.Y ?? screen.WorkingArea.Bottom - 128,screen);
    }
    private void Move(int x, int y, Forms.Screen screen)
    {
        if (!GetWindowRect(handle, out var rect)) return;
        var area = screen.WorkingArea;
        SetWindowPos(handle, IntPtr.Zero, Math.Clamp(x,area.Left,Math.Max(area.Left,area.Right - (rect.Right-rect.Left))),
            Math.Clamp(y,area.Top,Math.Max(area.Top,area.Bottom - (rect.Bottom-rect.Top))),0,0,0x15);
    }
    private void Update(JsonElement? next, bool notify = false, bool readChanged = false)
    {
        var changed = readChanged || PetSnapshot.Changed(snapshot, next);
        snapshot = next;
        if (covered && IsVisible && !Covered()) Restart();
        var items = next?.GetProperty("items");
        UpdateBubble(next, notify);
        if (changed && surface is PetSurface.Inbox or PetSurface.Stack) RenderPanel();
        int unreadCount = items?.EnumerateArray().Count(i => !pets.IsSeen(i)) ?? 0;
        unread.Text = unreadCount > 99 ? "99+" : unreadCount.ToString();
        unread.Visibility = unreadCount > 0 ? Visibility.Visible : Visibility.Collapsed;
        int count = items?.EnumerateArray().Count(i => i.GetProperty("requiresAction").GetBoolean()) ?? 0;
        bool hasResult = items?.EnumerateArray().Any(item => !pets.IsResultRead(item)) == true;
        counter.Visibility = hasResult ? Visibility.Visible : Visibility.Collapsed;
        counter.Background = count > 0 ? Brushes.IndianRed : Brushes.SteelBlue;
        badge.Text = count > 99 ? "99+" : count > 0 ? count.ToString() : "•";
        var activity = count > 0 ? "waiting" : next?.GetProperty("runningCount").GetInt32() > 0 ? "working" : "idle";
        if (activity != state) { state = activity; Restart(); }
        RefreshLabel();
    }
    private void FollowPointer(Point point)
    {
        if (!SystemParameters.ClientAreaAnimation || Mouse.Captured == Content || panel.IsOpen) return;
        pointerScale.ScaleX = pointerScale.ScaleY = 1.025;
        var frames = appearance?.LookDirections;
        var x = point.X - sprite.ActualWidth / 2;
        var y = sprite.ActualHeight / 2 - point.Y;
        BitmapSource? frame = null;
        PetAppearance.Frame[]? forwardAnimation = null;
        if (frames == null || x * x + y * y < 144)
        {
            frame = appearance?.LookForwardFrame;
            forwardAnimation = appearance?.LookForwardAnimation;
        }
        else
        {
            var direction = (int)Math.Round((Math.Atan2(x, y) / (2 * Math.PI) + 1) * frames.Length) % frames.Length;
            frame = frames[direction];
        }
        if (lookFrame == frame) return;
        if (frame == null) { Restart(); return; }
        lookFrame = frame;
        animation.Stop();
        sprite.Source = frame;
        if (forwardAnimation != null)
        {
            clip = forwardAnimation;
            index = 0;
            ScheduleFrame();
        }
    }
    private void ResetPointer()
    {
        double scale = !SystemParameters.ClientAreaAnimation ? 1 : Mouse.Captured == Content ? 0.98 : 1;
        pointerScale.ScaleX = pointerScale.ScaleY = scale;
        if (lookFrame != null) Restart();
    }
    private void SettingsChanged(object? sender, PropertyChangedEventArgs e) =>
        Dispatcher.BeginInvoke(() => { ResetPointer(); Restart(); });
    private void Restart()
    {
        lookFrame = null;
        animation.Stop(); index = 0; clip = appearance!.Clip(state); sprite.Source = clip[0].Image;
        covered = false;
        ScheduleFrame();
    }
    private bool Covered()
    {
        if (!GetWindowRect(handle, out var r)) return false;
        var other = GetAncestor(WindowFromPoint(new((r.Left+r.Right)/2,(r.Top+r.Bottom)/2)),2);
        if (other == handle || !GetWindowRect(other, out var bounds) || bounds.Left > r.Left || bounds.Top > r.Top ||
            bounds.Right < r.Right || bounds.Bottom < r.Bottom) return false;
        // A click through a transparent part of our sprite can also hit a window behind us.
        for (var above = GetWindow(handle, 3); above != IntPtr.Zero; above = GetWindow(above, 3))
            if (above == other) return true;
        return false;
    }
    private void ScheduleFrame()
    {
        if (!IsVisible || !SystemParameters.ClientAreaAnimation) return;
        var current = clip[index].Image;
        var delay = clip[index].Ms;
        for (int step = 1; step < clip.Length; step++) {
            var next = (index + step) % clip.Length;
            if (clip[next].Image != current) {
                index = next;
                animation.Interval = TimeSpan.FromMilliseconds(delay);
                animation.Start();
                return;
            }
            delay += clip[next].Ms;
        }
    }
    private void Advance()
    {
        animation.Stop();
        if (!IsVisible || !SystemParameters.ClientAreaAnimation) return;
        if (covered = Covered()) return;
        sprite.Source = clip[index].Image;
        ScheduleFrame();
    }
    protected override void OnClosed(EventArgs e)
    {
        panel.IsOpen = false;
        DismissBubble();
        ClearPanel();
        BindComposer(null);
        pets.Changed -= RefreshAppearance;
        pets.AttentionChanged -= Update;
        pets.ApprovalChanged -= RefreshApprovals;
        hoverExit.Stop(); animation.Stop(); SystemParameters.StaticPropertyChanged -= SettingsChanged; base.OnClosed(e);
    }
}
