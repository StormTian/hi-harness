import { randomUUID } from 'node:crypto';
import { backgroundPauseFor, type EventRecord, type RequestContext } from '@hi-harness/contracts';
import type { EventInboxMetadata, StoredRecord } from '@hi-harness/storage';
import type { EventBatch, EventDelivery } from './api.js';
import type { EventDependencies } from './ports.js';
import { inboxKey, targetKey, type DeliveryEntry } from './records.js';

const MAX_EVENTS = 128;
const MAX_BYTES = 256 * 1024;

/** One bounded target page per tick; a rotating cursor prevents a blocked target starving peers. */
export async function flushInboxes(
  deps: EventDependencies,
  context: RequestContext,
  cursor?: string,
): Promise<string | undefined> {
  if (backgroundPauseFor(await deps.canStartBackground?.(context))) return cursor;
  const windowMs = (await deps.mergeWindowMs?.(context)) ?? 5_000;
  const page = await deps.storage.transaction(context, (tx) =>
    tx.eventInboxTargets({ limit: 100, ...(cursor ? { cursor } : {}) }),
  );
  let frozen = 0;
  let last: string | undefined;
  for (const candidate of page.items) {
    last = candidate.key;
    try {
      if (
        deps.receiver?.admission &&
        (await deps.receiver.admission(context, candidate.target)) === 'deferred'
      )
        continue;
      const created = await deps.storage.transaction(context, async (tx) => {
        if ((await tx.eventDeliveryPage({ limit: 1, target: candidate.target })).items.length)
          return false;
        let first: StoredRecord<EventInboxMetadata> | undefined;
        let actionCursor: string | undefined;
        do {
          const actions = await tx.eventInboxPage({
            target: candidate.target,
            actionOnly: true,
            limit: 100,
            ...(actionCursor ? { cursor: actionCursor } : {}),
          });
          first = actions.items.find(
            (row) => row.value.tag === 'do' && targetKey(row.value.target) === candidate.key,
          );
          actionCursor = actions.nextCursor;
        } while (!first && actionCursor);
        if (!first) return false;
        const now = Date.now();
        const due = Date.parse(first.value.enqueuedAt) + windowMs;
        const deliveryId = randomUUID();
        const selected: {
          row: StoredRecord<EventInboxMetadata>;
          entry: EventDelivery['batch']['events'][number];
        }[] = [];
        // Include the earliest do before old waits, so a bounded batch can never be wait-only.
        let bytes = Buffer.byteLength(JSON.stringify({ batch_id: deliveryId, events: [] }), 'utf8');
        async function add(row: StoredRecord<EventInboxMetadata>) {
          if (targetKey(row.value.target) !== candidate.key) return;
          const event = await tx.get<EventRecord>('events', row.value.eventId);
          if (!event) throw new Error('event_not_found');
          const entry = {
            ...event.value.received,
            decision_result: { target: candidate.target, tag: row.value.tag },
          };
          bytes += Buffer.byteLength(JSON.stringify(entry), 'utf8') + (selected.length ? 1 : 0);
          selected.push({ row, entry });
        }
        const group = first.value.group;
        const route =
          group &&
          (await tx.get<EventBatch>('event_batches', group.batchId))?.value.dispatch?.routes[
            group.index
          ];
        // A committed dispatch group carries one summary for exactly these originals.
        if (group) {
          if (!route || route.target !== candidate.target.id)
            throw new Error('dispatch_route_missing');
          for (const id of route.eventIds) {
            const row = await tx.get<EventInboxMetadata>(
              'event_inbox',
              inboxKey(candidate.target, id),
            );
            if (
              row?.value.group?.batchId !== group.batchId ||
              row.value.group.index !== group.index
            )
              throw new Error('dispatch_event_missing');
            await add(row);
          }
        } else await add(first);
        const full = () => selected.length > MAX_EVENTS || bytes > MAX_BYTES;
        let after: string | undefined;
        while (!group && !full()) {
          const entries = await tx.eventInboxPage({
            target: candidate.target,
            through: new Date(Math.min(now, due)).toISOString(),
            limit: 100,
            ...(after ? { cursor: after } : {}),
          });
          for (const row of entries.items) {
            if (!row.value.group && row.id !== first.id) await add(row);
            if (full()) break;
          }
          if (!entries.nextCursor || full()) break;
          after = entries.nextCursor;
        }
        if (!group && due > now && !full()) return false;
        selected.sort(
          (a, b) =>
            a.row.value.enqueuedAt.localeCompare(b.row.value.enqueuedAt) ||
            a.row.id.localeCompare(b.row.id),
        );
        const actions = selected.filter(({ row }) => row.value.tag === 'do').length;
        const delivery: EventDelivery = {
          createdAt: new Date(now).toISOString(),
          deliveryId,
          parentBatchId: deliveryId,
          ...(group && { dispatchBatchId: group.batchId }),
          target: candidate.target,
          summary:
            route?.summary ?? `${selected.length} related event(s); ${actions} require action.`,
          batch: { batch_id: deliveryId, events: selected.map(({ entry }) => entry) },
        };
        await tx.put<EventDelivery>('event_deliveries', {
          id: deliveryId,
          expectedRevision: null,
          value: delivery,
        });
        await tx.put<DeliveryEntry>('event_delivery_queue', {
          id: deliveryId,
          expectedRevision: null,
          value: {
            delivery,
            eventIds: selected.map(({ row }) => row.value.eventId),
            state: 'queued',
          },
        });
        for (const { row } of selected) await tx.delete('event_inbox', row.id);
        return true;
      });
      if (created && ++frozen >= 10) return last;
    } catch (error) {
      deps.onDeliveryError?.(context, error);
    }
  }
  return page.nextCursor;
}
