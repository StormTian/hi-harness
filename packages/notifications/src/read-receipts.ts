import {
  dataScopeKey,
  type AttentionSnapshot,
  type MessageView,
  type RequestContext,
} from '@hi-harness/contracts';
import type { StorageService } from '@hi-harness/storage';

const collection = 'attention-read-receipts';
const receipt = (ctx: RequestContext, conversationId: string, messageId: string) =>
  JSON.stringify([ctx.principalId, conversationId, messageId]);

export function createAttentionReadReceipts(storage: StorageService) {
  const listeners = new Map<string, Set<() => void>>();
  const scope = (ctx: RequestContext) => JSON.stringify([dataScopeKey(ctx.scope), ctx.principalId]);
  return {
    subscribe(ctx: RequestContext, notify: () => void) {
      const id = scope(ctx);
      const group = listeners.get(id) ?? new Set();
      group.add(notify);
      listeners.set(id, group);
      return () => {
        group.delete(notify);
        if (!group.size) listeners.delete(id);
      };
    },
    async mark(ctx: RequestContext, conversationId: string, ids: string[]) {
      const changed = await storage.transaction(ctx, async (tx) => {
        const existing = new Set(
          (
            await tx.getMany<boolean>(
              collection,
              ids.map((id) => receipt(ctx, conversationId, id)),
            )
          ).map((row) => row.id),
        );
        const missing = ids.filter((id) => !existing.has(receipt(ctx, conversationId, id)));
        if (!missing.length) return false;
        const rows = await tx.conversationRows<MessageView>({
          kind: 'messages',
          conversationId,
          messageIds: missing,
        });
        const visible = new Set(
          rows
            .filter(
              ({ value: m }) =>
                m.role !== 'user' &&
                m.origin !== 'event' &&
                m.origin !== 'session' &&
                (m.displayText ?? m.text).trim(),
            )
            .map((row) => row.value.messageId),
        );
        // Older conversations can project a final directly from its Run.
        const legacy = missing
          .filter((id) => id.startsWith('assistant-') && !visible.has(id))
          .map((id) => id.slice('assistant-'.length));
        if (legacy.length) {
          const runs = await tx.getConversationRuns(legacy);
          for (const { value: run } of runs)
            if (run.conversationId === conversationId && run.status === 'succeeded')
              visible.add('assistant-' + run.runId);
        }
        for (const id of visible)
          await tx.put(collection, {
            id: receipt(ctx, conversationId, id),
            expectedRevision: null,
            value: true,
          });
        return visible.size > 0;
      });
      if (changed) for (const notify of listeners.get(scope(ctx)) ?? []) notify();
    },
    async annotate(ctx: RequestContext, snapshot: AttentionSnapshot): Promise<AttentionSnapshot> {
      const candidates = snapshot.items.filter(
        (item) => item.kind === 'result' && !item.requiresAction && item.messageId,
      );
      if (!candidates.length) return snapshot;
      const keys = candidates.map((item) => receipt(ctx, item.conversationId, item.messageId!));
      const rows = await storage.transaction(ctx, (tx) => tx.getMany<boolean>(collection, keys));
      if (!rows.length) return snapshot;
      const seen = new Set(rows.map((row) => row.id));
      const read = new Set(candidates.filter((_, i) => seen.has(keys[i]!)).map((item) => item.key));
      return {
        ...snapshot,
        items: snapshot.items.map((item) => (read.has(item.key) ? { ...item, seen: true } : item)),
      };
    },
  };
}
