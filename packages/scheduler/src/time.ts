import { CronExpressionParser } from 'cron-parser';
import { ApplicationError, type Schedule } from '@hi-harness/contracts';

type Timing = Pick<Schedule, 'rule' | 'timezone'>;

function cronFire(
  rule: Extract<Schedule['rule'], { kind: 'cron' }>,
  timezone: string,
  cursor: number,
  seed: string,
  direction: 'next' | 'prev',
) {
  const occurrences = [rule.expression, ...(rule.additionalExpressions ?? [])].map((expression) =>
    CronExpressionParser.parse(expression, {
      currentDate: new Date(cursor),
      tz: timezone,
      hashSeed: seed,
    })
      [direction]()
      .getTime(),
  );
  return new Date(
    direction === 'next' ? Math.min(...occurrences) : Math.max(...occurrences),
  ).toISOString();
}

/** Calculate strictly after the cursor. Interval cursors preserve their original phase. */
export function nextFire(
  fields: Timing,
  after: number,
  seed: string,
  anchor = after,
): string | null {
  const { rule, timezone } = fields;
  try {
    new Intl.DateTimeFormat('en', { timeZone: timezone });
    if (rule.kind === 'once') {
      const at = Date.parse(rule.at);
      return at > after ? new Date(at).toISOString() : null;
    }
    if (rule.kind === 'interval') {
      const period = rule.seconds * 1000;
      return new Date(anchor + (Math.floor((after - anchor) / period) + 1) * period).toISOString();
    }
    return cronFire(rule, timezone, after, seed, 'next');
  } catch {
    throw new ApplicationError('invalid_request', 'Invalid schedule rule or timezone');
  }
}

/** Coalesce unclaimed periods to the latest due occurrence without replaying the backlog. */
export function latestFire(fields: Timing, through: number, seed: string, anchor: number): string {
  const { rule, timezone } = fields;
  if (rule.kind === 'once') return new Date(anchor).toISOString();
  if (rule.kind === 'interval') {
    const period = rule.seconds * 1000;
    return new Date(anchor + Math.floor((through - anchor) / period) * period).toISOString();
  }
  return cronFire(rule, timezone, through + 1, seed, 'prev');
}

/** Read-only projection. Editing the text of an active interval preserves its phase. */
export function previewSchedule(current: Schedule, draft: Timing, now = Date.now()) {
  const { rule, timezone } = draft;
  const anchor =
    rule.kind === 'interval' &&
    current.rule.kind === 'interval' &&
    rule.seconds === current.rule.seconds &&
    timezone === current.timezone &&
    current.state === 'active' &&
    current.nextFireAt
      ? Date.parse(current.nextFireAt)
      : now;
  const upcoming: string[] = [];
  let cursor = now;
  while (upcoming.length < 3) {
    const next = nextFire(draft, cursor, current.scheduleId, anchor);
    if (!next) break;
    upcoming.push(next);
    cursor = Date.parse(next);
  }
  return { upcoming };
}
