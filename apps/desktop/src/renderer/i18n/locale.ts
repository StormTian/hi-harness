import { useSyncExternalStore } from 'react';
import { desktopBridge, windowsRequest } from '../host/desktop-bridge.js';
import type { AgentView, ChannelConnectionView, ModelUsageGroup } from '@hi-harness/contracts';
import { en, zhCN, type MessageKey } from './locale-messages.js';
import editionMessages from './default-edition-messages.js';

declare global {
  interface Window {
    __hhDesktopLanguage?: unknown;
  }
}

export type DesktopLanguage = 'zh-CN' | 'en';
const preferenceKey = 'hh.desktop.language';
const overrides: Partial<Record<DesktopLanguage, Partial<Record<MessageKey, string>>>> =
  editionMessages;
const messages = { 'zh-CN': { ...zhCN, ...overrides['zh-CN'] }, en: { ...en, ...overrides.en } };
let initialized = false;
let activeLanguage: DesktopLanguage = 'zh-CN';
const listeners = new Set<() => void>();
function subscribe(listener: () => void) {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}
export function useDesktopLanguage() {
  return useSyncExternalStore(subscribe, desktopLanguage);
}

export function isDesktopLanguage(value: unknown): value is DesktopLanguage {
  return value === 'zh-CN' || value === 'en';
}

export function initializeLanguage() {
  initialized = true;
  let value: unknown = window.__hhDesktopLanguage;
  if (window.__hhInstalledWindows) value = document.documentElement.lang;
  else if (!desktopBridge()) {
    try {
      value = window.localStorage.getItem(preferenceKey);
    } catch (error) {
      console.warn('Could not read desktop language preference', error);
    }
  }
  activeLanguage = isDesktopLanguage(value)
    ? value
    : /^zh(?:[-_]|$)/i.test(window.navigator?.language ?? '')
      ? 'zh-CN'
      : 'en';
  document.documentElement.lang = activeLanguage;
}

export function desktopLanguage(): DesktopLanguage {
  // Some settings labels are initialized when their module loads.
  if (!initialized && typeof window !== 'undefined' && typeof document !== 'undefined')
    initializeLanguage();
  return activeLanguage;
}
export function preferredDesktopLanguage(): DesktopLanguage {
  desktopLanguage();
  return activeLanguage;
}

export async function saveDesktopLanguage(
  language: DesktopLanguage,
  commit: (update: () => void) => void | Promise<void> = (update) => update(),
) {
  const native = desktopBridge();
  if (native) {
    await native.postMessage({ method: 'setDesktopLanguage', locale: language });
  } else if (window.__hhInstalledWindows) {
    await windowsRequest('setDesktopLanguage', language);
  } else {
    window.localStorage.setItem(preferenceKey, language);
  }
  await commit(() => {
    activeLanguage = language;
    window.__hhDesktopLanguage = language;
    document.documentElement.lang = language;
    for (const listener of listeners) listener();
  });
}

export function t(key: MessageKey, values: Readonly<Record<string, string | number>> = {}) {
  return (messages[desktopLanguage()][key] ?? zhCN[key]).replace(
    /\{(\w+)\}/g,
    (placeholder, name: string) =>
      Object.hasOwn(values, name) ? String(values[name]) : placeholder,
  );
}

export function desktopAgentName(agent?: Pick<AgentView, 'name' | 'usesDefaultName'>): string {
  return !agent || agent.usesDefaultName ? t('agent.defaultName') : agent.name;
}

export function connectionAccountLabel(
  item: Pick<ChannelConnectionView, 'pluginId' | 'account'>,
  localDevice: boolean,
) {
  if (item.pluginId !== 'macos-notifications') return item.account;
  if (
    item.account &&
    item.account !== zhCN['setup.thisMac'] &&
    item.account !== en['setup.thisMac']
  )
    return item.account;
  if (localDevice) return t('setup.thisMac');
  return item.account ? t('settings.connections.sourceMac') : undefined;
}

export function modelUsageGroupTitle(
  group: Pick<ModelUsageGroup, 'scenario' | 'sessionId' | 'title'>,
) {
  if (group.scenario === 'event_decision') return t('settings.modelUsage.eventDecision');
  if (group.scenario === 'memory_graph' && group.sessionId === 'graph-generate')
    return t('desktop.developerTools.memoryGraph');
  if (group.scenario === 'memory_generation') {
    switch (group.sessionId) {
      case 'memory-recall':
        return t('settings.modelUsage.memoryRecall');
      case 'memory-embedding':
        return t('settings.modelUsage.memoryEmbedding');
      case 'memory-compress':
        return t('settings.modelUsage.memoryGeneration');
    }
  }
  return group.title;
}
