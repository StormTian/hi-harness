import { z } from 'zod';
import { EventTargetSchema } from './event.js';

const text = z.string().trim().min(1);
export const ScheduleRuleSchema = z.discriminatedUnion('kind', [
  z.strictObject({ kind: z.literal('once'), at: z.iso.datetime({ offset: true }) }),
  z.strictObject({ kind: z.literal('interval'), seconds: z.int().min(1).max(315_360_000) }),
  z.strictObject({
    kind: z.literal('cron'),
    expression: text.max(200),
    // Union, not a product of the hours and minutes. One schedule owns all occurrences.
    additionalExpressions: z.array(text.max(200)).min(1).max(59).optional(),
  }),
]);
export const ScheduleStateSchema = z.enum(['active', 'paused', 'cancelled', 'completed']);
export const ScheduleTargetSchema = z.union([
  EventTargetSchema,
  z.strictObject({ type: z.literal('decision') }),
]);
export const ScheduleFieldsSchema = z.strictObject({
  rule: ScheduleRuleSchema,
  timezone: text.describe('IANA timezone, e.g. Asia/Shanghai. once.at must include an offset.'),
  instruction: text
    .max(32_000)
    .describe('Self-contained reminder and relevant task/material references.'),
  missedFirePolicy: z.enum(['once', 'skip']).default('once'),
  target: ScheduleTargetSchema.nullish().describe(
    'Omitted or null uses the original initiating conversation. decision delegates to Event/Decision routing and cannot guarantee precise delivery; requires an enabled Decision pipeline. main_session.id is a hi harness conversationId; goal_session.id is a goalSessionId, not a goalId.',
  ),
  sessionPolicy: z
    .enum(['reuse', 'fresh'])
    .optional()
    .describe(
      'Defaults to reuse for conversation targets. fresh keeps their workspace and tools with clean native history. Omit for decision targets.',
    ),
  startWindowSeconds: z
    .int()
    .min(1)
    .max(315_360_000)
    .optional()
    .describe('Optional latest-start allowance, not a run timeout. Omit for decision targets.'),
});
export const SchedulePatchSchema = ScheduleFieldsSchema.omit({ missedFirePolicy: true })
  .partial()
  .extend({
    state: z.enum(['active', 'paused']).optional(),
    missedFirePolicy: z.enum(['once', 'skip']).optional(),
  })
  .refine((value) => Object.keys(value).length > 0, 'patch must not be empty')
  .meta({ minProperties: 1 });
export type ScheduleRule = z.infer<typeof ScheduleRuleSchema>;
export type ScheduleTarget = z.infer<typeof ScheduleTargetSchema>;
export type ScheduleFields = z.infer<typeof ScheduleFieldsSchema>;
export type SchedulePatch = z.infer<typeof SchedulePatchSchema>;
export interface ScheduleSource {
  conversationId: string;
  goalId?: string;
}
export interface Schedule extends ScheduleFields {
  scheduleId: string;
  version: number;
  ownerPrincipalId: string;
  source: ScheduleSource;
  state: z.infer<typeof ScheduleStateSchema>;
  nextFireAt: string | null;
  lastFiredAt: string | null;
  /** An automatic occurrence is waiting for admission; the schedule remains active. */
  backgroundPause?: import('./background-budget.js').BackgroundPause;
  /** Compatibility with clients that only display a budget-exhausted banner. */
  pauseReason?: 'background_budget_exhausted';
  createdAt: string;
  updatedAt: string;
}

/** Recorded execution of one scheduled occurrence, restricted to the source goal. */
export interface GoalScheduleRun {
  plannedAt: string;
  conversationId: string;
  runId?: string;
  input?: string;
  startedAt?: string;
  endedAt?: string;
  state:
    | 'unconfirmed'
    | 'succeeded'
    | 'failed'
    | 'cancelled'
    | 'running'
    | 'queued'
    | 'awaiting_approval';
  failureReason?: import('./runtime.js').RuntimeFailureReason;
}
