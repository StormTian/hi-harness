import type { AuthorizationFlow } from '@hi-harness/contracts';
type NativeBridge = { postMessage(input: unknown): Promise<unknown> };
type WindowsAction =
  | 'applyEmbeddingSettings'
  | 'windowsFile'
  | 'chooseProjectDirectory'
  | 'openAccountAuthorization'
  | 'openFeishuAuthorization'
  | 'setDesktopLanguage'
  | 'configureNotificationSources'
  | 'windowsNotificationStatus'
  | 'restoreMainDraft'
  | 'companionContext'
  | 'petLinkReady'
  | 'launchContentReady'
  | 'takePetLink'
  | 'openLocalPetLink'
  | 'windowsUpdateStatus'
  | 'windowsCheckUpdates'
  | 'windowsOpenUpdate'
  | 'windowsCodex'
  | 'egoLiteStatus'
  | 'egoLiteInstall'
  | 'egoLiteOpen'
  | 'storageSpace'
  | 'cleanStorageSpace'
  | 'storageInstances'
  | 'exportDiagnostics'
  | 'openDiagnosticLogs'
  | 'petAction'
  | 'petVisibility'
  | 'petIdentity'
  | 'setPetVisibility';

declare global {
  interface Window {
    webkit?: { messageHandlers?: { hh?: NativeBridge } };
    __hhWindowsHost?: true;
    __hhInstalledWindows?: true;
    __hhWindowsNotifications?: boolean;
    __hhWindowsCodex?: true;
    __hhHasMainDraft?: boolean;
    __hhWindowsChatDraft?: () => { revision: string; text: string } | null;
    chrome?: {
      webview?: EventTarget & { postMessage(value: unknown): void };
    };
  }
}

export function desktopBridge() {
  return typeof window === 'undefined' ? undefined : window.webkit?.messageHandlers?.hh;
}

// The host injects its marker only into the trusted top-level document.
export function windowsHost() {
  return typeof window !== 'undefined' && window.__hhWindowsHost === true
    ? window.chrome?.webview
    : undefined;
}

export async function windowsRequest(
  action: WindowsAction,
  value?: string,
  signal?: AbortSignal,
): Promise<string | null> {
  const host = windowsHost();
  if (!host) throw new Error('unavailable');
  const id = crypto.randomUUID();
  return new Promise((resolve, reject) => {
    function cleanup() {
      signal?.removeEventListener('abort', cancel);
      host!.removeEventListener('message', receive);
      window.removeEventListener('pagehide', cancel);
      window.removeEventListener('hh-identity-changed', cancel);
    }
    function cancel() {
      cleanup();
      reject(new Error('identity_changed'));
    }
    function receive(event: Event) {
      const result = (event as MessageEvent).data;
      if (result?.id !== id) return;
      cleanup();
      if (typeof result.error === 'string') reject(new Error(result.error));
      else if (result.value === null || typeof result.value === 'string') resolve(result.value);
      else reject(new Error('invalid_response'));
    }
    if (signal?.aborted) return cancel();
    signal?.addEventListener('abort', cancel);
    host.addEventListener('message', receive);
    window.addEventListener('pagehide', cancel);
    window.addEventListener('hh-identity-changed', cancel);
    try {
      host.postMessage({ action, id, value });
    } catch (error) {
      cleanup();
      reject(error);
    }
  });
}

export function companionContextBridge() {
  return (
    desktopBridge() ??
    (windowsHost()
      ? { postMessage: (data: unknown) => windowsRequest('companionContext', JSON.stringify(data)) }
      : undefined)
  );
}

/** InstalledTransport already opened hosted flows from the authenticated service response. */
export async function openWindowsChannelAuthorization(pluginId: string, flow: AuthorizationFlow) {
  if (installedWindows() && flow.hosted) return;
  const action = pluginId === 'feishu' ? 'openFeishuAuthorization' : 'openAccountAuthorization';
  await windowsRequest(action, flow.authorizationUrl);
}

export function installedWindows() {
  return typeof window !== 'undefined' && window.__hhInstalledWindows === true;
}

// Only a plain draft at the live edge of the main conversation can be reconstructed.
export function snapshotWindowsChat(page: Document, revision: string | null, text: string) {
  const log = page.querySelector('[data-hh-releasable="true"] .chat-view [role="log"]');
  if (!revision || !log || text.length > 262144 || page.querySelector('[data-hh-retain="true"]'))
    return null;
  const overlays = page.querySelectorAll('[role="dialog"], dialog[open], [role="menu"]');
  if (
    Array.from(overlays).some((element) => element.getClientRects().length) ||
    log.scrollHeight - log.scrollTop - log.clientHeight > 2
  )
    return null;
  return { revision, text };
}

export function installedWindowsSync() {
  const host = windowsHost();
  if (!host || !window.__hhInstalledWindows) return undefined;
  return {
    async postMessage(input: unknown) {
      host.postMessage(input);
    },
  };
}

if (typeof window !== 'undefined') {
  windowsHost()?.addEventListener('message', (event) => {
    const message = (event as MessageEvent).data;
    if (typeof message?.petPanelOpen === 'boolean')
      window.dispatchEvent(new CustomEvent('hh-pet-panel', { detail: message.petPanelOpen }));
    if (typeof message?.petVisible === 'boolean')
      window.dispatchEvent(
        new CustomEvent('hh-pet-visibility-changed', { detail: message.petVisible }),
      );
    if (typeof message?.petChanged === 'string')
      window.dispatchEvent(
        new CustomEvent('hh-pet-changed', { detail: { identity: message.petChanged } }),
      );
    if (message && Object.hasOwn(message, 'codexProgress'))
      window.dispatchEvent(
        new CustomEvent('hh-windows-codex-progress', { detail: message.codexProgress }),
      );
    if (message?.codexReady === true) window.dispatchEvent(new Event('hh-codex-cli-applied'));
    if (message?.storageReady === true)
      window.dispatchEvent(new CustomEvent('hh-storage-restart', { detail: { status: 'ready' } }));
    if (message?.storageRecovered === true)
      window.dispatchEvent(
        new CustomEvent('hh-storage-restart', { detail: { status: 'recovered' } }),
      );
    if (message?.petOpen === true)
      window.dispatchEvent(
        new CustomEvent('hh-open-pets', { detail: { deliveryId: message.deliveryId } }),
      );
    if (message?.petOpenMain === true) window.dispatchEvent(new Event('hh-pet-open-main'));
    if (message?.petAttention)
      window.dispatchEvent(new CustomEvent('hh-open-attention', { detail: message.petAttention }));
    const detail = message?.sync;
    if (window.__hhInstalledWindows && detail)
      window.dispatchEvent(new CustomEvent('hh-chat-sync', { detail }));
  });
}

export const windowsCodexBridge = {
  async postMessage(input: unknown) {
    const result = await windowsRequest('windowsCodex', JSON.stringify(input));
    return result === null ? null : JSON.parse(result);
  },
};

export function desktopCodexBridge() {
  return (
    desktopBridge() ?? (windowsHost() && window.__hhWindowsCodex ? windowsCodexBridge : undefined)
  );
}
