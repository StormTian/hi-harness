import { z, type ZodType } from 'zod';
import {
  ApplicationError,
  type JsonValue,
  type RequestContext,
  type TaskOwner,
  type Task,
} from '@hi-harness/contracts';
import {
  creationEffects,
  changeWarnings,
  observeGoalEffect,
  type GoalMutationHooks,
  createGoalTaskService,
  notifyGoalEdit,
  notifyConversationTaskState,
  type GoalWorkspace,
} from '@hi-harness/goals';
import type { SqliteStorageHandle } from '@hi-harness/storage';
import type { ConversationService } from '@hi-harness/conversations';
import { goalToolInputs } from '@hi-harness/tools';

const desktopCreateInput = goalToolInputs.goals_create.omit({ homeConversationId: true });

const detailsPatch = desktopCreateInput.pick({ title: true, description: true }).extend({
  rules: z.strictObject({ set: desktopCreateInput.shape.rules.unwrap() }),
});
const desktopEditInput = goalToolInputs.goals_edit.extend({
  patch: z.union([goalToolInputs.goals_edit.shape.patch, detailsPatch]),
});

// Desktop can replace the complete criteria list in the same revision as other fields.
// Keep the numbered list operations and the agent tool schema unchanged.
const desktopTaskEdit = goalToolInputs.tasks_edit.extend({
  patch: z.union([
    goalToolInputs.tasks_edit.shape.patch,
    z.strictObject({
      ...goalToolInputs.tasks_edit.shape.patch.shape,
      doneWhen: z.strictObject({ set: goalToolInputs.tasks_create.shape.doneWhen.unwrap() }),
    }),
  ]),
});

const ok = (data: unknown) => ({ isError: false, output: data as JsonValue });
const fail = (error: string) => ({ isError: true, output: { error } as JsonValue });
type Reply = ReturnType<typeof ok>;
function checked<T>(schema: ZodType<T>, work: (input: T) => Promise<Reply>) {
  return async (raw: unknown) => {
    const parsed = schema.safeParse(raw);
    if (!parsed.success)
      return {
        isError: true,
        output: {
          error: 'invalid_input',
          issues: parsed.error.issues.map((i) => ({
            path: i.path.map(String),
            message: i.message,
          })),
        },
      };
    try {
      return await work(parsed.data);
    } catch (error) {
      if (error instanceof ApplicationError)
        return { isError: true, output: { error: error.code, message: error.message } };
      throw error;
    }
  };
}
function defined<T extends object>(v: T) {
  return Object.fromEntries(Object.entries(v).filter(([, a]) => a !== undefined)) as {
    [K in keyof T]: Exclude<T[K], undefined>;
  };
}
export function createDesktopGoals(
  storage: SqliteStorageHandle,
  conversations: ConversationService,
  workspace: GoalWorkspace,
  hooks: GoalMutationHooks,
  ops = createGoalTaskService(storage),
) {
  // Reserve the order before the write. A slow workspace hook must not let a
  // later revision reach the same session first. Independent goals stay parallel.
  const pending = new Map<string, Promise<void>>();
  function ordered<T>(context: RequestContext, owner: TaskOwner, work: () => Promise<T>) {
    const { tenantId, accountId, agentId } = context.scope;
    const key = JSON.stringify([tenantId, accountId, agentId, context.principalId, owner]);
    const result = (pending.get(key) ?? Promise.resolve()).then(work);
    const release = () => {
      if (pending.get(key) === tail) pending.delete(key);
    };
    const tail: Promise<void> = result.then(release, release);
    pending.set(key, tail);
    return result;
  }
  return (context: RequestContext) => ({
    taskCounts: (goalId?: string) => ops.taskCounts(context, goalId),
    versions: () => ops.versions(context),
    createGoal: checked(desktopCreateInput, async (data) => {
      const main = await conversations.main(context);
      const goal = await ops.createGoal(context, {
        ...defined(data),
        homeConversationId: main.conversationId,
      });
      const effects = await creationEffects(hooks, context, goal.goalId);
      await observeGoalEffect(context, goal.goalId, 'workspace', () =>
        workspace.ensure(context.scope, goal.goalId),
      );
      return ok({ ...goal, ...effects });
    }),
    getGoal: checked(goalToolInputs.goals_get, async ({ goalId }) => {
      const goal = await ops.getGoal(context, goalId);
      return goal ? ok({ ...goal, workspace: workspace.directory(goalId) }) : fail('not_found');
    }),
    listGoals: checked(goalToolInputs.goals_list, async ({ filter, ...page }) => {
      const { goalsVersion: version } = ops.versions(context);
      const goals = await ops.listGoals(context, { ...defined(page), filter });
      return ok({
        ...goals,
        version,
        items: goals.items.map((g) => ({ ...g, workspace: workspace.directory(g.goalId) })),
      });
    }),
    listProgress(raw: unknown) {
      let scope: 'all' | 'goal_only' | 'legacy_only' | undefined;
      let rest = raw;
      if (raw && typeof raw === 'object' && !Array.isArray(raw) && 'scope' in raw) {
        const { scope: rawScope, ...withoutScope } = raw as Record<string, unknown>;
        if (
          rawScope !== undefined &&
          rawScope !== 'all' &&
          rawScope !== 'goal_only' &&
          rawScope !== 'legacy_only'
        ) {
          return Promise.resolve(fail('invalid_input'));
        }
        scope = rawScope;
        rest = withoutScope;
      }
      return checked(goalToolInputs.goals_list_progress, async ({ goalId, ...page }) =>
        (await ops.getGoal(context, goalId))
          ? ok(
              await storage.goalProgress.timeline(
                context.scope,
                { type: 'goal', id: goalId },
                {
                  ...defined(page),
                  scope: scope ?? 'all',
                  ownerId: context.principalId,
                },
              ),
            )
          : fail('not_found'),
      )(rest);
    },
    getTask: checked(goalToolInputs.tasks_get, async ({ taskId }) => {
      const task = await ops.getTask(context, taskId);
      return task ? ok(task) : fail('not_found');
    }),
    listTasks(
      raw: unknown,
      owner: TaskOwner | null,
      view?: { needsMe: boolean; unfinished: boolean; groupTotals: boolean },
    ) {
      return checked(goalToolInputs.tasks_list, async ({ scope: _scope, ...page }) => {
        const { tasksVersion: version } = ops.versions(context);
        const result = await ops.listTasks(context, { ...defined(page), ...view }, owner);
        return result ? ok({ ...result, version }) : fail('not_found');
      })(raw);
    },
    updateGoal: checked(desktopEditInput, ({ patch, ...input }) =>
      ordered(context, { goalId: input.goalId }, async () => {
        const result = await ops.updateGoal(context, { ...input, patch: defined(patch) });
        if (result.status !== 'updated') return fail(result.status);
        if (result.goal.revision === result.before.revision)
          return ok({ ...result.goal, notificationWarnings: [], notificationUnconfirmed: [] });
        const warnings = await changeWarnings(hooks.onGoalChanged, context, input.goalId);
        void workspace.refresh(context.scope, input.goalId);
        const output = { ...result.goal, ...(warnings.length ? { warnings } : {}) };
        const notification = await notifyGoalEdit(
          conversations,
          context,
          result.before,
          'goals_edit',
          { ...input, patch } as JsonValue,
          output as unknown as JsonValue,
        );
        return ok({ ...output, ...notification });
      }),
    ),
    async editTask(
      action: 'create' | 'update' | 'delete',
      owner: TaskOwner,
      raw: Record<string, JsonValue>,
    ) {
      return ordered(context, owner, async () => {
        const goal = 'goalId' in owner ? await ops.getGoal(context, owner.goalId) : null;
        if ('goalId' in owner && !goal) return fail('not_found');
        async function saved(
          name: 'tasks_create' | 'tasks_edit' | 'tasks_delete',
          id: string,
          output: (Task | { status: 'deleted'; taskId: string; goalId: string | null }) & {
            warnings?: readonly string[];
          },
          before?: Task,
          dependents?: readonly Pick<Task, 'taskId' | 'dependsOn'>[],
        ) {
          const warnings = await changeWarnings(hooks.onTaskChanged, context, id);
          const receipt = warnings.length
            ? { ...output, warnings: [...(output.warnings ?? []), ...warnings] }
            : output;
          if (!goal) {
            if (!before || !('state' in output)) return ok(receipt);
            const notification = await notifyConversationTaskState(
              conversations,
              context,
              before,
              output,
            );
            return ok({ ...receipt, ...notification });
          }
          void workspace.refresh(context.scope, goal.goalId);
          const notification = await notifyGoalEdit(
            conversations,
            context,
            goal,
            name,
            { ...raw, goalId: goal.goalId },
            receipt as unknown as JsonValue,
            before,
            dependents,
          );
          return ok({ ...receipt, ...notification });
        }
        if (action === 'delete')
          return checked(goalToolInputs.tasks_delete, async (data) => {
            const result = await ops.deleteTask(
              context,
              { ...data, includeDependents: !!goal },
              owner,
            );
            return result.status === 'deleted'
              ? saved(
                  'tasks_delete',
                  data.taskId,
                  { status: 'deleted', taskId: data.taskId, goalId: result.before.goalId },
                  result.before,
                  result.dependents,
                )
              : fail(result.status);
          })(raw);
        if (action === 'create')
          return checked(goalToolInputs.tasks_create, async (data) => {
            const result = await ops.createTask(context, { ...defined(data), owner });
            if (result.status !== 'created') return fail(result.status);
            return saved('tasks_create', result.task.taskId, {
              ...result.task,
              ...(await ops.taskSummary(context, result.task, owner, true)),
            });
          })(raw);
        return checked(desktopTaskEdit, async ({ patch, ...input }) => {
          const result = await ops.updateTask(context, { ...input, patch: defined(patch) }, owner);
          if (result.status !== 'updated') return fail(result.status);
          return saved(
            'tasks_edit',
            result.task.taskId,
            { ...result.task, ...(await ops.taskSummary(context, result.task, owner, false)) },
            result.before,
          );
        })(raw);
      });
    },
  });
}
