import {
  formatTaskTime,
  taskTimeState,
  type Task,
  type TaskTimeBucket,
} from '@hi-harness/contracts';

/** 注入只需要任务定义与时间，不要求完整的 Task。 */
export interface DisplayTask {
  taskId: string;
  revision: number;
  title: string;
  description: string;
  doneWhen: readonly string[];
  blockedBy: readonly string[];
  worker?: Task['worker'] | undefined;
  state?: Task['state'] | undefined;
  confirmation?: Task['confirmation'] | undefined;
  /** 注入排序用；快照里可能没有。 */
  createdAt?: string | undefined;
  checkAt?: string | null | undefined;
  dueAt?: string | null | undefined;
}

/** 明细里 description 的展示上限，超出后提示用 tasks_get 读全文。 */
export const taskDescriptionLimit = 200;
/** 超过该条数后只列 id、标题与时间。 */
export const taskDetailLimit = 30;
/** 超过该条数后只列 id。 */
export const taskLeanLimit = 50;
/** 主聊本会话待办的展示上限。 */
export const mainTaskOwnLimit = 10;
/** 主聊只给临期 Goal 的索引上限。 */
export const mainGoalDueLimit = 8;

/** 注入顺序：越需要处理越靠前。 */
export const taskBucketOrder: readonly TaskTimeBucket[] = [
  'overdue',
  'checkDue',
  'dueToday',
  'checkToday',
  'soon',
  'later',
];

export const taskBucketLabels: Record<TaskTimeBucket, string> = {
  overdue: 'Past deadline',
  checkDue: 'Past check time',
  dueToday: 'Due today',
  checkToday: 'Check today',
  soon: 'Within 3 days',
  later: 'Later or unscheduled',
};

export function taskTimeText(
  task: Pick<DisplayTask, 'checkAt' | 'dueAt'>,
  timezone: string,
): string {
  const parts = [
    ...(task.checkAt ? [`Check ${formatTaskTime(task.checkAt, timezone)}`] : []),
    ...(task.dueAt ? [`Due ${formatTaskTime(task.dueAt, timezone)}`] : []),
  ];
  return parts.length ? ` · ${parts.join(' · ')}` : '';
}

export function truncateTaskDescription(description: string): string {
  const trimmed = description.trim();
  return trimmed.length > taskDescriptionLimit
    ? `${trimmed.slice(0, taskDescriptionLimit)}… (use tasks_get for the full text)`
    : trimmed;
}

/** 人类驱动优先，其次先建的在前，最后按 id 保证稳定。 */
export function compareTasksForDisplay(a: DisplayTask, b: DisplayTask): number {
  const human =
    Number((b.worker ?? 'agent') === 'human') - Number((a.worker ?? 'agent') === 'human');
  if (human !== 0) return human;
  if (a.createdAt !== undefined && b.createdAt !== undefined && a.createdAt !== b.createdAt)
    return a.createdAt < b.createdAt ? -1 : 1;
  return a.taskId < b.taskId ? -1 : a.taskId > b.taskId ? 1 : 0;
}

export interface TaskDisplayState {
  task: DisplayTask;
  bucket: TaskTimeBucket;
}

/** 按时间桶与展示顺序整理；逾期超过窗口的只出现在 longOverdue 里。 */
export function prepareTaskDisplay(
  tasks: readonly DisplayTask[],
  now: number,
  timezone: string,
): { visible: TaskDisplayState[]; longOverdue: DisplayTask[] } {
  const states = tasks.map((task) => ({
    task,
    ...taskTimeState({ checkAt: task.checkAt ?? null, dueAt: task.dueAt ?? null }, now, timezone),
  }));
  const visible = states
    .filter((state) => !state.longOverdue)
    .sort(
      (a, b) =>
        taskBucketOrder.indexOf(a.bucket) - taskBucketOrder.indexOf(b.bucket) ||
        compareTasksForDisplay(a.task, b.task),
    );
  return {
    visible: visible.map(({ task, bucket }) => ({ task, bucket })),
    longOverdue: states.filter((state) => state.longOverdue).map((state) => state.task),
  };
}

/** 单个任务的展示行，按序号降级：明细 → 仅标题与时间 → 仅 id。 */
export function renderTaskLine(
  task: DisplayTask,
  index: number,
  timezone: string,
  workerLabel: (worker: Task['worker'] | undefined) => string,
): string {
  if (index >= taskLeanLimit) return `[${task.taskId}]`;
  const time =
    taskTimeText(task, timezone) +
    (task.state === 'awaiting_confirmation'
      ? ' · Awaiting confirmation (Agent still owns the work)'
      : task.state === 'in_progress'
        ? ' · In progress'
        : task.state === 'open'
          ? ' · Open'
          : '');
  if (index >= taskDetailLimit)
    return `- [${task.taskId}] ${task.title} (${workerLabel(task.worker)})${time}`;
  return [
    `- [${task.taskId}] ${task.title} (${workerLabel(task.worker)}, revision=${task.revision})${time}`,
    ...(task.confirmation ? [`  Pending confirmation: ${JSON.stringify(task.confirmation)}`] : []),
    ...(task.description ? [`  ${truncateTaskDescription(task.description)}`] : []),
    ...(task.doneWhen.length ? [`  Acceptance criteria: ${task.doneWhen.join('; ')}`] : []),
    ...(task.blockedBy.length ? [`  Blocked by: ${task.blockedBy.join(', ')}`] : []),
  ].join('\n');
}

/** 条数超限时的整理建议。 */
export function taskOverflowNotices(count: number, longOverdue: number): readonly string[] {
  return [
    ...(longOverdue
      ? [
          `${longOverdue} other tasks are more than seven days overdue. Check whether each still matters before removing it or updating its deadline.`,
        ]
      : []),
    ...(count > taskLeanLimit
      ? [
          `${count} tasks exceed capacity. Consider merging or clearing items, or moving part of the work to a dedicated Goal.`,
        ]
      : count > taskDetailLimit
        ? [`${count} tasks. Consider merging related items or removing obsolete ones.`]
        : []),
  ];
}
