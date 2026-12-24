using System;
using System.Windows;
using System.Windows.Controls;
using System.Windows.Controls.Primitives;
using System.Windows.Interop;
using System.Windows.Threading;
using HH.Desktop.Windows;

internal static class Program
{
    private static void Check(bool ok)
    {
        if (!ok) throw new Exception("Unexpected pet popup click or placement");
    }

    [System.Runtime.InteropServices.DllImport("user32.dll")]
    private static extern bool GetWindowRect(IntPtr hwnd, out Bounds rect);
    [System.Runtime.InteropServices.StructLayout(System.Runtime.InteropServices.LayoutKind.Sequential)]
    private struct Bounds { public int Left, Top, Right, Bottom; }

    // Record the committed native rectangles. A final WPF layout assertion alone
    // misses the frame in which the old 40-DIP popup grows through the taskbar.
    private static void CheckExpansion()
    {
        var work = SystemParameters.WorkArea;
        var anchor = new Border();
        var pet = new Window {
            WindowStyle = WindowStyle.None, ResizeMode = ResizeMode.NoResize,
            ShowActivated = false, ShowInTaskbar = false, Content = anchor,
            Width = 104, Height = 136, Left = work.Right - 104, Top = work.Bottom - 136
        };
        var input = new TextBox { Height = 40, Text = "draft" };
        var list = new ScrollViewer {
            Visibility = Visibility.Collapsed, Content = new Border { Height = 1200 },
            VerticalScrollBarVisibility = ScrollBarVisibility.Auto
        };
        Popup Surface(UIElement child) => new() {
            PlacementTarget = anchor, Placement = PlacementMode.Custom, AllowsTransparency = true, Child = child
        };
        var panel = Surface(new Grid { Width = PetPopupLayout.PanelWidth, Children = { input, list } });
        var bubble = Surface(new Border { Width = 346, Height = 72 });
        var mode = PetSurface.Composer;
        bool separatedOnOpen = false;
        // Inspect the first visible rectangles, before any Opened-time correction.
        bubble.Opened += (_, _) => {
            if (mode is not (PetSurface.Stack or PetSurface.Usage)) return;
            var panelSource = (HwndSource)PresentationSource.FromVisual(panel.Child);
            var bubbleSource = (HwndSource)PresentationSource.FromVisual(bubble.Child);
            separatedOnOpen = GetWindowRect(panelSource.Handle, out var a)
                && GetWindowRect(bubbleSource.Handle, out var b)
                && (a.Right <= b.Left || a.Left >= b.Right || a.Top >= b.Bottom || a.Bottom <= b.Top);
        };
        var layout = new PetPopupLayout(pet, panel, bubble, list, () => mode);
        void Flush() => pet.Dispatcher.Invoke(() => { }, DispatcherPriority.ApplicationIdle);
        try {
            pet.Show();
            Flush();
            layout.ShowBubble();
            layout.ShowPanel();
            Flush();
            var hwnd = new WindowInteropHelper(pet).Handle;
            Check(GetWindowRect(hwnd, out var target));
            var area = System.Windows.Forms.Screen.FromHandle(hwnd).WorkingArea;
            var source = (HwndSource)PresentationSource.FromVisual(panel.Child);
            Check(GetWindowRect(source.Handle, out var initial));
            int changes = 0;
            bool invalid = false;
            IntPtr Observe(IntPtr window, int message, IntPtr wParam, IntPtr lParam, ref bool handled)
            {
                const int windowPosChanged = 0x0047;
                if (message == windowPosChanged && GetWindowRect(window, out var bounds)
                    && bounds.Bottom - bounds.Top > initial.Bottom - initial.Top) {
                    changes++;
                    invalid |= bounds.Left < area.Left || bounds.Top < area.Top ||
                        bounds.Right > area.Right || bounds.Bottom > area.Bottom ||
                        (bounds.Right > target.Left && bounds.Left < target.Right &&
                         bounds.Bottom > target.Top && bounds.Top < target.Bottom);
                }
                return IntPtr.Zero;
            }
            source.AddHook(Observe);
            mode = PetSurface.Stack;
            input.Visibility = Visibility.Collapsed;
            list.Visibility = Visibility.Visible;
            bubble.IsOpen = false;
            layout.ShowPanel();
            Flush();
            source.RemoveHook(Observe);
            Check(changes > 0 && !invalid && list.ScrollableHeight > 0);
            layout.ShowBubble();
            Flush();
            Check(separatedOnOpen && list.ScrollableHeight > 0);
            Check(input.Text == "draft" && panel.IsOpen);

            // Long usage cards share the list viewport. Load balances after
            // opening, as the real quota request does, then show a reminder.
            bubble.IsOpen = false;
            Flush();
            mode = PetSurface.Usage;
            separatedOnOpen = false;
            list.MaxHeight = double.PositiveInfinity;
            var balances = new StackPanel();
            var usage = new StackPanel { Width = 292, Children = {
                new TextBlock { Text = "Usage", Height = 36 }, balances,
                new TextBlock { Text = "Updated", Height = 28 }
            } };
            list.Content = usage;
            layout.ShowPanel();
            Flush();
            balances.Children.Add(new Border { Height = 900 });
            Flush();
            layout.ShowBubble();
            Flush();
            Check(separatedOnOpen && list.ViewportHeight >= PetPresentation.MinimumListHeight
                && list.ScrollableHeight > 0 && list.MaxHeight <= 272);
            list.ScrollToBottom();
            Flush();
            Check(list.VerticalOffset > 0);
        } finally {
            panel.IsOpen = false;
            bubble.IsOpen = false;
            pet.Close();
        }
    }

    [STAThread]
    private static void Main()
    {
        var target = new Window { ShowActivated = false, ShowInTaskbar = false, Width = 160, Height = 120 };
        var message = new Button { Content = "Open", Width = 96, Height = 40 };
        var close = new Button { Content = "Close", Width = 52, Height = 40 };
        int opened = 0, closed = 0;
        message.Click += (_, _) => opened++;
        close.Click += (_, _) => closed++;
        var popup = new Popup {
            PlacementTarget = target, StaysOpen = true,
            Child = new StackPanel { Orientation = Orientation.Horizontal, Children = { message, close } }
        };
        var editor = new Popup {
            PlacementTarget = target, Placement = PlacementMode.Top, StaysOpen = false,
            Child = new TextBox { Width = 148, Height = 40 }
        };
        try {
            target.Show();
            popup.IsOpen = true;
            editor.IsOpen = true;
            target.Dispatcher.Invoke(() => { }, DispatcherPriority.ApplicationIdle);
            var press = new PetPopupPress();
            var openPoint = message.PointToScreen(new Point(12, 12));
            var closePoint = close.PointToScreen(new Point(12, 12));
            bool Down(Point point) => press.Handle(point, false, message, close);
            bool Up(Point point) => press.Handle(point, true, message, close);
            Check(press.PauseTimeout(popup.Child, openPoint));
            Check(Down(openPoint) && Up(openPoint) && opened == 1);
            Check(Down(closePoint) && Up(closePoint) && closed == 1);
            Check(Down(openPoint) && Up(closePoint));
            var outside = openPoint - new Vector(80, 80);
            Check(!Down(outside) && !Up(openPoint));
            Check(!press.PauseTimeout(popup.Child, outside));
            Check(Down(openPoint) && press.PauseTimeout(popup.Child, outside) && Up(outside));
            Check(!press.PauseTimeout(popup.Child, outside));
            Check(Down(openPoint));
            press.Cancel();
            Check(!Up(openPoint));
            close.Visibility = Visibility.Collapsed;
            Check(!Down(closePoint));
            Check(opened == 1 && closed == 1 && editor.IsOpen);
        } finally {
            editor.IsOpen = false;
            popup.IsOpen = false;
            target.Close();
        }
        CheckExpansion();
    }
}
