import { CronExpressionParser } from 'cron-parser';
import { ApplicationError, type ScheduleFields } from '@hi-harness/contracts';

/** Calculate strictly after the cursor. Interval cursors preserve their original phase. */
export function nextFire(
  fields: ScheduleFields,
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
    return CronExpressionParser.parse(rule.expression, {
      currentDate: new Date(after),
      tz: timezone,
      hashSeed: seed,
    })
      .next()
      .toISOString();
  } catch {
    throw new ApplicationError('invalid_request', 'Invalid schedule rule or timezone');
  }
}

/** Coalesce unclaimed periods to the latest due occurrence without replaying the backlog. */
export function latestFire(
  fields: ScheduleFields,
  through: number,
  seed: string,
  anchor: number,
): string {
  const { rule, timezone } = fields;
  if (rule.kind === 'once') return new Date(anchor).toISOString();
  if (rule.kind === 'interval') {
    const period = rule.seconds * 1000;
    return new Date(anchor + Math.floor((through - anchor) / period) * period).toISOString();
  }
  return CronExpressionParser.parse(rule.expression, {
    currentDate: new Date(through + 1),
    tz: timezone,
    hashSeed: seed,
  })
    .prev()
    .toISOString()!;
}
