using System;
using System.Drawing;

namespace HH.Desktop.Windows;

internal enum PetSurface { Closed, Composer, Inbox, Stack, Usage }

internal static class PetPresentation
{
    // Only the unfiltered inbox already shows every incoming item.
    internal static bool Reading(this PetSurface surface) => surface == PetSurface.Inbox;

    internal static bool ShowWork(this PetSurface surface, bool hasWork) =>
        surface == PetSurface.Composer && hasWork;

    // A scrollable viewport needs room for one compact row, including its padding.
    internal const int MinimumListHeight = 56;

    // All inputs are device pixels. Choose a fully visible rectangle before
    // WPF can slide an offscreen candidate back onto its sibling popup.
    internal static Rectangle Place(Rectangle screen, Rectangle pet, Size size, bool below,
        Rectangle? sibling = null, int minimumHeight = 0)
    {
        var occupied = sibling is { } other ? Rectangle.Union(pet, other) : pet;
        var gap = 6;
        int ClampX(int x) => Math.Clamp(x, screen.Left, Math.Max(screen.Left, screen.Right - size.Width));
        int ClampY(int y) => Math.Clamp(y, screen.Top, Math.Max(screen.Top, screen.Bottom - size.Height));
        int x = ClampX(pet.Left + (pet.Width - size.Width) / 2);
        int y = ClampY(pet.Top + (pet.Height - size.Height) / 2);
        int aboveY = occupied.Top - size.Height - gap, belowY = occupied.Bottom + gap;
        if (below && belowY + size.Height <= screen.Bottom) return new(new(x, belowY), size);
        if (aboveY >= screen.Top) return new(new(x, aboveY), size);
        if (belowY + size.Height <= screen.Bottom) return new(new(x, belowY), size);
        if (size.Height <= screen.Height && occupied.Right + gap + size.Width <= screen.Right) return new(new(occupied.Right + gap, y), size);
        if (size.Height <= screen.Height && occupied.Left - gap - size.Width >= screen.Left) return new(new(occupied.Left - gap - size.Width, y), size);

        // Combine the free strips around each obstacle. A list can scroll in
        // the tallest usable intersection, but fixed-size controls cannot shrink.
        Rectangle[] Around(Rectangle obstacle) => [
            Rectangle.FromLTRB(screen.Left, screen.Top, screen.Right, obstacle.Top - gap),
            Rectangle.FromLTRB(screen.Left, obstacle.Bottom + gap, screen.Right, screen.Bottom),
            Rectangle.FromLTRB(obstacle.Right + gap, screen.Top, screen.Right, screen.Bottom),
            Rectangle.FromLTRB(screen.Left, screen.Top, obstacle.Left - gap, screen.Bottom)
        ];
        var available = sibling.HasValue ? Around(sibling.Value) : new[] { screen };
        var fit = Rectangle.Empty;
        foreach (var band in Around(pet))
            foreach (var otherBand in available) {
                var free = Rectangle.Intersect(band, otherBand);
                if (free.Width < size.Width || free.Height <= fit.Height) continue;
                int height = Math.Min(size.Height, free.Height);
                fit = new Rectangle(Math.Clamp(x, free.Left, free.Right - size.Width),
                    Math.Clamp(y, free.Top, free.Bottom - height), size.Width, height);
                if (height == size.Height) return fit;
            }
        if (minimumHeight > 0 && minimumHeight < size.Height) {
            if (fit.Height >= minimumHeight) return fit;
            // No strip can hold a row. Keep the list usable even if the pet is huge.
            return Place(screen, pet, new Size(size.Width, minimumHeight), below, sibling);
        }

        // No usable strip (e.g. an oversized pet). Keep the controls reachable.
        var best = new Rectangle(new Point(x, ClampY(below ? belowY : aboveY)), size);
        static long Overlap(Rectangle a, Rectangle b)
        {
            var hit = Rectangle.Intersect(a, b);
            return (long)hit.Width * hit.Height;
        }
        // A popup must remain clickable even when the pet fills most of the screen.
        (long Popup, long Pet) Covered(Rectangle rect) =>
            (Overlap(rect, sibling ?? Rectangle.Empty), Overlap(rect, pet));
        foreach (var left in new[] { screen.Left, ClampX(screen.Right - size.Width) })
            foreach (var top in new[] { y, screen.Top, ClampY(screen.Bottom - size.Height) }) {
                var corner = new Rectangle(new Point(left, top), size);
                if (Covered(corner).CompareTo(Covered(best)) < 0) best = corner;
            }
        return best;
    }
}
