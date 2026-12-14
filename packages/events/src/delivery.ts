import {
  BatchReceiptSchema,
  backgroundPauseFor,
  type EventRecord,
  type RequestContext,
} from '@hi-harness/contracts';
import type { EventDeliveryMetadata, StorageTransaction } from '@hi-harness/storage';
import type { EventDependencies } from './ports.js';
import { flushInboxes } from './inbox.js';
import {
  assertCurrentDelivery,
  assertCurrentEvent,
  scopeKey,
  type DeliveryEntry,
} from './records.js';

export async function requeuePendingDeliveries(tx: StorageTransaction) {
  let cursor: string | undefined;
  do {
    const page = await tx.eventDeliveryPage({
      limit: 10,
      state: 'pending',
      ...(cursor ? { cursor } : {}),
    });
    for (const metadata of page.items) {
      const row = await tx.get<DeliveryEntry>('event_delivery_queue', metadata.id);
      if (!row) continue;
      assertCurrentDelivery(row.value);
      if (row.value.state === 'pending')
        await tx.put<DeliveryEntry>('event_delivery_queue', {
          id: row.id,
          expectedRevision: row.revision,
          value: { ...row.value, state: 'queued' },
        });
    }
    cursor = page.nextCursor;
  } while (cursor);
}

/** Frozen retries, bounded metadata reads and two concurrent handoffs per account across Agents. */
export function createEventDelivery(deps: EventDependencies) {
  const running = new Map<string, Promise<void>>();
  const accounts = new Map<string, number>();
  const inboxCursors = new Map<string, string>();
  const queueCursors = new Map<string, string>();
  async function flush(context: RequestContext) {
    const scope = scopeKey(context);
    try {
      const cursor = await flushInboxes(deps, context, inboxCursors.get(scope));
      if (cursor) inboxCursors.set(scope, cursor);
      else inboxCursors.delete(scope);
    } catch (error) {
      deps.onDeliveryError?.(context, error);
    }
  }
  return {
    async deliver(context: RequestContext, eventId: string): Promise<EventRecord> {
      const record = await getEvent(context, eventId);
      if (!deps.receiver) return record;
      await flush(context);
      let cursor: string | undefined;
      do {
        const page = await deps.storage.transaction(context, (tx) =>
          tx.eventDeliveryPage({ limit: 10, eventId, ...(cursor ? { cursor } : {}) }),
        );
        for (const row of page.items) await send(context, row, true);
        cursor = page.nextCursor;
      } while (cursor);
      return getEvent(context, eventId);
    },
    async process(context: RequestContext) {
      if (!deps.receiver) return;
      await flush(context);
      const scope = scopeKey(context);
      const cursor = queueCursors.get(scope);
      const page = await deps.storage.transaction(context, (tx) =>
        tx.eventDeliveryPage({ limit: 10, state: 'queued', ...(cursor ? { cursor } : {}) }),
      );
      if (page.nextCursor) queueCursors.set(scope, page.nextCursor);
      else queueCursors.delete(scope);
      let next = 0;
      const worker = async () => {
        while (next < page.items.length) await send(context, page.items[next++]!, false);
      };
      await Promise.all([worker(), worker()]);
    },
  };
  async function getEvent(context: RequestContext, eventId: string) {
    const record = await deps.storage.transaction(
      context,
      async (tx) => (await tx.get<EventRecord>('events', eventId))?.value,
    );
    if (!record) throw new Error('event_not_found');
    assertCurrentEvent(record);
    return record;
  }
  function send(
    context: RequestContext,
    row: EventDeliveryMetadata,
    explicit: boolean,
  ): Promise<void> {
    const key = JSON.stringify([scopeKey(context), row.id]);
    const active = running.get(key);
    if (active) return active;
    const account = JSON.stringify([context.scope.tenantId, context.scope.accountId]);
    if ((accounts.get(account) ?? 0) >= 2) return Promise.resolve();
    accounts.set(account, (accounts.get(account) ?? 0) + 1);
    const work = perform(context, row, explicit)
      .catch((error) => {
        deps.onDeliveryError?.(context, error);
      })
      .finally(() => {
        running.delete(key);
        const count = accounts.get(account)! - 1;
        if (count) accounts.set(account, count);
        else accounts.delete(account);
      });
    running.set(key, work);
    return work;
  }
  async function perform(
    context: RequestContext,
    metadata: EventDeliveryMetadata,
    explicit: boolean,
  ) {
    const admission =
      (await deps.receiver!.admission?.(context, metadata.target, metadata.id)) ?? 'ready';
    if (admission === 'deferred') return;
    // A known durable receipt remains retrievable even after the budget is exhausted.
    if (admission !== 'accepted' && backgroundPauseFor(await deps.canStartBackground?.(context)))
      return;
    const row = await deps.storage.transaction(context, (tx) =>
      tx.get<DeliveryEntry>('event_delivery_queue', metadata.id),
    );
    if (!row) return;
    assertCurrentDelivery(row.value);
    if (!explicit && row.value.state !== 'queued') return;
    let outcome: NonNullable<EventRecord['delivery']>;
    try {
      const result = await deps.receiver!.accept(context, row.value.delivery);
      if (result.status === 'deferred') return;
      const receipt = BatchReceiptSchema.parse(result);
      if (receipt.batch_id !== metadata.id) throw new Error('invalid_receipt');
      outcome = { status: 'accepted', receipt, receivedAt: new Date().toISOString() };
    } catch {
      outcome = { status: 'pending', reason: 'receipt_unconfirmed' };
    }
    await deps.storage.transaction(context, async (tx) => {
      const current = await tx.get<DeliveryEntry>('event_delivery_queue', metadata.id);
      if (!current) return;
      if (outcome.status === 'accepted') await tx.delete('event_delivery_queue', metadata.id);
      else
        await tx.put<DeliveryEntry>('event_delivery_queue', {
          id: metadata.id,
          expectedRevision: current.revision,
          value: { ...current.value, state: 'pending' },
        });
      for (const eventId of row.value.eventIds) {
        const event = await tx.get<EventRecord>('events', eventId);
        if (!event) throw new Error('event_not_found');
        const outstanding = await tx.eventOutstanding(eventId);
        const delivery: NonNullable<EventRecord['delivery']> =
          outstanding === 'pending'
            ? { status: 'pending', reason: 'receipt_unconfirmed' }
            : outstanding === 'queued'
              ? { status: 'queued' }
              : outcome;
        await tx.put<EventRecord>('events', {
          id: eventId,
          expectedRevision: event.revision,
          value: { ...event.value, delivery },
        });
      }
    });
  }
}
