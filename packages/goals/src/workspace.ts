import { join } from 'node:path';
import { prepareAgentWorkspace, readOptionalTextFile, writePrivateTextFile } from '@hi-harness/fs';
import {
  formatTaskTime,
  hostTimezone,
  type Goal,
  type GoalProgress,
  type Task,
} from '@hi-harness/contracts';
import type { GoalQueryStorage } from './ports.js';

const readOnlyNote = '<!-- 由系统根据目标数据生成，只读；改动会在下次刷新时被覆盖。 -->';
const staleNote = '> ⚠️ 本次刷新失败，以下内容可能已过期；以 goals_get / tasks_list 的结果为准。';

const indexes = {
  '': [
    '- goal.md：目标定义、进展和未完成任务（系统生成，只读）：goal.md',
    '- note/：Agent 自己的笔记本：note/index.md',
    '- projects/：目标涉及的代码等专项工作：projects/index.md',
  ],
  note: [],
  projects: [],
} as const;

export interface GoalWorkspace {
  /** Finish already scheduled refreshes before the runtime closes storage. */
  drain(): Promise<void>;
  /** 该 Goal 工作目录的绝对路径，不检查目录是否已创建。 */
  directory(goalId: string): string;
  /** 补建目录骨架并安排一次 goal.md 刷新；幂等，从不抛错。 */
  ensure(scope: Goal['scope'], goalId: string): Promise<void>;
  /** 合并同一 Goal 的连续刷新，返回的 Promise 在合并后的刷新结束时完成；从不拒绝。 */
  refresh(scope: Goal['scope'], goalId: string): Promise<void>;
}

export interface GoalWorkspaceOptions {
  /** 所有 Goal 目录的父目录，即 dataRoot/goals。 */
  root: string;
  onError?: (error: unknown, goalId: string) => void;
}

export function goalWorkspaceDirectory(root: string, goalId: string): string {
  return join(root, goalId);
}

function renderTask(task: Task, done: ReadonlySet<string>, timezone: string): string {
  const lines = [`- ${task.title}（${task.taskId}）`];
  if (task.confirmation) lines.push(`  - 待确认：${JSON.stringify(task.confirmation)}`);
  if (task.description) lines.push(`  - ${task.description}`);
  if (task.checkAt) lines.push(`  - 警戒线：${formatTaskTime(task.checkAt, timezone)}`);
  if (task.dueAt) lines.push(`  - 死线：${formatTaskTime(task.dueAt, timezone)}`);
  if (task.doneWhen.length) lines.push(`  - 完成条件：${task.doneWhen.join('；')}`);
  const waiting = task.blockedBy.filter((id) => !done.has(id));
  if (waiting.length) lines.push(`  - 等待：${waiting.join('、')}`);
  return lines.join('\n');
}

/** Pure rendering: the same inputs always give the same text, so unchanged state writes nothing. */
export function renderGoalMarkdown(
  goal: Goal,
  tasks: readonly Task[],
  progress: readonly GoalProgress[],
): string {
  const open = tasks.filter((task) => task.state !== 'done' && task.state !== 'closed');
  const finished = new Set(tasks.filter((task) => task.state === 'done').map((t) => t.taskId));
  const list = (items: readonly string[]) =>
    items.length ? items.map((i) => `- ${i}`) : ['（无）'];
  return [
    readOnlyNote,
    `# ${goal.title}`,
    '',
    `状态：${goal.state}　类型：${goal.kind}　目标 ID：${goal.goalId}　更新于 ${goal.updatedAt}`,
    '',
    goal.description,
    '',
    '## 完成条件',
    ...list(goal.doneWhen),
    '',
    '## 规则',
    ...list(goal.rules),
    '',
    `## 未完成任务（${open.length}，已完成 ${finished.size}）`,
    ...(open.length ? open.map((task) => renderTask(task, finished, hostTimezone())) : ['（无）']),
    '',
    '## 最近进展',
    ...(progress.length
      ? progress.map((p) => {
          const kindTag = p.kind && p.kind !== 'update' ? ` [${p.kind}]` : '';
          const body = p.content.trim();
          const hasDetails = Boolean(body && body !== p.summary.trim());
          const hints: string[] = [];
          if (p.taskId) hints.push(`task=${p.taskId}`);
          if (p.evidenceRefs.length) hints.push(`refs=${p.evidenceRefs.length}`);
          if (hasDetails) hints.push('正文用 goals_list_progress 按 progressId 读取');
          const suffix = hints.length ? `（${hints.join('，')}）` : '';
          return `- [${p.progressId}] ${p.recordedAt}${kindTag} ${p.summary}${suffix}`;
        })
      : ['（无）']),
    '',
  ].join('\n');
}

export function createGoalWorkspace(
  storage: GoalQueryStorage,
  options: GoalWorkspaceOptions,
): GoalWorkspace {
  const report = async (error: unknown, goalId: string) => {
    try {
      await options.onError?.(error, goalId);
    } catch {
      // Reporting must never turn a best-effort refresh into a failure.
    }
  };

  async function writeIfMissing(file: string, text: string) {
    if ((await readOptionalTextFile(file)) === null) await writePrivateTextFile(file, text);
  }

  async function render(scope: Goal['scope'], goalId: string, directory: string) {
    const goal = await storage.goals.get(scope, goalId);
    if (!goal) return;
    const tasks: Task[] = [];
    let cursor: string | undefined;
    do {
      const page = await storage.tasks.list(scope, goalId, {
        limit: 100,
        ...(cursor ? { cursor } : {}),
      });
      tasks.push(...page.items);
      cursor = page.nextCursor;
    } while (cursor);
    const progress = await storage.goalProgress.list(
      scope,
      { type: 'goal', id: goalId },
      { limit: 5 },
    );
    const text = renderGoalMarkdown(goal, tasks, progress.items);
    const file = join(directory, 'goal.md');
    if ((await readOptionalTextFile(file)) !== text) await writePrivateTextFile(file, text);
  }

  async function markStale(directory: string) {
    const file = join(directory, 'goal.md');
    const current = await readOptionalTextFile(file);
    if (current !== null && !current.includes(staleNote))
      await writePrivateTextFile(file, `${staleNote}\n\n${current}`);
  }

  const running = new Map<string, { again: boolean; done: Promise<void> }>();

  function refresh(scope: Goal['scope'], goalId: string): Promise<void> {
    const active = running.get(goalId);
    if (active) {
      active.again = true;
      return active.done;
    }
    const state = { again: false, done: Promise.resolve() };
    const directory = goalWorkspaceDirectory(options.root, goalId);
    state.done = (async () => {
      do {
        state.again = false;
        try {
          await render(scope, goalId, directory);
        } catch (error) {
          void report(error, goalId);
          try {
            await markStale(directory);
          } catch (staleError) {
            void report(staleError, goalId);
          }
        }
      } while (state.again);
      running.delete(goalId);
    })();
    running.set(goalId, state);
    return state.done;
  }

  async function prepare(scope: Goal['scope'], goalId: string) {
    const directory = goalWorkspaceDirectory(options.root, goalId);
    try {
      for (const [child, entries] of Object.entries(indexes)) {
        const path = child ? join(directory, child) : directory;
        await prepareAgentWorkspace(path);
        await writeIfMissing(
          join(path, 'index.md'),
          [`# ${child || '目标工作空间'}`, '', ...entries, ''].join('\n'),
        );
      }
    } catch (error) {
      void report(error, goalId);
    }
    void refresh(scope, goalId);
  }

  const preparing = new Set<Promise<void>>();
  function ensure(scope: Goal['scope'], goalId: string) {
    const work = prepare(scope, goalId);
    preparing.add(work);
    return work.finally(() => preparing.delete(work));
  }

  return {
    async drain() {
      await Promise.all(preparing);
      await Promise.all(Array.from(running.values(), (state) => state.done));
    },
    directory: (goalId) => goalWorkspaceDirectory(options.root, goalId),
    ensure,
    refresh,
  };
}
