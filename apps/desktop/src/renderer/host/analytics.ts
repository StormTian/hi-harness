import type { DesktopAnalytics, DesktopAnalyticsFactory } from '@hi-harness/contracts';
import { useEffect, useRef } from 'react';
import { createDesktopAnalytics } from './default-analytics.js';
import { desktopBridge, windowsHost } from './desktop-bridge.js';

export const chatPages = { main: 'chat', goal: 'goal_chat', history: 'side_chat' } as const;

async function initialize(create: DesktopAnalyticsFactory) {
  // The native host survives setup handoffs, identity reloads and Windows WebView recycling.
  const launch = document.querySelector<HTMLMetaElement>('meta[name="hh-launch-id"]')?.content;
  const key = 'hh.analytics.launch';
  const storage = launch ? localStorage : sessionStorage;
  const previous = storage.getItem(key);
  const id = launch || previous || crypto.randomUUID();
  const analytics = await create({
    platform: desktopBridge() || windowsHost() ? 'desktop' : 'web',
    sessionId: id,
  });
  if (id !== previous) {
    storage.setItem(key, id);
    void notify(analytics, (plugin) => plugin.onAppOpened());
  }
  return analytics;
}

let client: Promise<DesktopAnalytics | undefined> | undefined;

export function startAnalytics() {
  if (client || !createDesktopAnalytics) return;
  client = initialize(createDesktopAnalytics).catch(() => {
    console.warn('Desktop analytics unavailable');
    return undefined;
  });
}

// Keep startup and sending independent of plugin loading and network availability.
async function notify(
  analytics: DesktopAnalytics,
  send: (plugin: DesktopAnalytics) => void | Promise<void>,
) {
  try {
    await send(analytics);
  } catch {
    console.warn('Desktop analytics event failed');
  }
}

function track(send: (plugin: DesktopAnalytics) => void | Promise<void>) {
  void client?.then((analytics) => {
    if (analytics) void notify(analytics, send);
  });
}

export function useScreenView(page: string | undefined, viewKey = page) {
  const previous = useRef<string>(undefined);
  useEffect(() => {
    if (!client || !page) return;
    const view = () => {
      if (document.hidden || previous.current === viewKey) return;
      previous.current = viewKey;
      track((analytics) => analytics.onScreenViewed(page));
    };
    view();
    document.addEventListener('visibilitychange', view);
    return () => document.removeEventListener('visibilitychange', view);
  }, [page, viewKey]);
}

export function trackQuery(query: Parameters<DesktopAnalytics['onQuerySent']>[0]) {
  track((analytics) => analytics.onQuerySent(query));
}
