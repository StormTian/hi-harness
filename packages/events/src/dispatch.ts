import { isDeepStrictEqual } from 'node:util';
import { randomUUID } from 'node:crypto';
import {
  ApplicationError,
  backgroundPauseFor,
  EventDispatchSchema,
  type DecidedEventsBatch,
  type DecisionEvaluation,
  type DecisionInput,
  type EventProcessingSettings,
  type EventRecord,
  type EventTarget,
  type RequestContext,
} from '@hi-harness/contracts';
import { withDispatchMaterial } from './dispatch-material.js';
import { requeuePendingDeliveries } from './delivery.js';
import { compileEventDispatch } from '@hi-harness/context';
import type { StorageTransaction } from '@hi-harness/storage';
import type { EventBatch } from './api.js';
import type { EventDependencies } from './ports.js';
import { lastAdvancement, listRecords, targetKey, type IngressEntry } from './records.js';

const leaseMs = 10 * 60_000;
const invalid = (message: string) => new ApplicationError('invalid_request', message);

export async function processDispatch(
  deps: EventDependencies,
  context: RequestContext,
  settings: EventProcessingSettings,
  shutdown: AbortSignal,
  apply: (
    tx: StorageTransaction,
    record: EventRecord,
    batchId: string,
    result: DecidedEventsBatch,
    evaluation: DecisionEvaluation,
    outstanding: EventTarget[],
    memoryFailed: boolean,
    groups: Map<string, number>,
  ) => Promise<void>,
) {
  if (
    !deps.dispatchEvents ||
    !deps.snapshot ||
    !deps.processing ||
    backgroundPauseFor(await deps.canStartBackground?.(context))
  )
    return;
  const attemptId = randomUUID();
  const current = async (tx: StorageTransaction) => {
    const policy = await deps.processing!(tx, context);
    return policy.mode === 'main' && policy.revision === settings.revision;
  };
  const signal = AbortSignal.any([shutdown, AbortSignal.timeout(leaseMs)]);
  const claimed = await deps.storage.transaction(context, async (tx) => {
    if (!(await current(tx))) return [];
    const queue = await listRecords<IngressEntry>(tx, 'event_queue');
    const now = Date.now();
    if (
      queue.some(
        ({ value: { claim } }) =>
          claim && claim.expiresAt > now && claim.revision === settings.revision,
      )
    )
      return [];
    const records = [];
    for (const row of queue) {
      const event = await tx.get<EventRecord>('events', row.id);
      if (!event) throw new Error('event_not_found');
      if (
        Date.parse(event.value.received.event.timestamp) <
        now - (settings.intervalMinutes + 10) * 60_000
      ) {
        await tx.put('events', {
          id: row.id,
          expectedRevision: event.revision,
          value: { ...event.value, expiredAt: new Date(now).toISOString() },
        });
        await tx.delete('event_queue', row.id);
        continue;
      }
      if (row.value.memoryOnly) continue;
      await tx.put('event_queue', {
        id: row.id,
        expectedRevision: row.revision,
        value: {
          ...row.value,
          claim: { id: attemptId, revision: settings.revision, expiresAt: now + leaseMs },
        },
      });
      records.push({
        record: event.value,
        outstanding: row.value.targets,
        last: await lastAdvancement(tx, event.value),
      });
    }
    if (records.length) await requeuePendingDeliveries(tx);
    return records.sort(
      (a, b) =>
        a.record.received.receive_timestamp.localeCompare(b.record.received.receive_timestamp) ||
        a.record.eventId.localeCompare(b.record.eventId),
    );
  });
  if (!claimed.length) return;
  let committed = false;
  let evidence: EventBatch | undefined;
  try {
    const eligibleMainEvents = claimed
      .filter(
        ({ record, outstanding }) =>
          record.received.event.target?.type !== 'goal_session' &&
          (!outstanding || outstanding.some((target) => target.type === 'main_session')),
      )
      .map(({ record }) => record.received);
    const snapshot = await deps.snapshot(context, claimed[0]!.record.received, eligibleMainEvents);
    const materials = [];
    const candidates = new Map<string, EventTarget[]>();
    const rules = new Map<string, DecisionInput['routing_rules'][number]>();

    for (const { record, outstanding, last } of claimed) {
      const pinned = record.received.event.target;
      const allowed = outstanding ?? (pinned ? [pinned] : undefined);
      const available = snapshot.routing_rules.filter(
        ({ target }) => !allowed || allowed.some((t) => targetKey(t) === targetKey(target)),
      );

      for (const rule of available) rules.set(targetKey(rule.target), rule);
      if (available.length)
        candidates.set(
          record.eventId,
          available.map((rule) => rule.target),
        );
      materials.push({
        eventId: record.eventId,
        ...record.received,
        targets: available.map((rule) => rule.target.id),
        ...(last ? { last_advancement: last } : {}),
      });
    }
    if (!candidates.size) return;
    const input: DecisionInput = {
      subscriptions: snapshot.subscriptions,
      user_profile: snapshot.user_profile,
      batch_id: attemptId,
      events: claimed
        .filter(({ record }) => candidates.has(record.eventId))
        .map(({ record }) => record.received),
      routing_rules: [...rules.values()],
    };
    const submit = async (value: import('@hi-harness/contracts').EventDispatch) => {
      const dispatch = EventDispatchSchema.parse(value);
      await deps.storage.transaction(context, async (tx) => {
        const previous = (await tx.get<EventBatch>('event_batches', attemptId))?.value.dispatch;
        if (previous) {
          if (!isDeepStrictEqual(previous, dispatch))
            throw new ApplicationError('conflict', 'Different routes already committed');
          return;
        }
        signal.throwIfAborted();
        if (!(await current(tx)))
          throw new ApplicationError('conflict', 'Event processing mode changed');
        const none = new Set(dispatch.noAction);
        if (none.size !== dispatch.noAction.length || [...none].some((id) => !candidates.has(id)))
          throw invalid('Invalid noAction event');
        const groups = new Map<string, Map<string, number>>();
        dispatch.routes.forEach((route, index) => {
          for (const id of route.eventIds) {
            if (!candidates.get(id)?.some((t) => t.id === route.target) || none.has(id))
              throw invalid('Invalid event or target');
            const map = groups.get(id) ?? new Map<string, number>();
            if (map.has(route.target)) throw invalid('Duplicate event for target');
            map.set(route.target, index);
            groups.set(id, map);
          }
        });
        const result: DecidedEventsBatch = { batch_id: attemptId, events: [] };
        for (const { record } of claimed) {
          const targets = candidates.get(record.eventId);
          if (!targets) continue;
          const row = await tx.get<IngressEntry>('event_queue', record.eventId);
          if (row?.value.claim?.id !== attemptId || row.value.claim.expiresAt <= Date.now())
            throw new ApplicationError('conflict', 'Event claim expired');
          const routes = groups.get(record.eventId);
          if (!routes && !none.has(record.eventId)) throw invalid('Missing event disposition');
          const events = targets.map((target) => ({
            ...record.received,
            decision_result: {
              target,
              tag: routes?.has(target.id) ? ('do' as const) : ('record' as const),
            },
          }));
          const local = { batch_id: attemptId, events };
          await apply(
            tx,
            record,
            attemptId,
            local,
            { status: 'decided', batch: local },
            targets,
            false,
            routes ?? new Map(),
          );
          result.events.push(...events);
        }
        await tx.put<EventBatch>('event_batches', {
          id: attemptId,
          expectedRevision: null,
          value: { input, result, dispatch, evaluatedAt: new Date().toISOString() },
        });
      });
      committed = true;
    };
    await withDispatchMaterial(materials, signal, async (path, readMaterial) => {
      const instruction = await compileEventDispatch(input, path, materials.length);
      evidence = { input, result: null, evaluatedAt: new Date().toISOString() };
      await deps.storage.transaction(context, async (tx) => {
        await tx.put('event_requests', {
          id: attemptId,
          expectedRevision: null,
          value: { body: instruction },
        });
      });
      await deps.dispatchEvents!(context, { attemptId, instruction, signal, readMaterial, submit });
    });
    if (!committed) throw new Error('event_dispatch_not_submitted');
  } catch (error) {
    if (!committed) {
      if (evidence && !shutdown.aborted) {
        const failed = evidence;
        await deps.storage.transaction(context, async (tx) => {
          if (!(await current(tx))) return;
          const records = [];
          for (const { record } of claimed) {
            const row = await tx.get<IngressEntry>('event_queue', record.eventId);
            if (row?.value.claim?.id === attemptId) records.push(record);
          }
          if (!records.length) return;
          await tx.put('event_batches', { id: attemptId, expectedRevision: null, value: failed });
          for (const record of records) {
            const original = await tx.get<EventRecord>('events', record.eventId);
            if (!original) throw new Error('event_not_found');
            await tx.put<EventRecord>('events', {
              id: record.eventId,
              expectedRevision: original.revision,
              value: {
                ...original.value,
                evaluation: {
                  status: 'pending',
                  batchId: attemptId,
                  reason: 'provider_error',
                  decisions: original.value.evaluation?.decisions ?? [],
                },
              },
            });
          }
        });
      }
      throw error;
    }
  } finally {
    await deps.storage.transaction(context, async (tx) => {
      for (const { record } of claimed) {
        const row = await tx.get<IngressEntry>('event_queue', record.eventId);
        if (row?.value.claim?.id !== attemptId) continue;
        const { claim: _claim, ...value } = row.value;
        await tx.put('event_queue', { id: row.id, expectedRevision: row.revision, value });
      }
    });
  }
}
