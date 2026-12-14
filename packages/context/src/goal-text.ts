import {
  formatTaskTime,
  hostTimezone,
  type GoalContext,
  type GoalContextSnapshot,
} from '@hi-harness/contracts';
import {
  prepareTaskDisplay,
  renderTaskLine,
  taskBucketLabels,
  taskBucketOrder,
  taskOverflowNotices,
  taskTimeText,
  truncateTaskDescription,
} from './task-view.js';

const list = (items: readonly string[]) => items.map((item, index) => `${index + 1}. ${item}`);
const definitionLabels = {
  title: 'Title',
  kind: 'Kind',
  state: 'State',
  domain: 'Domain',
  description: 'Description',
} as const;

/** Business values only: bookkeeping changes do not produce model-facing updates. */
export function goalContextSnapshot({ goal, tasks, progress }: GoalContext): GoalContextSnapshot {
  return {
    goalId: goal.goalId,
    revision: goal.revision,
    definition: {
      title: goal.title,
      kind: goal.kind,
      state: goal.state,
      domain: goal.domain,
      description: goal.description,
    },
    rules: [...goal.rules],
    doneWhen: [...goal.doneWhen],
    tasks: tasks.map(
      ({
        taskId,
        revision,
        worker,
        title,
        description,
        doneWhen,
        blockedBy,
        checkAt,
        dueAt,
        state,
        confirmation,
      }) => ({
        taskId,
        revision,
        worker,
        state,
        confirmation: confirmation ?? null,
        title,
        description,
        doneWhen: [...doneWhen],
        blockedBy: [...blockedBy],
        checkAt,
        dueAt,
      }),
    ),
    progress: progress.map(
      ({ progressId, recordedAt, summary, content, kind, taskId, evidenceRefs }) => ({
        progressId,
        recordedAt,
        summary,
        content,
        ...(kind ? { kind } : {}),
        ...(taskId ? { taskId } : {}),
        ...(evidenceRefs.length ? { evidenceRefs: [...evidenceRefs] } : {}),
      }),
    ),
  };
}

function definitionLine(key: keyof GoalContextSnapshot['definition'], value: string | null) {
  return `${definitionLabels[key]}: ${key === 'kind' ? (value === 'ongoing' ? 'ongoing' : 'outcome') : value || '(none)'}`;
}

export const workerLabel = (worker: 'human' | 'agent' | undefined) =>
  worker === 'human' ? 'human task' : 'Agent task';

function deltaTaskLines(
  task: GoalContextSnapshot['tasks'][number],
  prefix: string,
  timezone: string,
) {
  return [
    `${prefix} [${task.taskId}] ${task.title} (${workerLabel(task.worker)}, revision=${task.revision})${taskTimeText({ checkAt: task.checkAt ?? null, dueAt: task.dueAt ?? null }, timezone)}`,
    ...(task.description ? [`  ${truncateTaskDescription(task.description)}`] : []),
    ...(task.doneWhen.length ? [`  Acceptance criteria: ${task.doneWhen.join('; ')}`] : []),
    ...(task.blockedBy.length ? [`  Blocked by: ${task.blockedBy.join(', ')}`] : []),
  ];
}

/** Group tasks by time and count long-overdue tasks separately. */
function renderTasks(tasks: GoalContextSnapshot['tasks'], now: number, timezone: string): string {
  if (!tasks.length) return 'Open tasks: \n(none)';
  const { visible, longOverdue } = prepareTaskDisplay(tasks, now, timezone);
  const human = tasks.filter((task) => (task.worker ?? 'agent') === 'human').length;
  const lines = [
    `${tasks.length} open tasks. The user owns ${human} (track status and reminders). The Agent owns ${tasks.length - human} end to end.`,
  ];
  let index = 0;
  for (const bucket of taskBucketOrder) {
    const group = visible.filter((entry) => entry.bucket === bucket);
    if (!group.length) continue;
    lines.push('', `${taskBucketLabels[bucket]}: `);
    for (const { task } of group) lines.push(renderTaskLine(task, index++, timezone, workerLabel));
  }
  const notices = taskOverflowNotices(tasks.length, longOverdue.length);
  if (notices.length) lines.push('', ...notices);
  return lines.join('\n');
}

function progressLine(entry: GoalContextSnapshot['progress'][number]) {
  const kindTag = entry.kind && entry.kind !== 'update' ? ` [${entry.kind}]` : '';
  const body = entry.content.trim();
  const hasDetails = Boolean(body && body !== entry.summary.trim());
  const hints: string[] = [];
  if (entry.taskId) hints.push(`task=${entry.taskId}`);
  if (entry.evidenceRefs?.length) hints.push(`refs=${entry.evidenceRefs.length}`);
  if (hasDetails) hints.push('details via goals_list_progress');
  const suffix = hints.length ? ` (${hints.join(', ')})` : '';
  return `[${entry.progressId}] ${entry.recordedAt}${kindTag} ${entry.summary}${suffix}`;
}

export function renderGoalContext(
  context: GoalContext,
  options: { now?: number; timezone?: string } = {},
): string {
  const snapshot = goalContextSnapshot(context);
  return [
    [
      `goalId: ${snapshot.goalId}`,
      `Goal revision: ${snapshot.revision}`,
      ...Object.entries(snapshot.definition).map(([key, value]) =>
        definitionLine(key as keyof typeof definitionLabels, value),
      ),
    ].join('\n'),
    ['Rules: ', ...(snapshot.rules.length ? list(snapshot.rules) : ['(none)'])].join('\n'),
    [
      'Acceptance criteria: ',
      ...(snapshot.doneWhen.length ? list(snapshot.doneWhen) : ['(none)']),
    ].join('\n'),
    renderTasks(snapshot.tasks, options.now ?? Date.now(), options.timezone ?? hostTimezone()),
    [
      'Recent progress: ',
      ...(snapshot.progress.length
        ? snapshot.progress.map((entry) => `- ${progressLine(entry)}`)
        : ['(none)']),
    ].join('\n'),
  ].join('\n\n');
}

/** Ordered edits preserve unchanged items, including after insertion, deletion or reordering. */
function listChanges(current: readonly string[], previous: readonly string[]): string[] {
  if (
    current.length === previous.length &&
    current.every((item, index) => item === previous[index])
  )
    return [];
  if (!current.length) return previous.length ? ['Clear'] : [];
  const costs = Array.from(
    { length: previous.length + 1 },
    () => new Uint32Array(current.length + 1),
  );
  for (let i = previous.length; i >= 0; i--)
    for (let j = current.length; j >= 0; j--)
      costs[i]![j] =
        i === previous.length
          ? current.length - j
          : j === current.length
            ? previous.length - i
            : previous[i] === current[j]
              ? costs[i + 1]![j + 1]!
              : 1 + Math.min(costs[i + 1]![j + 1]!, costs[i + 1]![j]!, costs[i]![j + 1]!);
  const changes: string[] = [];
  let i = 0;
  let j = 0;
  while (i < previous.length || j < current.length) {
    if (i < previous.length && j < current.length && previous[i] === current[j]) {
      i++;
      j++;
    } else if (
      i < previous.length &&
      j < current.length &&
      costs[i]![j] === costs[i + 1]![j + 1]! + 1
    ) {
      changes.push(`Replace item ${j + 1}: ${current[j]}`);
      i++;
      j++;
    } else if (i < previous.length && costs[i]![j] === costs[i + 1]![j]! + 1) {
      changes.push(`Remove item ${j + 1}: ${previous[i]}`);
      i++;
    } else {
      changes.push(`Insert item ${j + 1}: ${current[j]}`);
      j++;
    }
  }
  return changes;
}

/** Send only changed fields/items; rolling the recent-progress window is not a deletion. */
export function renderGoalChanges(
  current: GoalContextSnapshot,
  previous: GoalContextSnapshot,
  timezone: string = hostTimezone(),
): string {
  const changes: string[] = [];
  for (const key of Object.keys(definitionLabels) as (keyof typeof definitionLabels)[])
    if (current.definition[key] !== previous.definition[key])
      changes.push(`Set ${definitionLine(key, current.definition[key])}`);
  for (const [key, label] of [
    ['rules', 'Rules'],
    ['doneWhen', 'Acceptance criteria'],
  ] as const) {
    const updates = listChanges(current[key], previous[key]);
    if (updates.length) changes.push(`${label}: \n${updates.join('\n')}`);
  }
  if (changes.length)
    changes.splice(
      0,
      changes.length,
      `Goal definition changed (revision=${previous.revision}→${current.revision}): \n${changes.join('\n\n')}`,
    );
  const priorTasks = new Map(previous.tasks.map((task) => [task.taskId, task]));
  const taskChanges: string[] = [];
  for (const task of current.tasks) {
    const prior = priorTasks.get(task.taskId);
    if (!prior) taskChanges.push(deltaTaskLines(task, 'Added', timezone).join('\n'));
    else {
      const fields: string[] = [];
      if (task.state !== prior.state) fields.push(`State: ${task.state ?? 'open'}`);
      if (JSON.stringify(task.confirmation ?? null) !== JSON.stringify(prior.confirmation ?? null))
        fields.push(`Pending confirmation: ${JSON.stringify(task.confirmation ?? null)}`);
      if (task.title !== prior.title) fields.push(`Title: ${task.title}`);
      if ((task.worker ?? 'agent') !== (prior.worker ?? 'agent'))
        fields.push(`Owner: ${workerLabel(task.worker)}`);
      if (task.description !== prior.description)
        fields.push(`Description: ${task.description || '(none)'}`);
      if ((task.checkAt ?? null) !== (prior.checkAt ?? null))
        fields.push(
          `Check at: ${task.checkAt ? formatTaskTime(task.checkAt, timezone) : '(none)'}`,
        );
      if ((task.dueAt ?? null) !== (prior.dueAt ?? null))
        fields.push(`Due at: ${task.dueAt ? formatTaskTime(task.dueAt, timezone) : '(none)'}`);
      const criteria = listChanges(task.doneWhen, prior.doneWhen);
      if (criteria.length) fields.push(`Acceptance criteria: \n${criteria.join('\n')}`);
      const added = task.blockedBy.filter((id) => !prior.blockedBy.includes(id));
      const removed = prior.blockedBy.filter((id) => !task.blockedBy.includes(id));
      const blockers: string[] = [];
      if (added.length) blockers.push(`Added blockers: ${added.join(', ')}`);
      if (removed.length) blockers.push(`Removed blockers: ${removed.join(', ')}`);
      if (fields.length)
        taskChanges.push(
          `Updated [${task.taskId}] (revision=${prior.revision}→${task.revision}): \n${fields.join('\n')}`,
        );
      if (blockers.length)
        taskChanges.push(
          `Dependencies [${task.taskId}] (compare added and removed IDs independently of the task revision): \n${blockers.join('\n')}`,
        );
    }
  }
  const currentTaskIds = new Set(current.tasks.map((task) => task.taskId));
  for (const task of previous.tasks)
    if (!currentTaskIds.has(task.taskId)) taskChanges.push(`Removed [${task.taskId}]`);
  if (taskChanges.length) changes.push(`Open task changes: \n${taskChanges.join('\n')}`);

  const priorProgress = new Map(previous.progress.map((entry) => [entry.progressId, entry]));
  const progressChanges: string[] = [];
  for (const entry of current.progress) {
    const prior = priorProgress.get(entry.progressId);
    if (!prior) progressChanges.push(`Added ${progressLine(entry)}`);
    else if (
      entry.recordedAt !== prior.recordedAt ||
      entry.summary !== prior.summary ||
      entry.content !== prior.content ||
      (entry.kind ?? 'update') !== (prior.kind ?? 'update') ||
      (entry.taskId ?? undefined) !== (prior.taskId ?? undefined)
    )
      progressChanges.push(`Updated ${progressLine(entry)}`);
  }
  if (progressChanges.length)
    changes.push(`Recent progress changes: \n${progressChanges.join('\n')}`);
  return changes.join('\n\n');
}
