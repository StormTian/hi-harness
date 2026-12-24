import { t } from '../../i18n/locale.js';
import { attachmentSummary } from './attachments.js';
import {
  useEffect,
  useImperativeHandle,
  useLayoutEffect,
  useRef,
  useState,
  type CSSProperties,
  type ReactNode,
  type Ref,
  type RefObject,
} from 'react';
import { createPortal } from 'react-dom';
import { Icon } from '../../ui/components.js';
import { UiTooltip } from '../../ui/ui-tooltip.js';
import { forwardRailWheel, openingScroll } from './chat-scroll.js';
import { useChatPetOverlap } from './chat-pet-overlap.js';
import type { ChatNavigationTurn } from './chat-timeline.js';
import './chat-messages.css';

export interface ChatMessagesHandle {
  focusMessage(id: string, behavior?: 'smooth' | 'instant'): boolean;
}

export function ChatMessages({
  ref,
  composerActions,
  conversationId,
  initialUnreadId,
  panelOpen,
  turns,
  lastMessageText,
  hasEarlier,
  petOverlapComposer,
  onReachTop,
  children,
}: {
  ref: Ref<ChatMessagesHandle>;
  composerActions: HTMLDivElement | null;
  conversationId: string | undefined;
  initialUnreadId?: string | undefined;
  panelOpen: boolean;
  turns: ChatNavigationTurn[];
  lastMessageText: string | undefined;
  /** 还有更早的消息未加载。 */
  hasEarlier: boolean;
  petOverlapComposer: RefObject<HTMLDivElement | null> | null;
  /** 滚到顶部附近时加载更早的消息。 */
  onReachTop(): void;
  children: ReactNode;
}) {
  const layout = useRef<HTMLDivElement>(null);
  const rail = useRef<HTMLDivElement>(null);
  const scroller = useRef<HTMLDivElement>(null);
  const track = useRef<HTMLDivElement>(null);
  useChatPetOverlap(scroller, track, petOverlapComposer);
  const navigation = useRef<HTMLElement>(null);
  const followBottom = useRef(true);
  const openingTop = useRef<number | undefined>(undefined);
  const jumpFrame = useRef(0);
  const scrollSize = useRef({ viewport: 0, content: 0 });
  /** 加载更早消息前距底部的距离，渲染后据此恢复位置。 */
  const earlierAnchor = useRef<number | undefined>(undefined);
  const reachTop = useRef({ hasEarlier, onReachTop });
  reachTop.current = { hasEarlier, onReachTop };
  const [activeId, setActiveId] = useState('');
  const [navigationInset, setNavigationInset] = useState(false);
  const [hoverIndex, setHoverIndex] = useState<number>();
  const [showBottom, setShowBottom] = useState(false);
  const [preview, setPreview] = useState<{ id: string; top: number }>();
  const previewReady = useRef(false);
  const previewTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const previewTurn = turns.find((turn) => turn.id === preview?.id);
  const hasTurns = turns.length > 0;

  useEffect(() => {
    const railElement = rail.current;
    if (!railElement) return;
    function onWheel(event: WheelEvent) {
      const target = event.target instanceof Node ? event.target : null;
      const targetElement = event.target instanceof Element ? event.target : null;
      const targetInNavigation = Boolean(target && navigation.current?.contains(target));
      const targetOnControl = Boolean(targetElement?.closest('button, .chat-turn-preview'));
      forwardRailWheel(
        {
          deltaY: event.deltaY,
          deltaX: event.deltaX,
          deltaMode: event.deltaMode,
          ctrlKey: event.ctrlKey,
          targetInNavigation,
          targetOnControl,
          preventDefault: () => event.preventDefault(),
        },
        navigation.current,
        scroller.current,
        stopJump,
      );
    }
    railElement.addEventListener('wheel', onWheel, { passive: false });
    return () => {
      railElement.removeEventListener('wheel', onWheel);
    };
  }, [hasTurns]);

  useLayoutEffect(() => {
    const anchor = initialUnreadId ? findMessage(initialUnreadId) : null;
    const element = scroller.current;
    followBottom.current =
      openingScroll(initialUnreadId, !!anchor && !!element?.clientHeight) === 'bottom';
    openingTop.current = undefined;
    if (!followBottom.current && anchor && element) {
      element.scrollTop = destination(element, anchor, 'start');
      openingTop.current = element.scrollTop;
    }
    earlierAnchor.current = undefined;
    hidePreview();
    previewReady.current = false;
    setHoverIndex(undefined);
    setShowBottom(false);
    return () => {
      clearTimeout(previewTimer.current);
      stopJump();
    };
  }, [conversationId]);
  useLayoutEffect(() => {
    const element = scroller.current;
    if (element && followBottom.current) element.scrollTop = element.scrollHeight;
  }, [conversationId, lastMessageText]);
  useLayoutEffect(() => {
    const element = scroller.current;
    if (!element || earlierAnchor.current === undefined) return;
    if (turns.length) element.scrollTop = element.scrollHeight - earlierAnchor.current;
    earlierAnchor.current = undefined;
  }, [turns]);

  useEffect(() => {
    const element = scroller.current!;
    let frame = 0;
    function update() {
      frame = 0;
      const viewport = element.clientHeight;
      const content = element.scrollHeight;
      if (
        followBottom.current &&
        (viewport !== scrollSize.current.viewport || content !== scrollSize.current.content)
      )
        element.scrollTop = content;
      scrollSize.current = { viewport, content };
      const railContainer = rail.current?.offsetParent;
      // Exclude the animated inset itself. Counting it can repeatedly move
      // the message actions across the full rail's 8 + 40 + 8 px breakpoint.
      const inset = parseFloat(getComputedStyle(layout.current!).paddingLeft);
      const hasSpace =
        !!railContainer &&
        track.current!.getBoundingClientRect().left - inset >=
          railContainer.getBoundingClientRect().left + 56;
      setNavigationInset(!hasSpace);
      if (rail.current) {
        const previewLeft = hasSpace ? 48 : 32;
        const room =
          window.innerWidth - rail.current.getBoundingClientRect().left - previewLeft - 8;
        layout.current!.style.setProperty(
          '--chat-turn-preview-width',
          `${Math.max(0, Math.min(300, room))}px`,
        );
      }
      setShowBottom(element.scrollHeight - element.scrollTop - element.clientHeight >= 48);
      const headerInset = parseFloat(getComputedStyle(element).scrollPaddingTop);
      const top = element.getBoundingClientRect().top + headerInset + 12;
      const anchors = element.querySelectorAll<HTMLElement>('[data-chat-turn]');
      let current = anchors[0]?.dataset.chatTurn ?? '';
      for (const anchor of anchors) {
        if (anchor.getBoundingClientRect().top > top) break;
        current = anchor.dataset.chatTurn!;
      }
      setActiveId(current);
    }
    function scheduleUpdate() {
      if (!frame) frame = requestAnimationFrame(update);
    }
    function onScroll() {
      const viewport = element.clientHeight;
      if (!viewport) return;
      const content = element.scrollHeight;
      if (openingTop.current === element.scrollTop) return;
      openingTop.current = undefined;
      if (!jumpFrame.current) {
        // 布局变化可能先于 ResizeObserver 触发滚动，保留用户原来的跟随状态。
        if (viewport === scrollSize.current.viewport && content === scrollSize.current.content)
          followBottom.current = content - element.scrollTop - viewport < 48;
        loadEarlierIfNeeded(element);
      }
      scheduleUpdate();
    }
    const observer = new ResizeObserver(scheduleUpdate);
    observer.observe(element);
    observer.observe(layout.current!);
    if (track.current) observer.observe(track.current, { box: 'border-box' });
    if (rail.current?.offsetParent) observer.observe(rail.current.offsetParent);
    element.addEventListener('scroll', onScroll, { passive: true });
    update();
    return () => {
      observer.disconnect();
      element.removeEventListener('scroll', onScroll);
      cancelAnimationFrame(frame);
    };
  }, [turns, conversationId, panelOpen]);

  const activeIndex = Math.max(
    0,
    turns.findIndex((turn) => turn.id === activeId),
  );

  function hidePreview() {
    clearTimeout(previewTimer.current);
    setPreview(undefined);
  }

  function schedulePreview(button: HTMLButtonElement) {
    clearTimeout(previewTimer.current);
    function show() {
      const nav = navigation.current;
      if (!nav || !button.isConnected) return;
      const bounds = button.getBoundingClientRect();
      previewReady.current = true;
      const id = button.dataset.turnId!;
      const top = bounds.top + bounds.height / 2 - nav.parentElement!.getBoundingClientRect().top;
      setPreview((current) => (current?.id === id && current.top === top ? current : { id, top }));
    }
    if (previewReady.current) show();
    else previewTimer.current = setTimeout(show, 150);
  }

  function loadEarlierIfNeeded(element: HTMLDivElement) {
    if (
      element.scrollTop < 200 &&
      reachTop.current.hasEarlier &&
      earlierAnchor.current === undefined
    ) {
      earlierAnchor.current = element.scrollHeight - element.scrollTop;
      reachTop.current.onReachTop();
    }
  }

  function stopJump() {
    if (!jumpFrame.current) return;
    cancelAnimationFrame(jumpFrame.current);
    jumpFrame.current = 0;
    const element = scroller.current;
    if (element?.clientHeight)
      followBottom.current = element.scrollHeight - element.scrollTop - element.clientHeight < 48;
  }

  function destination(
    element: HTMLElement,
    anchor: HTMLElement | undefined,
    block: 'start' | 'center',
  ) {
    const bottom = Math.max(0, element.scrollHeight - element.clientHeight);
    if (!anchor) return bottom;
    const style = getComputedStyle(element);
    const start = parseFloat(style.scrollPaddingTop);
    const end = parseFloat(style.scrollPaddingBottom);
    const readingHeight = element.clientHeight - start - end;
    const offset =
      block === 'center' ? start + Math.max(0, (readingHeight - anchor.clientHeight) / 2) : start;
    const top =
      element.scrollTop +
      anchor.getBoundingClientRect().top -
      element.getBoundingClientRect().top -
      offset;
    return Math.max(0, Math.min(top, bottom));
  }

  function scrollToTarget(
    anchor?: HTMLElement,
    block: 'start' | 'center' = 'start',
    behavior: 'smooth' | 'instant' = 'smooth',
  ) {
    const element = scroller.current!;
    stopJump();
    openingTop.current = undefined;
    followBottom.current = false;
    const from = element.scrollTop;
    const started = performance.now();
    const duration = 300;
    const target = () => destination(element, anchor, block);
    function step(now: number) {
      if (!element.clientHeight || (anchor && !anchor.isConnected)) {
        stopJump();
        return;
      }
      const progress = Math.max(0, Math.min(1, (now - started) / duration));
      const eased = progress * progress * (3 - 2 * progress);
      // 动画期间回复可能继续增长，每帧对准此刻的消息或底部。
      element.scrollTop = from + (target() - from) * eased;
      if (earlierAnchor.current !== undefined)
        earlierAnchor.current = element.scrollHeight - element.scrollTop;
      if (progress < 1) {
        jumpFrame.current = requestAnimationFrame(step);
      } else {
        jumpFrame.current = 0;
        followBottom.current = element.scrollHeight - element.scrollTop - element.clientHeight < 48;
        setShowBottom(!followBottom.current);
        if (anchor) loadEarlierIfNeeded(element);
      }
    }
    if (
      behavior === 'instant' ||
      window.matchMedia('(prefers-reduced-motion: reduce)').matches ||
      Math.abs(target() - from) < 1
    )
      step(started + duration);
    else jumpFrame.current = requestAnimationFrame(step);
  }

  function findMessage(id: string) {
    return scroller.current?.querySelector<HTMLElement>(`[data-chat-message="${CSS.escape(id)}"]`);
  }

  useImperativeHandle(ref, () => ({
    focusMessage(id, behavior = 'instant') {
      const anchor = findMessage(id);
      if (!anchor) return false;
      anchor.focus({ preventScroll: true });
      scrollToTarget(anchor, 'center', behavior);
      return true;
    },
  }));

  function jump(id: string, focusMessage = false) {
    const anchor = findMessage(id);
    if (!anchor) return;
    if (focusMessage) anchor.focus({ preventScroll: true });
    scrollToTarget(anchor);
    hidePreview();
  }

  return (
    <div
      ref={layout}
      className={
        'chat-messages-layout' +
        (turns.length ? ' has-turns' : '') +
        (turns.length && navigationInset ? ' is-navigation-inset' : '')
      }
    >
      {turns.length > 0 && (
        <div
          ref={rail}
          className="chat-turn-rail"
          onMouseLeave={() => {
            if (rail.current?.querySelector('.chat-turn-preview :focus-visible')) return;
            hidePreview();
            previewReady.current = false;
            setHoverIndex(undefined);
          }}
          onBlur={(event) => {
            if (!event.currentTarget.contains(event.relatedTarget)) hidePreview();
          }}
        >
          <nav
            ref={navigation}
            className={'chat-turn-nav' + (hoverIndex === undefined ? '' : ' is-hovered')}
            aria-label={t('desktop.messageList.navigation')}
            onScroll={() => {
              const button = navigation.current?.querySelector<HTMLButtonElement>(
                'button:hover, button:focus-visible',
              );
              if (button) schedulePreview(button);
              else hidePreview();
            }}
            onKeyDown={(event) => {
              const buttons = [...event.currentTarget.querySelectorAll('button')];
              const index = buttons.indexOf(document.activeElement as HTMLButtonElement);
              if (event.key === 'ArrowRight' && previewTurn?.id === turns[index]?.id) {
                event.preventDefault();
                rail.current
                  ?.querySelector<HTMLButtonElement>('.chat-turn-preview button')
                  ?.focus();
                return;
              }
              if (!['ArrowUp', 'ArrowDown', 'Home', 'End'].includes(event.key)) return;
              event.preventDefault();
              const next =
                event.key === 'Home'
                  ? 0
                  : event.key === 'End'
                    ? buttons.length - 1
                    : index + (event.key === 'ArrowDown' ? 1 : -1);
              buttons[Math.max(0, Math.min(buttons.length - 1, next))]?.focus();
            }}
          >
            {turns.map((turn, index) => (
              <button
                key={turn.id}
                data-turn-id={turn.id}
                type="button"
                style={
                  {
                    '--turn-distance': Math.min(6, Math.abs(index - activeIndex)),
                    '--hover-distance':
                      hoverIndex === undefined ? 4 : Math.min(4, Math.abs(index - hoverIndex)),
                  } as CSSProperties
                }
                aria-label={t('desktop.messageList.questionLabel', {
                  number: String(index + 1),
                  text: String(attachmentSummary(turn.text)),
                })}
                aria-current={activeId === turn.id ? 'location' : undefined}
                onClick={() => jump(turn.id)}
                onMouseEnter={(event) => {
                  schedulePreview(event.currentTarget);
                }}
                onMouseMove={(event) => {
                  setHoverIndex(index);
                  schedulePreview(event.currentTarget);
                }}
                onFocus={(event) => {
                  if (event.currentTarget.matches(':focus-visible'))
                    schedulePreview(event.currentTarget);
                }}
                onKeyDown={(event) => {
                  if (event.key === 'Escape') hidePreview();
                }}
              >
                <span aria-hidden="true" />
              </button>
            ))}
          </nav>
          {preview && previewTurn && (
            <UiTooltip
              as="div"
              wrap
              className="chat-turn-preview"
              style={{ top: preview.top }}
              onKeyDown={(event) => {
                if (event.key !== 'Escape' && event.key !== 'ArrowLeft') return;
                event.preventDefault();
                navigation.current
                  ?.querySelector<HTMLButtonElement>(
                    `button[data-turn-id="${CSS.escape(previewTurn.id)}"]`,
                  )
                  ?.focus({ preventScroll: true });
                hidePreview();
              }}
            >
              <button
                type="button"
                className="chat-turn-preview-question"
                onClick={() => jump(previewTurn.id, true)}
              >
                <span>{attachmentSummary(previewTurn.text)}</span>
              </button>
              {previewTurn.reply && (
                <button
                  type="button"
                  className="chat-turn-preview-reply"
                  onClick={() => jump(previewTurn.reply!.id, true)}
                >
                  <span>{attachmentSummary(previewTurn.reply.text)}</span>
                </button>
              )}
            </UiTooltip>
          )}
        </div>
      )}
      <div className="chat-messages-viewport" data-pet-dock={petOverlapComposer ? '' : undefined}>
        <div
          ref={scroller}
          className="messages"
          role="log"
          aria-label={t('desktop.messageList.messages')}
          aria-live="polite"
          onWheel={stopJump}
          onPointerDown={stopJump}
          onFocusCapture={stopJump}
          onKeyDown={(event) => {
            if (
              ['ArrowUp', 'ArrowDown', 'Home', 'End', 'PageUp', 'PageDown', ' '].includes(event.key)
            )
              stopJump();
          }}
        >
          <div ref={track} className="chat-messages-track">
            {children}
          </div>
        </div>
        {showBottom &&
          composerActions &&
          createPortal(
            <button className="chat-jump-bottom" type="button" onClick={() => scrollToTarget()}>
              <Icon name="arrow-down" />
              {t('desktop.messageList.backToBottom')}
            </button>,
            composerActions,
          )}
      </div>
    </div>
  );
}
