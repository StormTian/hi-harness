import { dataScopeKey, type RequestContext } from '@hi-harness/contracts';
import type { SchedulerClock } from './api.js';

export const clockScope = (context: RequestContext) =>
  JSON.stringify([dataScopeKey(context.scope), context.principalId]);

type Entry = { key: string; at: number; run: () => Promise<void> };

/** Indexed heap: replacing/cancelling a key never leaves stale timer entries behind. */
export function createClock(now: () => number) {
  const heap: Entry[] = [];
  let timer: NodeJS.Timeout | undefined;
  let armedAt: number | undefined;
  const positions = new Map<string, number>();
  const queued = new Map<string, Entry>();
  const inFlight = new Map<string, Promise<void>>();
  const blocked = new Map<string, Entry>();
  let enabled = false;
  let closed = false;
  let draining: Promise<void> | undefined;
  let settleDrain: (() => void) | undefined;
  let drainFailure: unknown;
  let drainFailed = false;
  const keyFor = (context: RequestContext, key: string) =>
    JSON.stringify([clockScope(context), key]);
  function swap(a: number, b: number) {
    [heap[a], heap[b]] = [heap[b]!, heap[a]!];
    positions.set(heap[a]!.key, a);
    positions.set(heap[b]!.key, b);
  }
  function up(index: number) {
    while (index > 0) {
      const parent = (index - 1) >> 1;
      if (heap[parent]!.at <= heap[index]!.at) break;
      swap(parent, index);
      index = parent;
    }
    return index;
  }
  function down(index: number) {
    for (;;) {
      const left = index * 2 + 1;
      if (left >= heap.length) return;
      const right = left + 1;
      const child = right < heap.length && heap[right]!.at < heap[left]!.at ? right : left;
      if (heap[index]!.at <= heap[child]!.at) return;
      swap(index, child);
      index = child;
    }
  }
  function remove(key: string) {
    const index = positions.get(key);
    if (index === undefined) return;
    const last = heap.pop()!;
    positions.delete(key);
    if (index < heap.length) {
      heap[index] = last;
      positions.set(last.key, index);
      down(up(index));
    }
  }
  function arm() {
    const nextAt = enabled && !closed && inFlight.size < 8 ? heap[0]?.at : undefined;
    if (nextAt === armedAt) return;
    clearTimeout(timer);
    timer = undefined;
    armedAt = nextAt;
    if (nextAt === undefined) return;
    timer = setTimeout(
      () => {
        timer = undefined;
        armedAt = undefined;
        pump();
      },
      Math.min(60_000, Math.max(0, nextAt - now())),
    );
    timer.unref();
  }
  const clock: SchedulerClock = {
    schedule(context, key, at, run) {
      if (closed) return;
      if (!Number.isFinite(at)) throw new Error('Invalid clock timestamp');
      const scoped = keyFor(context, key);
      queued.delete(scoped);
      remove(scoped);
      const entry = { key: scoped, at, run };
      if (inFlight.has(scoped)) blocked.set(scoped, entry);
      else {
        positions.set(scoped, heap.length);
        heap.push(entry);
        up(heap.length - 1);
      }
      if (draining) pump();
      else arm();
    },
    cancel(context, key) {
      blocked.delete(keyFor(context, key));
      queued.delete(keyFor(context, key));
      remove(keyFor(context, key));
      arm();
    },
  };
  function pump() {
    while (!closed && inFlight.size < 8 && heap[0] && heap[0].at <= now()) {
      const entry = heap[0];
      remove(entry.key);
      queued.set(entry.key, entry);
      const work = Promise.resolve()
        .then(() => {
          if (queued.get(entry.key) !== entry) return;
          queued.delete(entry.key);
          return entry.run();
        })
        .catch((error: unknown) => {
          // Native dispatch isolates errors; explicit processDue reports the first failure.
          if (draining && !drainFailed) {
            drainFailed = true;
            drainFailure = error;
          } else if (!draining) {
            console.error('Scheduler callback failed', error);
          }
        })
        .finally(() => {
          inFlight.delete(entry.key);
          const replacement = blocked.get(entry.key);
          blocked.delete(entry.key);
          if (!closed && replacement) {
            positions.set(replacement.key, heap.length);
            heap.push(replacement);
            up(heap.length - 1);
          }
          // Each free slot admits unrelated due work without waiting for slower callbacks.
          if (enabled || draining) pump();
        });
      inFlight.set(entry.key, work);
    }
    if (draining && inFlight.size === 0 && (closed || !heap[0] || heap[0].at > now()))
      settleDrain?.();
    arm();
  }
  function drain(): Promise<void> {
    if (draining) {
      const work = draining;
      pump();
      return work;
    }
    if (closed) return Promise.resolve();
    drainFailed = false;
    drainFailure = undefined;
    const work = new Promise<void>((resolve, reject) => {
      settleDrain = () => {
        settleDrain = undefined;
        draining = undefined;
        if (drainFailed) reject(drainFailure);
        else resolve();
      };
    });
    draining = work;
    pump();
    return work;
  }
  return {
    clock,
    drain,
    start() {
      enabled = true;
      arm();
    },
    async close() {
      closed = true;
      arm();
      heap.length = 0;
      positions.clear();
      queued.clear();
      blocked.clear();
      await Promise.all(inFlight.values());
      settleDrain?.();
    },
  };
}
