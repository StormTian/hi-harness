import { resolveTaskTime } from '@hi-harness/contracts';

const dayMs = 86_400_000;
const formatters = new Map<string, Intl.DateTimeFormat>();
function dayAt(now: number, timezone: string): number {
  let formatter = formatters.get(timezone);
  if (!formatter) {
    formatter = new Intl.DateTimeFormat('en-CA', {
      timeZone: timezone,
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
    });
    formatters.set(timezone, formatter);
  }
  const parts = formatter.formatToParts(now);
  const get = (kind: string) => Number(parts.find((p) => p.type === kind)!.value);
  return Date.UTC(get('year'), get('month') - 1, get('day'));
}
function clockOn(day: number, time: string, timezone: string): number {
  return Date.parse(
    resolveTaskTime({ date: new Date(day).toISOString().slice(0, 10), time, timezone }),
  );
}

/** Local calendar boundaries, including 23/25-hour DST days. */
export function budgetCycleAt(
  now: number,
  timezone: string,
  resetTime = '08:00',
): { start: number; end: number } {
  const day = dayAt(now, timezone);
  const boundary = clockOn(day, resetTime, timezone);
  return now < boundary
    ? { start: clockOn(day - dayMs, resetTime, timezone), end: boundary }
    : { start: boundary, end: clockOn(day + dayMs, resetTime, timezone) };
}

/** Work hours carry weight 1; night hours carry weight 0.25, integrated in elapsed time. */
export function budgetTimeProgress(
  start: number,
  end: number,
  now: number,
  timezone: string,
): number {
  if (now <= start) return 0;
  if (now >= end) return 1;

  let elapsedWeight = (now - start) * 0.25;
  let cycleWeight = (end - start) * 0.25;
  const endDay = dayAt(end, timezone);
  for (let day = dayAt(start, timezone); day <= endDay; day += dayMs) {
    const workStart = Math.max(start, clockOn(day, '08:00', timezone));
    const workEnd = Math.min(end, clockOn(day, '20:00', timezone));
    elapsedWeight += Math.max(0, Math.min(now, workEnd) - workStart) * 0.75;
    cycleWeight += Math.max(0, workEnd - workStart) * 0.75;
  }
  return elapsedWeight / cycleWeight;
}
