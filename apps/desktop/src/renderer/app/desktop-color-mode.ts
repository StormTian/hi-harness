import { hhTheme, type HhTheme } from '@hi-harness/design-tokens';
import { useSyncExternalStore } from 'react';
import { applyDesktopTheme } from './theme-style.js';

export type DesktopColorMode = 'light' | 'dark';
export const workbenchColorModeRequest = 'hh-workbench-color-mode-request';
const colorModeKey = 'hh.desktop.color-mode';
const accentKey = 'hh.desktop.accent';
export const desktopAccents = {
  default: ['black', 'white'],
  blue: ['desktop-preset-blue', 'snow'],
  green: ['success', 'success-foreground'],
  amber: ['warning', 'warning-foreground'],
  red: ['danger', 'danger-foreground'],
} as const;
type DesktopAccent = keyof typeof desktopAccents;
export const desktopAccentChoices = Object.keys(desktopAccents) as DesktopAccent[];

function desktopAccent(value: string | null | undefined): DesktopAccent {
  return desktopAccentChoices.find((choice) => choice === value) ?? 'blue';
}

const colorModeChange = 'hh-desktop-color-mode-change';

export function isWorkbenchPagePreview() {
  return (
    import.meta.env.DEV &&
    window.top !== window &&
    new URLSearchParams(window.location.search).get('ui-workbench-preview') === '1'
  );
}

export function readAppliedDesktopColorMode(target: Document = document): DesktopColorMode {
  const root = target.documentElement;
  return root.classList.contains('dark') || root.dataset.theme === 'dark' ? 'dark' : 'light';
}

export function applyDesktopColorMode(
  mode: DesktopColorMode,
  theme: HhTheme = hhTheme,
  target: Document = document,
) {
  const changed = readAppliedDesktopColorMode(target) !== mode;
  const root = target.documentElement;
  root.classList.toggle('dark', mode === 'dark');
  root.classList.toggle('light', mode === 'light');
  root.dataset.theme = mode === 'dark' ? 'dark' : 'default';
  root.style.colorScheme = mode;
  applyDesktopTheme(theme, target);
  const themeAccent = root.style.getPropertyValue('--accent') || 'var(--desktop-preset-blue)';
  root.style.setProperty('--accent', `var(--desktop-accent-color, ${themeAccent})`);
  for (const [property, override] of [
    ['hh-primary-background', 'color'],
    ['hh-primary-border', 'color'],
    ['hh-primary-foreground', 'foreground'],
  ] as const) {
    root.style.setProperty(
      `--${property}`,
      `var(--desktop-accent-${override}, ${theme.colors[property]})`,
    );
  }
  if (changed) target.dispatchEvent(new Event(colorModeChange));
}

function readPreference(key: string) {
  try {
    return window.localStorage.getItem(key);
  } catch {
    return null;
  }
}

function applyDesktopAccent(accent: DesktopAccent) {
  const root = document.documentElement;
  root.dataset.desktopAccent = accent;
  const [color, foreground] = desktopAccents[accent];
  if (accent === 'default') {
    root.style.removeProperty('--desktop-accent-color');
    root.style.removeProperty('--desktop-accent-foreground');
    root.style.removeProperty('--accent-foreground');
  } else {
    root.style.setProperty('--desktop-accent-color', `var(--${color})`);
    root.style.setProperty('--desktop-accent-foreground', `var(--${foreground})`);
    root.style.setProperty('--accent-foreground', 'var(--desktop-accent-foreground)');
  }
  document.dispatchEvent(new Event(colorModeChange));
}

export function initializeDesktopColorMode() {
  const restoreMode = () =>
    applyDesktopColorMode(readPreference(colorModeKey) === 'dark' ? 'dark' : 'light');
  const restoreAccent = () => applyDesktopAccent(desktopAccent(readPreference(accentKey)));
  restoreMode();
  restoreAccent();
  window.addEventListener('storage', (event) => {
    if (event.key === colorModeKey || event.key === null) restoreMode();
    if (event.key === accentKey || event.key === null) restoreAccent();
  });
}

export function setDesktopColorMode(mode: DesktopColorMode) {
  // 工作台里的设置交给父预览处理，以便保留当前草稿及真实应用的本机偏好。
  if (isWorkbenchPagePreview()) {
    document.dispatchEvent(new CustomEvent(workbenchColorModeRequest, { detail: mode }));
    return;
  }
  try {
    window.localStorage.setItem(colorModeKey, mode);
  } catch {
    /* 存储不可用时，本次打开仍可切换。 */
  }
  applyDesktopColorMode(mode);
}

function subscribe(onChange: () => void) {
  document.addEventListener(colorModeChange, onChange);
  return () => document.removeEventListener(colorModeChange, onChange);
}

export function useDesktopColorMode() {
  return useSyncExternalStore(subscribe, readAppliedDesktopColorMode);
}

function readAppliedAccent() {
  return desktopAccent(document.documentElement.dataset.desktopAccent);
}

export function useDesktopAccent() {
  return useSyncExternalStore(subscribe, readAppliedAccent);
}

export function setDesktopAccent(value: string) {
  const accent = desktopAccent(value);
  if (accent === readAppliedAccent()) return;
  if (!isWorkbenchPagePreview()) {
    try {
      window.localStorage.setItem(accentKey, accent);
    } catch {
      // The current window can still apply the preference without storage.
    }
  }
  applyDesktopAccent(accent);
}
