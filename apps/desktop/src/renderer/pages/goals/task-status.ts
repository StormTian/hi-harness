import type { MessageKey } from '../../i18n/locale-messages.js';
import { t } from '../../i18n/locale.js';
import type { GoalSummary, Task } from '@hi-harness/contracts';

export function canEditGoal(state: GoalSummary['state'] | undefined) {
  return state === 'active' || state === 'paused';
}

export const taskStatusOrder = ['awaiting_confirmation', 'open', 'done', 'closed'] as const;
const taskStatusKeys: Record<Task['state'], MessageKey> = {
  awaiting_confirmation: 'desktop.task.awaiting',
  open: 'desktop.task.todo',
  in_progress: 'desktop.task.inProgress',
  done: 'desktop.task.completed',
  closed: 'desktop.task.closed',
};

export function taskProgressPreview(task: Pick<Task, 'worker' | 'state' | 'description'>) {
  if (task.worker !== 'agent' || task.state !== 'in_progress') return '';
  return task.description.trim().split('\n', 1)[0]?.trim() ?? '';
}

export function taskStatusLabel(state: Task['state']) {
  return t(taskStatusKeys[state]);
}

/** The assistant label names the configured assistant instead of a fixed product name. */
export function assigneeLabel(worker: Task['worker'], agentName: string) {
  return t(worker === 'agent' ? 'desktop.task.assistant' : 'desktop.task.mine', {
    name: agentName,
  });
}

/** Started tasks remain visible in Pending until the product exposes a separate progress group. */
export function taskDisplayState(state: Task['state']) {
  return state === 'in_progress' ? 'open' : state;
}

export function orderedGoalTasks(tasks: readonly Task[]) {
  const rank = (task: Task) => taskStatusOrder.indexOf(taskDisplayState(task.state));
  return [...tasks].sort((a, b) => rank(a) - rank(b));
}

export const taskFilters = [
  { id: 'needs_me', labelKey: 'desktop.task.needsMe' },
  { id: 'human', labelKey: 'desktop.task.mine' },
  { id: 'agent', labelKey: 'desktop.task.assistant' },
  { id: 'all', labelKey: 'desktop.task.all' },
] as const;
export type TaskFilter = (typeof taskFilters)[number]['id'];
export function matchesTaskFilter(task: Pick<Task, 'worker' | 'state'>, filter: TaskFilter) {
  if (filter === 'needs_me') {
    return (
      task.state === 'awaiting_confirmation' ||
      (task.worker === 'human' && (task.state === 'open' || task.state === 'in_progress'))
    );
  }
  return filter === 'all' || task.worker === filter;
}

export function itemSections(
  filter: TaskFilter,
  totals?: readonly (Pick<Task, 'worker' | 'state'> & { count: number })[],
) {
  const states: Task['state'][] = [
    'awaiting_confirmation',
    'open',
    'in_progress',
    'done',
    'closed',
  ];
  const counts = states.map((state) => ({
    state,
    count: totals?.reduce(
      (total, row) =>
        row.state === state && matchesTaskFilter(row, filter) ? total + row.count : total,
      0,
    ),
  }));
  return counts.filter(({ state, count }) => {
    if (filter === 'needs_me')
      return (
        state === 'awaiting_confirmation' ||
        state === 'open' ||
        (state === 'in_progress' && count !== 0)
      );
    return filter !== 'human' || state !== 'awaiting_confirmation' || count !== 0;
  });
}
