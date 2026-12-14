import { createHash } from 'node:crypto';
import {
  ApplicationError,
  dataScopeKey,
  hostTimezone,
  taskTimeState,
  type RequestContext,
} from '@hi-harness/contracts';
import { createLogger } from '@hi-harness/observability';
import { createPromptService } from '@hi-harness/prompts';
import type { ConversationService, DeliverMessageInput } from '@hi-harness/conversations';
import type { SchedulerService } from '@hi-harness/scheduler';
import type { SqliteStorageHandle, TaskTiming } from '@hi-harness/storage';
import { taskTimeText } from '@hi-harness/context';

const marksCollection = 'task-nudge';
const targetsCollection = 'task-nudge-targets';
const batchIntervalMs = 60_000;
const batchLimit = 10;
const titleExcerptLimit = 2000;
const digest = (value: string) => createHash('sha256').update(value).digest('hex');
const scopeKey = (context: RequestContext) =>
  JSON.stringify([dataScopeKey(context.scope), context.principalId]);
const recordKey = (context: RequestContext, id: string) => `${digest(context.principalId)}:${id}`;
const batchesCollection = (context: RequestContext) =>
  `task-nudge-batches:${digest(context.principalId)}`;
const ownerOf = (task: TaskTiming) =>
  task.goalId !== null ? `goal:${task.goalId}` : `conversation:${task.conversationId}`;
type Point = { id: string; taskId: string; kind: 'check' | 'due'; at: number; owner: string };
type Batch = {
  owner: string;
  points: string[];
  request: DeliverMessageInput;
};
type Registration = { work: () => Promise<void>; delay: number };
type Index = {
  context: RequestContext;
  tasks: Map<string, TaskTiming>;
  points: Map<string, Point>;
  byOwner: Map<string, Map<string, Point>>;
  reserved: Set<string>;
  batches: Map<string, Batch>;
  uncertain: Map<string, string>;
  slots: Map<string, number>;
  parked: Set<string>;
  registrations: Map<string, Registration>;
  ready?: Promise<void>;
};
const pointClockKey = (point: Point) => `task-nudge:point:${point.taskId}:${point.kind}`;
const batchClockKey = (id: string) => `task-nudge:batch:${id}`;

export interface TaskNudgeService {
  resume(context: RequestContext): Promise<void>;
  changed(context: RequestContext, taskId: string): Promise<void>;
  goalChanged(context: RequestContext, goalId: string): Promise<void>;
  close(): Promise<void>;
}

/**
 * Task is the scheduling fact; Scheduler owns all time and retry callbacks.
 * Only an attempted message is frozen durably, so an unknown acknowledgement can
 * never turn into a different message after a Task mutation or process restart.
 */
export function createTaskNudge(deps: {
  storage: Pick<SqliteStorageHandle, 'tasks' | 'goals' | 'transaction'>;
  conversations: Pick<ConversationService, 'goal' | 'get' | 'deliver'>;
  scheduler: Pick<SchedulerService, 'clock'>;
  enabled: () => boolean;
  now?: () => number;
}): TaskNudgeService {
  const now = deps.now ?? Date.now;
  const prompts = createPromptService();
  const indexes = new Map<string, Index>();
  const owners = new Map<string, Promise<unknown>>();
  const running = new Set<Promise<void>>();
  let closed = false;

  function index(context: RequestContext): Index {
    const key = scopeKey(context);
    let state = indexes.get(key);
    if (!state) {
      state = {
        context,
        tasks: new Map(),
        points: new Map(),
        byOwner: new Map(),
        reserved: new Set(),
        batches: new Map(),
        uncertain: new Map(),
        slots: new Map(),
        parked: new Set(),
        registrations: new Map(),
      };
      indexes.set(key, state);
    }
    return state;
  }

  function cancel(state: Index, key: string) {
    state.registrations.delete(key);
    deps.scheduler.clock.cancel(state.context, key);
  }

  async function execute(state: Index, key: string, entry: Registration, propagate = false) {
    if (closed || state.registrations.get(key) !== entry) return;
    const work = Promise.resolve().then(entry.work);
    running.add(work);
    try {
      await work;
      if (state.registrations.get(key) === entry) state.registrations.delete(key);
    } catch (error) {
      createLogger('task-nudge').error('task_nudge.failed', { code: 'unavailable', key, error });
      if (!closed && state.registrations.get(key) === entry) {
        entry.delay = Math.min(entry.delay * 2, 60_000);
        deps.scheduler.clock.schedule(state.context, key, now() + entry.delay, () =>
          execute(state, key, entry),
        );
      }
      if (propagate) throw error;
    } finally {
      running.delete(work);
    }
  }

  function schedule(state: Index, key: string, at: number, work: () => Promise<void>) {
    if (closed) return;
    const entry = { work, delay: 500 };
    state.registrations.set(key, entry);
    deps.scheduler.clock.schedule(state.context, key, at, () => execute(state, key, entry));
  }

  async function register(state: Index, key: string, work: () => Promise<void>) {
    if (closed) return;
    cancel(state, key);
    const entry = { work, delay: 500 };
    state.registrations.set(key, entry);
    await execute(state, key, entry, true);
  }

  function serial<T>(state: Index, owner: string, work: () => Promise<T>): Promise<T> {
    const key = `${scopeKey(state.context)}:${owner}`;
    const next = (owners.get(key) ?? Promise.resolve()).catch(() => {}).then(work);
    owners.set(key, next);
    void next
      .finally(() => {
        if (owners.get(key) === next) owners.delete(key);
      })
      .catch(() => {});
    return next;
  }

  function taskPoints(task: TaskTiming): Point[] {
    const result: Point[] = [];
    for (const kind of ['check', 'due'] as const) {
      const value = kind === 'check' ? task.checkAt : task.dueAt;
      if (value === null) continue;
      const at = Date.parse(value);
      if (Number.isFinite(at))
        result.push({
          id: `${task.taskId}:${kind}:${at}`,
          taskId: task.taskId,
          kind,
          at,
          owner: ownerOf(task),
        });
    }
    return result;
  }

  function forget(state: Index, point: Point) {
    state.points.delete(point.id);
    const group = state.byOwner.get(point.owner);
    group?.delete(point.id);
    if (!group?.size) state.byOwner.delete(point.owner);
    cancel(state, pointClockKey(point));
  }

  function remember(state: Index, task: TaskTiming) {
    // Do not retain descriptions or the full Task JSON in the timing cache.
    state.tasks.set(task.taskId, {
      taskId: task.taskId,
      goalId: task.goalId,
      conversationId: task.conversationId,
      title: task.title.slice(0, titleExcerptLimit),
      worker: task.worker,
      checkAt: task.checkAt,
      dueAt: task.dueAt,
    });
    for (const point of taskPoints(task)) {
      if (state.reserved.has(point.id)) continue;
      state.points.set(point.id, point);
      let group = state.byOwner.get(point.owner);
      if (!group) state.byOwner.set(point.owner, (group = new Map()));
      group.set(point.id, point);
    }
  }

  function armPoint(state: Index, point: Point) {
    schedule(state, pointClockKey(point), point.at, async () => {
      await state.ready;
      if (state.points.get(point.id) !== point) return;
      wakeAt(state, point.owner, now());
    });
  }

  function armBatch(state: Index, id: string, batch: Batch) {
    schedule(state, batchClockKey(id), now(), async () => {
      await state.ready;
      await serial(state, batch.owner, () => deliverBatch(state, id, batch));
    });
  }

  async function resume(context: RequestContext): Promise<void> {
    if (closed) return;
    const state = index(context);
    if (state.ready) return state.ready;
    state.ready = (async () => {
      state.tasks.clear();
      state.points.clear();
      state.byOwner.clear();
      state.reserved.clear();
      state.batches.clear();
      // Bounded timing pages only; owner/conversation authorization is due-time work.
      let cursor: string | undefined;
      do {
        const page = await deps.storage.tasks.listTiming(context.scope, {
          state: ['open', 'in_progress'],
          limit: 100,
          ...(cursor ? { cursor } : {}),
        });
        for (const task of page.items) remember(state, task);
        cursor = page.nextCursor;
      } while (cursor);
      do {
        const page = await deps.storage.transaction(context, (tx) =>
          tx.list<Batch>(batchesCollection(context), {
            limit: 100,
            ...(cursor ? { cursor } : {}),
          }),
        );
        for (const row of page.items) {
          state.batches.set(row.id, row.value);
          for (const id of row.value.points) {
            state.reserved.add(id);
            const point = state.points.get(id);
            if (point) forget(state, point);
          }
        }
        cursor = page.nextCursor;
      } while (cursor);
      for (const [id, batch] of state.batches) armBatch(state, id, batch);
      for (const point of state.points.values()) armPoint(state, point);
    })().catch((error) => {
      delete state.ready;
      throw error;
    });
    return state.ready;
  }

  async function permitted(state: Index, owner: string): Promise<boolean> {
    if (!deps.enabled() || state.parked.has(owner)) return false;
    if (!owner.startsWith('goal:')) return true;
    const goal = await deps.storage.goals.get(state.context.scope, owner.slice(5));
    if (!goal || goal.ownerPrincipalId !== state.context.principalId || goal.state !== 'active') {
      state.parked.add(owner);
      return false;
    }
    return true;
  }

  async function deliverBatch(state: Index, id: string, batch: Batch) {
    if (!state.batches.has(id) || !(await permitted(state, batch.owner))) return;
    await deps.conversations.deliver(state.context, batch.request);
    await deps.storage.transaction(state.context, async (tx) => {
      for (const point of batch.points) {
        const key = recordKey(state.context, point);
        const current = await tx.get(marksCollection, key);
        await tx.put(marksCollection, {
          id: key,
          expectedRevision: current?.revision ?? null,
          value: { markedAt: new Date(now()).toISOString() },
        });
      }
      await tx.delete(batchesCollection(state.context), id);
    });
    state.batches.delete(id);
    for (const point of batch.points) state.reserved.delete(point);
  }

  async function nextSlot(state: Index, owner: string) {
    const known = state.slots.get(owner);
    if (known !== undefined) return known;
    const row = await deps.storage.transaction(state.context, (tx) =>
      tx.get<{ nextBatchAt: number }>(targetsCollection, recordKey(state.context, owner)),
    );
    const at = row?.value.nextBatchAt ?? 0;
    state.slots.set(owner, at);
    return at;
  }

  function wakeAt(state: Index, owner: string, at: number) {
    schedule(state, `task-nudge:owner:${owner}`, at, () =>
      serial(state, owner, () => nudgeOwner(state, owner)),
    );
  }

  async function nudgeOwner(state: Index, owner: string) {
    if (closed || !deps.enabled() || state.parked.has(owner)) return;
    // A reservation commit can succeed even when its acknowledgement fails. Keep
    // its ID before awaiting storage and resolve it before considering new Tasks.
    const uncertainId = state.uncertain.get(owner);
    if (uncertainId) {
      const recovered = await deps.storage.transaction(state.context, async (tx) => {
        const batch = await tx.get<Batch>(batchesCollection(state.context), uncertainId);
        if (!batch) return null;
        const slot = await tx.get<{ nextBatchAt: number }>(
          targetsCollection,
          recordKey(state.context, owner),
        );
        if (!slot) throw new Error('Task reminder reservation lost its target slot');
        return { batch: batch.value, at: slot.value.nextBatchAt };
      });
      if (recovered) {
        state.slots.set(owner, recovered.at);
        state.batches.set(uncertainId, recovered.batch);
        for (const id of recovered.batch.points) {
          state.reserved.add(id);
          const point = state.points.get(id);
          if (point) forget(state, point);
        }
        armBatch(state, uncertainId, recovered.batch);
      }
      state.uncertain.delete(owner);
    }
    const pending = state.byOwner.get(owner);
    if (!pending?.size) return;
    const at = await nextSlot(state, owner);
    if (at > now()) {
      wakeAt(state, owner, at);
      return;
    }
    if (!(await permitted(state, owner))) return;
    const candidates = [...pending.values()]
      .filter((point) => point.at <= now())
      .sort((a, b) => a.at - b.at || a.id.localeCompare(b.id));
    if (!candidates.length) return;
    const shown = new Map<string, TaskTiming>();
    const selected: Point[] = [];
    for (const point of candidates) {
      if (!shown.has(point.taskId) && shown.size >= batchLimit) continue;
      const marked = await deps.storage.transaction(
        state.context,
        async (tx) =>
          !!(await tx.get(marksCollection, recordKey(state.context, point.id))) ||
          !!(await tx.get(marksCollection, point.id)),
      );
      if (marked || state.reserved.has(point.id)) {
        forget(state, point);
        continue;
      }
      const task =
        shown.get(point.taskId) ??
        (await deps.storage.tasks.get(state.context.scope, point.taskId));
      if (
        !task ||
        ('state' in task && task.state !== 'open' && task.state !== 'in_progress') ||
        ownerOf(task) !== owner ||
        !taskPoints(task).some((current) => current.id === point.id)
      ) {
        forget(state, point);
        continue;
      }
      selected.push(point);
      shown.set(point.taskId, task);
    }
    if (!selected.length) return;
    let conversationId: string;
    if (owner.startsWith('goal:')) {
      const goalId = owner.slice(5);
      const goal = await deps.storage.goals.get(state.context.scope, goalId);
      if (!goal || goal.ownerPrincipalId !== state.context.principalId || goal.state !== 'active') {
        state.parked.add(owner);
        return;
      }
      conversationId = (await deps.conversations.goal(state.context, { goalId, title: goal.title }))
        .conversationId;
    } else {
      conversationId = owner.slice('conversation:'.length);
      try {
        const conversation = await deps.conversations.get(state.context, conversationId);
        if (conversation.purpose === 'history') {
          state.parked.add(owner);
          return;
        }
      } catch (error) {
        if (!(error instanceof ApplicationError) || error.code !== 'not_found') throw error;
        state.parked.add(owner);
        return;
      }
    }
    const timezone = hostTimezone();
    const lines = [...shown.values()].map((task) => {
      const title =
        task.title.length <= titleExcerptLimit
          ? task.title
          : `${task.title.slice(0, titleExcerptLimit)}… (full title in tasks_get)`;
      const longOverdue = taskTimeState(task, now(), timezone).longOverdue;
      return `- [${task.taskId}] ${title} (${task.worker === 'human' ? 'human' : 'Agent'})${taskTimeText(task, timezone)}${longOverdue ? ' · Overdue by more than 7 days; check whether to archive' : ''}`;
    });
    const remaining = new Set(
      candidates
        .filter((point) => state.points.has(point.id) && !shown.has(point.taskId))
        .map((point) => point.taskId),
    ).size;
    if (remaining) lines.push(`… ${remaining} more. Use tasks_list for details.`);
    const text = (
      await prompts.render({
        id: 'conversation.task-due',
        version: '1.7.0',
        variables: {
          tasks: lines.join('\n'),
          handoff: owner.startsWith('goal:')
            ? 'When the user needs a reminder, notify Main with goals_notify.'
            : 'When the user needs a reminder, deliver it here.',
        },
      })
    ).text;
    // Prompt loading yields: reject stale first submissions, but never rebuild an
    // already frozen request when a later acknowledgement is uncertain.
    for (const [taskId, rendered] of shown) {
      const current = await deps.storage.tasks.get(state.context.scope, taskId);
      if (
        !current ||
        (current.state !== 'open' && current.state !== 'in_progress') ||
        ownerOf(current) !== owner ||
        current.title !== rendered.title ||
        current.worker !== rendered.worker ||
        current.checkAt !== rendered.checkAt ||
        current.dueAt !== rendered.dueAt
      )
        throw new Error('Task reminder changed before submission');
    }
    if (!(await permitted(state, owner))) return;
    const points = selected.map((point) => point.id).sort();
    const id = digest(JSON.stringify([scopeKey(state.context), owner, points]));
    const batch: Batch = {
      owner,
      points,
      request: {
        conversationId,
        clientMessageId: `task-nudge:${id}`,
        text,
        displayText: '',
        wake: 'now',
        sourceRef: `task-nudge:${owner}`,
        trigger: { kind: 'platform', sourceId: 'task-nudge', summary: 'Scheduled task check' },
      },
    };
    const nextBatchAt = now() + batchIntervalMs;
    state.uncertain.set(owner, id);
    await deps.storage.transaction(state.context, async (tx) => {
      const key = recordKey(state.context, owner);
      const prior = await tx.get(targetsCollection, key);
      await tx.put(targetsCollection, {
        id: key,
        expectedRevision: prior?.revision ?? null,
        value: { nextBatchAt },
      });
      await tx.put(batchesCollection(state.context), { id, expectedRevision: null, value: batch });
    });
    state.uncertain.delete(owner);
    state.slots.set(owner, nextBatchAt);
    state.batches.set(id, batch);
    for (const point of selected) {
      state.reserved.add(point.id);
      forget(state, point);
    }
    // This key, rather than the consumed Task point, owns an uncertain submission.
    await register(state, batchClockKey(id), () => deliverBatch(state, id, batch)).catch(() => {});
    if ([...(state.byOwner.get(owner)?.values() ?? [])].some((point) => point.at <= now()))
      wakeAt(state, owner, nextBatchAt);
  }

  async function changed(context: RequestContext, taskId: string) {
    const state = index(context);
    await register(state, `task-nudge:mutation:${taskId}`, async () => {
      await resume(context);
      const previous = state.tasks.get(taskId);
      const task = await deps.storage.tasks.get(context.scope, taskId);
      const owner = task ? ownerOf(task) : previous ? ownerOf(previous) : `task:${taskId}`;
      await serial(state, owner, async () => {
        const current = await deps.storage.tasks.get(context.scope, taskId);
        const old = state.tasks.get(taskId);
        if (old) for (const point of taskPoints(old)) forget(state, point);
        state.tasks.delete(taskId);
        if (!current || (current.state !== 'open' && current.state !== 'in_progress')) return;
        remember(state, current);
        for (const point of taskPoints(current)) {
          const pending = state.points.get(point.id);
          if (pending) armPoint(state, pending);
        }
      });
    });
  }

  return {
    resume: (context) => {
      const state = index(context);
      if (state.ready) return state.ready;
      return register(state, 'task-nudge:startup', () => resume(context));
    },
    changed,
    async goalChanged(context, goalId) {
      const state = index(context);
      await register(state, `task-nudge:goal:${goalId}`, async () => {
        await resume(context);
        const owner = `goal:${goalId}`;
        state.parked.delete(owner);
        for (const point of state.byOwner.get(owner)?.values() ?? []) armPoint(state, point);
        for (const [id, batch] of state.batches)
          if (batch.owner === owner) armBatch(state, id, batch);
      });
    },
    async close() {
      closed = true;
      for (const state of indexes.values())
        for (const key of state.registrations.keys()) cancel(state, key);
      await Promise.allSettled([...running, ...owners.values()]);
      indexes.clear();
    },
  };
}
