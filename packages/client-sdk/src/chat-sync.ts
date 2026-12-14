import type { ChatSnapshot, ConversationChange } from '@hi-harness/contracts';
import type { SyncOptions } from './sync.js';
import type { ChatTransport } from './chat.js';

export interface ChatWatchOptions {
  /** Resume directly from the initial HTTP projection instead of downloading another baseline. */
  cursor?: string;
  /** Ask for bounded native history on each live refresh. */
  paged?: boolean;
  /** 每次读快照时取值：包含的最近消息条数，默认 200。 */
  limit?: () => number;
  onSnapshot(snapshot: ChatSnapshot): void;
  onState: SyncOptions['onState'];
  onError?(error: Error): void;
}
export interface ChatSubscription {
  refresh(): void;
  close(): void;
}
function conversationId(change: ConversationChange): string {
  switch (change.type) {
    case 'conversation.created':
      return change.conversation.conversationId;
    case 'message.created':
    case 'message.updated':
      return change.message.conversationId;
    case 'turn.updated':
      return change.turn.conversationId;
    case 'run.updated':
      return 'detail' in change ? change.detail.run.conversationId : change.conversationId;
  }
}

/** WS invalidations drive the server-owned ChatSnapshot projection; idle clients do no GETs. */
export function watchChat(
  transport: ChatTransport,
  id: string,
  options: ChatWatchOptions,
  read: () => Promise<ChatSnapshot>,
): ChatSubscription {
  if (!transport.connect) throw new Error('Chat sync transport is not configured');
  let closed = false;
  let halted = false;
  let dirty = false;
  let running = false;
  let projectionVersion = 0;
  let retries = 0;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const schedule = (delay = 25) => {
    if (closed || halted || timer || running) return;
    timer = setTimeout(() => {
      timer = undefined;
      void refresh();
    }, delay);
  };
  const invalidate = () => {
    dirty = true;
    schedule();
  };
  async function refresh() {
    if (closed || halted || running || !dirty) return;
    running = true;
    dirty = false;
    const version = projectionVersion;
    try {
      const snapshot = await read();
      if (!closed && !halted && version === projectionVersion) options.onSnapshot(snapshot);
      retries = 0;
    } catch (error) {
      if (!closed && !halted && version === projectionVersion) {
        dirty = true;
        retries++;
        options.onError?.(error instanceof Error ? error : new Error('Chat snapshot failed'));
      }
    } finally {
      running = false;
      if (dirty) schedule(retries ? Math.min(500 * 2 ** (retries - 1), 5000) : 25);
    }
  }
  const sync = transport.connect({
    ...(options.cursor ? { cursor: options.cursor } : {}),
    onState: (state) => {
      if (!closed) {
        if (state === 'disconnected') {
          halted = true;
          dirty = false;
          clearTimeout(timer);
          timer = undefined;
        }
        options.onState(state);
      }
    },
    onError: (error) => {
      if (!closed) options.onError?.(error);
    },
    onEvent(event) {
      if (closed) return;
      // This read happens after the sync baseline, closing the HTTP-to-WS race window.
      if (
        event.type === 'snapshot' ||
        (event.type === 'invalidate' &&
          (!event.conversationIds || event.conversationIds.includes(id))) ||
        (event.type === 'change' && conversationId(event.change) === id)
      )
        invalidate();
    },
  });
  return {
    refresh() {
      projectionVersion++;
      invalidate();
    },
    close() {
      closed = true;
      clearTimeout(timer);
      sync.close();
    },
  };
}
