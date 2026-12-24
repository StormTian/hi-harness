import { createHash } from 'node:crypto';
import { platform } from 'node:os';
import { createLogger } from '@hi-harness/observability';
import {
  ApplicationError,
  backgroundPauseChanged,
  backgroundPauseFor,
  type BackgroundPause,
  type Event,
  type EventTarget,
  type RequestContext,
  type Schedule,
  type ScheduleSource,
  type ScheduleFields,
} from '@hi-harness/contracts';
import type {
  ScheduleTiming,
  StorageService,
  StorageTransaction,
  StoredRecord,
} from '@hi-harness/storage';
import type { ScheduledDelivery, SchedulerService } from './api.js';
import { createClock, clockScope } from './clock.js';
import { latestFire, nextFire } from './time.js';

interface Pending {
  delivery: ScheduledDelivery;
  route: 'direct' | 'event';
  nextFireAt: string | null;
  attempted: boolean;
  retryAt: number;
  attempts: number;
  parked?: boolean;
  uncertain?: boolean;
}
interface Record extends Schedule {
  creationHash: string;
  deleted?: true;
  pending?: Pending;
}
interface ScopeState {
  loading?: Promise<void>;
  loaded: boolean;
  touched: Set<string>;
  parked: Map<string, EventTarget>;
  wakes: Map<string, number>;
}
const collection = 'schedules';
const backgroundWorkLog = createLogger('background-work');
const hash = (value: unknown) => createHash('sha256').update(JSON.stringify(value)).digest('hex');
function clearBackgroundPause(schedule: Schedule) {
  delete schedule.pauseReason;
  delete schedule.backgroundPause;
}

const view = ({
  creationHash: _hash,
  deleted: _deleted,
  pending,
  ...schedule
}: Record): Schedule => {
  if (!pending) clearBackgroundPause(schedule);
  return schedule;
};

export function createSchedulerService(deps: {
  storage: StorageService;
  ingest(context: RequestContext, event: Event): Promise<unknown>;
  dispatch?(
    context: RequestContext,
    delivery: ScheduledDelivery,
  ): Promise<'accepted' | 'deferred' | 'cancelled'>;
  resolveSourceTarget?(context: RequestContext, source: ScheduleSource): Promise<EventTarget>;
  validateTarget?(context: RequestContext, target: EventTarget): Promise<void>;
  hasEventRequest?(context: RequestContext, requestId: string): Promise<boolean>;
  canStartBackground?: import('@hi-harness/contracts').BackgroundAdmissionCheck;
  now?: () => number;
}): SchedulerService {
  const now = deps.now ?? Date.now;
  const timer = createClock(now);
  const scopes = new Map<string, ScopeState>();
  const failures = new Map<string, number>();
  let closed = false;
  function scopeState(context: RequestContext) {
    const key = clockScope(context);
    let state = scopes.get(key);
    if (!state) {
      state = { loaded: false, touched: new Set(), parked: new Map(), wakes: new Map() };
      scopes.set(key, state);
    }
    return state;
  }
  async function sourceTarget(context: RequestContext, source: ScheduleSource) {
    if (deps.resolveSourceTarget) return deps.resolveSourceTarget(context, source);
    if (source.goalId)
      throw new ApplicationError(
        'invalid_request',
        'Goal schedule requires source target resolution',
      );
    return { type: 'main_session', id: source.conversationId } as const;
  }
  function assertExecutionFields(
    target: ScheduleFields['target'],
    sessionPolicy: ScheduleFields['sessionPolicy'],
    startWindowSeconds: ScheduleFields['startWindowSeconds'],
  ) {
    if (
      target?.type === 'decision' &&
      (sessionPolicy !== undefined || startWindowSeconds !== undefined)
    )
      throw new ApplicationError(
        'invalid_request',
        'Decision routing does not support sessionPolicy or startWindowSeconds; specify a conversation target to guarantee these execution settings',
      );
  }
  function register(context: RequestContext, timing: ScheduleTiming) {
    const state = scopeState(context);
    const key = `schedule:${timing.scheduleId}`;
    timer.clock.cancel(context, key);
    state.parked.delete(timing.scheduleId);
    if (timing.parked && timing.target) {
      state.parked.set(timing.scheduleId, timing.target);
      return;
    }
    const at =
      timing.pendingAt ??
      (timing.state === 'active' && timing.nextFireAt ? Date.parse(timing.nextFireAt) : null);
    if (at !== null) timer.clock.schedule(context, key, at, () => fire(context, timing.scheduleId));
  }
  function remember(context: RequestContext, record: Record) {
    const state = scopeState(context);
    if (!state.loaded) state.touched.add(record.scheduleId);
    register(context, {
      scheduleId: record.scheduleId,
      state: record.deleted ? 'cancelled' : record.state,
      nextFireAt: record.nextFireAt,
      pendingAt: record.pending?.retryAt ?? null,
      parked: record.pending?.parked ?? false,
      target: record.pending?.delivery.target ?? null,
    });
  }
  function initialize(context: RequestContext): Promise<void> {
    if (closed) return Promise.resolve();
    const state = scopeState(context);
    if (state.loaded) return Promise.resolve();
    if (state.loading) return state.loading;
    state.loading = (async () => {
      let cursor: string | undefined;
      do {
        const page = await deps.storage.transaction(context, (tx) =>
          tx.listScheduleTiming({
            ownerPrincipalId: context.principalId,
            limit: 200,
            ...(cursor ? { cursor } : {}),
          }),
        );
        for (const timing of page.items) {
          if (state.touched.has(timing.scheduleId)) continue;
          register(context, timing);
          // Recheck a parked Goal once on recovery; it may have changed while offline.
          if (timing.parked) {
            state.parked.delete(timing.scheduleId);
            timer.clock.schedule(context, `schedule:${timing.scheduleId}`, now(), () =>
              fire(context, timing.scheduleId),
            );
          }
        }
        cursor = page.nextCursor;
      } while (cursor);
      state.loaded = true;
      state.touched.clear();
    })().finally(() => {
      delete state.loading;
    });
    return state.loading;
  }
  async function owned(tx: StorageTransaction, context: RequestContext, id: string) {
    const row = await tx.get<Record>(collection, id);
    if (!row || row.value.deleted || row.value.ownerPrincipalId !== context.principalId)
      throw new ApplicationError('not_found', 'Schedule not found');
    return row;
  }
  function expect(row: StoredRecord<Record>, version: number) {
    if (row.value.version !== version)
      throw new ApplicationError('conflict', 'Schedule version changed');
  }
  async function save(tx: StorageTransaction, row: StoredRecord<Record>, value: Record) {
    // An unknown side effect belongs to the frozen occurrence, not the edited plan.
    if (!value.pending?.attempted) {
      delete value.pending;
      clearBackgroundPause(value);
    }
    const saved = {
      ...value,
      version: row.value.version + 1,
      updatedAt: new Date(now()).toISOString(),
    };
    await tx.put(collection, { id: row.id, expectedRevision: row.revision, value: saved });
    return saved;
  }
  async function mutation(
    context: RequestContext,
    run: (tx: StorageTransaction) => Promise<Record>,
  ) {
    const record = await deps.storage.transaction(context, run);
    remember(context, record);
    return view(record);
  }
  const service: SchedulerService = {
    clock: timer.clock,
    async resume(context, target) {
      await initialize(context);
      if (target) {
        const key = JSON.stringify([target.type, target.id]);
        const wakes = scopeState(context).wakes;
        wakes.set(key, (wakes.get(key) ?? 0) + 1);
      }
      if (target)
        for (const [id, parked] of scopeState(context).parked) {
          if (parked.type !== target.type || parked.id !== target.id) continue;
          scopeState(context).parked.delete(id);
          timer.clock.schedule(context, `schedule:${id}`, now(), () => fire(context, id));
        }
      timer.start();
    },
    async close() {
      closed = true;
      await timer.close();
      await Promise.allSettled(
        [...scopes.values()].flatMap((state) => (state.loading ? [state.loading] : [])),
      );
      scopes.clear();
    },
    async create(context, input) {
      const { operationId, source, ...fields } = input;
      assertExecutionFields(fields.target, fields.sessionPolicy, fields.startWindowSeconds);
      const scheduleId = hash([context.principalId, operationId]);
      const oldHash = hash([
        fields.rule,
        fields.timezone,
        fields.instruction,
        fields.missedFirePolicy,
        source,
      ]);
      const creationHash = hash([
        oldHash,
        fields.target ?? null,
        fields.sessionPolicy ?? null,
        fields.startWindowSeconds ?? null,
        null,
      ]);
      const explicitExecution =
        fields.target != null ||
        fields.sessionPolicy !== undefined ||
        fields.startWindowSeconds !== undefined;
      const legacyDecisionHash =
        fields.target?.type === 'decision' && !source.goalId
          ? hash([oldHash, null, null, null, 'decision'])
          : undefined;
      // Read old creation identity before resolving today's routing defaults.
      const previous = await deps.storage.transaction(context, (tx) =>
        tx.get<Record>(collection, scheduleId),
      );
      const replay = (record: Record) => {
        const decisionReplay =
          legacyDecisionHash !== undefined &&
          (record.creationHash === legacyDecisionHash || record.creationHash === oldHash);
        if (
          record.deleted ||
          (!decisionReplay &&
            record.creationHash !== creationHash &&
            (explicitExecution || record.creationHash !== oldHash))
        )
          throw new ApplicationError('conflict', 'Creation call was already used');
        return record;
      };
      if (previous) {
        const record = replay(previous.value);
        remember(context, record);
        return view(record);
      }
      const target = fields.target ?? (await sourceTarget(context, source));
      if (fields.target && fields.target.type !== 'decision')
        await deps.validateTarget?.(context, fields.target);
      return mutation(context, async (tx) => {
        const raced = await tx.get<Record>(collection, scheduleId);
        if (raced) return replay(raced.value);
        const timestamp = now();
        const nextFireAt = nextFire(fields, timestamp, scheduleId);
        if (!nextFireAt)
          throw new ApplicationError('invalid_request', 'One-time schedule must be in the future');
        const schedule: Record = {
          ...fields,
          target,
          ...(target.type !== 'decision' ? { sessionPolicy: fields.sessionPolicy ?? 'reuse' } : {}),
          scheduleId,
          version: 1,
          ownerPrincipalId: context.principalId,
          source,
          state: 'active',
          nextFireAt,
          lastFiredAt: null,
          creationHash,
          createdAt: new Date(timestamp).toISOString(),
          updatedAt: new Date(timestamp).toISOString(),
        };
        await tx.put(collection, { id: scheduleId, expectedRevision: null, value: schedule });
        return schedule;
      });
    },
    get: (context, id) =>
      deps.storage.transaction(context, async (tx) => view((await owned(tx, context, id)).value)),
    findByOperationId(context, operationId) {
      return deps.storage.transaction(context, async (tx) => {
        try {
          return view((await owned(tx, context, hash([context.principalId, operationId]))).value);
        } catch (error) {
          if (error instanceof ApplicationError && error.code === 'not_found') return undefined;
          throw error;
        }
      });
    },
    list(context, query) {
      if (!Number.isInteger(query.limit) || query.limit < 1 || query.limit > 100)
        return Promise.reject(new ApplicationError('invalid_request', 'Invalid page size'));
      return deps.storage.transaction(context, async (tx) => {
        const page = await tx.listSchedules<Record>({
          ...query,
          ownerPrincipalId: context.principalId,
        });
        return { ...page, items: page.items.map((row) => view(row.value)) };
      });
    },
    async update(context, id, version, patch) {
      async function editable(tx: StorageTransaction) {
        const row = await owned(tx, context, id);
        expect(row, version);
        if (row.value.state === 'cancelled' || row.value.state === 'completed')
          throw new ApplicationError('conflict', 'Finished schedules cannot be edited');
        return row;
      }

      // Routing can read from the same storage. Validate outside the write transaction,
      // then recheck the schedule in case it changed during the lookup.
      let originalTarget: EventTarget | undefined;
      if (patch.target === null) {
        const row = await deps.storage.transaction(context, editable);
        originalTarget = await sourceTarget(context, row.value.source);
        if (originalTarget.type === 'goal_session')
          await deps.validateTarget?.(context, originalTarget);
      } else if (patch.target && patch.target.type !== 'decision' && deps.validateTarget) {
        await deps.storage.transaction(context, editable);
        await deps.validateTarget(context, patch.target);
      }
      return mutation(context, async (tx) => {
        const row = await editable(tx);
        const value = {
          ...row.value,
          ...Object.fromEntries(Object.entries(patch).filter(([, v]) => v !== undefined)),
          ...(originalTarget ? { target: originalTarget } : {}),
        } as Record;
        assertExecutionFields(value.target, patch.sessionPolicy, patch.startWindowSeconds);
        if (value.target?.type === 'decision') {
          delete value.sessionPolicy;
          delete value.startWindowSeconds;
        } else if (value.target) value.sessionPolicy ??= 'reuse';
        if (
          patch.rule ||
          patch.timezone ||
          (patch.state === 'active' && row.value.state === 'paused')
        ) {
          const next = nextFire(value, now(), id);
          if (value.state === 'active' && !next)
            throw new ApplicationError(
              'invalid_request',
              'One-time schedule must be in the future',
            );
          value.nextFireAt = next;
        }
        return save(tx, row, value);
      });
    },
    cancel(context, id, version) {
      return mutation(context, async (tx) => {
        const row = await owned(tx, context, id);
        expect(row, version);
        if (row.value.state === 'completed' || row.value.state === 'cancelled') return row.value;
        return save(tx, row, { ...row.value, state: 'cancelled', nextFireAt: null });
      });
    },
    async delete(context, id, version) {
      await mutation(context, async (tx) => {
        const row = await owned(tx, context, id);
        expect(row, version);
        return save(tx, row, { ...row.value, deleted: true, state: 'cancelled', nextFireAt: null });
      });
    },
    async processDue(context) {
      await initialize(context);
      await timer.drain();
    },
  };
  async function finish(
    context: RequestContext,
    id: string,
    pending: Pending,
    fired: boolean,
    cancelled = false,
  ) {
    const record = await deps.storage.transaction(context, async (tx) => {
      const row = await tx.get<Record>(collection, id);
      if (
        !row?.value.pending ||
        row.value.pending.delivery.requestId !== pending.delivery.requestId
      )
        return;
      const value = { ...row.value };
      delete value.pending;
      clearBackgroundPause(value);
      // A retry can retire its frozen occurrence, but only its own version of the plan.
      if (
        cancelled &&
        value.version === pending.delivery.scheduleVersion &&
        !value.deleted &&
        value.state !== 'completed'
      ) {
        value.state = 'cancelled';
        value.nextFireAt = null;
      } else if (value.nextFireAt === pending.delivery.plannedAt) {
        value.nextFireAt = pending.nextFireAt;
        if (
          !value.nextFireAt &&
          value.state !== 'cancelled' &&
          !(cancelled && value.state === 'paused')
        )
          value.state = cancelled ? 'cancelled' : 'completed';
      }
      if (fired) value.lastFiredAt = pending.delivery.plannedAt;
      value.updatedAt = new Date(now()).toISOString();
      await tx.put(collection, { id, expectedRevision: row.revision, value });
      return value;
    });
    if (record) remember(context, record);
  }
  async function fire(context: RequestContext, id: string): Promise<void> {
    const failureKey = JSON.stringify([clockScope(context), id]);
    let missingCapability = false;
    try {
      const row = await deps.storage.transaction(context, (tx) => tx.get<Record>(collection, id));
      if (!row || row.value.ownerPrincipalId !== context.principalId) return;
      let pending = row.value.pending;
      if (!pending) {
        const plan = row.value;
        if (plan.deleted || plan.state !== 'active' || !plan.nextFireAt) return;
        const scheduled = Date.parse(plan.nextFireAt);
        if (scheduled > now()) {
          remember(context, plan);
          return;
        }
        const plannedAt =
          plan.startWindowSeconds && plan.missedFirePolicy === 'once'
            ? latestFire(plan, now(), id, scheduled)
            : plan.nextFireAt;
        const planned = Date.parse(plannedAt);
        const requestId = `schedule:${id}:${plannedAt}`;
        const following = nextFire(plan, planned, id, planned);
        const skip =
          following !== null && Date.parse(following) <= now() && plan.missedFirePolicy === 'skip';
        const legacyGoal = !plan.target && !plan.sessionPolicy && Boolean(plan.source.goalId);
        const direct =
          plan.target?.type !== 'decision' &&
          Boolean(
            plan.target || plan.sessionPolicy || plan.startWindowSeconds || plan.source.goalId,
          );
        let received = false;
        if (legacyGoal) {
          if (!deps.hasEventRequest) {
            missingCapability = true;
            throw new ApplicationError(
              'invalid_request',
              'Legacy Goal schedule requires Event receipt lookup',
            );
          }
          received = await deps.hasEventRequest(context, requestId);
        }
        const directTarget = plan.target?.type === 'decision' ? undefined : plan.target;
        let target: EventTarget = directTarget ?? {
          type: 'main_session',
          id: plan.source.conversationId,
        };
        let cancelled = false;
        if (direct && !plan.target && !received && !skip) {
          if (plan.source.goalId && !deps.resolveSourceTarget) {
            missingCapability = true;
            throw new ApplicationError(
              'invalid_request',
              'Goal schedule requires target resolution',
            );
          }
          try {
            target = await sourceTarget(context, plan.source);
          } catch (error) {
            if (error instanceof ApplicationError && error.code === 'not_found') cancelled = true;
            else throw error;
          }
        }
        pending = {
          delivery: {
            scheduleId: id,
            scheduleVersion: plan.version,
            requestId,
            plannedAt,
            timezone: plan.timezone,
            instruction: plan.instruction,
            source: { ...plan.source },
            target,
            sessionPolicy: plan.sessionPolicy ?? 'reuse',
            ...(plan.startWindowSeconds
              ? { latestStartAt: planned + plan.startWindowSeconds * 1000 }
              : {}),
          },
          route: direct ? 'direct' : 'event',
          nextFireAt: nextFire(plan, now(), id, planned),
          attempted: false,
          attempts: 0,
          retryAt: now(),
        };
        const reserved = pending;
        const current = await deps.storage.transaction(context, async (tx) => {
          const current = await tx.get<Record>(collection, id);
          if (!current || current.revision !== row.revision)
            return { row: current, reserved: false };
          const value = { ...current.value, nextFireAt: plannedAt, pending: reserved };
          clearBackgroundPause(value);
          const saved = await tx.put(collection, { id, expectedRevision: current.revision, value });
          return { row: saved, reserved: true };
        });
        if (!current.reserved) {
          if (current.row) remember(context, current.row.value);
          return;
        }
        if (skip || received || cancelled) {
          await finish(context, id, pending, received, cancelled);
          return;
        }
      }
      if (
        !pending.attempted &&
        pending.delivery.latestStartAt !== undefined &&
        now() > pending.delivery.latestStartAt
      ) {
        await finish(context, id, pending, false);
        return;
      }
      if (pending.route === 'direct' && !deps.dispatch) {
        missingCapability = true;
        throw new ApplicationError('invalid_request', 'Targeted schedule requires direct dispatch');
      }
      const identity = pending.delivery.requestId;
      // An uncertain attempted handoff must be reconciled with its frozen identity, not
      // stopped as a new task. Budget deferral preserves an unattempted occurrence.
      let pause: BackgroundPause | undefined;
      if (!pending.attempted) {
        try {
          pause = backgroundPauseFor(await deps.canStartBackground?.(context));
        } catch {
          pause = { reason: 'background_budget_unavailable' };
        }
      }
      if (pause) {
        const blocked = await deps.storage.transaction(context, async (tx) => {
          const current = await tx.get<Record>(collection, id);
          const delivery = current?.value.pending;
          if (
            !current ||
            !delivery ||
            delivery.attempted ||
            delivery.delivery.requestId !== identity
          )
            return;
          const value: Record = {
            ...current.value,
            pending: { ...delivery, parked: false, retryAt: now() + 60_000 },
          };
          const changed = backgroundPauseChanged(value.backgroundPause, pause);
          const previousReason = value.backgroundPause?.reason ?? value.pauseReason;
          if (changed) value.backgroundPause = pause;
          if (pause.reason === 'background_budget_exhausted') value.pauseReason = pause.reason;
          else delete value.pauseReason;
          await tx.put(collection, { id, expectedRevision: current.revision, value });
          return { record: value, changed, previousReason };
        });
        if (blocked) {
          if (blocked.changed)
            backgroundWorkLog.info('background_work.blocked', {
              taskType: 'schedule',
              taskId: identity,
              scheduleId: id,
              previousReason: blocked.previousReason,
              reason: pause.reason,
              budget: pause.budget,
            });
          remember(context, blocked.record);
        }
        return;
      }
      const claimed = await deps.storage.transaction(context, async (tx) => {
        const current = await tx.get<Record>(collection, id);
        const delivery = current?.value.pending;
        if (!current || !delivery || delivery.delivery.requestId !== identity) return null;
        const value = {
          ...current.value,
          pending: { ...delivery, attempted: true, parked: false },
        };
        clearBackgroundPause(value);
        await tx.put(collection, { id, expectedRevision: current.revision, value });
        return {
          pending: value.pending,
          previousReason: current.value.backgroundPause?.reason ?? current.value.pauseReason,
        };
      });
      if (!claimed) return;
      if (claimed.previousReason)
        backgroundWorkLog.info('background_work.admitted', {
          taskType: 'schedule',
          taskId: identity,
          scheduleId: id,
          previousReason: claimed.previousReason,
        });
      pending = claimed.pending;
      const targetKey = JSON.stringify([pending.delivery.target.type, pending.delivery.target.id]);
      const wakeVersion = scopeState(context).wakes.get(targetKey) ?? 0;
      let result: 'accepted' | 'deferred' | 'cancelled' = 'accepted';
      if (pending.route === 'direct') result = await deps.dispatch!(context, pending.delivery);
      else
        await deps.ingest(context, {
          request_id: pending.delivery.requestId,
          timestamp: pending.delivery.plannedAt,
          client: { os: platform(), app: 'hh.scheduler', detail: { scheduleId: id } },
          body: {
            scheduleId: id,
            scheduleVersion: pending.delivery.scheduleVersion,
            plannedAt: pending.delivery.plannedAt,
            instruction: pending.delivery.instruction,
            source: { ...pending.delivery.source },
          },
        });
      if (result === 'deferred') {
        const record = await deps.storage.transaction(context, async (tx) => {
          const current = await tx.get<Record>(collection, id);
          if (!current?.value.pending || current.value.pending.delivery.requestId !== identity)
            return;
          const value: Record = {
            ...current.value,
            pending: {
              ...current.value.pending,
              attempted: current.value.pending.uncertain ?? false,
              parked: true,
            },
          };
          if (
            !value.pending!.uncertain &&
            (value.deleted ||
              value.state !== 'active' ||
              value.version !== pending!.delivery.scheduleVersion)
          )
            delete value.pending;
          await tx.put(collection, { id, expectedRevision: current.revision, value });
          return value;
        });
        if (record) {
          remember(context, record);
          if (record.pending && (scopeState(context).wakes.get(targetKey) ?? 0) !== wakeVersion) {
            scopeState(context).parked.delete(id);
            timer.clock.schedule(context, `schedule:${id}`, now(), () => fire(context, id));
          }
        }
      } else await finish(context, id, pending, result === 'accepted', result === 'cancelled');
      failures.delete(failureKey);
    } catch (error) {
      // Factory capabilities cannot recover in this process. Keep the durable point
      // for the next host, but do not rewrite it every minute without a receiver.
      if (missingCapability) throw error;
      const attempts = (failures.get(failureKey) ?? 0) + 1;
      failures.set(failureKey, attempts);
      const at = now() + Math.min(60_000, 1000 * 2 ** Math.min(attempts - 1, 6));
      try {
        const record = await deps.storage.transaction(context, async (tx) => {
          const current = await tx.get<Record>(collection, id);
          if (!current?.value.pending) return;
          const value = {
            ...current.value,
            pending: {
              ...current.value.pending,
              retryAt: at,
              attempts,
              parked: false,
              uncertain: current.value.pending.uncertain || current.value.pending.attempted,
            },
          };
          await tx.put(collection, { id, expectedRevision: current.revision, value });
          return value;
        });
        if (record) remember(context, record);
        else timer.clock.schedule(context, `schedule:${id}`, at, () => fire(context, id));
      } catch {
        timer.clock.schedule(context, `schedule:${id}`, at, () => fire(context, id));
      }
      throw error;
    }
  }
  return service;
}
