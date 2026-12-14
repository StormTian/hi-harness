import {
  DecidedEventsBatchSchema,
  DecisionInputSchema,
  type DecisionEvaluation,
  type EventRecord,
  type RequestContext,
} from '@hi-harness/contracts';
import type { StorageService, StorageTransaction, StoredRecord } from '@hi-harness/storage';
import type { EventBatch } from './api.js';
import {
  listRecords,
  inboxKey,
  type DeliveryEntry,
  type IngressEntry,
  type InboxEntry,
} from './records.js';

type WindowEntry = Omit<IngressEntry, 'state'> & { state: 'new' | 'wait' | 'pending' };

type LegacyEventRecord = Omit<EventRecord, 'evaluation'> & {
  evaluation: DecisionEvaluation | null;
};

/** Run once per scope, before starting ingestion. Original values remain in the same scoped store. */
export async function upgradeEventStorage(storage: StorageService, context: RequestContext) {
  await storage.transaction(
    context,
    async (tx) => {
      await upgradeWindow(tx);
      await upgradeInboxes(tx);
    },
    { stream: 'events' },
  );
}

async function upgradeWindow(tx: StorageTransaction) {
  if (await tx.get('event_storage', 'window-v1')) return;
  const windows = new Map(
    (await listRecords<WindowEntry>(tx, 'event_queue')).map((row) => [row.id, row]),
  );
  for (const row of await listRecords<EventRecord | LegacyEventRecord>(tx, 'events')) {
    const record = row.value;
    const evaluation = record.evaluation;
    const window = windows.get(row.id);
    if (!evaluation) {
      if (window?.value.state) continue;
      await archive(tx, 'events', row);
      if (window) await archive(tx, 'event_queue', window);
      await tx.put<WindowEntry>('event_queue', {
        id: row.id,
        expectedRevision: window?.revision ?? null,
        value: { eventId: row.id, state: 'new' },
      });
      continue;
    }
    if ('batchId' in evaluation) continue;
    await archive(tx, 'events', row);
    if (window) await archive(tx, 'event_queue', window);
    let updated: EventRecord;
    let queued: WindowEntry | undefined;
    if (evaluation.status === 'pending') {
      const input = DecisionInputSchema.parse(evaluation.input);
      await tx.put<EventBatch>('event_batches', {
        id: input.batch_id,
        expectedRevision: null,
        value: { input, result: null },
      });
      updated = {
        ...record,
        evaluation: {
          status: 'pending',
          batchId: input.batch_id,
          decisions: [],
          reason: evaluation.reason,
          ...(evaluation.http_status !== undefined ? { http_status: evaluation.http_status } : {}),
        },
      };
      queued = {
        eventId: row.id,
        state: 'pending',
        ...(record.received.event.target ? { targets: [record.received.event.target] } : {}),
      };
    } else {
      const result = DecidedEventsBatchSchema.parse(evaluation.batch);
      const decisions = result.events
        .filter(({ event }) => event.request_id === record.received.event.request_id)
        .map(({ decision_result }) => decision_result);
      await tx.put<EventBatch>('event_batches', {
        id: result.batch_id,
        expectedRevision: null,
        value: { input: null, result },
      });
      const unconfirmed =
        decisions.some(({ tag }) => tag === 'do') && record.delivery?.status !== 'accepted';
      const { delivery, ...original } = record;
      updated = {
        ...original,
        evaluation: { status: 'decided', batchId: result.batch_id, decisions },
        ...(unconfirmed
          ? { delivery: { status: 'pending', reason: 'legacy_receipt_unconfirmed' } as const }
          : delivery?.status === 'accepted'
            ? { delivery }
            : {}),
      };
      const waiting = decisions.filter(({ tag }) => tag === 'wait').map(({ target }) => target);
      // A previous do may already have executed. Keep its entire event out of re-evaluation.
      if (!unconfirmed && waiting.length > 0)
        queued = { eventId: row.id, state: 'wait', targets: waiting };
    }
    await tx.put<EventRecord>('events', {
      id: row.id,
      expectedRevision: row.revision,
      value: updated,
    });
    if (queued)
      await tx.put<WindowEntry>('event_queue', {
        id: row.id,
        expectedRevision: window?.revision ?? null,
        value: queued,
      });
    else if (window) await tx.delete('event_queue', row.id);
  }
  for (const row of await listRecords<DeliveryEntry | { eventId: string }>(
    tx,
    'event_delivery_queue',
  )) {
    if ('delivery' in row.value) continue;
    await archive(tx, 'event_delivery_queue', row);
    await tx.delete('event_delivery_queue', row.id);
  }
  await tx.put('event_storage', {
    id: 'window-v1',
    expectedRevision: null,
    value: { version: 1 },
  });
}

async function upgradeInboxes(tx: StorageTransaction) {
  if (await tx.get('event_storage', 'inbox-v1')) return;
  for (const row of await listRecords<WindowEntry>(tx, 'event_queue')) {
    const record = await tx.get<EventRecord>('events', row.id);
    if (!record) throw new Error('event_not_found');
    // A failed re-evaluation left old waits in a pending queue entry as well.
    const waiting = record.value.evaluation?.decisions.filter(({ tag }) => tag === 'wait') ?? [];
    if (!waiting.length) continue;
    const remaining =
      row.value.targets?.filter((target) => {
        const decision = record.value.evaluation?.decisions.find(
          (entry) => entry.target.type === target.type && entry.target.id === target.id,
        );
        return !decision;
      }) ?? [];
    for (const decision of waiting) {
      await tx.put<InboxEntry>('event_inbox', {
        id: inboxKey(decision.target, row.id),
        expectedRevision: null,
        value: {
          eventId: row.id,
          target: decision.target,
          tag: 'wait',
          enqueuedAt: record.value.received.receive_timestamp,
        },
      });
    }
    let evaluation = record.value.evaluation;
    if (!remaining.length && evaluation?.status === 'pending') {
      // The last attempt failed, but all targets already had valid judgments. Restore
      // those legacy judgments separately; keep the failed input intact for diagnosis.
      const batchId = `inbox-upgrade:${row.id}`;
      await tx.put<EventBatch>('event_batches', {
        id: batchId,
        expectedRevision: null,
        value: {
          input: null,
          result: {
            batch_id: batchId,
            events: evaluation.decisions.map((decision_result) => ({
              ...record.value.received,
              decision_result,
            })),
          },
        },
      });
      evaluation = { status: 'decided', batchId, decisions: evaluation.decisions };
    }
    await tx.put<EventRecord>('events', {
      id: record.id,
      expectedRevision: record.revision,
      value: {
        ...record.value,
        evaluation,
        delivery:
          record.value.delivery?.status === 'pending'
            ? record.value.delivery
            : { status: 'queued' },
      },
    });
    if (remaining.length)
      await tx.put<IngressEntry>('event_queue', {
        id: row.id,
        expectedRevision: row.revision,
        value: { eventId: row.id, state: 'pending', targets: remaining },
      });
    else await tx.delete('event_queue', row.id);
  }
  await tx.put('event_storage', { id: 'inbox-v1', expectedRevision: null, value: { version: 1 } });
}

async function archive(tx: StorageTransaction, collection: string, row: StoredRecord<unknown>) {
  await tx.put('event_legacy_archive', {
    id: JSON.stringify([collection, row.id]),
    expectedRevision: null,
    value: { collection, ...row },
  });
}
