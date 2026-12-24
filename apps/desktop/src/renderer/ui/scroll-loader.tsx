import { useEffect, useRef } from 'react';
import { t } from '../i18n/locale.js';
import { LoadingLabel } from './loading.js';

export function findScrollParent(node: HTMLElement | null): HTMLElement | Window {
  let current = node?.parentElement ?? null;
  while (current) {
    const style = getComputedStyle(current);
    if (/(auto|scroll)/.test(style.overflowY)) return current;
    current = current.parentElement;
  }
  return window;
}

/** Load the next page near the scroll boundary, with a keyboard/retry button. */
export function ScrollLoader({
  onLoad,
  busy = false,
  automatic = true,
  continuous = false,
}: {
  onLoad(): void;
  busy?: boolean;
  automatic?: boolean;
  /** Only show the control for keyboard focus, loading or manual fallback. */
  continuous?: boolean;
}) {
  const button = useRef<HTMLButtonElement>(null);
  const observe = automatic && typeof IntersectionObserver !== 'undefined';
  useEffect(() => {
    if (!observe || busy || !button.current) return;
    const target = button.current;
    const scroller = continuous ? findScrollParent(target) : window;
    const root = scroller instanceof HTMLElement ? scroller : null;
    let live = true;
    // Fill a short first page without waiting for another scroll or intersection.
    if (continuous && target.getClientRects().length) {
      const bounds = target.getBoundingClientRect();
      const viewport = root?.getBoundingClientRect();
      if (
        bounds.top <= (viewport?.bottom ?? window.innerHeight) + 100 &&
        bounds.bottom >= (viewport?.top ?? 0) &&
        bounds.top < window.innerHeight + 100
      ) {
        queueMicrotask(() => {
          if (live) onLoad();
        });
        return () => {
          live = false;
        };
      }
    }
    const observer = new IntersectionObserver(
      ([entry]) => {
        if (live && entry?.isIntersecting) {
          live = false;
          observer.disconnect();
          onLoad();
        }
      },
      { root, rootMargin: '100px' },
    );
    observer.observe(target);
    return () => {
      live = false;
      observer.disconnect();
    };
  }, [onLoad, busy, observe, continuous]);
  const keyboardOnly = continuous && observe && !busy;
  return (
    <button
      className="scroll-loader"
      data-continuous={keyboardOnly || undefined}
      aria-label={keyboardOnly ? t('settings.refinement.loadMore') : undefined}
      ref={button}
      type="button"
      disabled={busy}
      onClick={onLoad}
    >
      {busy ? (
        <LoadingLabel>
          {t(continuous ? 'desktop.action.loading' : 'settings.refinement.loadMore')}
        </LoadingLabel>
      ) : (
        !keyboardOnly && t('settings.refinement.loadMore')
      )}
    </button>
  );
}
