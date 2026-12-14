import { ApplicationError, type JsonValue } from '@hi-harness/contracts';
import type { StorageTransaction, StoredRecord } from '@hi-harness/storage';
import type { PluginHostContext, PluginMigration, PluginNotifications } from './api.js';

export type Cleanup = () => void | Promise<void>;
export function activationResources(
  cleanups: Cleanup[],
  signal: AbortSignal,
  enabled: () => boolean,
  run: (work: () => Promise<void>) => void,
): PluginHostContext['resources'] {
  function defer(cleanup: Cleanup) {
    signal.throwIfAborted();
    if (typeof cleanup !== 'function') throw new Error('Expected a cleanup function');
    cleanups.push(cleanup);
  }
  return {
    defer,
    interval(callback, ms) {
      signal.throwIfAborted();
      if (!Number.isSafeInteger(ms) || ms < 1 || ms > 2147483647 || typeof callback !== 'function')
        throw new Error('Invalid plugin interval');
      let running = false;
      const timer = setInterval(() => {
        if (running || signal.aborted || !enabled()) return;
        running = true;
        run(async () => {
          try {
            await callback();
          } finally {
            running = false;
          }
        });
      }, ms);
      timer.unref();
      defer(() => clearInterval(timer));
    },
    listen(target, event, listener) {
      signal.throwIfAborted();
      const handler = (value: Event) => {
        if (!signal.aborted && enabled())
          run(async () => {
            await listener(value);
          });
      };
      target.addEventListener(event, handler);
      defer(() => target.removeEventListener(event, handler));
    },
  };
}
export type Observer = {
  topic: keyof PluginNotifications;
  handle: (value: unknown) => void | Promise<void>;
};
export function notification(collection: string, value: JsonValue) {
  if (collection === 'conversation-messages') return { topic: 'message', value } as const;
  if (collection === 'conversation-changes') return { topic: 'conversation', value } as const;
  if (collection === 'events')
    return {
      topic: 'event',
      value: (value as { received: { event: JsonValue } }).received.event,
    } as const;
  return;
}

// Read the original page set before writes. Some storage providers order pages by revision.
export async function migrateRecords(
  tx: StorageTransaction,
  pluginId: string,
  from: number,
  to: number,
  migrate: PluginMigration,
  encode: (value: unknown) => JsonValue,
) {
  if (to < from) throw new ApplicationError('conflict', 'Cannot downgrade a plugin data schema');
  const collection = 'plugin:' + pluginId;
  const records: StoredRecord<JsonValue>[] = [];
  let cursor: string | undefined;
  do {
    const page = await tx.list<JsonValue>(collection, { limit: 100, ...(cursor && { cursor }) });
    records.push(...page.items);
    cursor = page.nextCursor;
  } while (cursor);
  for (const { id, revision, value } of records) {
    const next = encode(await migrate(structuredClone(value), from, to));
    await tx.put(collection, { id, expectedRevision: revision, value: next });
  }
}
