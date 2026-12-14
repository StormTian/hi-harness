import { z } from 'zod';
import {
  ApplicationError,
  assertDataScope,
  backgroundBudgetLimits,
  hostTimezone,
  type BackgroundAdmission,
  type BackgroundBudgetMergeLevel,
  type BackgroundBudgetService,
  type BackgroundBudgetSnapshot,
  type RequestContext,
} from '@hi-harness/contracts';
import type { StorageService } from '@hi-harness/storage';
import type { ModelUsageStore } from './api.js';
import { budgetCycleAt, budgetTimeProgress } from './budget-time.js';

const timezone = z
  .string()
  .min(1)
  .max(100)
  .regex(/^[A-Za-z][A-Za-z0-9_+/-]*$/)
  .refine((value) => {
    try {
      new Intl.DateTimeFormat('en', { timeZone: value });
      return true;
    } catch {
      return false;
    }
  });
const limit = z.union([
  z.literal(backgroundBudgetLimits[0]),
  z.literal(backgroundBudgetLimits[1]),
  z.literal(backgroundBudgetLimits[2]),
  z.literal(backgroundBudgetLimits[3]),
  z.literal(backgroundBudgetLimits[4]),
  z.literal(backgroundBudgetLimits[5]),
  z.literal(backgroundBudgetLimits[6]),
  z.null(),
]);
const resetTime = z.string().regex(/^(?:[01]\d|2[0-3]):[0-5]\d$/);
const updateSchema = z
  .strictObject({
    limit: limit.optional(),
    timezone: timezone.optional(),
    remindersEnabled: z.boolean().optional(),
    resetTime: resetTime.optional(),
    paused: z.boolean().optional(),
  })
  .refine((value) => Object.values(value).some((entry) => entry !== undefined));
const level = z.enum(['normal', 'restrained', 'conservative']);
const stateSchema = z
  .strictObject({
    limit,
    timezone,
    pendingTimezone: timezone.nullable(),
    remindersEnabled: z.boolean().default(true),
    resetTime: resetTime.default('08:00'),
    start: z.number().finite(),
    end: z.number().finite(),
    mergeLevel: level,
    paused: z.boolean().optional(),
    pausedByUser: z.boolean().optional(),
    notificationClaimed: z.boolean().optional(),
    recovery: z.strictObject({ target: level, since: z.number().finite() }).nullable(),
  })
  .refine((value) => value.end > value.start);
type State = z.infer<typeof stateSchema>;
type UnlimitedBudgetPolicy = Pick<
  BackgroundBudgetSnapshot,
  'remindersEnabled' | 'mergeWindowMs' | 'cycleEnd' | 'timezone'
> & {
  allowed: true;
  limit: null;
  reminderStage: 'abundant';
  remainingTokens: null;
  usedRatio: null;
};
const collection = 'background-budget';
const id = 'account';
const windows: Record<BackgroundBudgetMergeLevel, number> = {
  normal: 60_000,
  restrained: 120_000,
  conservative: 600_000,
};

function initial(now: number, zone: string): State {
  return {
    limit: 100_000_000,
    timezone: zone,
    pendingTimezone: null,
    remindersEnabled: true,
    resetTime: '08:00',
    ...budgetCycleAt(now, zone),
    mergeLevel: 'normal',
    recovery: null,
  };
}
function advance(state: State, now: number): State {
  if (now < state.end) return state;
  const zone = state.pendingTimezone ?? state.timezone;
  const current = budgetCycleAt(now, zone, state.resetTime);
  // A timezone transition begins at the old boundary; never recount an overlapping interval.
  return {
    ...state,
    paused: false,
    notificationClaimed: false,
    timezone: zone,
    pendingTimezone: null,
    start: Math.max(state.end, current.start),
    end: current.end,
    mergeLevel: 'normal',
    recovery: null,
  };
}
// Keep exact 10/25/5pp thresholds stable across binary floating-point subtraction.
// 1e-9pp is finer than one token at the largest supported tier or one millisecond of a cycle.
function aheadPoints(ratio: number, progress: number): number {
  return Math.round((ratio - progress) * 100 * 1e9) / 1e9;
}
function policy(state: State, used: number, progress: number, now: number): State {
  if (state.limit === null || used / state.limit <= 0.5)
    return { ...state, mergeLevel: 'normal', recovery: null };
  const ahead = aheadPoints(used / state.limit, progress);
  if (ahead >= 25) return { ...state, mergeLevel: 'conservative', recovery: null };
  if (state.mergeLevel === 'normal' && ahead >= 10)
    return { ...state, mergeLevel: 'restrained', recovery: null };
  const target: BackgroundBudgetMergeLevel | null =
    state.mergeLevel !== 'normal' && ahead < 5 ? 'normal' : null;
  if (!target) return { ...state, recovery: null };
  const recovery = state.recovery?.target === target ? state.recovery : { target, since: now };
  return now - recovery.since >= 600_000
    ? { ...state, mergeLevel: target, recovery: null }
    : { ...state, recovery };
}

/** Soft-budget observations only. Callers choose admission; running work is never interrupted here. */
export function createBackgroundBudgetService(options: {
  storage: Pick<StorageService, 'accountTransaction'>;
  usage: Pick<ModelUsageStore, 'accountTotals'>;
  now?: () => number;
  defaultTimezone?: string;
}): BackgroundBudgetService & {
  checkAdmission(context: RequestContext): Promise<BackgroundAdmission>;
  executionPolicy(
    context: RequestContext,
  ): Promise<BackgroundBudgetSnapshot | UnlimitedBudgetPolicy>;
} {
  const now = options.now ?? Date.now;
  const defaultTimezone = timezone.parse(options.defaultTimezone ?? hostTimezone());

  async function read(context: RequestContext, at: number, update?: z.infer<typeof updateSchema>) {
    return options.storage.accountTransaction(context, async (tx) => {
      const row = await tx.get<State>(collection, id);
      let value = row ? advance(stateSchema.parse(row.value), at) : initial(at, defaultTimezone);
      if (update)
        value = {
          ...value,
          ...(update.limit !== undefined ? { limit: update.limit } : {}),
          ...(update.timezone !== undefined
            ? {
                pendingTimezone: update.timezone === value.timezone ? null : update.timezone,
              }
            : {}),
        };
      if (update) {
        value = {
          ...value,
          ...(update.remindersEnabled !== undefined
            ? { remindersEnabled: update.remindersEnabled }
            : {}),
          ...(update.resetTime !== undefined ? { resetTime: update.resetTime } : {}),
          ...(update.paused !== undefined ? { pausedByUser: update.paused } : {}),
        };
        // Rescheduling never clears spend or changes the notification cycle identity.
        if (update.resetTime !== undefined && update.resetTime !== row?.value.resetTime)
          value.end = budgetCycleAt(at, value.timezone, value.resetTime).end;
      }
      return row && JSON.stringify(row.value) === JSON.stringify(value)
        ? row
        : tx.put(collection, { id, expectedRevision: row?.revision ?? null, value });
    });
  }
  async function observe(
    context: RequestContext,
    includeUnlimitedUsage: true,
  ): Promise<BackgroundBudgetSnapshot>;
  async function observe(
    context: RequestContext,
    includeUnlimitedUsage: false,
  ): Promise<BackgroundBudgetSnapshot | UnlimitedBudgetPolicy>;
  async function observe(
    context: RequestContext,
    includeUnlimitedUsage: boolean,
  ): Promise<BackgroundBudgetSnapshot | UnlimitedBudgetPolicy> {
    assertDataScope(context.scope);
    // Optimistic read: usage SQL never runs inside Storage's transaction queue. A concurrent
    // config/cycle edit retries the scalar read; no stale response can undo newer configuration.
    for (;;) {
      const at = now();
      const row = await read(context, at);
      if (!includeUnlimitedUsage && row.value.limit === null) {
        return {
          allowed: true,
          limit: null,
          reminderStage: 'abundant',
          remainingTokens: null,
          usedRatio: null,
          remindersEnabled: row.value.remindersEnabled,
          mergeWindowMs: windows.normal,
          cycleEnd: new Date(row.value.end).toISOString(),
          timezone: row.value.timezone,
        } satisfies UnlimitedBudgetPolicy;
      }
      const usage = await options.usage.accountTotals(
        context,
        new Date(row.value.start).toISOString(),
        new Date(row.value.end).toISOString(),
      );
      const result = await options.storage.accountTransaction(context, async (tx) => {
        const latest = await tx.get<State>(collection, id);
        if (latest?.revision !== row.revision || now() >= row.value.end) return null;
        const progress = budgetTimeProgress(row.value.start, row.value.end, at, row.value.timezone);
        const value = policy(row.value, usage.background.totalTokens ?? 0, progress, at);
        if (JSON.stringify(value) !== JSON.stringify(row.value))
          await tx.put(collection, { id, expectedRevision: row.revision, value });
        const usedTokens = usage.background.calls === 0 ? 0 : usage.background.totalTokens;
        const ratio = value.limit === null || usedTokens === null ? null : usedTokens / value.limit;
        const exhausted = ratio !== null && ratio >= 1;
        return {
          limit: value.limit,
          timezone: value.timezone,
          pendingTimezone: value.pendingTimezone,
          cycleStart: new Date(value.start).toISOString(),
          cycleEnd: new Date(value.end).toISOString(),
          remindersEnabled: value.remindersEnabled,
          resetTime: value.resetTime,
          observedAt: new Date(at).toISOString(),
          usage,
          usedTokens,
          remainingTokens:
            value.limit === null || usedTokens === null
              ? null
              : Math.max(0, value.limit - usedTokens),
          usedRatio: ratio,
          timeProgress: progress,
          aheadPercentagePoints: ratio === null ? null : aheadPoints(ratio, progress),
          allowed: !exhausted,
          pausedThisCycle: value.paused === true,
          pausedByUser: value.pausedByUser === true,
          mergeLevel: value.mergeLevel,
          mergeWindowMs: windows[value.mergeLevel],
          reminderStage: exhausted
            ? 'exhausted'
            : value.mergeLevel === 'conservative'
              ? 'near_limit'
              : value.mergeLevel === 'restrained'
                ? 'restrained'
                : 'abundant',
          reason:
            value.limit === null
              ? 'unlimited'
              : exhausted
                ? 'exhausted'
                : value.mergeLevel === 'normal'
                  ? 'within_budget'
                  : value.recovery ||
                      (ratio !== null &&
                        aheadPoints(ratio, progress) <
                          (value.mergeLevel === 'conservative' ? 25 : 10))
                    ? 'recovery_hold'
                    : 'ahead_of_time',
        } satisfies BackgroundBudgetSnapshot;
      });
      if (result) return result;
    }
  }
  const snapshot = (context: RequestContext) => observe(context, true);
  const executionPolicy = (context: RequestContext) => observe(context, false);
  async function checkAdmission(context: RequestContext): Promise<BackgroundAdmission> {
    assertDataScope(context.scope);
    // A user pause needs no usage query, so it holds even when usage cannot be read.
    if ((await read(context, now())).value.pausedByUser)
      return { allowed: false, reason: 'background_paused_by_user' };
    for (;;) {
      const observed = await executionPolicy(context);
      if (observed.limit === null || observed.allowed || observed.usedTokens === null)
        return { allowed: true };
      const { cycleStart, cycleEnd, limit, usedTokens, timezone, observedAt } = observed;
      const recorded = await options.storage.accountTransaction(context, async (tx) => {
        const row = await tx.get<State>(collection, id);
        if (
          !row ||
          row.value.start !== Date.parse(cycleStart) ||
          row.value.end !== Date.parse(cycleEnd) ||
          row.value.limit !== limit ||
          now() >= row.value.end
        )
          return false;
        if (!row.value.paused)
          await tx.put(collection, {
            id,
            expectedRevision: row.revision,
            value: { ...row.value, paused: true },
          });
        return true;
      });
      if (recorded)
        return {
          allowed: false,
          reason: 'background_budget_exhausted',
          budget: { cycleStart, cycleEnd, limit, usedTokens, timezone, observedAt },
        };
    }
  }
  return {
    snapshot,
    executionPolicy,
    checkAdmission,
    async canStart(context) {
      return (await checkAdmission(context)).allowed;
    },
    async claimPauseNotification(context, cycleStart) {
      const observed = await executionPolicy(context);
      if (observed.allowed || !observed.pausedThisCycle || observed.cycleStart !== cycleStart)
        return false;
      return options.storage.accountTransaction(context, async (tx) => {
        const row = await tx.get<State>(collection, id);
        if (
          !row ||
          row.value.start !== Date.parse(cycleStart) ||
          now() >= row.value.end ||
          row.value.limit !== observed.limit ||
          !row.value.paused ||
          row.value.notificationClaimed
        )
          return false;
        await tx.put(collection, {
          id,
          expectedRevision: row.revision,
          value: { ...row.value, notificationClaimed: true },
        });
        return true;
      });
    },
    async update(context, input) {
      assertDataScope(context.scope);
      const parsed = updateSchema.safeParse(input);
      if (!parsed.success)
        throw new ApplicationError('invalid_request', 'Invalid background budget configuration');
      await read(context, now(), parsed.data);
      return snapshot(context);
    },
  };
}
