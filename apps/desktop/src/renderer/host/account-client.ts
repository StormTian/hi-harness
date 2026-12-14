import {
  desktopBridge,
  installedWindows,
  windowsCodexBridge,
  windowsHost,
  windowsRequest,
} from './desktop-bridge.js';
import type { AccountSessionView } from '@hi-harness/contracts';
import type { AccountLoginProvider } from '../pages/accounts/account-form.js';

export interface DesktopAccountStatus {
  session: AccountSessionView | null;
  revision: string | null;
  serviceId?: string;
  replyStyleUnconfirmed?: true;
}
let revision: string | null = null;
export const desktopIdentity = () => revision;
export async function hasChatGptLogin(identity = desktopIdentity()) {
  const bridge =
    desktopBridge() ??
    (windowsHost() && (installedWindows() || window.__hhWindowsCodex)
      ? windowsCodexBridge
      : undefined);
  const status = (await bridge?.postMessage({ method: 'codexCliStatus', identity })) as
    | { loginStatus?: string }
    | undefined;
  return status?.loginStatus === 'chatgpt' || status?.loginStatus === 'localChatgpt';
}
export function rememberIdentity(status: DesktopAccountStatus) {
  const changed = revision !== status.revision;
  revision = status.revision;
  if (changed) {
    if (windowsHost()) void windowsRequest('petIdentity', revision ?? undefined).catch(() => {});
    window.dispatchEvent(new Event('hh-identity-changed'));
  }
}
export function accountRequest(
  action: 'session',
  input?: { verifyProvider?: boolean },
): Promise<DesktopAccountStatus>;
export function accountRequest(
  action: 'providers',
): Promise<{ items: AccountLoginProvider[]; transferGuest?: string }>;
export function accountRequest(
  action: 'updateProfile',
  input: { displayName: string } | { avatarDataUrl: string },
): Promise<AccountSessionView>;
export function accountRequest(
  action:
    | 'local'
    | 'register'
    | 'login'
    | 'logout'
    | 'selectAgent'
    | 'changePassword'
    | 'externalLogin',
  input?: unknown,
): Promise<{ ok: true; replyStyleUnconfirmed?: true }>;
export async function accountRequest(
  action:
    | 'session'
    | 'providers'
    | 'externalLogin'
    | 'local'
    | 'register'
    | 'login'
    | 'logout'
    | 'selectAgent'
    | 'updateProfile'
    | 'changePassword',
  input?: unknown,
): Promise<
  | DesktopAccountStatus
  | AccountSessionView
  | { ok: true; replyStyleUnconfirmed?: true }
  | { items: AccountLoginProvider[]; transferGuest?: string }
> {
  const native = desktopBridge();
  if (native)
    return native.postMessage({
      method: 'account',
      action,
      input,
      identity: revision,
    }) as Promise<DesktopAccountStatus>;
  if (action === 'externalLogin') {
    // Open during the click gesture. The proxy retains the login proof in an HttpOnly cookie.
    const windows = windowsHost();
    const popup = windows ? null : window.open('about:blank', '_blank');
    if (!windows && !popup) throw new Error('browser_unavailable');
    if (popup) popup.opener = null;
    try {
      const flow = await browserAccountRequest('externalStart', input);
      if (popup) popup.location.href = flow.authorizationUrl;
      else await windowsRequest('openAccountAuthorization', flow.authorizationUrl);
      for (let i = 0; i < 150; i++) {
        await new Promise((resolve) => setTimeout(resolve, 2000));
        const result = await browserAccountRequest('externalComplete', {});
        if (result.status === 'ready') return { ok: true };
      }
      throw new Error('login_expired');
    } finally {
      popup?.close();
    }
  }
  return browserAccountRequest(action, input);
}

async function browserAccountRequest(action: string, input?: unknown) {
  const query =
    action === 'session' &&
    typeof input === 'object' &&
    input !== null &&
    (input as { verifyProvider?: unknown }).verifyProvider === false
      ? '?verifyProvider=0'
      : '';
  const response = await fetch('/hh-account/' + action + query, {
    method: action === 'session' || action === 'providers' ? 'GET' : 'POST',
    headers: {
      'content-type': 'application/json',
      ...(revision ? { 'x-hh-identity': revision } : {}),
    },
    ...(['session', 'providers'].includes(action) ? {} : { body: JSON.stringify(input ?? {}) }),
    redirect: 'error',
    signal: AbortSignal.timeout(30_000),
  });
  const value = await response.json();
  if (!response.ok) throw new Error(value.error ?? 'service_unavailable');
  return value;
}

// A cookie-backed identity is shared by browser tabs. Retire every old page on changes.
const changes =
  typeof window !== 'undefined' && !desktopBridge() && typeof BroadcastChannel === 'function'
    ? new BroadcastChannel('hh-desktop-identity')
    : undefined;
const identityTransitionKey = 'hh.identity-transition';
try {
  if (sessionStorage.getItem(identityTransitionKey))
    document.documentElement.dataset.identityTransition = '';
} catch {
  /* Storage may be unavailable. */
}
changes?.addEventListener('message', () => location.reload());
export function reloadIdentity() {
  changes?.postMessage('changed');
  history.replaceState(null, '', '#chat');
  const root = document.getElementById('root');
  if (!desktopBridge() || !root || matchMedia('(prefers-reduced-motion: reduce)').matches) {
    location.reload();
    return;
  }
  try {
    sessionStorage.setItem(identityTransitionKey, '1');
  } catch {
    /* Optional motion. */
  }
  root.inert = true;
  const animation = root.animate([{ opacity: 1 }, { opacity: 0 }], {
    duration: 600,
    easing: 'ease-in-out',
    fill: 'forwards',
  });
  void animation.finished.then(
    () => location.reload(),
    () => location.reload(),
  );
}
if (import.meta.hot) import.meta.hot.dispose(() => changes?.close());
