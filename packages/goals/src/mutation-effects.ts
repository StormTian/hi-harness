import type { RequestContext, Schedule, Task, ToolOrigin } from '@hi-harness/contracts';
import { createLogger } from '@hi-harness/observability';
const log = createLogger('goals');

export interface GoalMutationHooks {
  /** Creation-only enrollment, after persistence; never called by edits or reads. */
  onGoalCreated?(
    context: RequestContext,
    goalId: string,
  ): Promise<void | Array<
    Pick<Schedule, 'scheduleId' | 'rule' | 'timezone' | 'nextFireAt' | 'state'> & { kind: string }
  >>;
  /** Called after persistence; a notification failure adds a warning, not a failed mutation. */
  onGoalChanged?(context: RequestContext, goalId: string): Promise<void>;
  onTaskChanged?(
    context: RequestContext,
    taskId: string,
    edit?: { before: Task; task: Task; origin: ToolOrigin },
  ): Promise<void>;
}

/** Once the business transaction commits, a slow or failed downstream effect cannot undo it.
 * A timed-out promise still owns its original operation identity and is never dispatched again here. */
export async function observeGoalEffect<T>(
  context: RequestContext,
  id: string,
  effect: string,
  work: () => Promise<T>,
) {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const result = await Promise.race([
      Promise.resolve(work()).then(
        (value) => ({ completed: true as const, value }),
        (error) => {
          log.warn('goal.effect_failed', {
            requestId: context.requestId,
            id,
            effect,
            errorType: error instanceof Error ? error.name : 'Unknown',
          });
          return { completed: false as const, reason: 'failed' as const };
        },
      ),
      new Promise<{ completed: false; reason: 'pending' }>((resolve) => {
        timer = setTimeout(() => resolve({ completed: false, reason: 'pending' }), 2000);
        timer.unref();
      }),
    ]);
    if (!result.completed && result.reason === 'pending')
      log.warn('goal.effect_pending', { requestId: context.requestId, id, effect });
    return result;
  } catch (error) {
    log.warn('goal.effect_failed', {
      requestId: context.requestId,
      id,
      effect,
      errorType: error instanceof Error ? error.name : 'Unknown',
    });
    return { completed: false, reason: 'failed' } as const;
  } finally {
    clearTimeout(timer);
  }
}

export async function creationEffects(
  hooks: GoalMutationHooks,
  context: RequestContext,
  goalId: string,
) {
  const [defaults, changed] = await Promise.all([
    hooks.onGoalCreated &&
      observeGoalEffect(context, goalId, 'default_schedules', () =>
        hooks.onGoalCreated!(context, goalId),
      ),
    hooks.onGoalChanged &&
      observeGoalEffect(context, goalId, 'goal_changed', () =>
        hooks.onGoalChanged!(context, goalId),
      ),
  ]);
  return {
    ...(defaults?.completed && defaults.value ? { defaultSchedules: defaults.value } : {}),
    ...((defaults && !defaults.completed) || (changed && !changed.completed)
      ? {
          warnings: [
            ...new Set(
              [defaults, changed].flatMap((result) =>
                result && !result.completed
                  ? [
                      result.reason === 'pending'
                        ? 'trigger_registration_pending'
                        : 'trigger_registration_failed',
                    ]
                  : [],
              ),
            ),
          ],
        }
      : {}),
  };
}
export async function changeWarnings(
  notify: GoalMutationHooks['onTaskChanged'],
  context: RequestContext,
  id: string,
  warnings: readonly string[] = [],
) {
  if (!notify) return warnings;
  const effect = await observeGoalEffect(context, id, 'change_registration', () =>
    notify(context, id),
  );
  return effect.completed
    ? warnings
    : [
        ...warnings,
        effect.reason === 'pending'
          ? 'trigger_registration_pending'
          : 'trigger_registration_failed',
      ];
}
