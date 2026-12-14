import { desktopBridge, installedWindowsSync } from './desktop-bridge.js';
import {
  createChatClient,
  createIngestionClient,
  createMemoryClient,
  createSyncConnection,
  webSocketTransport,
  type ChatTransport,
  type SyncConnection,
  type SyncOptions,
  type SyncState,
} from '@hi-harness/client-sdk';
import { nativeSyncTransport } from './native-sync.js';
import { desktopIdentity } from './account-client.js';

function openSync(options: SyncOptions) {
  const native = desktopBridge() ?? installedWindowsSync();
  const transport = native
    ? nativeSyncTransport(native, window, desktopIdentity() ?? undefined)
    : webSocketTransport(
        location.origin.replace(/^http/, 'ws') +
          '/hh-sync?identity=' +
          encodeURIComponent(desktopIdentity() ?? ''),
        {},
      );
  return createSyncConnection(transport, options);
}

// The native bridge has one socket per window. Observe chat's socket when present,
// and use the same transport without a conversation while a settings view needs it.
const observers = new Set<() => void>();
let connectionState = { reconnecting: false, revision: 0 };
let recoveryRevision = 0;
export const runtimeRecoveryRevision = () => recoveryRevision;
let chatSync: SyncConnection | undefined;
let idleSync: SyncConnection | undefined;
function observeState(state: SyncState) {
  if (state === 'connecting') return;
  const reconnecting = state === 'reconnecting';
  if (state !== 'connected' && reconnecting === connectionState.reconnecting) return;
  if (state === 'connected' && connectionState.reconnecting) recoveryRevision++;
  connectionState = {
    reconnecting,
    revision: connectionState.revision + Number(state === 'connected'),
  };
  for (const observer of observers) observer();
}
function syncWhenIdle() {
  if (!observers.size) {
    idleSync?.close();
    idleSync = undefined;
  } else if (!chatSync && !idleSync) {
    idleSync = openSync({ onEvent() {}, onState: observeState });
  }
}
export const runtimeConnection = {
  getSnapshot: () => connectionState,
  subscribe(observer: () => void) {
    observers.add(observer);
    syncWhenIdle();
    return () => {
      observers.delete(observer);
      syncWhenIdle();
    };
  },
};

function combineAbortSignals(
  timeoutMs: number,
  external?: AbortSignal,
): { signal: AbortSignal; cleanup(): void } {
  if (!external) return { signal: AbortSignal.timeout(timeoutMs), cleanup() {} };
  if (typeof AbortSignal.any === 'function') {
    return { signal: AbortSignal.any([AbortSignal.timeout(timeoutMs), external]), cleanup() {} };
  }
  const controller = new AbortController();
  if (external.aborted) {
    controller.abort(external.reason);
    return { signal: controller.signal, cleanup() {} };
  }
  const onExternalAbort = () => {
    if (!controller.signal.aborted) controller.abort(external.reason);
  };
  const timer = setTimeout(() => {
    if (!controller.signal.aborted) {
      controller.abort(
        new DOMException('The operation was aborted due to timeout', 'TimeoutError'),
      );
    }
  }, timeoutMs);
  external.addEventListener('abort', onExternalAbort, { once: true });
  return {
    signal: controller.signal,
    cleanup() {
      clearTimeout(timer);
      external.removeEventListener('abort', onExternalAbort);
    },
  };
}

const transport: ChatTransport = {
  connect(options) {
    idleSync?.close();
    idleSync = undefined;
    const sync = openSync({
      ...options,
      onState(state) {
        options.onState(state);
        if (state !== 'connecting' && chatSync === sync) observeState(state);
      },
    });
    chatSync = sync;
    return {
      cursor: sync.cursor,
      ping: sync.ping,
      close() {
        if (chatSync === sync) chatSync = undefined;
        sync.close();
        syncWhenIdle();
      },
    };
  },
  async request(path, method = 'GET', body, reqOptions) {
    const native = desktopBridge();
    if (native) {
      try {
        return await native.postMessage({
          method: 'chatRequest',
          path,
          verb: method,
          identity: desktopIdentity(),
          ...(body === undefined ? {} : { body }),
        });
      } catch (error) {
        const code = error instanceof Error ? error.message : String(error);
        if (['unauthenticated', 'identity_changed'].includes(code))
          window.dispatchEvent(new Event('hh-session-expired'));
        throw error;
      }
    }
    const timeoutMs =
      path === '/v1/plugins/install' ||
      path === '/v1/plugins/update' ||
      path === '/v1/plugins/uninstall'
        ? 1_900_000
        : path.startsWith('/v1/harness-installations')
          ? method === 'GET'
            ? 60_000
            : path === '/v1/harness-installations/dsh/install'
              ? 50 * 60_000
              : 1_200_000
          : method === 'GET'
            ? 15_000
            : path.endsWith('/reconnect')
              ? 600_000
              : 120_000;
    const { signal, cleanup } = combineAbortSignals(timeoutMs, reqOptions?.signal);
    try {
      const response = await fetch('/hh-api' + path, {
        method,
        headers: { 'content-type': 'application/json', 'x-hh-identity': desktopIdentity() ?? '' },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
        redirect: 'error',
        signal,
      });
      if (!response.ok) {
        const body = await response.json();
        const code = typeof body.error === 'string' ? body.error : body.error?.code;
        if (code === 'unauthenticated' || code === 'identity_changed')
          window.dispatchEvent(new Event('hh-session-expired'));
        throw new Error(code || 'gateway_http_' + response.status);
      }
      return await response.json();
    } finally {
      cleanup();
    }
  },
};
export const client = createChatClient(transport);
export const ingestionClient = createIngestionClient(transport);
export const memoryClient = createMemoryClient(transport);

const close = () => {
  observers.clear();
  client.close();
  syncWhenIdle();
};
const restore = (event: PageTransitionEvent) => {
  if (event.persisted) location.reload();
};
window.addEventListener('pagehide', close, { once: true });
window.addEventListener('pageshow', restore);
if (import.meta.hot)
  import.meta.hot.dispose(() => {
    close();
    window.removeEventListener('pagehide', close);
    window.removeEventListener('pageshow', restore);
  });
