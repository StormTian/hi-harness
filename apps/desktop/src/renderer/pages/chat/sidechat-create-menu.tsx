import { useEffect, useId, useRef, useState, type KeyboardEvent, type PointerEvent } from 'react';
import * as Popover from '@radix-ui/react-popover';
import { Icon } from '../../ui/components.js';
import { t } from '../../i18n/locale.js';

export function SidechatCreateMenu({
  disabled,
  folderDisabled,
  onCreateChat,
  onCreateFolder,
}: {
  disabled: boolean;
  folderDisabled: boolean;
  onCreateChat(anchor: HTMLButtonElement): void;
  onCreateFolder(anchor: HTMLButtonElement): void;
}) {
  const [mode, setMode] = useState<'hover' | 'manual'>();
  const open = mode !== undefined;
  const menuId = useId();
  const trigger = useRef<HTMLButtonElement>(null);
  const content = useRef<HTMLDivElement>(null);
  const focusOnOpen = useRef<'first' | 'last'>(undefined);
  const closing = useRef<ReturnType<typeof setTimeout>>(undefined);
  const cancelClose = () => clearTimeout(closing.current);

  function close() {
    cancelClose();
    focusOnOpen.current = undefined;
    setMode(undefined);
  }

  function leave(event: PointerEvent<HTMLElement>) {
    if (event.pointerType !== 'mouse' || mode !== 'hover') return;
    cancelClose();
    if (content.current?.contains(document.activeElement)) return;
    closing.current = setTimeout(() => {
      setMode((current) => (current === 'hover' ? undefined : current));
    }, 200);
  }

  function items() {
    return Array.from(
      content.current?.querySelectorAll<HTMLButtonElement>('button[role="menuitem"]:enabled') ?? [],
    );
  }

  function openManually(focus?: 'first' | 'last') {
    cancelClose();
    if (focus) {
      if (content.current)
        items()
          .at(focus === 'first' ? 0 : -1)
          ?.focus();
      else focusOnOpen.current = focus;
    }
    setMode('manual');
  }

  function onMenuKeyDown(event: KeyboardEvent<HTMLDivElement>) {
    if (event.key === 'Tab') {
      trigger.current?.focus({ preventScroll: true });
      close();
      return;
    }
    if (!['ArrowDown', 'ArrowUp', 'Home', 'End'].includes(event.key)) return;
    const options = items();
    if (!options.length) return;
    event.preventDefault();
    const index = options.findIndex((item) => item === document.activeElement);
    const next =
      event.key === 'Home'
        ? 0
        : event.key === 'End'
          ? options.length - 1
          : (index + (event.key === 'ArrowDown' ? 1 : -1) + options.length) % options.length;
    options[next]?.focus();
  }

  function choose(action: (anchor: HTMLButtonElement) => void) {
    const anchor = trigger.current;
    if (!anchor) return;
    close();
    anchor.focus({ preventScroll: true });
    action(anchor);
  }

  useEffect(() => () => clearTimeout(closing.current), []);

  return (
    <Popover.Root
      open={open}
      onOpenChange={(next) => {
        if (!next) close();
      }}
    >
      <Popover.Anchor asChild>
        <button
          ref={trigger}
          type="button"
          className="icon-button sidechat-create-trigger"
          aria-label={t('desktop.sidechats.create')}
          aria-haspopup="menu"
          aria-expanded={open}
          aria-controls={open ? menuId : undefined}
          disabled={disabled}
          onPointerEnter={(event) => {
            if (event.pointerType !== 'mouse' || disabled) return;
            cancelClose();
            setMode((current) => current ?? 'hover');
          }}
          onPointerLeave={leave}
          onClick={(event) => openManually(event.detail === 0 ? 'first' : undefined)}
          onKeyDown={(event) => {
            if (event.key !== 'ArrowDown' && event.key !== 'ArrowUp') return;
            event.preventDefault();
            openManually(event.key === 'ArrowDown' ? 'first' : 'last');
          }}
        >
          <Icon name="plus" />
        </button>
      </Popover.Anchor>
      <Popover.Portal>
        <Popover.Content
          id={menuId}
          ref={content}
          className="sidechat-create-menu"
          role="menu"
          aria-label={t('settings.App.sideChats')}
          sideOffset={5}
          align="end"
          collisionPadding={8}
          hideWhenDetached
          onPointerEnter={cancelClose}
          onPointerLeave={leave}
          onOpenAutoFocus={(event) => {
            event.preventDefault();
            const focus = focusOnOpen.current;
            focusOnOpen.current = undefined;
            if (focus)
              items()
                .at(focus === 'first' ? 0 : -1)
                ?.focus();
          }}
          onCloseAutoFocus={(event) => event.preventDefault()}
          onInteractOutside={(event) => {
            if (event.target instanceof Node && trigger.current?.contains(event.target)) {
              event.preventDefault();
            }
          }}
          onEscapeKeyDown={(event) => {
            event.preventDefault();
            close();
            trigger.current?.focus({ preventScroll: true });
          }}
          onKeyDown={onMenuKeyDown}
        >
          <button type="button" role="menuitem" tabIndex={-1} onClick={() => choose(onCreateChat)}>
            <Icon name="chat" />
            {t('desktop.sidechats.newChat')}
          </button>
          <button
            type="button"
            role="menuitem"
            tabIndex={-1}
            disabled={folderDisabled}
            onClick={() => choose(onCreateFolder)}
          >
            <Icon name="folder" />
            {t('desktop.sidechats.newFolder')}
          </button>
        </Popover.Content>
      </Popover.Portal>
    </Popover.Root>
  );
}
