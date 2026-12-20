import { z } from 'zod';

const cycleState = z.object({
  tortoise: z.string(),
  power: z.number().int().positive(),
  lam: z.number().int().nonnegative(),
});

const threadTask = z.object({
  thread: z.string().min(1),
  token: z.string().optional(),
  cycle: cycleState.optional(),
  rejected: z.literal(true).optional(),
  refs: z.record(z.string(), z.string()).default({}),
  seen: z.record(z.string(), z.number().finite()).default({}),
});
export type ThreadTask = z.infer<typeof threadTask>;

const windowBounds = { since: z.number().finite(), until: z.number().finite() };
export const threadRetry = threadTask.extend(windowBounds);
export const rootScan = z.object({
  ...windowBounds,
  rootToken: z.string().optional(),
  rootCycle: cycleState.optional(),
  rejected: z.literal(true).optional(),
  refs: z.record(z.string(), z.string()).default({}),
  rootDone: z.boolean().default(false),
  threads: z.array(threadTask).default([]),
});
export type RootScan = z.infer<typeof rootScan>;

export function startCycle(token?: string) {
  return { tortoise: token ?? '\u0000', power: 1, lam: 0 };
}

// Brent's cycle detector retains constant space across polls, even for long loops.
export function nextPage(
  data: { has_more: boolean; page_token?: string | undefined },
  current: string | undefined,
  cycle: z.infer<typeof cycleState>,
): { token?: string; reset?: boolean } {
  if (!data.has_more) return {};
  const token = data.page_token;
  if (!token || token === current || token === cycle.tortoise) return { reset: true };
  if (++cycle.lam === cycle.power) {
    cycle.tortoise = token;
    cycle.power *= 2;
    cycle.lam = 0;
  }
  return { token };
}

// The CLI reports expired tokens and temporary outages alike. Preserve one
// retry, then rewind only this container within the same window.
export function rejectPage(state: RootScan | ThreadTask) {
  const token = 'thread' in state ? state.token : state.rootToken;
  if (!token) return;
  if (!state.rejected) {
    state.rejected = true;
    return;
  }
  delete state.rejected;
  state.refs = {};
  if ('thread' in state) {
    delete state.token;
    delete state.cycle;
  } else {
    delete state.rootToken;
    delete state.rootCycle;
  }
}
