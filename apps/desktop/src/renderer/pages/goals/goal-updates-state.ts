import type { GoalUpdateV2FeedItem } from '@hi-harness/contracts';

const dayFormatterCache = new Map<string, Intl.DateTimeFormat>();

function dayKeyInTimezone(iso: string, timezone: string): string {
  const date = new Date(iso);
  if (!Number.isFinite(date.getTime())) return iso.slice(0, 10);
  const tz = timezone.trim() || 'UTC';
  let formatter = dayFormatterCache.get(tz);
  if (!formatter) {
    try {
      formatter = new Intl.DateTimeFormat('en-CA', {
        timeZone: tz,
        year: 'numeric',
        month: '2-digit',
        day: '2-digit',
      });
      if (dayFormatterCache.size >= 16) {
        const oldest = dayFormatterCache.keys().next().value;
        if (oldest) dayFormatterCache.delete(oldest);
      }
      dayFormatterCache.set(tz, formatter);
    } catch {
      return `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, '0')}-${String(date.getDate()).padStart(2, '0')}`;
    }
  }
  return formatter.format(date);
}

/**
 * Matches SQLite `ORDER BY recorded_at DESC, seq DESC` using deterministic binary string order
 * (never locale-dependent `localeCompare`).
 */
export function compareFeedItems(
  a: Pick<GoalUpdateV2FeedItem, 'publishedAt' | 'seq' | 'updateId'>,
  b: Pick<GoalUpdateV2FeedItem, 'publishedAt' | 'seq' | 'updateId'>,
): number {
  if (a.publishedAt !== b.publishedAt) {
    return b.publishedAt < a.publishedAt ? -1 : 1;
  }
  if (a.seq !== b.seq) return b.seq - a.seq;
  if (a.updateId === b.updateId) return 0;
  return b.updateId < a.updateId ? -1 : 1;
}

/** Deduplicates by updateId and sorts strictly by `publishedAt DESC, seq DESC`. */
export function mergeUpdates(
  old: readonly GoalUpdateV2FeedItem[],
  next: readonly GoalUpdateV2FeedItem[],
): GoalUpdateV2FeedItem[] {
  return [...new Map([...old, ...next].map((item) => [item.updateId, item])).values()].sort(
    compareFeedItems,
  );
}

export interface MergeIncrementalOptions {
  currentCursor?: string;
  hasLoadedOlder: boolean;
  timezone: string;
  initialDays?: number;
}

/**
 * Merges `afterSeq` incremental items without letting late-recorded older days pollute the initial
 * 2-day window or diverge from a fresh reload, while merging late items inside already-loaded
 * history and asking for a server-issued cursor when older days are deferred.
 */
export function mergeIncrementalUpdates(
  current: readonly GoalUpdateV2FeedItem[],
  delta: readonly GoalUpdateV2FeedItem[],
  options: MergeIncrementalOptions,
): { items: GoalUpdateV2FeedItem[]; nextCursor?: string; needsCursor?: boolean } {
  const initialDays = options.initialDays ?? 2;
  if (delta.length === 0) {
    return {
      items: [...current],
      ...(options.currentCursor ? { nextCursor: options.currentCursor } : {}),
    };
  }

  if (current.length === 0) {
    const sorted = mergeUpdates([], delta);
    if (options.hasLoadedOlder || options.currentCursor) {
      return {
        items: sorted,
        ...(options.currentCursor ? { nextCursor: options.currentCursor } : {}),
      };
    }
    const kept: GoalUpdateV2FeedItem[] = [];
    const seenDays = new Set<string>();
    let deferredOlder = false;
    for (const item of sorted) {
      const dayKey = dayKeyInTimezone(item.publishedAt, options.timezone);
      if (!seenDays.has(dayKey) && seenDays.size >= initialDays) {
        deferredOlder = true;
        break;
      }
      seenDays.add(dayKey);
      kept.push(item);
    }
    return { items: kept, needsCursor: deferredOlder };
  }

  const existingById = new Map(current.map((item) => [item.updateId, item]));
  const floor = current[current.length - 1]!;
  const loadedDays = new Set(
    current.map((item) => dayKeyInTimezone(item.publishedAt, options.timezone)),
  );
  const accepted: GoalUpdateV2FeedItem[] = [];
  const olderThanFloor: GoalUpdateV2FeedItem[] = [];

  for (const item of delta) {
    if (existingById.has(item.updateId) || compareFeedItems(item, floor) <= 0) {
      accepted.push(item);
    } else {
      olderThanFloor.push(item);
    }
  }

  const nextCursor = options.currentCursor;
  if (olderThanFloor.length > 0) {
    if (options.currentCursor) {
      // Unloaded history already sits below `floor`; keep strictly older late records behind cursor.
    } else if (options.hasLoadedOlder) {
      // User already expanded all history to the end: include in chronological order.
      accepted.push(...olderThanFloor);
    } else {
      olderThanFloor.sort(compareFeedItems);
      let deferredOlder = false;
      for (const item of olderThanFloor) {
        const dayKey = dayKeyInTimezone(item.publishedAt, options.timezone);
        if (loadedDays.has(dayKey)) {
          accepted.push(item);
        } else if (loadedDays.size < initialDays) {
          loadedDays.add(dayKey);
          accepted.push(item);
        } else {
          deferredOlder = true;
        }
      }
      if (deferredOlder) {
        return { items: mergeUpdates(current, accepted), needsCursor: true };
      }
    }
  }

  return {
    items: mergeUpdates(current, accepted),
    ...(nextCursor ? { nextCursor } : {}),
  };
}
