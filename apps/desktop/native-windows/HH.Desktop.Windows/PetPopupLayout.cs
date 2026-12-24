using System;
using System.Runtime.InteropServices;
using System.Windows;
using System.Windows.Controls;
using System.Windows.Controls.Primitives;
using System.Windows.Interop;
using System.Windows.Media;
using Rectangle = System.Drawing.Rectangle;
using PixelSize = System.Drawing.Size;
using Screen = System.Windows.Forms.Screen;

namespace HH.Desktop.Windows;

// Own the two sibling popups' WPF placement and native window geometry together.
// The owner and both popups have the same lifetime.
internal sealed class PetPopupLayout
{
    internal const int PanelWidth = 330;
    private const int ListHeight = 272;
    private readonly Window owner;
    private readonly Popup panel;
    private readonly Popup bubble;
    private readonly ScrollViewer panelList;
    private readonly Func<PetSurface> surface;
    private HwndSource? source;
    private Rectangle? incomingBubble;

    internal PetPopupLayout(Window owner, Popup panel, Popup bubble, ScrollViewer panelList, Func<PetSurface> surface)
    {
        this.owner = owner;
        this.panel = panel;
        this.bubble = bubble;
        this.panelList = panelList;
        this.surface = surface;
        panel.CustomPopupPlacementCallback = (size, _, _) => Placement(size, false);
        bubble.CustomPopupPlacementCallback = (size, _, _) => Placement(size, true);
        panel.Opened += (_, _) => {
            source = PresentationSource.FromVisual(panel.Child) as HwndSource;
            source?.AddHook(ResizePanel);
        };
        panel.Closed += (_, _) => {
            if (source is { IsDisposed: false }) source.RemoveHook(ResizePanel);
            source = null;
        };
        bubble.Opened += (_, _) => RefreshPanel();
        bubble.Closed += (_, _) => RefreshPanel();
        owner.LocationChanged += (_, _) => Refresh();
        owner.SizeChanged += (_, _) => Refresh();
        owner.DpiChanged += (_, _) => owner.Dispatcher.BeginInvoke(Refresh);
    }

    private static Rectangle Bounds(UIElement element)
    {
        var top = element.PointToScreen(new Point());
        var bottom = element.PointToScreen(new Point(element.RenderSize.Width, element.RenderSize.Height));
        return Rectangle.FromLTRB((int)Math.Round(top.X), (int)Math.Round(top.Y),
            (int)Math.Round(bottom.X), (int)Math.Round(bottom.Y));
    }

    private Rectangle Frame(PixelSize size, bool isBubble = false, int minimumHeight = 0)
    {
        var screen = Screen.FromHandle(new WindowInteropHelper(owner).Handle);
        Rectangle? sibling = isBubble ? null : incomingBubble;
        if (!isBubble && sibling == null && bubble.IsOpen && bubble.Child.IsVisible)
            sibling = Bounds(bubble.Child);
        return PetPresentation.Place(screen.WorkingArea, Bounds(panel.PlacementTarget), size,
            !isBubble && surface() == PetSurface.Composer, sibling, minimumHeight);
    }

    private CustomPopupPlacement[] Placement(Size size, bool isBubble)
    {
        var origin = panel.PlacementTarget.PointToScreen(new Point());
        var frame = Frame(new((int)Math.Ceiling(size.Width), (int)Math.Ceiling(size.Height)), isBubble);
        return [new CustomPopupPlacement(new Point(frame.X - origin.X, frame.Y - origin.Y), PopupPrimaryAxis.None)];
    }

    private static void Reposition(Popup popup)
    {
        // WPF caches the placement until the popup itself changes.
        // Invalidate placement without an intermediate whole-pixel move.
        popup.HorizontalOffset += 0.01;
        popup.HorizontalOffset -= 0.01;
    }

    private void Refresh()
    {
        if (bubble.IsOpen) Reposition(bubble);
        RefreshPanel();
    }

    private void RefreshPanel()
    {
        if (!panel.IsOpen) return;
        LimitList();
        Reposition(panel);
    }

    private void LimitList()
    {
        if (surface() is PetSurface.Closed or PetSurface.Composer) return;
        var dpi = VisualTreeHelper.GetDpi(owner);
        var size = new PixelSize((int)Math.Ceiling(PanelWidth * dpi.DpiScaleX),
            (int)Math.Ceiling(ListHeight * dpi.DpiScaleY));
        var minimum = (int)Math.Ceiling(PetPresentation.MinimumListHeight * dpi.DpiScaleY);
        var frame = Frame(size, minimumHeight: minimum);
        panelList.MaxHeight = Math.Min(ListHeight, Math.Floor(frame.Height / dpi.DpiScaleY));
    }

    internal void ShowBubble()
    {
        if (bubble.IsOpen) return;
        // Opened runs after the HWND is visible. Reserve the measured footprint
        // first so a new reminder never paints on top of an expanded stack.
        if (panel.IsOpen) {
            bubble.Child.Measure(new Size(double.PositiveInfinity, double.PositiveInfinity));
            var size = bubble.Child.DesiredSize;
            var dpi = VisualTreeHelper.GetDpi(owner);
            incomingBubble = Frame(new((int)Math.Ceiling(size.Width * dpi.DpiScaleX),
                (int)Math.Ceiling(size.Height * dpi.DpiScaleY)), isBubble: true);
            try {
                LimitList();
                panel.Child.UpdateLayout();
                Reposition(panel);
            } finally {
                incomingBubble = null;
            }
        }
        bubble.IsOpen = true;
    }

    internal void ShowPanel()
    {
        LimitList();
        if (panel.IsOpen) Reposition(panel);
        else panel.IsOpen = true;
    }

    [StructLayout(LayoutKind.Sequential)]
    private struct WindowPos
    {
        public IntPtr Hwnd, InsertAfter;
        public int X, Y, Width, Height;
        public uint Flags;
    }

    // WPF can resize a visible Popup HWND at the old origin before invoking
    // custom placement. Supply the new origin in that same native operation.
    private IntPtr ResizePanel(IntPtr hwnd, int message, IntPtr wParam, IntPtr lParam, ref bool handled)
    {
        const int windowPosChanging = 0x0046;
        const uint noSize = 0x0001, noMove = 0x0002;
        if (message != windowPosChanging || !panel.IsOpen || !owner.IsVisible) return IntPtr.Zero;
        var pos = Marshal.PtrToStructure<WindowPos>(lParam);
        if ((pos.Flags & noSize) != 0 || pos.Width <= 0 || pos.Height <= 0) return IntPtr.Zero;
        var frame = Frame(new(pos.Width, pos.Height));
        pos.X = frame.X;
        pos.Y = frame.Y;
        pos.Flags &= ~noMove;
        Marshal.StructureToPtr(pos, lParam, false);
        return IntPtr.Zero;
    }
}
