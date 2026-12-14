import type { SyncServerMessage } from '@hi-harness/contracts';
import type { SyncTransport } from '@hi-harness/client-sdk';

export function nativeSyncTransport(
  bridge: { postMessage(input: unknown): Promise<unknown> },
  target: EventTarget = window,
  identity?: string,
): SyncTransport {
  return (cursor, receiver) => {
    const id = crypto.randomUUID();
    let closed = false;
    const receive = (message: Event) => {
      const detail = (
        message as CustomEvent<{ id: string; type: string; event: SyncServerMessage }>
      ).detail;
      if (closed || detail?.id !== id) return;
      if (detail.type === 'message') receiver.message(detail.event);
      else if (detail.type === 'close') receiver.close();
    };
    target.addEventListener('hh-chat-sync', receive);
    void bridge
      .postMessage({
        method: 'chatSyncOpen',
        id,
        ...(identity ? { identity } : {}),
        ...(cursor ? { cursor } : {}),
      })
      .then(() => {
        // React cleanup may run while the native open is still in flight.
        if (closed) void bridge.postMessage({ method: 'chatSyncClose', id }).catch(() => {});
      })
      .catch(() => {
        if (!closed) receiver.error(new Error('Native sync connection failed'));
      });
    return {
      close() {
        closed = true;
        target.removeEventListener('hh-chat-sync', receive);
        void bridge.postMessage({ method: 'chatSyncClose', id }).catch(() => {});
      },
      ping() {
        if (!closed)
          void bridge
            .postMessage({ method: 'chatSyncPing', id })
            .catch(() => receiver.error(new Error('Native sync connection failed')));
      },
    };
  };
}
