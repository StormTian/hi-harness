import { createHash, randomUUID } from 'node:crypto';
import {
  assertDataScope,
  resolveProgressEmoji,
  type DataScope,
  type Goal,
  type GoalProgress,
  type GoalSession,
  type JsonValue,
  type Page,
  type PageQuery,
  type ProgressMetaV1,
  type Task,
  type TaskConfirmationReceipt,
} from '@hi-harness/contracts';
import type {
  AppendGoalProgressInput,
  AppendGoalProgressResult,
  CreateStoredGoalInput,
  CreateStoredTaskInput,
  DeleteStoredTaskInput,
  FeedProgressV2Query,
  FeedProgressV2Result,
  GoalProgressQuota,
  GoalProgressStore,
  GoalRecord,
  GoalStorageScope,
  GoalStore,
  GoalUpdateResult,
  ListStoredGoalsQuery,
  ListStoredTasksQuery,
  ProgressRecordWithMeta,
  TaskCreateResult,
  TaskDeleteResult,
  TaskEditResult,
  TaskStore,
  UpdateStoredGoalInput,
  UpdateStoredTaskInput,
} from '../api.js';
import type { MonotonicIdAllocator } from '../core/monotonic-id.js';
import type { LogicalMutation, LogicalMutationBatch } from '../core/mutations.js';
import type { MultiWriteExecutor } from '../core/multi-write-executor.js';
import type { PrimaryReadGateway } from '../core/read-gateway.js';
import { agentStreamKey } from '../core/stream-key.js';
import type { StreamLockManager } from '../core/stream-lock.js';
import type { InMemoryVersionTracker } from '../core/version-tracker.js';
import { applyStringListEdits } from './list-edit.js';

export interface PlanningPlannerDeps {
  readonly readGateway: PrimaryReadGateway;
  readonly locks: StreamLockManager;
  readonly multiWrite: MultiWriteExecutor;
  readonly monotonicIds: MonotonicIdAllocator;
  readonly versionTracker: InMemoryVersionTracker;
  readonly now?: () => string;
}

export interface PlannedPlanningStores {
  readonly goals: GoalStore;
  readonly tasks: TaskStore;
  readonly goalProgress: GoalProgressStore;
}

const ALLOWED_GOAL_TRANSITIONS: Readonly<Record<Goal['state'], readonly Goal['state'][]>> = {
  active: ['paused', 'achieved', 'cancelled'],
  paused: ['active', 'cancelled'],
  achieved: [],
  cancelled: [],
};

function operationGoalId(scope: GoalStorageScope, owner: string, operationId: string): string {
  return createHash('sha256')
    .update(JSON.stringify([[scope.tenantId, scope.accountId, scope.agentId], owner, operationId]))
    .digest('hex');
}

function toGoalState(goal: GoalRecord): Readonly<Record<string, unknown>> {
  return {
    goalId: goal.goalId,
    goalSessionId: goal.goalSessionId,
    tenantId: goal.scope.tenantId,
    accountId: goal.scope.accountId,
    agentId: goal.scope.agentId,
    ownerPrincipalId: goal.ownerPrincipalId,
    homeConversationId: goal.homeConversationId,
    title: goal.title,
    description: goal.description,
    kind: goal.kind,
    domain: goal.domain,
    doneWhen: [...goal.doneWhen],
    rules: [...goal.rules],
    state: goal.state,
    revision: goal.revision,
    generation: goal.generation,
    createdAt: goal.createdAt,
    updatedAt: goal.updatedAt,
  };
}

function toGoalSessionState(
  goalId: string,
  goalSessionId: string,
  ownerPrincipalId: string,
): Readonly<Record<string, unknown>> {
  return {
    goalId,
    goalSessionId,
    ownerPrincipalId,
    planVersion: 0,
    checkpointVersion: 0,
    currentRoundId: null,
    pendingEventIds: [],
    state: 'idle',
  };
}

const taskOperations = 'task-create-operations';
const taskDigest = (parts: readonly unknown[]) =>
  createHash('sha256').update(JSON.stringify(parts)).digest('hex');

function toTaskState(
  scope: DataScope,
  task: Task,
  ownerPrincipalId?: string,
): Readonly<Record<string, unknown>> {
  return {
    taskId: task.taskId,
    tenantId: scope.tenantId,
    accountId: scope.accountId,
    agentId: scope.agentId,
    goalId: task.goalId,
    conversationId: task.conversationId,
    ...(ownerPrincipalId !== undefined ? { ownerPrincipalId } : {}),
    worker: task.worker,
    title: task.title,
    description: task.description,
    doneWhen: [...task.doneWhen],
    dependsOn: [...task.dependsOn],
    checkAt: task.checkAt,
    dueAt: task.dueAt,
    state: task.state,
    confirmation: task.confirmation,
    revision: task.revision,
    createdAt: task.createdAt,
    updatedAt: task.updatedAt,
  };
}

function hasValidDependencies(
  tasksById: ReadonlyMap<string, Task>,
  taskId: string | null,
  dependsOn: readonly string[],
): boolean {
  if (new Set(dependsOn).size !== dependsOn.length) return false;
  if (taskId !== null && dependsOn.includes(taskId)) return false;
  for (const depId of dependsOn) {
    if (!tasksById.has(depId)) return false;
  }
  if (taskId === null) return true;
  const visited = new Set<string>();
  const stack = [...dependsOn];
  while (stack.length > 0) {
    const currentId = stack.pop()!;
    if (currentId === taskId) return false;
    if (visited.has(currentId)) continue;
    visited.add(currentId);
    const node = tasksById.get(currentId);
    if (!node) continue;
    for (const nextDep of node.dependsOn) {
      if (!visited.has(nextDep)) stack.push(nextDep);
    }
  }
  return true;
}

function computeBlockedBy(
  tasksById: ReadonlyMap<string, Task>,
  dependsOn: readonly string[],
): string[] {
  const blocked: string[] = [];
  for (const depId of dependsOn) {
    const dep = tasksById.get(depId);
    if (dep && dep.state !== 'done') {
      blocked.push(depId);
    }
  }
  return blocked;
}

/**
 * Pure-TS deterministic command planners for `GoalStore`, `TaskStore`, and `GoalProgressStore`,
 * serialized on `streamKey = agentStreamKey(scope, 'planning')` (`pa-main.sqlite`).
 */
export function createPlanningPlanners(deps: PlanningPlannerDeps): PlannedPlanningStores {
  const { readGateway, locks, multiWrite, monotonicIds, versionTracker } = deps;
  const nowIso = deps.now ?? (() => new Date().toISOString());

  const taskRevision = (scope: DataScope, goalId: string) =>
    readGateway.reader.records.get<string>(scope, 'goal-task-revisions', goalId);

  async function commitMain(
    scope: DataScope,
    mutations: readonly LogicalMutation[],
    committedAt = nowIso(),
    deletedTaskGoal?: string | null,
  ): Promise<void> {
    if (mutations.length === 0) return;
    // A task batch affects one goal, even when deletion also unlinks dependents.
    // Keep a revision after the last task disappears, independent of wall time.
    const batchId = randomUUID();
    const task = mutations.find((m) => m.op === 'entity.put' && m.entityType === 'task');
    const goalId = deletedTaskGoal ?? (task?.op === 'entity.put' ? task.state['goalId'] : null);
    if (typeof goalId === 'string') {
      const previous = await taskRevision(scope, goalId);
      mutations = [
        ...mutations,
        {
          op: 'record.put',
          scope,
          streamDomain: 'main',
          collection: 'goal-task-revisions',
          id: goalId,
          // Independent task writers can read the same counter. The committed
          // batch identity is the revision used for evidence, not the counter.
          revision: (previous?.revision ?? 0) + 1,
          value: batchId,
        },
      ];
    }
    const batch: LogicalMutationBatch = {
      batchId,
      streamKey: agentStreamKey(scope, 'planning'),
      committedAt,
      mutations,
    };
    await multiWrite.commit(batch, { lockHeld: true });
  }

  async function goalTaskStatus(scope: DataScope, goalId: string) {
    const reader = readGateway.reader.planning;
    if (reader.goalTaskStatus) return reader.goalTaskStatus(scope, goalId);
    let lastChange: string | null = null;
    for (const task of await reader.listGoalTasksAll(scope, goalId)) {
      if (task.state !== 'done' && task.state !== 'closed') return { unfinished: true, lastChange };
      if (lastChange === null || task.updatedAt > lastChange) lastChange = task.updatedAt;
    }
    return { unfinished: false, lastChange };
  }

  async function resolveTaskOwnerPrincipal(
    scope: DataScope,
    goalId: string | null,
    callingPrincipal?: string,
  ): Promise<string | undefined> {
    if (goalId === null) return undefined;
    if (callingPrincipal !== undefined) return callingPrincipal;
    const goal = await readGateway.reader.planning.getGoal(scope, goalId);
    return goal?.ownerPrincipalId;
  }

  function buildNewGoal(
    scope: GoalStorageScope,
    input: CreateStoredGoalInput,
    goalId: string,
    now: string,
  ): { readonly goal: GoalRecord; readonly mutations: readonly LogicalMutation[] } {
    const goalSessionId = randomUUID();
    const goal: GoalRecord = {
      scope: {
        tenantId: scope.tenantId,
        accountId: scope.accountId,
        agentId: scope.agentId,
      },
      goalId,
      goalSessionId,
      ownerPrincipalId: input.ownerPrincipalId,
      homeConversationId: input.homeConversationId,
      title: input.title,
      description: input.description,
      kind: input.kind,
      domain: input.domain ?? null,
      doneWhen: [...(input.doneWhen ?? [])],
      rules: [...(input.rules ?? [])],
      state: 'active',
      revision: 1,
      generation: 1,
      createdAt: now,
      updatedAt: now,
    };
    const mutations: LogicalMutation[] = [
      {
        op: 'entity.put',
        entityType: 'goal',
        scope,
        key: goalId,
        state: toGoalState(goal),
      },
      {
        op: 'entity.put',
        entityType: 'goal_session',
        scope,
        key: goalId,
        state: toGoalSessionState(goalId, goalSessionId, input.ownerPrincipalId),
      },
    ];
    return { goal, mutations };
  }

  const goals: GoalStore = {
    versions(scope: GoalStorageScope, principalId: string) {
      return versionTracker.get(scope, principalId);
    },

    getByOperation(
      scope: GoalStorageScope,
      owner: string,
      operationId: string,
    ): Promise<GoalRecord | null> {
      assertDataScope(scope);
      return readGateway.reader.planning.getGoalByOperation(scope, owner, operationId);
    },

    get(scope: GoalStorageScope, goalId: string): Promise<GoalRecord | null> {
      assertDataScope(scope);
      return readGateway.reader.planning.getGoal(scope, goalId);
    },

    getBySession(scope: GoalStorageScope, goalSessionId: string): Promise<GoalRecord | null> {
      assertDataScope(scope);
      return readGateway.reader.planning.getGoalBySession(scope, goalSessionId);
    },

    list(scope: GoalStorageScope, query: ListStoredGoalsQuery): Promise<Page<GoalRecord>> {
      assertDataScope(scope);
      if (!Number.isInteger(query.limit) || query.limit < 1 || query.limit > 100) {
        throw new RangeError('Goal list limit must be an integer between 1 and 100');
      }
      const states = query.filter?.states ?? 'all';
      if (states !== 'all' && states.length === 0) {
        throw new Error('State filter must not be empty');
      }
      return readGateway.reader.planning.listGoals(scope, query);
    },

    getSession(scope: GoalStorageScope, goalId: string): Promise<GoalSession | null> {
      assertDataScope(scope);
      return readGateway.reader.planning.getGoalSession(scope, goalId);
    },

    async create(scope: GoalStorageScope, input: CreateStoredGoalInput): Promise<GoalRecord> {
      assertDataScope(scope);
      const streamKey = agentStreamKey(scope, 'planning');
      return locks.runExclusive(streamKey, async () => {
        const goalId = input.operationId
          ? operationGoalId(scope, input.ownerPrincipalId, input.operationId)
          : randomUUID();
        const existing = await readGateway.reader.planning.getGoal(scope, goalId);
        if (existing) return existing;
        const now = nowIso();
        const { goal, mutations } = buildNewGoal(scope, input, goalId, now);
        await commitMain(scope, mutations, now);
        return goal;
      });
    },

    async createWithCount(
      scope: GoalStorageScope,
      input: CreateStoredGoalInput,
    ): Promise<{ goal: GoalRecord; goalCount: number }> {
      assertDataScope(scope);
      const streamKey = agentStreamKey(scope, 'planning');
      return locks.runExclusive(streamKey, async () => {
        const reader = readGateway.reader.planning;
        const goalId = input.operationId
          ? operationGoalId(scope, input.ownerPrincipalId, input.operationId)
          : randomUUID();
        const existing = await reader.getGoal(scope, goalId);
        if (existing) {
          const goalCount = await reader.countGoalsByOwner(scope, input.ownerPrincipalId);
          return { goal: existing, goalCount };
        }
        const beforeCount = await reader.countGoalsByOwner(scope, input.ownerPrincipalId);
        const now = nowIso();
        const { goal, mutations } = buildNewGoal(scope, input, goalId, now);
        await commitMain(scope, mutations, now);
        return { goal, goalCount: beforeCount + 1 };
      });
    },

    async createFirst(
      scope: GoalStorageScope,
      input: CreateStoredGoalInput & { operationId: string },
    ): Promise<GoalRecord | null> {
      assertDataScope(scope);
      const streamKey = agentStreamKey(scope, 'planning');
      return locks.runExclusive(streamKey, async () => {
        const reader = readGateway.reader.planning;
        const goalId = operationGoalId(scope, input.ownerPrincipalId, input.operationId);
        const existing = await reader.getGoal(scope, goalId);
        if (existing) return existing;
        if (await reader.hasAnyGoal(scope)) return null;
        const now = nowIso();
        const { goal, mutations } = buildNewGoal(scope, input, goalId, now);
        await commitMain(scope, mutations, now);
        return goal;
      });
    },

    async update(scope: GoalStorageScope, input: UpdateStoredGoalInput): Promise<GoalUpdateResult> {
      assertDataScope(scope);
      const streamKey = agentStreamKey(scope, 'planning');
      return locks.runExclusive(streamKey, async () => {
        const current = await readGateway.reader.planning.getGoal(scope, input.goalId);
        if (!current) return { status: 'not_found' };
        if (current.revision !== input.expectedRevision) return { status: 'conflict' };

        const patch = input.patch;
        if (!Object.keys(patch).length) {
          throw new Error('Goal patch must not be empty');
        }

        const title = patch.title ?? current.title;
        const description = patch.description ?? current.description;
        const doneWhen = patch.doneWhen
          ? applyStringListEdits(current.doneWhen, patch.doneWhen)
          : current.doneWhen;
        const rules = !patch.rules
          ? current.rules
          : 'set' in patch.rules
            ? patch.rules.set
            : applyStringListEdits(current.rules, patch.rules);
        if (!doneWhen || !rules) return { status: 'invalid_item_number' };

        const domain = patch.domain === undefined ? current.domain : patch.domain;
        const state = patch.state ?? current.state;
        if (state !== current.state && !ALLOWED_GOAL_TRANSITIONS[current.state].includes(state)) {
          return { status: 'invalid_transition' };
        }

        const semanticChange =
          current.domain !== domain ||
          current.description !== description ||
          JSON.stringify(current.doneWhen) !== JSON.stringify(doneWhen) ||
          JSON.stringify(current.rules) !== JSON.stringify(rules);

        if (!semanticChange && title === current.title && state === current.state) {
          return { status: 'updated', goal: current };
        }

        let completionProgressId: string | undefined;
        if (input.requireCompletionEvidence && state === 'achieved' && current.state !== state) {
          if (semanticChange || title !== current.title)
            return { status: 'invalid_transition', reason: 'definition_changed' };
          const reader = readGateway.reader.planning;
          const tasks = await goalTaskStatus(scope, current.goalId);
          if (tasks.unfinished) return { status: 'invalid_transition', reason: 'unfinished_tasks' };
          const [latest] = (
            await reader.listProgress(scope, { type: 'goal', id: current.goalId }, { limit: 1 })
          ).items;
          if (
            input.checkedReport !== undefined &&
            (latest?.progressId ?? null) !== input.checkedReport
          )
            return { status: 'conflict' };
          if (
            !latest ||
            latest.kind !== 'update' ||
            latest.recordedAt < current.updatedAt ||
            (tasks.lastChange !== null && latest.recordedAt < tasks.lastChange)
          )
            return { status: 'invalid_transition', reason: 'update_required' };
          const recorded = await readGateway.reader.records.get<{
            goalRevision?: number;
            taskRevision?: string;
          }>(scope, 'progress-meta', latest.progressId);
          if (
            recorded?.value.goalRevision !== current.revision ||
            recorded.value.taskRevision !==
              ((await taskRevision(scope, current.goalId))?.value ?? 'initial')
          )
            return { status: 'invalid_transition', reason: 'update_required' };
          completionProgressId = latest.progressId;
        }

        const now = nowIso();
        const updatedGoal: GoalRecord = {
          ...current,
          title,
          description,
          domain,
          doneWhen: [...doneWhen],
          rules: [...rules],
          state,
          revision: current.revision + 1,
          generation: current.generation + (semanticChange ? 1 : 0),
          updatedAt: now,
        };

        await commitMain(
          scope,
          [
            {
              op: 'entity.put',
              entityType: 'goal',
              scope,
              key: updatedGoal.goalId,
              state: {
                ...toGoalState(updatedGoal),
                ...(completionProgressId && { completionProgressId }),
              },
            },
          ],
          now,
        );
        return { status: 'updated', goal: updatedGoal };
      });
    },
  };

  const tasks: TaskStore = {
    dueGoals(scope, principalId, now, limit) {
      assertDataScope(scope);
      return readGateway.reader.planning.dueGoals(scope, principalId, now, limit);
    },

    counts(scope, principalId, goalId) {
      assertDataScope(scope);
      return readGateway.reader.planning.taskCounts(scope, principalId, goalId);
    },

    countOpen(scope, principalId, worker, owner) {
      assertDataScope(scope);
      return readGateway.reader.planning.countOpenTasks(scope, principalId, worker, owner);
    },

    getConfirmationReceipt(scope, confirmationId, principalId) {
      assertDataScope(scope);
      return readGateway.reader.planning.getConfirmationReceipt(scope, confirmationId, principalId);
    },

    pendingConfirmations(scope, principalId) {
      assertDataScope(scope);
      return readGateway.reader.planning.pendingConfirmations(scope, principalId);
    },

    get(scope, taskId) {
      assertDataScope(scope);
      return readGateway.reader.planning.getTask(scope, taskId);
    },

    list(scope, goalId, query) {
      assertDataScope(scope);
      return readGateway.reader.planning.listTasks(scope, goalId, query);
    },

    listAll(scope, query: ListStoredTasksQuery) {
      assertDataScope(scope);
      return readGateway.reader.planning.listAllTasks(scope, query);
    },

    listTiming(scope, query) {
      assertDataScope(scope);
      return readGateway.reader.planning.listTaskTiming(scope, query);
    },

    async respondConfirmation(scope, input) {
      assertDataScope(scope);
      const streamKey = agentStreamKey(scope, 'planning');
      return locks.runExclusive(streamKey, async () => {
        const reader = readGateway.reader.planning;
        const prior = await reader.getConfirmationReceipt(
          scope,
          input.confirmationId,
          input.principalId,
        );
        if (prior) {
          return prior.taskId === input.taskId &&
            prior.decision === input.decision &&
            prior.feedback === input.feedback
            ? { status: 'saved', receipt: prior }
            : { status: 'conflict' };
        }

        const task = await reader.getTask(scope, input.taskId);
        if (!task) return { status: 'not_found' };
        if (
          task.revision !== input.expectedRevision ||
          task.confirmation?.confirmationId !== input.confirmationId
        ) {
          return { status: 'conflict' };
        }
        if (task.state !== 'awaiting_confirmation') {
          return { status: 'invalid_transition' };
        }
        // Check the goal under the same planning lock as the write, after idempotent replays.
        if (task.goalId) {
          const goal = await reader.getGoal(scope, task.goalId);
          if (!goal || goal.ownerPrincipalId !== input.principalId) return { status: 'not_found' };
          if (goal.state !== 'active' && goal.state !== 'paused') {
            return { status: 'invalid_transition' };
          }
        }
        if (task.confirmation.inputPrompt && !input.feedback.trim()) {
          return { status: 'invalid_input' };
        }

        const now = nowIso();
        const receipt: TaskConfirmationReceipt = {
          confirmationId: input.confirmationId,
          taskId: task.taskId,
          taskTitle: task.title,
          goalId: task.goalId,
          conversationId: task.conversationId,
          principalId: input.principalId,
          request: task.confirmation,
          decision: input.decision,
          feedback: input.feedback,
          respondedAt: now,
          delivery: 'pending',
        };
        const updatedTask: Task = {
          ...task,
          state: 'in_progress',
          confirmation: null,
          revision: task.revision + 1,
          updatedAt: now,
        };

        const ownerPrincipalId = task.goalId !== null ? input.principalId : undefined;
        await commitMain(
          scope,
          [
            {
              op: 'entity.put',
              entityType: 'task_confirmation',
              scope,
              key: input.confirmationId,
              state: {
                confirmationId: input.confirmationId,
                taskId: task.taskId,
                principalId: input.principalId,
                ...(ownerPrincipalId !== undefined ? { ownerPrincipalId } : {}),
                delivered: false,
                receipt,
              },
            },
            {
              op: 'entity.put',
              entityType: 'task',
              scope,
              key: updatedTask.taskId,
              state: toTaskState(scope, updatedTask, ownerPrincipalId),
            },
          ],
          now,
        );

        return { status: 'saved', receipt };
      });
    },

    async markConfirmationDelivered(scope, confirmationId) {
      assertDataScope(scope);
      const streamKey = agentStreamKey(scope, 'planning');
      await locks.runExclusive(streamKey, async () => {
        const existing = await readGateway.reader.planning.getConfirmationById(
          scope,
          confirmationId,
        );
        if (!existing) return;
        const updatedReceipt: TaskConfirmationReceipt = {
          ...existing,
          delivery: 'delivered',
        };
        const ownerPrincipalId = existing.goalId !== null ? existing.principalId : undefined;
        await commitMain(scope, [
          {
            op: 'entity.put',
            entityType: 'task_confirmation',
            scope,
            key: confirmationId,
            state: {
              confirmationId,
              taskId: existing.taskId,
              principalId: existing.principalId,
              ...(ownerPrincipalId !== undefined ? { ownerPrincipalId } : {}),
              delivered: true,
              receipt: updatedReceipt,
            },
          },
        ]);
      });
    },

    async create(
      scope: GoalStorageScope,
      input: CreateStoredTaskInput,
      callingPrincipal?: string,
    ): Promise<TaskCreateResult> {
      assertDataScope(scope);
      const streamKey = agentStreamKey(scope, 'planning');
      return locks.runExclusive(streamKey, async () => {
        const reader = readGateway.reader.planning;
        const goalId = 'goalId' in input.owner ? input.owner.goalId : null;
        const conversationId = 'conversationId' in input.owner ? input.owner.conversationId : null;
        const goal = goalId !== null ? await reader.getGoal(scope, goalId) : null;
        if (goalId !== null && !goal) {
          return { status: 'not_found' };
        }
        const ownerPrincipalId =
          goalId !== null ? (callingPrincipal ?? goal?.ownerPrincipalId) : undefined;

        // Store only the original request digest and ID. Edits do not invalidate a
        // retry, and deleting a task must not let an old request recreate it.
        const operation = input.operationId && {
          id: taskDigest([callingPrincipal ?? ownerPrincipalId, input.operationId]),
          digest: taskDigest([
            goalId,
            conversationId,
            input.worker ?? 'agent',
            input.title,
            input.description,
            input.doneWhen ?? [],
            input.dependsOn ?? [],
            input.checkAt ?? null,
            input.dueAt ?? null,
          ]),
        };
        const replay = async (): Promise<TaskCreateResult | null> => {
          if (!operation) return null;
          const row = await readGateway.reader.records.get<{ taskId: string; digest: string }>(
            scope,
            taskOperations,
            operation.id,
          );
          if (!row) return null;
          if (row.value.digest !== operation.digest) return { status: 'conflict' };
          const saved = await reader.getTask(scope, row.value.taskId);
          if (!saved || saved.goalId !== goalId || saved.conversationId !== conversationId)
            return { status: 'conflict' };
          return { status: 'created', task: saved, replayed: true };
        };
        if (operation) {
          const existing = await replay();
          if (existing) return existing;
        }

        const dependsOn = [...(input.dependsOn ?? [])];
        let blockedBy: string[] = [];
        if (goalId === null) {
          if (dependsOn.length > 0) return { status: 'invalid_dependency' };
        } else if (dependsOn.length > 0) {
          const goalTasks = await reader.listGoalTasksAll(scope, goalId);
          const tasksById = new Map(goalTasks.map((t) => [t.taskId, t]));
          if (!hasValidDependencies(tasksById, null, dependsOn)) {
            return { status: 'invalid_dependency' };
          }
          blockedBy = computeBlockedBy(tasksById, dependsOn);
        }

        const now = nowIso();
        const task: Task = {
          taskId: randomUUID(),
          goalId,
          conversationId,
          worker: input.worker ?? 'agent',
          title: input.title,
          description: input.description,
          doneWhen: [...(input.doneWhen ?? [])],
          dependsOn,
          blockedBy,
          checkAt: input.checkAt ?? null,
          dueAt: input.dueAt ?? null,
          state: 'open',
          confirmation: null,
          revision: 1,
          createdAt: now,
          updatedAt: now,
        };

        const mutations: LogicalMutation[] = [];
        if (operation)
          mutations.push({
            op: 'record.put',
            scope,
            streamDomain: 'main',
            collection: taskOperations,
            id: operation.id,
            revision: 1,
            expectedRevision: null,
            value: { taskId: task.taskId, digest: operation.digest },
          });
        mutations.push({
          op: 'entity.put',
          entityType: 'task',
          scope,
          key: task.taskId,
          state: toTaskState(scope, task, ownerPrincipalId),
        });
        try {
          await commitMain(scope, mutations, now);
        } catch (error) {
          // Another storage connection can commit between the lookup and the insert.
          const winner = await replay();
          if (winner) return winner;
          throw error;
        }
        return { status: 'created', task };
      });
    },

    async update(
      scope: GoalStorageScope,
      input: UpdateStoredTaskInput,
      callingPrincipal?: string,
    ): Promise<TaskEditResult> {
      assertDataScope(scope);
      const streamKey = agentStreamKey(scope, 'planning');
      return locks.runExclusive(streamKey, async () => {
        const reader = readGateway.reader.planning;
        const current = await reader.getTask(scope, input.taskId);
        if (!current) return { status: 'not_found' };
        if (current.revision !== input.expectedRevision) return { status: 'conflict' };

        const patch = input.patch;
        if (!Object.keys(patch).length) {
          throw new Error('Task patch must not be empty');
        }

        const title = patch.title ?? current.title;
        const description = patch.description ?? current.description;
        const worker = patch.worker ?? current.worker;
        const state = patch.confirmation ? 'awaiting_confirmation' : (patch.state ?? current.state);
        if (
          (state === 'awaiting_confirmation' &&
            (worker !== 'agent' || !(patch.confirmation ?? current.confirmation))) ||
          (current.state === 'awaiting_confirmation' && state !== current.state) ||
          (patch.confirmation &&
            (current.state === 'done' ||
              current.state === 'closed' ||
              (patch.state && patch.state !== 'awaiting_confirmation')))
        ) {
          return { status: 'invalid_transition' };
        }

        const now = nowIso();
        const changedDefinition =
          title !== current.title ||
          description !== current.description ||
          patch.doneWhen !== undefined ||
          patch.dependsOn !== undefined;
        const confirmation =
          patch.confirmation || (current.confirmation && changedDefinition)
            ? {
                ...(patch.confirmation ?? current.confirmation!),
                confirmationId: randomUUID(),
                createdAt: now,
              }
            : (current.confirmation ?? null);

        const doneWhenList = !patch.doneWhen
          ? current.doneWhen
          : 'set' in patch.doneWhen
            ? patch.doneWhen.set
            : applyStringListEdits(current.doneWhen, patch.doneWhen);
        if (!doneWhenList) return { status: 'invalid_item_number' };

        const dependsOnList = patch.dependsOn ?? current.dependsOn;
        const checkAt = patch.checkAt !== undefined ? patch.checkAt : current.checkAt;
        const dueAt = patch.dueAt !== undefined ? patch.dueAt : current.dueAt;

        if (
          worker === current.worker &&
          title === current.title &&
          description === current.description &&
          state === current.state &&
          JSON.stringify(confirmation) === JSON.stringify(current.confirmation ?? null) &&
          checkAt === current.checkAt &&
          dueAt === current.dueAt &&
          JSON.stringify(doneWhenList) === JSON.stringify(current.doneWhen) &&
          JSON.stringify(dependsOnList) === JSON.stringify(current.dependsOn)
        ) {
          return { status: 'updated', task: current };
        }

        let blockedBy = [...current.blockedBy];
        if (patch.dependsOn !== undefined) {
          if (current.goalId === null) return { status: 'invalid_dependency' };
          const goalTasks = await reader.listGoalTasksAll(scope, current.goalId);
          const tasksById = new Map(goalTasks.map((t) => [t.taskId, t]));
          if (!hasValidDependencies(tasksById, current.taskId, patch.dependsOn)) {
            return { status: 'invalid_dependency' };
          }
          blockedBy = computeBlockedBy(tasksById, dependsOnList);
        }

        const updatedTask: Task = {
          ...current,
          worker,
          title,
          description,
          state,
          doneWhen: [...doneWhenList],
          dependsOn: [...dependsOnList],
          blockedBy,
          checkAt,
          dueAt,
          confirmation,
          revision: current.revision + 1,
          updatedAt: now,
        };

        const ownerPrincipalId = await resolveTaskOwnerPrincipal(
          scope,
          current.goalId,
          callingPrincipal,
        );
        await commitMain(
          scope,
          [
            {
              op: 'entity.put',
              entityType: 'task',
              scope,
              key: updatedTask.taskId,
              state: toTaskState(scope, updatedTask, ownerPrincipalId),
            },
          ],
          now,
        );
        return { status: 'updated', task: updatedTask };
      });
    },

    async delete(
      scope: GoalStorageScope,
      input: DeleteStoredTaskInput,
      callingPrincipal?: string,
    ): Promise<TaskDeleteResult> {
      assertDataScope(scope);
      const streamKey = agentStreamKey(scope, 'planning');
      return locks.runExclusive(streamKey, async () => {
        const reader = readGateway.reader.planning;
        const current = await reader.getTask(scope, input.taskId);
        if (!current) return { status: 'not_found' };
        if (current.revision !== input.expectedRevision) return { status: 'conflict' };
        if (current.state === 'awaiting_confirmation') return { status: 'conflict' };

        const ownerPrincipalId = await resolveTaskOwnerPrincipal(
          scope,
          current.goalId,
          callingPrincipal,
        );
        const now = nowIso();
        const mutations: LogicalMutation[] = [];
        let dependents: Pick<Task, 'taskId' | 'dependsOn'>[] | undefined;

        if (current.goalId !== null) {
          const goalTasks = await reader.listGoalTasksAll(scope, current.goalId);
          const affected = goalTasks.filter(
            (task) => task.taskId !== input.taskId && task.dependsOn.includes(input.taskId),
          );
          if (input.includeDependents) {
            dependents = affected.map((task) => ({
              taskId: task.taskId,
              dependsOn: [...task.dependsOn],
            }));
          }
          for (const depTask of affected) {
            const updatedDependent: Task = {
              ...depTask,
              dependsOn: depTask.dependsOn.filter((id) => id !== input.taskId),
              blockedBy: depTask.blockedBy.filter((id) => id !== input.taskId),
              revision: depTask.revision + 1,
              updatedAt: now,
            };
            mutations.push({
              op: 'entity.put',
              entityType: 'task',
              scope,
              key: updatedDependent.taskId,
              state: toTaskState(scope, updatedDependent, ownerPrincipalId),
            });
          }
        }

        mutations.push({
          op: 'entity.delete',
          entityType: 'task',
          scope,
          target: { kind: 'key', key: input.taskId },
          ...(ownerPrincipalId !== undefined ? { ownerPrincipalId } : {}),
        });

        await commitMain(scope, mutations, now, current.goalId);
        return {
          status: 'deleted',
          ...(dependents !== undefined ? { dependents } : {}),
        };
      });
    },
  };

  const matchesExistingProgress = (
    existing: GoalProgress,
    existingMeta: ProgressMetaV1 | null,
    input: AppendGoalProgressInput,
  ): boolean => {
    if (existing.subject.type !== input.subject.type || existing.subject.id !== input.subject.id) {
      return false;
    }
    if (input.allowChangedPayloadOnDuplicate) return true;
    if (existingMeta?.requestDigest && input.meta?.requestDigest) {
      return existingMeta.requestDigest === input.meta.requestDigest;
    }
    const existingHasMedia = Boolean(existingMeta?.attachments?.length || existingMeta?.cover);
    const inputHasMedia = Boolean(input.meta?.attachments?.length || input.meta?.cover);
    const existingEmoji = existingMeta?.emoji ?? '📌';
    const inputEmoji = input.meta?.emoji ?? '📌';
    return (
      existing.summary === input.summary &&
      existing.content === input.content &&
      JSON.stringify(existing.evidenceRefs) === JSON.stringify(input.evidenceRefs ?? []) &&
      JSON.stringify(existing.card ?? null) === JSON.stringify(input.card ?? null) &&
      (existingMeta?.kind ?? 'update') === (input.meta?.kind ?? 'update') &&
      existingEmoji === inputEmoji &&
      (existingMeta?.taskId ?? undefined) === (input.meta?.taskId ?? undefined) &&
      existingHasMedia === inputHasMedia
    );
  };

  const goalProgress: GoalProgressStore = {
    list(
      scope: GoalStorageScope,
      subject: GoalProgress['subject'],
      query: PageQuery,
    ): Promise<Page<GoalProgress>> {
      assertDataScope(scope);
      return readGateway.reader.planning.listProgress(scope, subject, query);
    },

    timeline(
      scope: GoalStorageScope,
      subject: GoalProgress['subject'],
      query: PageQuery & { scope?: import('../api.js').GoalTimelineScope; ownerId?: string },
    ): Promise<import('../api.js').GoalTimelinePage> {
      assertDataScope(scope);
      return readGateway.reader.planning.timelineProgress(scope, subject, query);
    },

    getMetaByIds(
      scope: GoalStorageScope,
      progressIds: readonly string[],
    ): Promise<ReadonlyMap<string, ProgressMetaV1>> {
      assertDataScope(scope);
      if (!readGateway.reader.planning.getProgressMetaByIds || progressIds.length === 0) {
        return Promise.resolve(new Map());
      }
      return readGateway.reader.planning.getProgressMetaByIds(scope, progressIds);
    },

    feed(scope: GoalStorageScope, ownerId: string, query: PageQuery): Promise<Page<GoalProgress>> {
      assertDataScope(scope);
      return readGateway.reader.planning.feedProgress(scope, ownerId, query);
    },

    feedV2(
      scope: GoalStorageScope,
      ownerId: string,
      query?: FeedProgressV2Query,
    ): Promise<FeedProgressV2Result> {
      assertDataScope(scope);
      if (!readGateway.reader.planning.feedProgressV2) {
        return Promise.resolve({ items: [], latestSeq: 0 });
      }
      return readGateway.reader.planning.feedProgressV2(scope, ownerId, query);
    },

    getById(
      scope: GoalStorageScope,
      ownerId: string,
      progressId: string,
    ): Promise<ProgressRecordWithMeta | null> {
      assertDataScope(scope);
      if (!readGateway.reader.planning.getProgressById) {
        return Promise.resolve(null);
      }
      return readGateway.reader.planning.getProgressById(scope, ownerId, progressId);
    },

    async getByOperation(
      scope: GoalStorageScope,
      operationId: string,
    ): Promise<ProgressRecordWithMeta | null> {
      assertDataScope(scope);
      if (readGateway.reader.planning.getProgressWithMetaByOperation) {
        return readGateway.reader.planning.getProgressWithMetaByOperation(scope, operationId);
      }
      const existing = await readGateway.reader.planning.getProgressByOperation(scope, operationId);
      return existing ? { progress: existing, seq: 0, meta: null } : null;
    },

    listByTask(
      scope: GoalStorageScope,
      ownerId: string,
      taskId: string,
      query: PageQuery & { goalId?: string },
    ): Promise<Page<ProgressRecordWithMeta>> {
      assertDataScope(scope);
      if (!readGateway.reader.planning.listTaskProgress) {
        return Promise.resolve({ items: [] });
      }
      return readGateway.reader.planning.listTaskProgress(scope, ownerId, taskId, query);
    },

    countSince(
      scope: GoalStorageScope,
      subject: GoalProgress['subject'],
      since: string,
    ): Promise<number> {
      assertDataScope(scope);
      return readGateway.reader.planning.countProgressSince(scope, subject, since);
    },

    async append(
      scope: GoalStorageScope,
      input: AppendGoalProgressInput,
      quota?: GoalProgressQuota,
    ): Promise<AppendGoalProgressResult> {
      assertDataScope(scope);
      const streamKey = agentStreamKey(scope, 'planning');
      return locks.runExclusive(streamKey, async () => {
        const reader = readGateway.reader.planning;
        const goal = await reader.getGoal(scope, input.subject.id);
        if (!goal) return { status: 'not_found' };

        const existingWithMeta = reader.getProgressWithMetaByOperation
          ? await reader.getProgressWithMetaByOperation(scope, input.operationId)
          : null;
        const existing =
          existingWithMeta?.progress ??
          (await reader.getProgressByOperation(scope, input.operationId));
        const existingMeta = existingWithMeta?.meta ?? null;
        const used = await reader.countProgressSince(scope, input.subject, quota?.since ?? '');
        if (existing) {
          if (!matchesExistingProgress(existing, existingMeta, input)) {
            return { status: 'conflict' };
          }
          return { status: 'duplicate', progress: existing, meta: existingMeta, used };
        }

        if (input.meta?.taskId) {
          const task = await reader.getTask(scope, input.meta.taskId);
          if (!task || task.goalId !== goal.goalId) {
            return { status: 'task_not_found' };
          }
        }

        if (quota && used >= quota.limit) {
          return { status: 'quota_exceeded', used };
        }

        const seq = await monotonicIds.next('goal_progress');
        const progressId = randomUUID();
        const recordedAt = nowIso();
        const evidenceRefs = [...(input.evidenceRefs ?? [])];

        const normalizedMeta: ProgressMetaV1 | undefined = input.meta
          ? {
              ...input.meta,
              version: 1,
              goalSessionId: input.meta.goalSessionId ?? goal.goalSessionId,
              emoji: resolveProgressEmoji(input.meta.kind, input.meta.emoji),
            }
          : undefined;

        const progress: GoalProgress = {
          progressId,
          subject: { type: input.subject.type, id: input.subject.id },
          summary: input.summary,
          content: input.content,
          recordedAt,
          actor: { type: input.actor.type, id: input.actor.id },
          ...(input.runId === undefined ? {} : { runId: input.runId }),
          evidenceRefs,
          ...(input.card === undefined ? {} : { card: input.card }),
          ...(normalizedMeta
            ? {
                kind: normalizedMeta.kind,
                ...(normalizedMeta.emoji ? { emoji: normalizedMeta.emoji } : {}),
                ...(normalizedMeta.taskId ? { taskId: normalizedMeta.taskId } : {}),
              }
            : {}),
        };

        const mutations: LogicalMutation[] = [
          {
            op: 'entity.put',
            entityType: 'goal_progress',
            scope,
            key: progressId,
            state: {
              seq,
              progressId,
              ownerId: goal.ownerPrincipalId,
              subjectType: input.subject.type,
              subjectId: input.subject.id,
              operationId: input.operationId,
              summary: input.summary,
              content: input.content,
              card: input.card ?? null,
              evidenceRefs,
              actorType: input.actor.type,
              actorId: input.actor.id,
              runId: input.runId ?? null,
              recordedAt,
            },
          },
        ];

        if (normalizedMeta) {
          mutations.push({
            op: 'record.put',
            scope,
            streamDomain: 'main',
            collection: 'progress-meta',
            id: progressId,
            revision: 1,
            expectedRevision: null,
            value: {
              ...normalizedMeta,
              goalRevision: goal.revision,
              taskRevision: (await taskRevision(scope, goal.goalId))?.value ?? 'initial',
            } as unknown as JsonValue,
          });
        }

        for (const pending of input.pendingArtifacts ?? []) {
          mutations.push({
            op: 'record.put',
            scope,
            streamDomain: 'main',
            collection: 'progress-artifacts',
            id: pending.id,
            revision: 1,
            expectedRevision: null,
            value: pending.record,
          });
        }

        try {
          await commitMain(scope, mutations, recordedAt);
        } catch (error) {
          const winnerWithMeta = reader.getProgressWithMetaByOperation
            ? await reader.getProgressWithMetaByOperation(scope, input.operationId)
            : null;
          const winner =
            winnerWithMeta?.progress ??
            (await reader.getProgressByOperation(scope, input.operationId));
          if (winner) {
            const winnerMeta = winnerWithMeta?.meta ?? null;
            if (!matchesExistingProgress(winner, winnerMeta, input)) {
              return { status: 'conflict' };
            }
            const currentUsed = await reader.countProgressSince(
              scope,
              input.subject,
              quota?.since ?? '',
            );
            return {
              status: 'duplicate',
              progress: winner,
              meta: winnerMeta,
              used: currentUsed,
            };
          }
          throw error;
        }

        return {
          status: 'created',
          progress,
          meta: normalizedMeta ?? null,
          used: used + 1,
        };
      });
    },
  };

  return { goals, tasks, goalProgress };
}
