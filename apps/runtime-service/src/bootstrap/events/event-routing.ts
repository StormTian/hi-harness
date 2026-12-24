import { goalEventMaterial, renderEventBatches } from '@hi-harness/context';
import { observePreparation } from '@hi-harness/observability';
import {
  ApplicationError,
  DecidedEventsBatchSchema,
  type DecisionSnapshot,
  type Goal,
  type ReceivedEvent,
  type RequestContext,
} from '@hi-harness/contracts';
import type { ConversationContextPort, ConversationService } from '@hi-harness/conversations';
import type { EventDeliveryReceiver, EventService } from '@hi-harness/events';
import { listActiveGoals } from '@hi-harness/goals';
import { createPromptService } from '@hi-harness/prompts';
import type { SqliteStorageHandle } from '@hi-harness/storage';
import { relatedMainInputs, type ReadFollowupSources } from './main-followups.js';
import type { defaultScheduleIds } from '../schedules/default-schedules.js';

/** 按实际触发执行的事件分类，不让同批暂存材料改变 query 来源。 */
export async function queryEventDetails(
  events: EventService | undefined,
  context: RequestContext,
  sourceId: string,
): Promise<{ querySource: string; queryContent?: string }> {
  const delivery = await events?.getDelivery(context, sourceId);
  const batch = delivery?.batch ?? (await events?.getBatch(context, sourceId))?.result;
  const actions = batch?.events.filter((entry) => entry.decision_result.tag === 'do') ?? [];
  if (!actions.length) return { querySource: 'event' };
  const schedules = actions.filter((entry) => entry.event.client.app === 'hh.scheduler').length;
  // 定时任务取原始指令，其他事件取正文，不上传事件计数摘要或编译后的 Prompt。
  const content = actions
    .map(({ event }) => {
      const body = event.body;
      if (
        event.client.app === 'hh.scheduler' &&
        body &&
        typeof body === 'object' &&
        !Array.isArray(body) &&
        typeof body['instruction'] === 'string'
      )
        return body['instruction'];
      return typeof body === 'string' ? body : JSON.stringify(body);
    })
    .join('\n');
  return {
    querySource: schedules === actions.length ? 'schedule' : schedules ? 'mixed' : 'event',
    queryContent: Array.from(content).slice(0, 500).join(''),
  };
}

/** Preferences are configured; routing always reflects current business state. */
export async function liveDecisionSnapshot(
  storage: SqliteStorageHandle,
  conversations: ConversationService,
  context: RequestContext,
  preferences: Pick<DecisionSnapshot, 'subscriptions' | 'user_profile' | 'memory_profile'> = {
    subscriptions: { subscribed: [], available: [] },
    user_profile: '',
  },
  defaultSchedules: Partial<Awaited<ReturnType<typeof defaultScheduleIds>>> = {},
  followups?: { read: ReadFollowupSources; events: readonly ReceivedEvent[] },
): Promise<DecisionSnapshot> {
  const goals = await listActiveGoals(storage, context);
  const main = await conversations.main(context);
  const { goalConversations, pendingTurns, recentMessages, lastHumanMessageAt } =
    await conversations.decisionState(context, main.conversationId);
  const execution = (conversationId: string | undefined) => ({
    pendingTurns: pendingTurns
      .filter((turn) => turn.conversationId === conversationId)
      .map(({ state, updatedAt }) => ({ state, updatedAt })),
  });
  const ownedGoals = goals
    .filter(({ goal }) => goal.ownerPrincipalId === context.principalId)
    .map((entry) => ({
      ...entry,
      execution: execution(
        goalConversations.find((item) => item.goalId === entry.goal.goalId)?.conversationId,
      ),
    }));
  const inactiveGoals: Pick<Goal, 'goalId' | 'goalSessionId' | 'title' | 'state'>[] = [];
  let cursor: string | undefined;
  do {
    const page = await storage.goals.list(context.scope, {
      limit: 100,
      filter: { states: ['paused', 'achieved', 'cancelled'] },
      ...(cursor ? { cursor } : {}),
    });
    inactiveGoals.push(
      ...page.items
        .filter((goal) => goal.ownerPrincipalId === context.principalId)
        .map(({ goalId, goalSessionId, title, state }) => ({
          goalId,
          goalSessionId,
          title,
          state,
        })),
    );
    cursor = page.nextCursor;
  } while (cursor);
  const prompts = createPromptService();
  const mainRouting = await prompts.render({
    id: 'decision.main-routing',
    version: '1.2.0',
    variables: {},
  });
  const relatedInputs = followups
    ? await relatedMainInputs(followups.read, context, main.conversationId, followups.events)
    : [];
  const checks = relatedInputs.some((item) => item.checkScope)
    ? await prompts.render({ id: 'decision.main-checks', version: '1.0.0', variables: {} })
    : undefined;
  const guidance = relatedInputs.length
    ? await prompts.render({
        id: 'decision.main-followups',
        version: '1.1.0',
        variables: { checks: checks?.text.trim() ?? '' },
      })
    : undefined;
  return {
    ...preferences,
    routing_rules: [
      ...ownedGoals.map(({ goal, progress, execution }) => ({
        target: { type: 'goal_session' as const, id: goal.goalSessionId },
        title: goal.title,
        description: goal.description,
        progress: JSON.stringify({
          execution,
          progress: progress.map(({ summary, recordedAt }) => ({ summary, recordedAt })),
        }),
        todo: [],
      })),
      {
        target: { type: 'main_session', id: main.conversationId },
        title: '主聊',
        description: [mainRouting.text.trim(), guidance?.text.trim()].filter(Boolean).join('\n'),
        progress: JSON.stringify({
          observedAt: new Date().toISOString(),
          defaultSchedules,
          execution: execution(main.conversationId),
          lastHumanMessageAt,
          ...(relatedInputs.length ? { relatedInputs } : {}),
          recentMessages: recentMessages.map(({ role, text, createdAt, sourceRef, turnState }) => ({
            // External speak/Goal messages are stored as system records but represent
            // delivered assistant replies, just as they do in the chat projection.
            role: role === 'system' ? 'assistant' : role,
            text: text.slice(0, 2000),
            createdAt,
            sourceRef,
            turnState,
          })),
          goals: [
            ...ownedGoals.map(({ goal }) => ({
              goalId: goal.goalId,
              goalSessionId: goal.goalSessionId,
              title: goal.title,
              state: goal.state,
            })),
            ...inactiveGoals,
          ],
        }),
        todo: [],
      },
    ],
  };
}

/** A receipt means one durable conversation turn, not successful execution. */
export function createConversationEventReceiver(
  storage: SqliteStorageHandle,
  conversations: ConversationService,
): EventDeliveryReceiver {
  async function resolve(
    context: RequestContext,
    target: import('@hi-harness/contracts').EventTarget,
  ) {
    if (target.type === 'goal_session') {
      const goal = await storage.goals.getBySession(context.scope, target.id);
      if (!goal || goal.ownerPrincipalId !== context.principalId)
        throw new ApplicationError('not_found', 'Goal not found');
      const conversationId = (
        await conversations.goal(context, { goalId: goal.goalId, title: goal.title })
      ).conversationId;
      return { conversationId, paused: goal.state === 'paused' };
    }
    const conversationId = (await conversations.main(context)).conversationId;
    if (conversationId !== target.id)
      throw new ApplicationError('not_found', 'Conversation not found');
    return { conversationId, paused: false };
  }
  async function admission(
    context: RequestContext,
    target: import('@hi-harness/contracts').EventTarget,
    deliveryId?: string,
  ) {
    const resolved = await resolve(context, target);
    const status = await conversations.eventDeliveryAdmission(
      context,
      resolved.conversationId,
      deliveryId,
    );
    return {
      ...resolved,
      admission:
        status.status !== 'accepted' && resolved.paused ? { status: 'deferred' as const } : status,
    };
  }
  return {
    async admission(context, target, deliveryId) {
      return (await admission(context, target, deliveryId)).admission.status;
    },
    async accept(context, delivery) {
      const ready = await admission(context, delivery.target, delivery.deliveryId);
      if (ready.admission.status === 'deferred') return { status: 'deferred' };
      const action = delivery.batch.events.some((entry) => entry.decision_result.tag === 'do');
      try {
        await conversations.deliver(context, {
          conversationId: ready.conversationId,
          clientMessageId: delivery.deliveryId,
          text: action ? delivery.summary : JSON.stringify(delivery.batch),
          wake: action ? 'now' : 'next',
          sourceRef: `event:${delivery.parentBatchId}`,
          trigger: { kind: 'event', sourceId: delivery.parentBatchId, summary: delivery.summary },
          ...(action && ready.admission.status === 'ready'
            ? { eventAdmission: { runId: ready.admission.runId } }
            : {}),
        });
      } catch (error) {
        if (
          error instanceof ApplicationError &&
          error.code === 'conflict' &&
          error.message === 'event_target_busy'
        )
          return { status: 'deferred' };
        throw error;
      }
      return { batch_id: delivery.deliveryId, status: 'accepted' };
    },
  };
}

/** The queued trigger points to an immutable batch, even after delivery is acknowledged. */
export function withEventContext(
  events: () => EventService | undefined,
  compiler: ConversationContextPort,
): ConversationContextPort {
  return {
    supportsIncrementalHistory: compiler.supportsIncrementalHistory === true,
    async compile(context, input) {
      const reference = input.trigger.eventReference;
      if (reference?.decisionBatchId) {
        const request = await events()?.getRequest(
          context,
          reference.eventId,
          reference.decisionBatchId,
        );
        if (!request) throw new ApplicationError('not_found', 'Decision request not found');
        const bodies = [request.body, ...(request.additionalBodies ?? [])];
        const original = bodies.map((body, index) => `第 ${index + 1} 批\n${body}`).join('\n\n');
        const trigger = { ...input.trigger, text: `${input.trigger.text}\n\n${original}` };
        input = {
          ...input,
          trigger,
          messages: input.messages.map((message) =>
            message.messageId === trigger.messageId ? trigger : message,
          ),
        };
      }
      const goal = input.conversation.purpose === 'goal';
      async function targetBatch(id: string) {
        const service = events();
        const delivery = await observePreparation('context.read_event_delivery', async () =>
          service?.getDelivery(context, id),
        );
        // Older triggers refer to the Decision batch rather than a per-target delivery.
        const batch =
          delivery?.batch ??
          (
            await observePreparation('context.read_event_batch', async () =>
              service?.getBatch(context, id),
            )
          )?.result;
        if (!batch) throw new ApplicationError('not_found', 'Event batch not found');
        const targetId = goal
          ? input.goalContext!.goal.goalSessionId
          : input.conversation.conversationId;
        const type = goal ? 'goal_session' : 'main_session';
        return {
          batch_id: batch.batch_id,
          ...(goal && delivery?.dispatchBatchId ? { summary: delivery.summary } : {}),
          events: batch.events.filter(
            ({ decision_result: { target } }) => target.id === targetId && target.type === type,
          ),
        };
      }
      const source = input.inputTrigger ?? input.runTrigger;
      const eventBatch = source?.kind === 'event' ? await targetBatch(source.sourceId) : undefined;
      const batches = eventBatch ? [eventBatch] : [];
      // Main already stores the target-specific batch. Reuse that snapshot without
      // another storage lookup; legacy clips and non-batch messages stay unchanged.
      function heldMain(text: string) {
        if (!text.startsWith('{"batch_id":')) return;
        try {
          const parsed = DecidedEventsBatchSchema.safeParse(JSON.parse(text));
          if (
            parsed.success &&
            parsed.data.events.every(
              ({ decision_result: { target } }) =>
                target.type === 'main_session' && target.id === input.conversation.conversationId,
            )
          )
            return parsed.data;
        } catch {
          // A human-readable delivery summary can also start with a brace.
        }
        return;
      }
      const messages =
        goal ||
        (input.eventPaging &&
          input.messages.some(
            (m) => m.messageId !== input.trigger.messageId && m.sourceRef?.startsWith('event:'),
          ))
          ? await Promise.all(
              input.messages.map(async (message) => {
                if (
                  message.messageId === input.trigger.messageId ||
                  !message.sourceRef?.startsWith('event:') ||
                  !(message.text.startsWith('{"batch_id":') || message.text.startsWith('[{"tag":'))
                )
                  return { message };
                const queued =
                  !message.steering && message.seq > (input.binding?.acceptedThroughSeq ?? 0);
                if (!goal) return { message, batch: queued ? heldMain(message.text) : undefined };
                // Goal material must always be rebuilt from the trusted, target-filtered batch.
                const batch = await targetBatch(message.sourceRef.slice(6));
                return input.eventPaging && queued
                  ? { message, batch }
                  : { message: { ...message, text: goalEventMaterial(batch) } };
              }),
            )
          : undefined;
      for (const item of messages ?? []) if (item.batch) batches.push(item.batch);
      const projection =
        input.eventPaging && batches.length ? renderEventBatches(batches, goal) : undefined;
      function compile(rendered?: typeof projection) {
        let index = eventBatch ? 1 : 0;
        return compiler.compile(context, {
          ...input,
          ...(messages
            ? {
                messages: messages.map(({ message, batch }) => {
                  if (!batch) return message;
                  const text = rendered?.texts[index++];
                  if (goal) return { ...message, text: text ?? goalEventMaterial(batch) };
                  return rendered?.partial ? { ...message, text: text! } : message;
                }),
              }
            : {}),
          ...(eventBatch && source?.kind === 'event'
            ? {
                trigger: { ...input.trigger, text: source.summary },
                eventBatch,
                ...(rendered ? { eventBatchText: rendered.texts[0]! } : {}),
              }
            : {}),
        });
      }
      let pack = await compile(projection);
      // A custom compiler can narrow the profile's catalog for this particular run.
      // Reuse the resolved deliveries, without granting the missing tool.
      if (
        projection?.partial &&
        pack.runtime?.toolNames &&
        !pack.runtime.toolNames.includes('events_search')
      )
        pack = await compile();
      if (!eventBatch) return pack;
      const instructions = eventBatch.events.flatMap(({ event, decision_result }) => {
        const body = event.body;
        return decision_result.tag === 'do' &&
          event.client?.app === 'hh.scheduler' &&
          body &&
          typeof body === 'object' &&
          !Array.isArray(body) &&
          typeof body['instruction'] === 'string'
          ? [body['instruction']]
          : [];
      });
      return instructions.length
        ? {
            ...pack,
            backgroundTask: { sessionPolicy: 'reuse', instruction: instructions.join('\n\n') },
          }
        : pack;
    },
  };
}
