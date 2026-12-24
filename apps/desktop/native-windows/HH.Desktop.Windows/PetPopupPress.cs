using System.Windows;
using System.Windows.Controls;

namespace HH.Desktop.Windows;

// The input popup owns mouse capture. Route a complete click to its sibling
// only when both ends land on the same visible button, in screen coordinates.
internal sealed class PetPopupPress
{
    private Button? pressed;

    internal void Cancel() => pressed = null;

    internal bool PauseTimeout(UIElement card, Point screen) =>
        pressed != null || (card.IsVisible && card.InputHitTest(card.PointFromScreen(screen)) != null);

    internal bool Handle(Point screen, bool released, Button message, Button close)
    {
        bool Hit(Button button) => button.IsVisible && button.IsEnabled &&
            button.InputHitTest(button.PointFromScreen(screen)) != null;

        if (!released) {
            pressed = Hit(close) ? close : Hit(message) ? message : null;
            return pressed != null;
        }
        if (pressed is not { } target) return false;
        pressed = null;
        if (Hit(target)) target.RaiseEvent(new RoutedEventArgs(Button.ClickEvent, target));
        return true;
    }
}
