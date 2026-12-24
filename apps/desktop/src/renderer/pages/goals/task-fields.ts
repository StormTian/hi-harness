import type { Task } from '@hi-harness/contracts';
import { t } from '../../i18n/locale.js';
import { taskTimeChanges, taskTimeParts } from './task-time.js';

export function taskEditFailure(error: unknown) {
  const code = error instanceof Error ? error.message : '';
  if (code === 'conflict') return t('desktop.task.changed');
  if (code === 'invalid_dependency') return t('desktop.task.dependencyCycle');
  return t('desktop.task.updateUnconfirmed');
}
export function taskFields(task?: Task) {
  return {
    title: task?.title ?? '',
    description: task?.description ?? '',
    state: task?.state ?? 'open',
    worker: task?.worker ?? ('' as const),
    dependsOn: task?.dependsOn ?? [],
    checkAt: taskTimeParts(task?.checkAt ?? null),
    dueAt: taskTimeParts(task?.dueAt ?? null),
  };
}
export type TaskFields = ReturnType<typeof taskFields>;
export function taskInput(task: Task | undefined, fields: TaskFields) {
  if (!fields.worker) throw new Error('missing_assignee');
  return {
    worker: fields.worker,
    title: fields.title.trim(),
    description: fields.description.trim(),
    dependsOn: fields.dependsOn,
    ...taskTimeChanges(task, fields),
  };
}
