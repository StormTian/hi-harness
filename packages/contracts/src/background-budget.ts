import type { RequestContext } from './common.js';
import type { ModelUsageSource } from './model-usage.js';

export const backgroundBudgetLimits = [
  10_000_000, 30_000_000, 60_000_000, 100_000_000, 200_000_000, 500_000_000, 1_000_000_000,
] as const;
/** null means unlimited; only automatic usage consumes this budget. */
export type BackgroundBudgetLimit = (typeof backgroundBudgetLimits)[number] | null;
export type BackgroundBudgetMergeLevel = 'normal' | 'restrained' | 'conservative';
export type BackgroundBudgetReminderStage = 'abundant' | 'restrained' | 'near_limit' | 'exhausted';
export interface BackgroundBudgetUsage {
  calls: number;
  usageCalls: number;
  /** null when no observation reported usage; coverage distinguishes empty from missing. */
  totalTokens: number | null;
}
export interface BackgroundBudgetUpdate {
  limit?: BackgroundBudgetLimit;
  /** IANA zone. Takes effect at the current cycle's end. */
  timezone?: string;
  remindersEnabled?: boolean;
  /** Local HH:mm, default 08:00. Editing does not clear existing spend. */
  resetTime?: string;
  /** Holds every new automatic start for the account until the user resumes. */
  paused?: boolean;
}
export interface BackgroundBudgetSnapshot {
  limit: BackgroundBudgetLimit;
  timezone: string;
  pendingTimezone: string | null;
  cycleStart: string;
  cycleEnd: string;
  remindersEnabled: boolean;
  resetTime: string;
  observedAt: string;
  /** Account-wide totals; the historical report's Agent/date filters do not apply. */
  usage: Record<ModelUsageSource, BackgroundBudgetUsage>;
  usedTokens: number | null;
  remainingTokens: number | null;
  usedRatio: number | null;
  /** Weighted elapsed cycle fraction: 08–20 weight 1, other hours weight 0.25. */
  timeProgress: number;
  aheadPercentagePoints: number | null;
  allowed: boolean;
  /** A real background admission was denied in this cycle. */
  pausedThisCycle?: boolean;
  /** The user paused automatic work; budget fields still describe the cycle. */
  pausedByUser: boolean;
  mergeLevel: BackgroundBudgetMergeLevel;
  mergeWindowMs: number;
  reminderStage: BackgroundBudgetReminderStage;
  reason: 'unlimited' | 'within_budget' | 'ahead_of_time' | 'recovery_hold' | 'exhausted';
}
export type BackgroundBudgetDenialSnapshot = Pick<
  BackgroundBudgetSnapshot,
  'cycleStart' | 'cycleEnd' | 'timezone' | 'observedAt'
> & {
  limit: NonNullable<BackgroundBudgetLimit>;
  usedTokens: number;
};

export type BackgroundPause =
  | { reason: 'background_paused_by_user'; budget?: never }
  | { reason: 'background_budget_unavailable'; budget?: never }
  | { reason: 'background_budget_exhausted'; budget?: BackgroundBudgetDenialSnapshot };
export type BackgroundPauseReason = BackgroundPause['reason'];
export type BackgroundAdmission = { allowed: true } | ({ allowed: false } & BackgroundPause);

/** Boolean callbacks are retained for integrations written before structured admission. */
export type BackgroundAdmissionCheck = (
  context: RequestContext,
) => Promise<boolean | BackgroundAdmission>;

export function backgroundPauseFor(
  admission: boolean | BackgroundAdmission | undefined,
): BackgroundPause | undefined {
  if (admission === false) return { reason: 'background_budget_exhausted' };
  if (admission === true || !admission || admission.allowed) return undefined;
  const { allowed: _allowed, ...pause } = admission;
  return pause;
}

/** Repeated retries in the same cycle keep the snapshot that caused the pause. */
export function backgroundPauseChanged(
  previous: BackgroundPause | undefined,
  current: BackgroundPause,
): boolean {
  return (
    previous?.reason !== current.reason ||
    previous?.budget?.cycleStart !== current.budget?.cycleStart ||
    previous?.budget?.cycleEnd !== current.budget?.cycleEnd ||
    previous?.budget?.limit !== current.budget?.limit
  );
}

export function isBackgroundPauseReason(reason: unknown): reason is BackgroundPauseReason {
  return (
    reason === 'background_paused_by_user' ||
    reason === 'background_budget_unavailable' ||
    reason === 'background_budget_exhausted'
  );
}

export interface BackgroundBudgetService {
  canStart(context: RequestContext): Promise<boolean>;
  /** Atomically claim the one system-notification attempt for the account cycle. */
  claimPauseNotification(context: RequestContext, cycleStart: string): Promise<boolean>;
  snapshot(context: RequestContext): Promise<BackgroundBudgetSnapshot>;
  update(context: RequestContext, input: BackgroundBudgetUpdate): Promise<BackgroundBudgetSnapshot>;
}
