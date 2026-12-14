import {
  type Goal,
  type GoalProgress,
  type RequestContext,
  type Task,
} from '@hi-harness/contracts';
import type { GoalQueryStorage } from './ports.js';

export interface ActiveGoal {
  goal: Goal;
  /** 最近的进展，按记录时间倒序。 */
  progress: readonly GoalProgress[];
  /** 未完成的待办。 */
  tasks: readonly Task[];
}

/**
 * 实时读取全部 active Goal 及其最近进展和未完成待办，供 Decision 等调用方按需拼接。
 * 路由目标应使用 goal.goalSessionId，不是 goalId。
 */
export async function listActiveGoals(
  storage: GoalQueryStorage,
  context: RequestContext,
  recentProgress = 5,
): Promise<ActiveGoal[]> {
  const scope = context.scope;
  const goals: Goal[] = [];
  let cursor: string | undefined;
  do {
    const page = await storage.goals.list(scope, {
      limit: 100,
      filter: { states: ['active'] },
      ...(cursor ? { cursor } : {}),
    });
    goals.push(...page.items);
    cursor = page.nextCursor;
  } while (cursor);
  return Promise.all(
    goals.map(async (goal) => {
      const [progress, tasks] = await Promise.all([
        storage.goalProgress.list(
          scope,
          { type: 'goal', id: goal.goalId },
          { limit: recentProgress },
        ),
        openTasks(storage, scope, goal.goalId),
      ]);
      return { goal, progress: progress.items, tasks };
    }),
  );
}

async function openTasks(
  storage: GoalQueryStorage,
  scope: RequestContext['scope'],
  goalId: string,
): Promise<Task[]> {
  const tasks: Task[] = [];
  let cursor: string | undefined;
  do {
    const page = await storage.tasks.list(scope, goalId, {
      limit: 100,
      ...(cursor ? { cursor } : {}),
    });
    tasks.push(...page.items.filter((task) => task.state !== 'done' && task.state !== 'closed'));
    cursor = page.nextCursor;
  } while (cursor);
  return tasks;
}
