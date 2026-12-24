import type { Task, TaskTimeInput } from '@hi-harness/contracts';
import { t } from '../../i18n/locale.js';

/**
 * 任务的相对时间提示。列表里只给「还有多久 / 逾期多久」，精确时刻留给编辑表单。
 */
const hourMs = 3_600_000;
const dayMs = 86_400_000;

function relative(iso: string, now: number, kind: 'deadline' | 'reminder'): string {
  const at = new Date(iso);
  const delta = at.getTime() - now;
  if (delta <= 0) {
    const days = Math.floor(-delta / dayMs);
    return days >= 1
      ? t('desktop.task.overdueDays', { count: days })
      : t('desktop.task.overdueHours', { count: Math.max(1, Math.floor(-delta / hourMs)) });
  }
  const today = new Date(now);
  const clock = `${String(at.getHours()).padStart(2, '0')}:${String(at.getMinutes()).padStart(2, '0')}`;
  if (
    at.getFullYear() === today.getFullYear() &&
    at.getMonth() === today.getMonth() &&
    at.getDate() === today.getDate()
  )
    return t(kind === 'deadline' ? 'desktop.task.dueToday' : 'desktop.task.reminderToday', {
      time: clock,
    });
  if (delta < dayMs)
    return t(kind === 'deadline' ? 'desktop.task.dueHours' : 'desktop.task.reminderHours', {
      count: Math.floor(delta / hourMs),
    });
  return t(kind === 'deadline' ? 'desktop.task.dueDays' : 'desktop.task.reminderDays', {
    count: Math.floor(delta / dayMs),
  });
}

/** 死线优先；没有死线时只提示警戒线，两者都没有返回 null。 */
export function taskDueLabel(
  task: { checkAt: string | null; dueAt: string | null },
  now = Date.now(),
): string | null {
  if (task.dueAt) return relative(task.dueAt, now, 'deadline');
  if (!task.checkAt) return null;
  if (Date.parse(task.checkAt) <= now) return t('desktop.task.reminderReached');
  return relative(task.checkAt, now, 'reminder');
}

export type TaskUrgencyTone = 'muted' | 'blue' | 'orange' | 'red';

/** An empty label hides the time cue in both task lists and the detail panel. */
export function taskUrgency(
  task: Pick<Task, 'state' | 'checkAt' | 'dueAt'>,
  now = Date.now(),
): { tone: TaskUrgencyTone; label: string } {
  if (task.state === 'done' || task.state === 'closed') return { tone: 'muted', label: '' };
  const label = taskDueLabel(task, now) ?? '';
  const due = task.dueAt === null ? null : Date.parse(task.dueAt);
  const check = task.checkAt === null ? null : Date.parse(task.checkAt);
  if (due !== null && due <= now) return { tone: 'red', label };
  const today = new Date(now);
  const isToday = [due, check].some((at) => {
    if (at === null) return false;
    const date = new Date(at);
    return (
      date.getFullYear() === today.getFullYear() &&
      date.getMonth() === today.getMonth() &&
      date.getDate() === today.getDate()
    );
  });
  if (isToday || (check !== null && check <= now)) return { tone: 'orange', label };
  const next = Math.min(due ?? Infinity, check ?? Infinity);
  return { tone: next - now <= 3 * dayMs ? 'blue' : 'muted', label };
}

export function taskTimeParts(iso: string | null): { date: string; time: string } {
  if (!iso) return { date: '', time: '' };
  const value = new Date(iso);
  const pad = (part: number) => String(part).padStart(2, '0');
  return {
    date: `${value.getFullYear()}-${pad(value.getMonth() + 1)}-${pad(value.getDate())}`,
    time: `${pad(value.getHours())}:${pad(value.getMinutes())}`,
  };
}

export function taskTimeChanges(
  original: Pick<Task, 'checkAt' | 'dueAt'> | undefined,
  fields: Record<'checkAt' | 'dueAt', ReturnType<typeof taskTimeParts>>,
) {
  const patch: Partial<Record<'checkAt' | 'dueAt', TaskTimeInput | null>> = {};
  for (const key of ['dueAt', 'checkAt'] as const) {
    const { date, time } = fields[key];
    const previous = taskTimeParts(original?.[key] ?? null);
    // Unchanged instants can have seconds or an offset that the minute picker cannot represent.
    if (date === previous.date && (!date || time === previous.time)) continue;
    patch[key] = date
      ? {
          date,
          timezone: Intl.DateTimeFormat().resolvedOptions().timeZone,
          ...(time ? { time } : {}),
        }
      : null;
  }
  return patch;
}
