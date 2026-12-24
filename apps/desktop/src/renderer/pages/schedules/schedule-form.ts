import { resolveTaskTime, type Schedule, type ScheduleRule } from '@hi-harness/contracts';

export type Frequency =
  | 'monthly'
  | 'daily'
  | 'weekdays'
  | 'weekly'
  | 'once'
  | 'interval'
  | 'custom';
const pad = (n: number) => String(n).padStart(2, '0');
const unique = (list: number[]) => [...new Set(list)].sort((a, b) => a - b);
function values(text: string, min: number, max: number) {
  const out = [];
  for (const piece of text.split(',')) {
    if (!/^\d{1,2}(-\d{1,2})?$/.test(piece)) return null;
    const [a = NaN, b = a] = piece.split('-').map(Number);
    if (a < min || b > max || b < a) return null;
    for (let i = a; i <= b; i++) out.push(i);
  }
  return unique(out);
}
function calendarRules(expressions: string[]) {
  const times = [];
  let kind: Frequency | undefined,
    days: number[] = [],
    dates: number[] = [];
  for (const expression of expressions) {
    const fields = expression.trim().split(/\s+/);
    if (fields.length !== 5 || fields[3] !== '*') return null;
    const [m = '', h = '', date = '', , dow = ''] = fields;
    const minutes = values(m, 0, 59),
      hours = values(h, 0, 23);
    if (!minutes || !hours || minutes.length * hours.length > 24) return null;
    const week = dow === '*' ? [] : values(dow, 0, 7),
      month = date === '*' ? [] : values(date, 1, 31);
    if (!week || !month || (week.length && month.length)) return null;
    const next = month.length
      ? 'monthly'
      : week.length
        ? week.join() === '1,2,3,4,5'
          ? 'weekdays'
          : 'weekly'
        : 'daily';
    if (kind && (next !== kind || days.join() !== week.join() || dates.join() !== month.join()))
      return null;
    kind = next;
    days = week;
    dates = month;
    for (const h of hours) for (const m of minutes) times.push(pad(h) + ':' + pad(m));
  }
  return {
    frequency: kind,
    days: unique(days.map((d) => d % 7)).sort((a, b) => (a || 7) - (b || 7)),
    dates,
    times: [...new Set(times)].sort(),
  };
}

type Plan = Pick<Schedule, 'timezone' | 'rule' | 'nextFireAt'>;
export const intervalUnits = [1, 60, 3600, 86400] as const;
export function scheduleForm(schedule: Plan) {
  const { rule, timezone } = schedule;
  const at = rule.kind === 'once' ? new Date(rule.at) : new Date(Date.now() + 86400000);
  const expressions =
    rule.kind === 'cron' ? [rule.expression, ...(rule.additionalExpressions ?? [])] : [];
  const calendar = expressions.length ? calendarRules(expressions) : undefined;
  const unit =
    rule.kind === 'interval'
      ? ([...intervalUnits].reverse().find((n) => rule.seconds % n === 0) ?? 1)
      : 3600;
  const parts = new Intl.DateTimeFormat('en-GB', {
    timeZone: timezone,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    hourCycle: 'h23',
  }).formatToParts(at);
  const part = (name: string) => parts.find((item) => item.type === name)?.value ?? '';

  const frequency: Frequency = calendar?.frequency ?? (rule.kind === 'cron' ? 'custom' : rule.kind);
  return {
    frequency,
    timezone,
    days: calendar?.days.length ? calendar.days : [1],
    dates: calendar?.dates.length ? calendar.dates : [1],
    date: part('year') + '-' + part('month') + '-' + part('day'),
    times: calendar?.times ?? [
      rule.kind === 'once' ? part('hour') + ':' + part('minute') : '09:00',
    ],
    expression: expressions.join('\n'),
    amount: rule.kind === 'interval' ? String(rule.seconds / unit) : '1',
    unit: Number(unit),
  };
}

export type ScheduleForm = ReturnType<typeof scheduleForm>;

function cronRule(expressions: string[]): ScheduleRule | undefined {
  const [expression, ...additionalExpressions] = expressions;
  if (
    !expression ||
    expressions.length > 60 ||
    expressions.some((line) => !line || line.length > 200)
  )
    return;
  return {
    kind: 'cron',
    expression,
    ...(additionalExpressions.length ? { additionalExpressions } : {}),
  };
}

export function scheduleRule(schedule: Plan, form: ScheduleForm): ScheduleRule | undefined {
  const { date, frequency, timezone, days, dates } = form;
  if (frequency === 'custom')
    return cronRule(
      form.expression
        .trim()
        .split('\n')
        .map((s) => s.trim()),
    );
  if (frequency === 'interval') {
    const seconds = Number(form.amount) * form.unit;
    return /^\d+$/.test(form.amount) && seconds > 0 && seconds <= 315360000
      ? { kind: 'interval', seconds }
      : undefined;
  }
  const times = frequency === 'once' ? form.times.slice(0, 1) : form.times;
  if (
    !times.length ||
    times.some((time) => !/^([01]\d|2[0-3]):[0-5]\d$/.test(time)) ||
    new Set(times).size !== times.length
  )
    return;
  const initial = scheduleForm(schedule);
  if (frequency === 'once') {
    if (
      initial.frequency === 'once' &&
      initial.date === date &&
      times[0] === initial.times[0] &&
      timezone === schedule.timezone
    )
      return schedule.rule;
    if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) return;
    const time = times[0]!;
    const at = resolveTaskTime({ date, time, timezone });
    if (!at.startsWith(date + 'T' + time + ':') || Date.parse(at) <= Date.now()) return;
    return { kind: 'once', at };
  }
  if ((frequency === 'weekly' && !days.length) || (frequency === 'monthly' && !dates.length))
    return;
  if (
    frequency === initial.frequency &&
    times.join() === initial.times.join() &&
    (frequency !== 'weekly' || days.join() === initial.days.join()) &&
    (frequency !== 'monthly' || dates.join() === initial.dates.join())
  )
    return schedule.rule;
  const month = frequency === 'monthly' ? dates.join(',') : '*';
  const week = frequency === 'weekly' ? days.join(',') : frequency === 'weekdays' ? '1-5' : '*';
  // Each minute gets its own set of hours so e.g. 11:30 and 18:15 never produce four runs.
  const groups = new Map<number, number[]>();
  for (const time of [...times].sort()) {
    const hour = Number(time.slice(0, 2)),
      minute = Number(time.slice(3));
    groups.set(minute, [...(groups.get(minute) ?? []), hour]);
  }
  return cronRule(
    Array.from(groups, ([minute, hours]) => [minute, hours.join(','), month, '*', week].join(' ')),
  );
}
