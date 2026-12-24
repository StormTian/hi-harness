import { observeGoalEffect } from './mutation-effects.js';
import {
  agentTaskLimits,
  goalTitleLimit,
  ApplicationError,
  resolveTaskTime,
  type TaskTimeInput,
  humanTaskLimits,
  type RequestContext,
  type Task,
  type TaskOwner,
} from '@hi-harness/contracts';
import type {
  GoalStore,
  GoalUpdateResult,
  CreateStoredGoalInput,
  ListStoredGoalsQuery,
  ListStoredTasksQuery,
  CreateStoredTaskInput,
  UpdateStoredTaskInput,
  DeleteStoredTaskInput,
  UpdateStoredGoalInput,
  SqliteStorageHandle,
} from '@hi-harness/storage';

type Definition = Omit<CreateStoredGoalInput, 'ownerPrincipalId'>;

type TaskTimes = { checkAt?: TaskTimeInput | null; dueAt?: TaskTimeInput | null };
type CreateTask = Omit<CreateStoredTaskInput, keyof TaskTimes> & TaskTimes;
type UpdateTask = Omit<UpdateStoredTaskInput, 'patch'> & {
  patch: Omit<UpdateStoredTaskInput['patch'], keyof TaskTimes> & TaskTimes;
};

function storedTimes({ checkAt, dueAt }: TaskTimes) {
  try {
    return {
      ...(checkAt === undefined
        ? {}
        : { checkAt: checkAt === null ? null : resolveTaskTime(checkAt) }),
      ...(dueAt === undefined ? {} : { dueAt: dueAt === null ? null : resolveTaskTime(dueAt) }),
    };
  } catch (error) {
    if (!(error instanceof RangeError)) throw error;
    throw new ApplicationError('invalid_request', '时间或时区无效');
  }
}

export function createGoalTaskService(storage: Pick<SqliteStorageHandle, 'goals' | 'tasks'>) {
  function owned(context: RequestContext, goal: Awaited<ReturnType<GoalStore['get']>>) {
    return (
      goal?.scope.tenantId === context.scope.tenantId &&
      goal.scope.accountId === context.scope.accountId &&
      goal.scope.agentId === context.scope.agentId &&
      goal.ownerPrincipalId === context.principalId
    );
  }
  async function getGoal(context: RequestContext, id: string) {
    const goal = await storage.goals.get(context.scope, id);
    return owned(context, goal) ? goal : null;
  }
  async function getTask(context: RequestContext, id: string) {
    const task = await storage.tasks.get(context.scope, id);
    return task?.goalId && !(await getGoal(context, task.goalId)) ? null : task;
  }
  function checkTitle(title: string | undefined) {
    if (title && title.length > goalTitleLimit)
      throw new ApplicationError('invalid_request', 'Goal title is too long');
  }
  async function requireWritableGoal(context: RequestContext, goalId: string | null) {
    if (!goalId) return;
    const goal = await getGoal(context, goalId);
    if (!goal) throw new ApplicationError('not_found', 'Goal not found');
    if (goal.state !== 'active' && goal.state !== 'paused')
      throw new ApplicationError('conflict', 'Goal is closed');
  }
  function matches(task: Task, owner: TaskOwner | null) {
    return (
      owner &&
      ('goalId' in owner
        ? task.goalId === owner.goalId
        : task.conversationId === owner.conversationId)
    );
  }
  const humanOpen = async (context: RequestContext, owner: TaskOwner) => {
    const { current, total } = await storage.tasks.countOpen(
      context.scope,
      context.principalId,
      'human',
      owner,
    );
    const warnings = [
      ...(current > humanTaskLimits.perOwner
        ? [
            `当前归属未完成的人类待办 ${current} 条，超过 ${humanTaskLimits.perOwner} 条：先合并同类，再列出疑似过期项请用户确认删除。`,
          ]
        : []),
      ...(total !== null && total > humanTaskLimits.total
        ? [
            `全局未完成的人类待办 ${total} 条，超过 ${humanTaskLimits.total} 条：由主聊汇总合并建议与删除候选，一次性提醒用户。`,
          ]
        : []),
    ];
    return { open: { current, total }, ...(warnings.length ? { warnings } : {}) };
  };
  const agentOpen = async (context: RequestContext, owner: TaskOwner) => {
    const { current } = await storage.tasks.countOpen(
      context.scope,
      context.principalId,
      'agent',
      owner,
    );
    return {
      open: { current },
      ...(current > agentTaskLimits.perOwner
        ? {
            warnings: [
              `当前归属未完成的 Agent 待办 ${current} 条，超过 ${agentTaskLimits.perOwner} 条：合并同类，或关闭已经失效的项。`,
            ],
          }
        : {}),
    };
  };
  // 时间关系不合理时只提示，不拒绝：用户可能先定警戒线、后补死线。
  const timingWarnings = (task: Task) =>
    task.checkAt && task.dueAt && Date.parse(task.checkAt) > Date.parse(task.dueAt)
      ? ['警戒线晚于死线：任务还没到提醒点就已经逾期，确认是否需要调整。']
      : [];

  async function taskSummary(
    context: RequestContext,
    task: Task,
    owner: TaskOwner,
    creating: boolean,
  ) {
    const times = timingWarnings(task);
    const counts = await observeGoalEffect(context, task.taskId, 'task_count', () =>
      task.worker === 'human' ? humanOpen(context, owner) : agentOpen(context, owner),
    );
    if (!counts.completed) return { warnings: [...times, 'task_counts_unavailable'] };
    const limits = counts.value;
    const warnings = creating ? [...times, ...(limits.warnings ?? [])] : times;
    return {
      ...(task.worker === 'human' ? { humanTasks: limits } : { agentTasks: limits }),
      ...(warnings.length ? { warnings } : {}),
    };
  }
  return {
    createGoal(context: RequestContext, input: Definition) {
      checkTitle(input.title);
      return storage.goals.create(context.scope, {
        ...input,
        ownerPrincipalId: context.principalId,
      });
    },
    createGoalWithCount(context: RequestContext, input: Definition) {
      checkTitle(input.title);
      return storage.goals.createWithCount(context.scope, {
        ...input,
        ownerPrincipalId: context.principalId,
      });
    },
    createGoalIfEmpty(context: RequestContext, input: Definition & { operationId: string }) {
      checkTitle(input.title);
      return storage.goals.createFirst(context.scope, {
        ...input,
        ownerPrincipalId: context.principalId,
      });
    },
    versions: (context: RequestContext) =>
      storage.goals.versions(context.scope, context.principalId),
    getGoal,
    getTask,
    async listGoals(context: RequestContext, query: ListStoredGoalsQuery) {
      const page = await storage.goals.list(context.scope, {
        ...query,
        visibleToPrincipal: context.principalId,
      });
      return {
        ...page,
        items: page.items.map(({ goalId, title, description, kind, domain, state, revision }) => ({
          goalId,
          title,
          description,
          kind,
          domain,
          state,
          revision,
        })),
      };
    },
    async listTasks(context: RequestContext, query: ListStoredTasksQuery, owner: TaskOwner | null) {
      if (owner && 'goalId' in owner && !(await getGoal(context, owner.goalId))) return null;
      return storage.tasks.listAll(context.scope, {
        ...query,
        ...(owner ?? {}),
        visibleToPrincipal: context.principalId,
      });
    },
    async updateGoal(context: RequestContext, input: UpdateStoredGoalInput) {
      const before = await getGoal(context, input.goalId);
      if (!before) return { status: 'not_found' } as const;
      if (before.revision !== input.expectedRevision) return { status: 'conflict' } as const;
      if (before.state !== 'active' && before.state !== 'paused') {
        const rejected: Extract<GoalUpdateResult, { status: 'invalid_transition' }> = {
          status: 'invalid_transition',
        };
        return rejected;
      }
      checkTitle(input.patch.title);
      const result = await storage.goals.update(context.scope, input);
      return result.status === 'updated' ? { ...result, before } : result;
    },
    async createTask(context: RequestContext, input: CreateTask) {
      if ('goalId' in input.owner) await requireWritableGoal(context, input.owner.goalId);
      const { checkAt, dueAt, ...fields } = input;
      return storage.tasks.create(
        context.scope,
        { ...fields, ...storedTimes({ checkAt: checkAt ?? null, dueAt: dueAt ?? null }) },
        context.principalId,
      );
    },
    async updateTask(context: RequestContext, input: UpdateTask, owner: TaskOwner | null) {
      const before = await getTask(context, input.taskId);
      if (!before) return { status: 'not_found' } as const;
      if (!matches(before, owner)) return { status: 'task_owned_elsewhere' } as const;
      await requireWritableGoal(context, before.goalId);
      const { checkAt, dueAt, ...fields } = input.patch;
      const result = await storage.tasks.update(
        context.scope,
        {
          taskId: input.taskId,
          expectedRevision: input.expectedRevision,
          patch: { ...fields, ...storedTimes(input.patch) },
        },
        context.principalId,
      );
      return result.status === 'updated' ? { ...result, before } : result;
    },
    async deleteTask(
      context: RequestContext,
      input: DeleteStoredTaskInput,
      owner: TaskOwner | null,
    ) {
      const before = await getTask(context, input.taskId);
      if (!before) return { status: 'not_found' } as const;
      if (!matches(before, owner)) return { status: 'task_owned_elsewhere' } as const;
      await requireWritableGoal(context, before.goalId);
      const result = await storage.tasks.delete(context.scope, input, context.principalId);
      return result.status === 'deleted' ? { ...result, before } : result;
    },
    taskCounts: (context: RequestContext, goalId?: string) =>
      storage.tasks.counts(context.scope, context.principalId, goalId),
    taskSummary,
  };
}
export type GoalTaskService = ReturnType<typeof createGoalTaskService>;
