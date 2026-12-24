export interface VerticalScrollMetrics {
  scrollTop: number;
  scrollHeight: number;
  clientHeight: number;
}

export interface RailWheelInput {
  deltaY: number;
  deltaX: number;
  deltaMode: number;
  ctrlKey: boolean;
  targetInNavigation: boolean;
  targetOnControl?: boolean;
  preventDefault(): void;
}

const WHEEL_LINE_PX = 16;
const SCROLL_EPSILON_PX = 1;

/** Convert DOM wheel deltaY to CSS pixels across pixel, line, and page modes. */
export function normalizeWheelDeltaY(
  deltaY: number,
  deltaMode: number,
  viewportHeight: number,
): number {
  if (deltaMode === 1) return deltaY * WHEEL_LINE_PX;
  if (deltaMode === 2) return deltaY * (viewportHeight || 1);
  return deltaY;
}

/** Return true when a container still has room to scroll in the deltaY direction. */
export function canScrollVertically(element: VerticalScrollMetrics, deltaY: number): boolean {
  if (deltaY === 0 || element.scrollHeight <= element.clientHeight + SCROLL_EPSILON_PX) {
    return false;
  }
  if (deltaY < 0) return element.scrollTop > 0.5;
  return element.scrollTop + element.clientHeight < element.scrollHeight - SCROLL_EPSILON_PX;
}

/**
 * Forward wheel events from the floating turn navigation rail to the chat scroller
 * whenever the navigation list cannot scroll further in that direction.
 */
export function forwardRailWheel(
  event: RailWheelInput,
  navigation: VerticalScrollMetrics | null | undefined,
  scroller: VerticalScrollMetrics | null | undefined,
  onForwardScroll?: () => void,
): boolean {
  if (
    !scroller ||
    event.ctrlKey ||
    event.deltaY === 0 ||
    Math.abs(event.deltaX) > Math.abs(event.deltaY)
  ) {
    return false;
  }
  const dy = normalizeWheelDeltaY(event.deltaY, event.deltaMode, scroller.clientHeight);
  if (!Number.isFinite(dy) || dy === 0) return false;
  if (event.targetOnControl) {
    return false;
  }
  if (event.targetInNavigation && navigation && canScrollVertically(navigation, dy)) {
    return false;
  }
  event.preventDefault();
  onForwardScroll?.();
  scroller.scrollTop += dy;
  return true;
}

export function openingScroll(unreadId: string | undefined, mounted: boolean) {
  return unreadId && mounted ? 'question' : 'bottom';
}
