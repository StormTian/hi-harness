import { useEffect, useRef, useState } from 'react';
import type { createChatClient } from '@hi-harness/client-sdk';
import type { NavigationIntentGuard } from './conversation-search.js';
import type { ChatSnapshot } from '@hi-harness/contracts';
import { t } from '../../i18n/locale.js';
import type { MessageKey } from '../../i18n/locale-messages.js';
import { FeedbackToast } from '../../ui/result-toast.js';

type ForkTarget = { conversationId: string; messageId?: string };

export function ForkIcon() {
  return (
    <svg
      width="16"
      height="16"
      viewBox="0 0 16 16"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.5"
      aria-hidden="true"
    >
      <circle cx="4" cy="3" r="1.75" />
      <circle cx="12" cy="3" r="1.75" />
      <circle cx="4" cy="13" r="1.75" />
      <path d="M4 5v6m8-6c0 5-8 1-8 6" />
    </svg>
  );
}

// A chat view is unmounted on navigation. Keep only pending request IDs in
// this tab, scoped to the account and agent, never message content.
const pendingByClient = new WeakMap<object, Map<string, string>>();
function pendingRequest(client: object, key: string, replace: boolean) {
  let pending = pendingByClient.get(client);
  if (!pending) {
    pending = new Map();
    pendingByClient.set(client, pending);
  }
  let id = replace ? undefined : pending.get(key);
  if (!replace && !id) {
    try {
      id = window.sessionStorage?.getItem(key) ?? undefined;
    } catch {
      // Storage can be unavailable in embedded views.
    }
  }
  const requestId = id ?? crypto.randomUUID();
  pending.set(key, requestId);
  try {
    window.sessionStorage?.setItem(key, requestId);
  } catch {
    // The in-memory entry still survives switching chats.
  }
  return {
    requestId,
    confirm() {
      if (pending.get(key) !== requestId) return;
      pending.delete(key);
      try {
        if (window.sessionStorage?.getItem(key) === requestId)
          window.sessionStorage.removeItem(key);
      } catch {
        // Storage is optional.
      }
    },
  };
}

export function useSidechatFork(
  client: ReturnType<typeof createChatClient>,
  onOpen?: (snapshot: ChatSnapshot) => void,
  scopeKey = '',
  navigationGuard?: NavigationIntentGuard,
) {
  const mounted = useRef(true);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<{ message: MessageKey; unconfirmed?: ForkTarget }>();
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);
  async function open(target: string | ForkTarget, startNew = false) {
    if (!onOpen || busy || !mounted.current) return;
    const intent = navigationGuard?.advance();
    const current = () =>
      mounted.current && (intent === undefined || navigationGuard?.isCurrent(intent));
    setBusy(true);
    setError(undefined);
    try {
      let result: ChatSnapshot;
      if (typeof target === 'string') {
        result = await client.get(target);
      } else {
        // Only explicit recovery can replace a pending request, even after switching chats.
        const key =
          'hh.pendingFork:' + JSON.stringify([scopeKey, target.conversationId, target.messageId]);
        const request = pendingRequest(client, key, startNew);
        result = await client.forkSidechat({ ...target, requestId: request.requestId });
        // Navigation changes where to show the result, not whether the
        // operation completed. A future click must get a fresh request ID.
        request.confirm();
        window.dispatchEvent(new Event('hh-sidechats-changed'));
      }
      if (current()) onOpen(result);
    } catch (cause) {
      if (!current()) return;
      const code =
        cause instanceof Error ? ('code' in cause ? cause.code : cause.message) : undefined;
      if (typeof target === 'string') setError({ message: 'desktop.sidechats.openFailed' });
      else if (code === 'sidechat_running') setError({ message: 'desktop.chat.copyRunning' });
      else if (code === 'sidechat_history_mismatch')
        setError({ message: 'desktop.chat.forkHistoryMismatch' });
      else if (code === 'unknown_outcome')
        setError({ message: 'desktop.chat.forkUnconfirmed', unconfirmed: target });
      else setError({ message: 'desktop.chat.forkFailed' });
    } finally {
      if (mounted.current) setBusy(false);
    }
  }
  const unconfirmed = error?.unconfirmed;
  return {
    busy,
    openParent: (conversationId: string) => open(conversationId),
    create: (conversationId: string, messageId?: string) =>
      open({ conversationId, ...(messageId && { messageId }) }),
    feedback: error && (
      <FeedbackToast
        tone="danger"
        timeout={0}
        event={error}
        action={
          unconfirmed
            ? {
                children: t('desktop.chat.forkAgain'),
                onPress: () => void open(unconfirmed, true),
              }
            : undefined
        }
      >
        {t(error.message)}
      </FeedbackToast>
    ),
  };
}
