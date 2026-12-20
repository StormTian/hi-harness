import { SpeechOutput } from '../speech-output.js';
import { FeedbackToast } from '../../../ui/result-toast.js';
import { OverlayPresence } from '../../../ui/overlay-presence.js';
import { desktopBridge, installedWindows, windowsHost } from '../../../host/desktop-bridge.js';
import { desktopLanguage, t } from '../../../i18n/locale.js';
import { useEffect, useLayoutEffect, useRef, useState, type ReactNode } from 'react';
import type { ChatMessage, MessageQuote, MessageQuoteInput } from '@hi-harness/contracts';
import { Icon } from '../../../ui/components.js';
import { desktopIdentity } from '../../../host/account-client.js';
import { attachmentRequest, attachmentSummary } from '../attachments.js';
import { messageClipboardText } from './message-references.js';
import { messageTime } from './message-time.js';
import { EventReference } from '../event-reference.js';
import { UiTooltip } from '../../../ui/ui-tooltip.js';
import './message-quote.css';

export function QuoteBlock({
  quote,
  agentName,
  onRemove,
  onJump,
}: {
  quote: MessageQuote;
  agentName: string;
  onRemove?: () => void;
  onJump: (messageId: string) => void;
}) {
  const [expanded, setExpanded] = useState(false);
  const [overflowing, setOverflowing] = useState(false);
  const content = useRef<HTMLDivElement>(null);
  const draft = Boolean(onRemove);
  const text = attachmentSummary(quote.text);
  const expandable = !draft && (overflowing || expanded || /[\r\n]/.test(text.trim()));
  const label = t('desktop.quotes.originalMessage', {
    sender: String(quote.role === 'user' ? t('settings.activity.me') : agentName),
  });
  useEffect(() => setExpanded(false), [quote.text]);
  useLayoutEffect(() => {
    const element = content.current;
    if (!element || draft || expanded) return;
    const measure = () => setOverflowing(element.scrollWidth > element.clientWidth);
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(element);
    return () => observer.disconnect();
  }, [text, expanded, draft]);
  if (onRemove) {
    return (
      <div className="message-quote draft-message-quote">
        <button
          type="button"
          className="message-quote-text draft-quote-jump"
          aria-label={t('desktop.quotes.jumpToOriginal')}
          onClick={() => onJump(quote.messageId)}
        >
          {text.trimStart()}
        </button>
        <button
          type="button"
          className="quote-icon-button"
          aria-label={t('desktop.quotes.remove')}
          data-ui-tooltip={t('desktop.quotes.remove')}
          onClick={onRemove}
        >
          <Icon name="close" />
        </button>
      </div>
    );
  }
  return (
    <div
      className="message-quote"
      tabIndex={0}
      aria-label={label}
      onClick={
        expandable
          ? (event) => {
              const selection = window.getSelection();
              if (
                event.detail === 1 &&
                selection &&
                !selection.isCollapsed &&
                content.current?.contains(event.target as Node) &&
                content.current.contains(selection.anchorNode)
              )
                return;
              setExpanded((open) => !open);
            }
          : undefined
      }
      onDoubleClick={(event) => {
        if (!(event.target as HTMLElement).closest('button')) onJump(quote.messageId);
      }}
      onKeyDown={(event) => {
        if (event.target === event.currentTarget && event.key === 'Enter') {
          event.preventDefault();
          onJump(quote.messageId);
        }
      }}
    >
      <div
        ref={content}
        className={expanded ? 'message-quote-text expanded' : 'message-quote-text'}
      >
        {text.trimStart()}
      </div>
      <div className="message-quote-actions">
        {expandable && (
          <button
            type="button"
            className="message-quote-expand"
            aria-expanded={expanded}
            aria-label={expanded ? t('desktop.quotes.collapse') : t('desktop.quotes.expand')}
            data-ui-tooltip={expanded ? t('desktop.quotes.collapse') : t('desktop.quotes.expand')}
          >
            <Icon name="chevron" />
          </button>
        )}
      </div>
    </div>
  );
}

export function QuotableMessage({
  message,
  conversationId,
  agentName,
  enabled,
  onQuote,
  onJump,
  onAddFile,
  footer,
  extraAction,
  children,
}: {
  message: ChatMessage;
  conversationId?: string | undefined;
  agentName: string;
  enabled: boolean;
  onQuote: (quote: MessageQuoteInput) => void;
  onJump: (messageId: string) => void;
  onAddFile?: ((path: string) => void) | undefined;
  footer?: ReactNode;
  extraAction?: ReactNode;
  children: ReactNode;
}) {
  const body = useRef<HTMLDivElement>(null);
  const [menu, setMenu] = useState<{
    x: number;
    y: number;
    keyboard: boolean;
    image?: { path: string; messageImage: boolean } | undefined;
    file?: string | undefined;
  }>();
  const [fileError, setFileError] = useState('');
  const contextMenu = useRef<HTMLDivElement>(null);
  const menuOrigin = useRef<HTMLElement>(null);
  useEffect(() => {
    if (!menu) return;
    const items = () =>
      Array.from(
        contextMenu.current?.querySelectorAll<HTMLButtonElement>('button:not(:disabled)') ?? [],
      );
    if (menu.keyboard) items()[0]?.focus({ preventScroll: true });
    const dismiss = (event: Event) => {
      if (!contextMenu.current?.contains(event.target as Node)) setMenu(undefined);
    };
    const keyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        event.preventDefault();
        if (contextMenu.current?.contains(document.activeElement)) {
          menuOrigin.current?.focus({ preventScroll: true });
        }
        setMenu(undefined);
        return;
      }
      if (!['ArrowDown', 'ArrowUp', 'Home', 'End'].includes(event.key)) return;
      const buttons = items();
      if (!buttons.length) return;
      const current = buttons.findIndex((button) => button === document.activeElement);
      const positions = {
        Home: 0,
        End: buttons.length - 1,
        ArrowDown: (current + 1) % buttons.length,
        ArrowUp: current <= 0 ? buttons.length - 1 : current - 1,
      } as const;
      event.preventDefault();
      buttons[positions[event.key as keyof typeof positions]]?.focus({ preventScroll: true });
    };
    document.addEventListener('pointerdown', dismiss);
    document.addEventListener('keydown', keyDown);
    window.addEventListener('scroll', dismiss, true);
    return () => {
      document.removeEventListener('pointerdown', dismiss);
      document.removeEventListener('keydown', keyDown);
      window.removeEventListener('scroll', dismiss, true);
    };
  }, [menu]);

  const [copyState, setCopyState] = useState<'idle' | 'copied' | 'failed'>('idle');
  const quoteLabel = t('desktop.quotes.quoteMessage');
  const copyTextLabel = t('desktop.quotes.copyText');
  const copyLabel =
    copyState === 'copied'
      ? t('desktop.quotes.messageCopied')
      : copyState === 'failed'
        ? t('desktop.quotes.copyFailed')
        : copyTextLabel;
  useEffect(() => {
    if (copyState === 'idle') return;
    const timer = setTimeout(() => setCopyState('idle'), 1800);
    return () => clearTimeout(timer);
  }, [copyState]);
  async function copy() {
    try {
      const bridge = desktopBridge();
      const text = messageClipboardText(message);
      if (bridge)
        await bridge.postMessage({ method: 'copyText', text, identity: desktopIdentity() });
      else await navigator.clipboard.writeText(text);
      setCopyState('copied');
    } catch {
      setCopyState('failed');
    }
  }
  const [selection, setSelection] = useState<{ text: string; x: number; y: number }>();
  useEffect(() => {
    const dismiss = () => setSelection(undefined);
    const changed = () => {
      if (window.getSelection()?.isCollapsed) dismiss();
    };
    window.addEventListener('scroll', dismiss, true);
    window.addEventListener('resize', dismiss);
    document.addEventListener('selectionchange', changed);
    return () => {
      window.removeEventListener('scroll', dismiss, true);
      window.removeEventListener('resize', dismiss);
      document.removeEventListener('selectionchange', changed);
    };
  }, []);
  function quote(input: MessageQuoteInput) {
    setMenu(undefined);
    setSelection(undefined);
    const current = window.getSelection();
    if (current && body.current?.contains(current.anchorNode)) current.removeAllRanges();
    onQuote(input);
  }
  function openContextMenu(target: Element, x: number, y: number, keyboard: boolean) {
    const image = target.closest<HTMLElement>('[data-image-path]');
    const file = target.closest<HTMLElement>('[data-file-path]')?.dataset.filePath;
    menuOrigin.current =
      document.activeElement instanceof HTMLElement ? document.activeElement : null;
    setFileError('');
    setMenu({
      x: Math.min(x, window.innerWidth - 180),
      y: Math.max(8, Math.min(y, window.innerHeight - (file ? 240 : image ? 190 : 150))),
      keyboard,
      image: image?.dataset.imagePath
        ? { path: image.dataset.imagePath, messageImage: image.dataset.messageImage === 'true' }
        : undefined,
      file,
    });
  }
  return (
    <div
      className="quotable-message"
      onKeyDown={(event) => {
        if (event.key !== 'ContextMenu' && !(event.shiftKey && event.key === 'F10')) return;
        const target = event.target;
        if (!enabled || !(target instanceof Element) || contextMenu.current?.contains(target))
          return;
        event.preventDefault();
        const rect = target.getBoundingClientRect();
        openContextMenu(target, rect.left, rect.bottom, true);
      }}
    >
      {message.quote && <QuoteBlock quote={message.quote} agentName={agentName} onJump={onJump} />}
      <div
        ref={body}
        onContextMenu={(event) => {
          if (!enabled) return;
          event.preventDefault();
          const target = event.target instanceof Element ? event.target : event.currentTarget;
          openContextMenu(target, event.clientX, event.clientY, false);
        }}
        className="quotable-message-body"
        onMouseUp={() => {
          const current = window.getSelection();
          if (
            !enabled ||
            !current?.rangeCount ||
            current.isCollapsed ||
            !body.current?.contains(current.anchorNode) ||
            !body.current.contains(current.focusNode)
          ) {
            setSelection(undefined);
            return;
          }
          const text = current.toString();
          if (!text.trim()) {
            setSelection(undefined);
            return;
          }
          const rect = current.getRangeAt(0).getBoundingClientRect();
          setSelection({
            text,
            x: Math.min(Math.max(8, rect.left + (rect.width - 24) / 2), window.innerWidth - 32),
            y: Math.max(8, rect.top - 32),
          });
        }}
      >
        {children}
      </div>
      {message.eventReference && <EventReference reference={message.eventReference} />}
      {footer}
      {enabled && (
        <div className="message-actions" aria-label={t('desktop.quotes.messageActions')}>
          {message.role === 'assistant' && (
            <SpeechOutput
              text={message.text}
              getText={() => body.current?.innerText || message.text}
            />
          )}
          <time
            className="message-action-time"
            dateTime={message.createdAt}
            data-ui-tooltip={new Date(message.createdAt).toLocaleString(desktopLanguage(), {
              hourCycle: 'h23',
            })}
          >
            {messageTime(message.createdAt)}
          </time>
          <button
            type="button"
            className="quote-icon-button"
            aria-label={quoteLabel}
            onClick={() => quote({ mode: 'message', messageId: message.id })}
          >
            <Icon name="reply" />
            <UiTooltip className="hh-inline-tooltip" aria-hidden="true">
              {quoteLabel}
            </UiTooltip>
          </button>
          <button
            type="button"
            className="quote-icon-button"
            aria-label={copyLabel}
            onClick={() => void copy()}
          >
            <Icon
              name={copyState === 'copied' ? 'check' : copyState === 'failed' ? 'close' : 'copy'}
            />
            <UiTooltip className="hh-inline-tooltip" aria-hidden="true">
              {copyLabel}
            </UiTooltip>
          </button>
          {extraAction}
        </div>
      )}
      <OverlayPresence>
        {menu && (
          <div
            data-overlay-surface
            ref={contextMenu}
            className="message-context-menu"
            role="menu"
            style={{ left: menu.x, top: menu.y }}
          >
            {menu.file && (desktopBridge() || installedWindows()) && (
              <>
                {(
                  [
                    [t('desktop.quotes.open'), 'openLocalFile', 'file'],
                    [t('desktop.quotes.openFolder'), 'revealLocalFile', 'folder'],
                  ] as const
                ).map(([label, method, icon]) => (
                  <button
                    key={method}
                    type="button"
                    role="menuitem"
                    onClick={() => {
                      void attachmentRequest(method, { path: menu.file, conversationId }).catch(
                        () => setFileError(t('desktop.quotes.openFailed')),
                      );
                      setMenu(undefined);
                    }}
                  >
                    <Icon name={icon} />
                    {label}
                  </button>
                ))}
              </>
            )}
            {(menu.file || menu.image) && onAddFile && (desktopBridge() || windowsHost()) && (
              <button
                type="button"
                role="menuitem"
                onClick={() => {
                  onAddFile((menu.file || menu.image?.path)!);
                  setMenu(undefined);
                }}
              >
                <Icon name="paperclip" />
                {t('desktop.quotes.addToChat')}
              </button>
            )}
            <button
              type="button"
              role="menuitem"
              onClick={() => quote({ mode: 'message', messageId: message.id })}
            >
              <Icon name="reply" />
              {quoteLabel}
            </button>
            <button
              type="button"
              role="menuitem"
              onClick={() => {
                if (menu.image)
                  void attachmentRequest(
                    menu.image.messageImage ? 'copyMessageImage' : 'copyImage',
                    {
                      path: menu.image.path,
                      conversationId,
                    },
                  ).then(
                    () => setCopyState('copied'),
                    () => setCopyState('failed'),
                  );
                else void copy();
                setMenu(undefined);
              }}
            >
              <Icon name="copy" />
              {menu.image ? t('desktop.quotes.copyImage') : copyTextLabel}
            </button>
            {menu.image && (
              <button
                type="button"
                role="menuitem"
                onClick={() => {
                  const image = menu.image;
                  if (!image) return;
                  if (windowsHost())
                    body.current
                      ?.querySelector<HTMLButtonElement>(
                        `button[data-image-path="${CSS.escape(image.path)}"]`,
                      )
                      ?.click();
                  else
                    void attachmentRequest(
                      image.messageImage ? 'previewMessageImage' : 'previewImage',
                      { path: image.path, conversationId },
                    ).catch(() => setCopyState('failed'));
                  setMenu(undefined);
                }}
              >
                <Icon name="zoom-in" />
                {t('desktop.quotes.openImagePreview')}
              </button>
            )}
          </div>
        )}
      </OverlayPresence>
      {fileError && <FeedbackToast tone="danger">{fileError}</FeedbackToast>}
      {enabled && selection && (
        <button
          type="button"
          className="quote-selection-action quote-icon-button"
          aria-label={t('desktop.quotes.quoteSelection')}
          data-ui-tooltip={t('desktop.quotes.quoteSelection')}
          style={{ left: selection.x, top: selection.y }}
          onMouseDown={(event) => event.preventDefault()}
          onClick={() => quote({ mode: 'selection', messageId: message.id, text: selection.text })}
        >
          <Icon name="reply" />
        </button>
      )}
    </div>
  );
}
