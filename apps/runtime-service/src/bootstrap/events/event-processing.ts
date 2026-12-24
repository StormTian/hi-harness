import { needsLegacyReviewExcerpts } from '../schedules/default-schedules.js';
import {
  ApplicationError,
  dataScopeKey,
  hostTimezone,
  type RequestContext,
} from '@hi-harness/contracts';
import type { BackgroundRunTarget } from '@hi-harness/contracts';
import type { ConversationService } from '@hi-harness/conversations';
import { createHash } from 'node:crypto';
import type { SqliteStorageHandle, StorageService } from '@hi-harness/storage';
import {
  createEventService,
  createEventDecisionService,
  upgradeEventStorage,
  type EventDependencies,
} from '@hi-harness/events';
import { createSchedulerService } from '@hi-harness/scheduler';
import { createScheduleToolService } from '@hi-harness/tools';
import { createLogger } from '@hi-harness/observability';
import type { DecisionProvider } from '@hi-harness/contracts';
import type { DecisionInput } from '@hi-harness/contracts';
import type { RuntimeServiceDependencies } from '../../api.js';

/** Resolve trusted business targets and acknowledge only durable queue acceptance. */
export function createScheduledConversationRouting(
  storage: Pick<SqliteStorageHandle, 'goals' | 'transaction'>,
  conversations: ConversationService,
): Required<
  Pick<
    Parameters<typeof createSchedulerService>[0],
    'dispatch' | 'resolveSourceTarget' | 'validateTarget'
  >
> {
  return {
    async validateTarget(context, target) {
      if (target.type === 'goal_session') {
        const goal = await storage.goals.getBySession(context.scope, target.id);
        if (
          goal?.ownerPrincipalId === context.principalId &&
          (goal.state === 'active' || goal.state === 'paused')
        )
          return;
      }
      const main = await conversations.main(context);
      if (target.type === 'main_session' && target.id === main.conversationId) return;
      const page = await storage.goals.list(context.scope, {
        limit: 10,
        filter: { states: ['active'] },
      });
      const choices = [
        { name: 'Main', target: { type: 'main_session', id: main.conversationId } },
        ...page.items
          .filter((goal) => goal.ownerPrincipalId === context.principalId)
          .map((goal) => ({
            name: goal.title.slice(0, 24),
            target: { type: 'goal_session', id: goal.goalSessionId },
          })),
      ];
      throw new ApplicationError(
        'invalid_request',
        `target 不存在或不可访问。候选（Main 优先，其后 active Goal；Goal 使用 goalSessionId）：${JSON.stringify(choices)}${page.nextCursor ? '；更多见 goals_list' : ''}`,
      );
    },
    async resolveSourceTarget(context, source) {
      if (source.goalId) {
        const goal = await storage.goals.get(context.scope, source.goalId);
        if (!goal || goal.ownerPrincipalId !== context.principalId)
          throw new ApplicationError('not_found', 'Goal not found');
        return { type: 'goal_session', id: goal.goalSessionId };
      }
      const main = await conversations.main(context);
      if (main.conversationId !== source.conversationId)
        throw new ApplicationError('not_found', 'Main conversation not found');
      return { type: 'main_session', id: main.conversationId };
    },
    async dispatch(context, delivery) {
      let conversationId: string;
      let expectedTarget: BackgroundRunTarget;
      if (delivery.target.type === 'goal_session') {
        const goal = await storage.goals.getBySession(context.scope, delivery.target.id);
        if (!goal || goal.ownerPrincipalId !== context.principalId) return 'cancelled';
        if (goal.state === 'paused') return 'deferred';
        if (goal.state !== 'active') return 'cancelled';
        conversationId = (
          await conversations.goal(context, { goalId: goal.goalId, title: goal.title })
        ).conversationId;
        expectedTarget = { purpose: 'goal', goalId: goal.goalId };
      } else {
        conversationId = (await conversations.main(context)).conversationId;
        if (conversationId !== delivery.target.id) return 'cancelled';
        expectedTarget = { purpose: 'main' };
      }
      try {
        await conversations.enqueueBackground(context, {
          conversationId,
          expectedTarget,
          clientMessageId: delivery.requestId,
          text: `计划触发时刻：${delivery.plannedAt}\n\n${delivery.instruction}`,
          displayText: '',
          trigger: {
            kind: 'platform',
            sourceId: delivery.requestId,
            summary: '定时任务',
          },
          policy: {
            sessionPolicy: delivery.sessionPolicy,
            ...(expectedTarget.purpose === 'main' &&
            (await needsLegacyReviewExcerpts(
              storage,
              context,
              delivery.scheduleId,
              delivery.instruction,
              conversationId,
            ))
              ? {
                  communicationReview: {
                    plannedAt: delivery.plannedAt,
                    timezone: delivery.timezone ?? hostTimezone(),
                  },
                }
              : {}),
            ...(delivery.latestStartAt !== undefined
              ? { latestStartAt: delivery.latestStartAt }
              : {}),
          },
        });
      } catch (error) {
        if (error instanceof ApplicationError && error.code === 'background_target_mismatch')
          return 'cancelled';
        throw error;
      }
      return 'accepted';
    },
  };
}

export function startEventProcessing(
  storage: StorageService,
  options: Pick<
    EventDependencies,
    | 'processing'
    | 'dispatchEvents'
    | 'snapshot'
    | 'receiver'
    | 'maxAgeSeconds'
    | 'decisionEnabled'
    | 'canStartBackground'
    | 'mergeWindowMs'
    | 'onPersist'
    | 'onDecided'
    | 'memoryProfile'
  > & {
    provider?: DecisionProvider | ((request: RequestContext) => Promise<DecisionProvider>);
    onActivity?: NonNullable<RuntimeServiceDependencies['monitoring']>['activity'];
  } & Pick<
      Parameters<typeof createSchedulerService>[0],
      'dispatch' | 'resolveSourceTarget' | 'validateTarget'
    >,
  resolveSource: Parameters<typeof createScheduleToolService>[1],
) {
  const observe: NonNullable<NonNullable<RuntimeServiceDependencies['monitoring']>['activity']> = (
    context,
    event,
  ) => {
    try {
      options.onActivity?.(context, event);
    } catch {
      /* Optional diagnostics never change ingestion or delivery results. */
    }
  };
  const decision = options.provider ? createEventDecisionService(options.provider) : undefined;
  const events = createEventService({
    storage,
    ...(options.processing && { processing: options.processing }),
    ...(options.dispatchEvents && { dispatchEvents: options.dispatchEvents }),
    onDeliveryError: (context, error) =>
      createLogger('event-processing').error('event_delivery.admission_failed', {
        ...context.scope,
        error,
      }),
    ...(options.mergeWindowMs ? { mergeWindowMs: options.mergeWindowMs } : {}),
    ...(options.canStartBackground ? { canStartBackground: options.canStartBackground } : {}),
    ...(options.onPersist ? { onPersist: options.onPersist } : {}),
    ...(options.onDecided ? { onDecided: options.onDecided } : {}),
    ...(options.memoryProfile ? { memoryProfile: options.memoryProfile } : {}),
    ...(options.decisionEnabled ? { decisionEnabled: options.decisionEnabled } : {}),
    ...(options.maxAgeSeconds !== undefined ? { maxAgeSeconds: options.maxAgeSeconds } : {}),
    ...(decision
      ? {
          decision: options.onActivity
            ? {
                decideMemory: (input, context, recordRequest) =>
                  decision.decideMemory(input, context, recordRequest),
                async decide(input, context, recordRequest, loadMemoryProfile) {
                  const batch = input as DecisionInput;
                  const eventId = batch.events[0]
                    ? createHash('sha256').update(batch.events[0].event.request_id).digest('hex')
                    : undefined;
                  if (context)
                    observe(context, {
                      phase: 'decision_started',
                      batchId: batch.batch_id,
                      ...(eventId ? { eventId } : {}),
                      count: batch.events.length,
                    });
                  const result = await decision.decide(
                    input,
                    context,
                    recordRequest,
                    loadMemoryProfile,
                  );
                  if (context)
                    observe(context, {
                      phase: 'decision_evaluated',
                      batchId: batch.batch_id,
                      ...(eventId ? { eventId } : {}),
                      count: batch.events.length,
                      state: result.status,
                      ...(result.status === 'decided'
                        ? {
                            doCount: result.batch.events.filter(
                              (e) => e.decision_result.tag === 'do',
                            ).length,
                            waitCount: result.batch.events.filter(
                              (e) => e.decision_result.tag === 'wait',
                            ).length,
                            recordCount:
                              result.batch.memory_decisions?.filter((e) => e.tag === 'record')
                                .length ?? 0,
                          }
                        : { failureReason: result.reason }),
                    });
                  return result;
                },
              }
            : decision,
        }
      : {}),
    ...(options.snapshot ? { snapshot: options.snapshot } : {}),
    ...(options.receiver
      ? {
          receiver: options.onActivity
            ? {
                ...(options.receiver.admission ? { admission: options.receiver.admission } : {}),
                async accept(context, delivery) {
                  const fields = {
                    batchId: delivery.deliveryId,
                    targetId: delivery.target.id,
                    targetType: delivery.target.type,
                    count: delivery.batch.events.length,
                    ...(delivery.batch.events[0]
                      ? {
                          eventId: createHash('sha256')
                            .update(delivery.batch.events[0].event.request_id)
                            .digest('hex'),
                        }
                      : {}),
                  };
                  observe(context, { phase: 'delivery_started', ...fields });
                  try {
                    const result = await options.receiver!.accept(context, delivery);
                    observe(context, {
                      phase: 'delivery_finished',
                      state: result.status,
                      ...fields,
                    });
                    return result;
                  } catch (error) {
                    observe(context, { phase: 'delivery_finished', state: 'failed', ...fields });
                    throw error;
                  }
                },
              }
            : options.receiver,
        }
      : {}),
  });
  if (options.onActivity) {
    const ingestBatch = events.ingestBatch;
    events.ingestBatch = async (context, values) => {
      if (values.length) observe(context, { phase: 'ingestion_started', count: values.length });
      try {
        const result = await ingestBatch(context, values);
        const persisted = result.filter((r) => r.status === 'persisted');
        if (values.length)
          observe(context, {
            phase: 'ingested',
            eventId: result[0]!.eventId,
            state: persisted.length ? 'persisted' : 'duplicate',
            count: persisted.length,
          });
        return result;
      } catch (error) {
        if (values.length) observe(context, { phase: 'ingestion_failed', count: values.length });
        throw error;
      }
    };
  }
  const scheduler = createSchedulerService({
    storage,
    ...(options.canStartBackground ? { canStartBackground: options.canStartBackground } : {}),
    ingest: events.ingest,
    hasEventRequest: events.hasRequest,
    ...(options.dispatch ? { dispatch: options.dispatch } : {}),
    ...(options.resolveSourceTarget ? { resolveSourceTarget: options.resolveSourceTarget } : {}),
    ...(options.validateTarget ? { validateTarget: options.validateTarget } : {}),
  });
  const scopes = new Map<string, Promise<ReturnType<typeof startLoop>[]>>();
  let closed = false;
  const shutdown = new AbortController();
  return {
    events,
    scheduler,
    tools: createScheduleToolService(scheduler, resolveSource),
    async resume(context: RequestContext) {
      if (closed) return;
      const key = JSON.stringify([dataScopeKey(context.scope), context.principalId]);
      if (scopes.has(key)) {
        await scopes.get(key);
        return;
      }
      const starting = (async () => {
        await upgradeEventStorage(storage, context);
        if (closed) return [];
        await scheduler.resume(context);
        if (closed) return [];
        let due: { revision: number | null; time: number } | undefined;
        let previousMode: string | undefined;
        async function consume() {
          if (!options.processing) return events.processPending(context);
          const policy = await storage.transaction(context, (tx) =>
            options.processing!(tx, context),
          );
          const switched = previousMode !== undefined && previousMode !== policy.mode;
          previousMode = policy.mode;
          if (policy.mode !== 'main') {
            due = undefined;
            if (policy.mode === 'dedicated') await events.processPending(context, switched);
            return;
          }
          const now = Date.now();
          const interval = policy.intervalMinutes * 60_000;
          if (!due || due.revision !== policy.revision)
            due = { revision: policy.revision, time: now + interval };
          if (now < due.time) return;
          due.time = now + interval;
          await events.processBatch(context, policy, shutdown.signal);
        }
        return [
          ...(options.provider || options.dispatchEvents
            ? [startLoop(consume, 250, 'after-completion', 'event-consumption')]
            : []),
          startLoop(() => events.processDeliveries(context), 500, 'after-completion', 'delivery'),
        ];
      })();
      scopes.set(key, starting);
      try {
        await starting;
      } catch (error) {
        scopes.delete(key);
        throw error;
      }
    },
    async close() {
      closed = true;
      shutdown.abort();
      const starts = await Promise.allSettled(scopes.values());
      const stops = await Promise.allSettled([
        scheduler.close(),
        ...starts.flatMap((result) =>
          result.status === 'fulfilled' ? result.value.map((loop) => loop.stop()) : [],
        ),
      ]);
      if ([...starts, ...stops].some((result) => result.status === 'rejected'))
        throw new Error('event_processing_stop_failed');
    },
  };
}

/** Invocations never overlap; shutdown drains the current invocation. */
export interface LoopHandle {
  stop(): Promise<void>;
}

export function startLoop(
  operation: () => Promise<void>,
  interval: number,
  timing: 'after-completion' | 'from-start' = 'after-completion',
  stage = 'worker',
): LoopHandle {
  let stopped = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let work: Promise<void> = Promise.resolve();
  function tick() {
    const started = performance.now();
    work = operation()
      .catch((error: unknown) => {
        createLogger('event-processing').error('event_processing.worker_failed', {
          code: 'unavailable',
          stage,
          error,
        });
      })
      .finally(() => {
        if (!stopped)
          timer = setTimeout(
            tick,
            timing === 'from-start'
              ? Math.max(0, interval - (performance.now() - started))
              : interval,
          );
      });
  }
  tick();
  return {
    async stop() {
      stopped = true;
      clearTimeout(timer);
      await work;
    },
  };
}
