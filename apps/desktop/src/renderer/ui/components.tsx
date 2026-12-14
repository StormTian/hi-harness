import { OverlayClosingContext } from './overlay-presence.js';
import { t } from '../i18n/locale.js';
import { createContext, useContext, useId, useLayoutEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import type { ComponentPropsWithRef, ReactNode } from 'react';
import { iconDefinitions, type IconName } from './icons.js';
import { HeroUIControlIcon, type HeroUIControlIconName } from './control-icons.js';
import { navigationSolidIcons } from '../app/navigation-solid-icons.js';
import { FilledIconOutline, renderIconNodes, useIconViewport } from './icon-geometry.js';

export { iconNames, iconMetadata } from './icons.js';
export type { IconName } from './icons.js';
export { HeroUIControlIcon } from './control-icons.js';
export type { HeroUIControlIconName } from './control-icons.js';

const controlIcons: Partial<Record<IconName, HeroUIControlIconName>> = {
  search: 'search',
  close: 'close',
  chevron: 'chevron-down',
  back: 'chevron-left',
  check: 'check',
};

export function Icon({
  name,
  variant = 'outline',
}: {
  name: IconName;
  variant?: 'outline' | 'solid';
}) {
  const instanceId = useId();
  const controlIcon = controlIcons[name];
  const definition =
    variant === 'solid'
      ? (navigationSolidIcons[name] ?? iconDefinitions[name])
      : iconDefinitions[name];
  // 实心选中态、StopFill 和标点圆点直接按填充几何渲染。
  const outline = !controlIcon && variant === 'outline' && name !== 'stop' && name !== 'more';
  const ref = useIconViewport(outline ? definition.viewBox : undefined);
  if (controlIcon) return <HeroUIControlIcon name={controlIcon} />;
  const geometry = renderIconNodes(definition.nodes, instanceId);
  return (
    <svg
      ref={ref}
      className="hh-icon"
      data-icon={name}
      data-icon-source={definition.source}
      data-icon-variant={variant}
      data-icon-outline={outline || undefined}
      viewBox={definition.viewBox}
      aria-hidden="true"
      focusable="false"
      style={{ fill: 'none', stroke: 'none' }}
    >
      {outline ? <FilledIconOutline id={instanceId}>{geometry}</FilledIconOutline> : geometry}
    </svg>
  );
}

export function IconButton({
  label,
  icon,
  className,
  title = icon === 'close' ? undefined : label,
  type = 'button',
  ...buttonProps
}: Omit<ComponentPropsWithRef<'button'>, 'children' | 'aria-label'> & {
  label: string;
  icon: IconName;
}) {
  return (
    <button
      {...buttonProps}
      type={type}
      className={className ? `icon-button ${className}` : 'icon-button'}
      aria-label={label}
      aria-description={
        buttonProps['aria-description'] ?? (title === label ? undefined : title || undefined)
      }
      data-ui-tooltip={title}
    >
      <Icon name={icon} />
    </button>
  );
}
export function Status({ paused = false, children }: { paused?: boolean; children: ReactNode }) {
  return (
    <span className={`tracking ${paused ? 'paused' : ''}`}>
      <i />
      {children}
    </span>
  );
}

export const SettingsDetailContext = createContext<{
  host: HTMLDivElement | null;
  closeSettings(): void;
} | null>(null);

const DrawerPlacementContext = createContext<'right' | 'center'>('right');

type DetailProps = {
  title: string;
  onClose(): void;
  onBack?: (() => void) | undefined;
  backLabel?: string | undefined;
  children: ReactNode;
  className?: string;
  actions?: ReactNode;
  focusTitleOnOpen?: boolean;
  placement?: 'right' | 'center' | undefined;
};

function SettingsDetail({ title, onClose, children, className = '', actions }: DetailProps) {
  const closing = useContext(OverlayClosingContext);
  const navigation = useContext(SettingsDetailContext)!;
  const back = useRef<HTMLButtonElement>(null);
  const [trigger] = useState(() => {
    const element = document.activeElement;
    return element instanceof HTMLElement && element.closest('.settings-content') ? element : null;
  });
  const host = navigation.host;
  useLayoutEffect(() => {
    if (!host) return;
    back.current?.focus({ preventScroll: true });
    return () => {
      requestAnimationFrame(() => {
        if (!host.isConnected || document.activeElement !== document.body) return;
        if (trigger?.isConnected && trigger.offsetWidth) {
          trigger.focus({ preventScroll: true });
        } else {
          host.closest('dialog')?.querySelector<HTMLElement>('nav [aria-current]')?.focus();
        }
      });
    };
  }, [host, trigger]);
  return (
    host &&
    createPortal(
      <section
        className="settings-subpage"
        aria-label={title}
        data-overlay-closing={closing ? '' : undefined}
        inert={closing}
      >
        <header className="settings-subpage-nav">
          <button
            type="button"
            ref={back}
            className="icon-button settings-back"
            data-ui-tooltip={t('settings.detail.back')}
            aria-label={t('settings.detail.back')}
            onClick={onClose}
          >
            <Icon name="back" />
          </button>
          <h2>{title}</h2>
          <div className="settings-heading-actions">
            {actions}
            <IconButton
              label={t('settings.close')}
              icon="close"
              onClick={navigation.closeSettings}
            />
          </div>
        </header>
        <div className={'settings-subpage-body ' + className}>
          <div className="detail-panel">{children}</div>
        </div>
      </section>,
      host,
    )
  );
}

export function Drawer(props: DetailProps) {
  const settings = useContext(SettingsDetailContext);
  const inheritedPlacement = useContext(DrawerPlacementContext);
  const placement = props.placement ?? inheritedPlacement;
  return (
    <DrawerPlacementContext.Provider value={placement}>
      {settings ? <SettingsDetail {...props} /> : <WindowDrawer {...props} placement={placement} />}
    </DrawerPlacementContext.Provider>
  );
}

function WindowDrawer({
  title,
  onClose,
  onBack,
  backLabel,
  children,
  className = '',
  actions,
  placement = 'right',
  focusTitleOnOpen = placement === 'center',
}: DetailProps) {
  const dialog = useRef<HTMLDialogElement>(null);
  const titleElement = useRef<HTMLSpanElement>(null);
  const backButton = useRef<HTMLButtonElement>(null);
  const hadBack = useRef(Boolean(onBack));
  useLayoutEffect(() => {
    const element = dialog.current;
    const previous = document.activeElement;
    element?.showModal();
    titleElement.current?.focus({ preventScroll: true });
    return () => {
      element?.close();
      if (previous instanceof HTMLElement) previous.focus();
    };
  }, []);
  useLayoutEffect(() => {
    const hasBack = Boolean(onBack);
    if (hasBack && !hadBack.current) {
      if (dialog.current) dialog.current.scrollTop = 0;
      backButton.current?.focus({ preventScroll: true });
    }
    hadBack.current = hasBack;
  }, [Boolean(onBack)]);
  return (
    <dialog
      ref={dialog}
      className={`drawer${placement === 'center' ? ' content-dialog' : ''} ${className}`}
      aria-label={title}
      onCancel={(event) => {
        event.preventDefault();
        event.stopPropagation();
        const openDialogs = document.querySelectorAll('dialog[open]');
        if (openDialogs.length > 0 && openDialogs[openDialogs.length - 1] !== dialog.current) {
          return;
        }
        if (
          document.querySelector(
            '[role="listbox"], [data-slot="popover"][data-open="true"], [data-slot="menu"]',
          )
        ) {
          return;
        }
        if (onBack) onBack();
        else onClose();
      }}
      onKeyDown={(event) => {
        if (event.key === 'Escape' && !event.defaultPrevented && onBack && dialog.current) {
          const openDialogs = document.querySelectorAll('dialog[open]');
          if (openDialogs.length > 0 && openDialogs[openDialogs.length - 1] !== dialog.current) {
            return;
          }
          if (
            document.querySelector(
              '[role="listbox"], [data-slot="popover"][data-open="true"], [data-slot="menu"]',
            )
          ) {
            return;
          }
          const targetDialog =
            event.target instanceof Element
              ? event.target.closest('dialog')
              : event.target instanceof Node
                ? event.target.parentElement?.closest('dialog')
                : null;
          if (targetDialog === dialog.current) {
            event.preventDefault();
            event.stopPropagation();
            onBack();
          }
        }
      }}
      onClick={(event) => {
        if (event.target === dialog.current) onClose();
      }}
    >
      <div className="detail-panel">
        <div className="detail-head">
          {onBack && (
            <button
              ref={backButton}
              type="button"
              className="icon-button detail-back"
              aria-label={backLabel ?? t('settings.detail.back')}
              data-ui-tooltip={backLabel ?? t('settings.detail.back')}
              onClick={onBack}
            >
              <Icon name="back" />
            </button>
          )}
          <span
            role="heading"
            aria-level={2}
            ref={focusTitleOnOpen ? titleElement : undefined}
            tabIndex={focusTitleOnOpen ? -1 : undefined}
          >
            {title}
          </span>
          <div className="detail-head-actions">
            {actions}
            <IconButton
              label={t('settings.components.closeDetails')}
              icon="close"
              onClick={onClose}
            />
          </div>
        </div>
        {children}
      </div>
    </dialog>
  );
}
