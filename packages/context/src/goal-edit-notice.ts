import type { GoalContextSnapshot, MessageView } from '@hi-harness/contracts';

/** Only compact host-authored values actually rendered in this Goal's current input. */
export function goalEditNotice(
  message: MessageView,
  current: GoalContextSnapshot | undefined,
  previous: GoalContextSnapshot | undefined,
  renderedState: string,
): string {
  if (
    !current ||
    message.origin !== 'platform' ||
    message.sourceRef !== `user-goal-edit:${current.goalId}`
  )
    return message.text;
  const start = message.text.indexOf('\n{');
  const end = message.text.lastIndexOf('\n</system-reminder>');
  if (start < 0 || end < start) return message.text;
  let notice;
  try {
    notice = JSON.parse(message.text.slice(start + 1, end));
  } catch (error) {
    // Existing oversized notifications are split into fragments. Preserve those verbatim.
    if (error instanceof SyntaxError) return message.text;
    throw error;
  }
  if (notice?.goalId !== current.goalId || !Array.isArray(notice.changes)) return message.text;
  const baseline = previous?.goalId === current.goalId ? previous : undefined;
  const equal = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b);
  const changed = (a: unknown, b: unknown) => !baseline || !equal(a, b);
  let compacted = false;
  const changes = notice.changes.map((change: Record<string, unknown>) => {
    if (!change || typeof change !== 'object' || typeof change.field !== 'string') return change;
    let covered = false;
    if (change.object === 'Goal' && change.id === current.goalId) {
      const field = change.field;
      if (field.startsWith('rules') && changed(current.rules, baseline?.rules)) {
        // Clear-all deltas omit the deleted values; retain those values in the notice.
        const value = change.action === '删除' ? change.before : change.after;
        covered =
          typeof value === 'string' &&
          renderedState.includes(value) &&
          (change.action === '删除'
            ? !!baseline?.rules.includes(value) && !current.rules.includes(value)
            : current.rules.includes(value));
      } else if (Object.hasOwn(current.definition, field)) {
        const key = field as keyof typeof current.definition;
        covered =
          equal(change.after, current.definition[key]) &&
          changed(current.definition[key], baseline?.definition[key]);
      } else if (field === 'doneWhen') {
        covered =
          equal(change.after, current.doneWhen) && changed(current.doneWhen, baseline?.doneWhen);
      }
    } else if (change.object === 'Task') {
      const task = current.tasks.find((task) => task.taskId === change.id);
      const prior = baseline?.tasks.find((task) => task.taskId === change.id);
      if (task && change.action !== '删除') {
        if (
          change.field === 'task' &&
          change.action === '新增' &&
          !prior &&
          change.after &&
          typeof change.after === 'object'
        ) {
          const value = change.after as Record<string, unknown>;
          covered =
            !task.checkAt &&
            !task.dueAt &&
            renderedState.includes(task.taskId) &&
            renderedState.includes(task.title) &&
            renderedState.includes(task.description) &&
            ['title', 'description', 'doneWhen', 'blockedBy', 'checkAt', 'dueAt'].every((key) =>
              equal(value[key], task[key as keyof typeof task]),
            );
        } else if (['title', 'description', 'doneWhen', 'blockedBy'].includes(change.field)) {
          // The short task time in the snapshot omits the year and time zone.
          // Keep timestamps intact and retain any text truncated by the task list.
          const key = change.field as 'title' | 'description' | 'doneWhen' | 'blockedBy';
          covered =
            equal(change.after, task[key]) &&
            changed(task[key], prior?.[key]) &&
            (typeof change.after !== 'string' || renderedState.includes(change.after));
        }
      }
    }
    if (!covered) return change;
    compacted = true;
    // Snapshots and field updates show the new value. Keep the prior value
    // so the agent can distinguish a manual change from an initial setting.
    const { after: _after, ...operation } = change;
    return operation;
  });
  if (!compacted) return message.text;
  return `${message.text.slice(0, start)}\nValues already included in this turn's Goal snapshot or delta are omitted here. Sources, operations, field names and other details follow.\n${JSON.stringify({ ...notice, changes }, null, 2)}\n</system-reminder>`;
}
