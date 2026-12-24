import type { ChatFileSource } from '../../../host/native-channels.js';
import { OverlayPresence } from '../../../ui/overlay-presence.js';
import { desktopBridge } from '../../../host/desktop-bridge.js';
import { t } from '../../../i18n/locale.js';
import { useEffect, useId, useLayoutEffect, useRef, useState, type ReactNode } from 'react';
import { createPortal } from 'react-dom';
import type { ConversationArtifact } from '@hi-harness/contracts';
import { Icon } from '../../../ui/components.js';
import { attachmentRequest } from '../attachments.js';
import { FileMenuItems } from './file-menu-items.js';

export function ArtifactMenu({
  artifact,
  conversationId,
  children,
  onPreview,
  onQuote,
  onAddFile,
  onError,
}: {
  artifact: ConversationArtifact;
  conversationId: string;
  children: ReactNode;
  onPreview(): void;
  onQuote?: (() => void) | undefined;
  onAddFile?: ((path: string, source: ChatFileSource) => void) | undefined;
  onError(message: string): void;
}) {
  const id = useId();
  const trigger = useRef<HTMLButtonElement>(null);
  const menu = useRef<HTMLDivElement>(null);
  const closing = useRef<ReturnType<typeof setTimeout>>(undefined);
  const focusOnOpen = useRef(false);
  const [open, setOpen] = useState(false);
  const [contextPoint, setContextPoint] = useState<{ x: number; y: number }>();
  const [position, setPosition] = useState({ left: 0, top: 0 });
  const url = artifact.url && /^https?:\/\//i.test(artifact.url) ? artifact.url : undefined;
  const reference = artifact.path || url || artifact.appCode;
  const cancelClose = () => clearTimeout(closing.current);
  const close = () => {
    cancelClose();
    setOpen(false);
  };
  const show = (keyboard = false, point?: { x: number; y: number }) => {
    cancelClose();
    onError('');
    setContextPoint(point);
    focusOnOpen.current = keyboard;
    if (open && keyboard) menu.current?.querySelector<HTMLElement>('[role="menuitem"]')?.focus();
    setOpen(true);
  };
  const leave = () => {
    if (contextPoint) return;
    cancelClose();
    closing.current = setTimeout(() => {
      setOpen(false);
    }, 160);
  };
  useEffect(() => () => clearTimeout(closing.current), []);
  useLayoutEffect(() => {
    if (!open) return;
    const anchor = trigger.current!.getBoundingClientRect();
    const panel = menu.current!.getBoundingClientRect();
    setPosition({
      left: Math.max(
        8,
        Math.min(
          contextPoint?.x ?? anchor.right - panel.width,
          window.innerWidth - panel.width - 8,
        ),
      ),
      top: contextPoint
        ? Math.max(8, Math.min(contextPoint.y, window.innerHeight - panel.height - 8))
        : anchor.bottom + 6 + panel.height <= window.innerHeight - 8
          ? anchor.bottom + 6
          : Math.max(8, anchor.top - panel.height - 6),
    });
    if (focusOnOpen.current) menu.current?.querySelector<HTMLElement>('[role="menuitem"]')?.focus();
  }, [open, contextPoint]);
  useEffect(() => {
    if (!open) return;
    const outside = (event: Event) => {
      if (
        !menu.current?.contains(event.target as Node) &&
        !trigger.current?.contains(event.target as Node)
      )
        setOpen(false);
    };
    const escape = (event: KeyboardEvent) => {
      if (event.key !== 'Escape') return;
      if (menu.current?.contains(document.activeElement)) trigger.current?.focus();
      setOpen(false);
    };
    const resize = () => setOpen(false);
    document.addEventListener('pointerdown', outside);
    document.addEventListener('keydown', escape);
    window.addEventListener('scroll', outside, true);
    window.addEventListener('resize', resize);
    return () => {
      document.removeEventListener('pointerdown', outside);
      document.removeEventListener('keydown', escape);
      window.removeEventListener('scroll', outside, true);
      window.removeEventListener('resize', resize);
    };
  }, [open]);
  const blur = (next: EventTarget | null) => {
    if (!menu.current?.contains(next as Node) && next !== trigger.current) close();
  };
  const dismiss = () => {
    close();
    trigger.current?.focus();
  };
  const select = (action: () => void) => {
    dismiss();
    action();
  };
  async function copy() {
    try {
      if (desktopBridge()) await attachmentRequest('copyText', { text: reference });
      else await navigator.clipboard.writeText(reference!);
    } catch {
      onError(t('desktop.artifacts.copyFailed'));
    }
  }
  return (
    <div
      className="artifact-card"
      onContextMenu={(event) => {
        event.preventDefault();
        event.stopPropagation();
        show(true, { x: event.clientX, y: event.clientY });
      }}
    >
      {children}
      <button
        ref={trigger}
        type="button"
        className="artifact-menu-trigger"
        aria-label={t('desktop.artifacts.menu', { name: String(artifact.title) })}
        aria-haspopup="menu"
        aria-expanded={open}
        aria-controls={open ? id : undefined}
        onPointerEnter={(event) => {
          if (event.pointerType === 'mouse') {
            if (open && contextPoint) cancelClose();
            else show();
          }
        }}
        onPointerLeave={leave}
        onBlur={(event) => blur(event.relatedTarget)}
        onClick={() => {
          if (open && focusOnOpen.current) close();
          else show(true);
        }}
        onKeyDown={(event) => {
          if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
            event.preventDefault();
            show(true);
          }
        }}
      >
        <Icon name="chevron" />
      </button>
      {typeof document !== 'undefined' &&
        createPortal(
          <OverlayPresence>
            {open && (
              <div
                data-overlay-surface
                ref={menu}
                id={id}
                role="menu"
                aria-label={t('desktop.artifacts.actions', { name: String(artifact.title) })}
                className="artifact-menu"
                style={position}
                onContextMenu={(event) => {
                  event.preventDefault();
                  event.stopPropagation();
                }}
                onPointerEnter={cancelClose}
                onPointerLeave={leave}
                onBlur={(event) => blur(event.relatedTarget)}
                onKeyDown={(event) => {
                  if (event.key === 'Tab') {
                    close();
                    trigger.current?.focus();
                    return;
                  }
                  if (!['ArrowDown', 'ArrowUp', 'Home', 'End'].includes(event.key)) return;
                  event.preventDefault();
                  const items = [
                    ...menu.current!.querySelectorAll<HTMLElement>(
                      '[role="menuitem"]:not(:disabled)',
                    ),
                  ];
                  const index = items.indexOf(document.activeElement as HTMLElement);
                  items[
                    event.key === 'Home'
                      ? 0
                      : event.key === 'End'
                        ? items.length - 1
                        : (index + (event.key === 'ArrowDown' ? 1 : items.length - 1)) %
                          items.length
                  ]?.focus();
                }}
              >
                <button type="button" role="menuitem" onClick={() => select(onPreview)}>
                  {t('desktop.artifacts.previewAction')}
                </button>
                {artifact.path && (
                  <FileMenuItems
                    path={artifact.path}
                    conversationId={conversationId}
                    artifactId={artifact.id}
                    onAddFile={onAddFile}
                    onDismiss={dismiss}
                    onError={onError}
                  />
                )}
                {url && (
                  <a role="menuitem" href={url} target="_blank" rel="noreferrer" onClick={close}>
                    {t('desktop.artifacts.openLink')}
                  </a>
                )}
                <div className="artifact-menu-separator" role="separator" />
                <button
                  type="button"
                  role="menuitem"
                  disabled={!onQuote}
                  onClick={() => onQuote && select(onQuote)}
                >
                  {t('desktop.artifacts.quoteMessage')}
                </button>
                {reference && (
                  <button type="button" role="menuitem" onClick={() => select(() => void copy())}>
                    {artifact.path
                      ? t('desktop.artifacts.copyPath')
                      : url
                        ? t('desktop.artifacts.copyLink')
                        : t('desktop.artifacts.copyAppId')}
                  </button>
                )}
              </div>
            )}
          </OverlayPresence>,
          document.body,
        )}
    </div>
  );
}
