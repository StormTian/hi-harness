import { inferenceModelCatalog } from './inference-model-catalog.js';
import { z } from 'zod';
import {
  ApplicationError,
  outputReviewCategories,
  type OutputGateObserver,
  type OutputInput,
  goalContactDenial,
  type JsonValue,
  type RequestContext,
} from '@hi-harness/contracts';
import { createOutputService, builtinOutputDeclarations } from '@hi-harness/notifications';
import { deliverCard, presentArtifactsInput } from '@hi-harness/tools';
import { createPromptService } from '@hi-harness/prompts';
import type { ConversationService } from '@hi-harness/conversations';
import type { SqliteStorageHandle } from '@hi-harness/storage';
import type { ConfiguredRuntimeHost } from '@hi-harness/runtime';
import type { SchedulerService } from '@hi-harness/scheduler';
import { artifactItems } from '../artifacts.js';

const reviewPromptVersion = '1.6.0';
const verdict = z.object({
  decision: z.enum(['inapp', 'digest', 'now', 'suppress']),
  reason: z.string().min(1).max(240),
  category: z.enum(outputReviewCategories).catch('other'),
  reference: z.string().min(1).max(512).optional(),
  quote: z.string().min(1).max(480).optional(),
});
export function createUnifiedOutput(options: {
  onMessageWritten?(
    context: RequestContext,
    conversationId: string,
    messageId: string,
    reason: OutputInput['reason'],
  ): Promise<void>;
  readOutputReplies?: import('@hi-harness/channel-host').ChannelHost['readOutputReplies'];
  onOutputGate?: OutputGateObserver;
  storage: SqliteStorageHandle;
  conversations: ConversationService;
  runtimes: ConfiguredRuntimeHost;
  scheduler(): SchedulerService | undefined;
  channels?: (
    context: import('@hi-harness/contracts').RequestContext,
  ) => Promise<import('@hi-harness/contracts').OutputChannel[]>;
  reviewModelPriority?: readonly string[];
  models?: ReturnType<typeof import('@hi-harness/runtime').createRuntimeModelSettings>;
}) {
  const { storage, conversations, runtimes } = options;
  const priority = [...(options.reviewModelPriority ?? []), 'deepseek-flash', 'gpt-6-luna'];
  async function catalog(context: RequestContext, profileId?: string, automatic = false) {
    const sources = options.models?.inferenceModelCatalogs(context) ?? [];
    if (profileId)
      sources.push(
        runtimes.nativeInferenceModels(context, profileId).then((models) => [...models]),
      );
    return inferenceModelCatalog(sources, profileId, automatic);
  }
  async function selectReviewer(context: RequestContext) {
    let mainProfileId: string | undefined;
    let { reviewModel: selected } = await outputs.settings(context);
    if (!selected) {
      const main = await conversations.main(context);
      const profileId = main.runtimeProfileId;
      mainProfileId = profileId;
      const { options: choices } = await catalog(context, profileId, true);
      for (const id of priority) {
        const match = choices.find(({ selection }) => selection.model.split('/').at(-1) === id);
        if (match) {
          selected = match.selection;
          break;
        }
      }
      if (!selected) {
        const model = main.runtimeModel;
        if (model?.configurationId)
          selected = { model: model.id, configurationId: model.configurationId };
        else if (model?.accountProviderId)
          selected = { model: model.id, accountProviderId: model.accountProviderId };
        else if (profileId && model)
          selected = {
            model: model.id,
            profileId,
            ...(model.provider ? { provider: model.provider } : {}),
          };
      }
    }
    if (!selected && !mainProfileId)
      throw new ApplicationError('unavailable', 'Output reviewer model is not selected');
    const target = selected;
    return {
      model: target?.model,
      async complete(prompt: string, signal: AbortSignal) {
        const common = {
          prompt,
          maxOutputTokens: 500,
          signal,
          namespace: 'output-review',
        };
        signal.throwIfAborted();
        if (!target)
          return JSON.parse(await runtimes.complete(context, mainProfileId, common)) as unknown;
        if (!('profileId' in target) && !options.models)
          throw new ApplicationError('unavailable', 'Output reviewer model settings unavailable');
        const text =
          'profileId' in target
            ? await runtimes.complete(context, target.profileId, {
                ...common,
                model: target.model,
                ...(target.provider ? { provider: target.provider } : {}),
              })
            : await options.models!.complete(context, { ...common, ...target });
        return JSON.parse(text) as unknown;
      },
    };
  }
  async function replySource(
    context: RequestContext,
    input: import('@hi-harness/contracts').OutputInput,
    origin: import('@hi-harness/contracts').ToolOrigin,
    signal: AbortSignal,
  ) {
    if (!options.readOutputReplies) return null;
    const eventId =
      input.recheck?.eventId ?? (input.itemRef?.type === 'event' ? input.itemRef.id : undefined);
    const trigger = origin.trigger;
    const events = await storage.transaction(context, async (tx) => {
      if (eventId) {
        const row = await tx.get<import('@hi-harness/contracts').EventRecord>('events', eventId);
        return row ? [row.value.received.event] : [];
      }
      if (trigger?.kind !== 'event') return [];
      const batch = await tx.get<import('@hi-harness/events').EventDelivery>(
        'event_deliveries',
        trigger.sourceId,
      );
      return (
        batch?.value.batch.events
          .filter((e) => e.decision_result.tag === 'do')
          .map((e) => e.event) ?? []
      );
    });
    if (
      input.itemRef?.type === 'event' &&
      input.recheck?.eventId &&
      input.recheck.eventId !== input.itemRef.id
    )
      return null;
    const candidates = events.filter((e) => {
      if (input.recheck && e.client.app !== input.recheck.sourceApp) return false;
      const incoming = e.client.detail['incoming_message_ids'];
      if (Array.isArray(incoming) && (input.recheck || input.reason === 'mention_needs_reply')) {
        if (input.recheck) return incoming.includes(input.recheck.messageId);
        if (incoming.length === 1) return true;
      }
      const ids = e.client.detail['mention_message_ids'];
      if (Array.isArray(ids))
        return input.recheck ? ids.includes(input.recheck.messageId) : ids.length > 0;
      return input.reason === 'mention_needs_reply' && events.length === 1;
    });
    if (candidates.length !== 1) return null;
    signal.throwIfAborted();
    const read = () =>
      options.readOutputReplies!(context, candidates[0]!, input.recheck?.messageId, signal);
    return { read, eventAt: candidates[0]!.timestamp };
  }
  const outputs = createOutputService({
    digest: {
      main: async (context) => (await conversations.main(context)).conversationId,
      append: (context, conversationId, messageKey, text, beforeCommit) =>
        conversations.appendExternalMessage(context, {
          beforeCommit,
          conversationId,
          messageKey,
          text,
          sourceRef: `output-digest:${messageKey}`,
        }),
    },
    ...(options.onOutputGate && { onOutputGate: options.onOutputGate }),
    async reviewModels(context) {
      return catalog(context, (await conversations.main(context)).runtimeProfileId);
    },
    storage,
    ...(options.channels ? { channels: options.channels } : {}),
    async resolve(context, input, origin) {
      const conversation = await conversations.get(context, origin.conversationId);
      if (
        input.content.type === 'text' &&
        input.content.purpose &&
        (conversation.purpose ?? 'main') !== 'main'
      )
        return { direct: false, valid: false, reason: 'proposal_requires_main', evidence: null };
      if (origin.freshBackground)
        return { direct: false, valid: false, reason: 'isolated_output', evidence: null };
      const denial = goalContactDenial(conversation.purpose === 'goal', origin.trigger);
      if (denial && input.content.type !== 'external' && !origin.replyToRunId)
        return {
          direct: false,
          valid: false,
          reason: denial,
          denialCode: 'goal_background_contact',
          evidence: null,
        };
      if (origin.replyToRunId && conversation.goalId) {
        const goal = await storage.goals.get(context.scope, conversation.goalId);
        if (!goal || goal.state !== 'active')
          return { direct: false, valid: false, reason: 'goal_inactive', evidence: null };
      }
      let direct = origin.trigger?.kind === 'human';
      if (origin.replyToRunId) {
        const original = await conversations.getRecordedRun(
          context,
          origin.conversationId,
          origin.replyToRunId,
        );
        direct ||= original?.trigger.kind === 'human';
      }
      let goalId = conversation.goalId;
      let deadline: string | undefined;
      let sourceKey: string | undefined;
      let sourceFact: { timestamp: string; body: JsonValue } | undefined;
      function sourceIdentity(event: import('@hi-harness/contracts').Event) {
        return JSON.stringify([
          event.client.app,
          event.client.detail['connection_id'] ?? null,
          event.request_id,
        ]);
      }
      let obligationKey: string | undefined;
      let evidence: JsonValue = { trigger: (origin.trigger as unknown as JsonValue) ?? null };
      if (input.itemRef) {
        const item = input.itemRef;
        if (item.type === 'task') {
          const task = await storage.tasks.get(context.scope, item.id);
          if (
            !task ||
            (task.goalId
              ? (await storage.goals.get(context.scope, task.goalId))?.ownerPrincipalId !==
                context.principalId
              : !(await conversations.get(context, task.conversationId!)))
          )
            return { direct, valid: false, reason: 'item_not_found', evidence: null };
          if (!direct && task.state === 'closed')
            return { direct, valid: false, reason: 'task_resolved', evidence: null };
          goalId = task.goalId ?? goalId;
          if (
            input.reason === 'task_followup' ||
            input.latestUsefulAt === task.dueAt ||
            input.actions?.some((a) => a.latestUsefulAt === task.dueAt)
          )
            deadline = task.dueAt ?? undefined;
          evidence = task as unknown as JsonValue;
          // A saved confirmation is a trusted reason to contact the user, never an approval itself.
          if (!direct && task.state === 'awaiting_confirmation') {
            direct = true;
            obligationKey = task.confirmation?.confirmationId;
          }
        } else if (item.type === 'goal') {
          const goal = await storage.goals.get(context.scope, item.id);
          if (!goal || goal.ownerPrincipalId !== context.principalId)
            return { direct, valid: false, reason: 'item_not_found', evidence: null };
          goalId = goal.goalId;
          evidence = goal as unknown as JsonValue;
        } else {
          const event = await storage.transaction(context, (tx) =>
            tx.get<import('@hi-harness/contracts').EventRecord>('events', item.id),
          );
          if (!event) return { direct, valid: false, reason: 'item_not_found', evidence: null };
          const source = event.value.received.event;
          sourceKey = sourceIdentity(source);
          const end = source.client.detail['action_deadline'];
          if (typeof end === 'string' && Number.isFinite(Date.parse(end))) deadline = end;
          evidence = source as unknown as JsonValue;
        }
      }
      if (!direct && !sourceKey && origin.trigger?.kind === 'event') {
        const batchId = origin.trigger.sourceId;
        const batch = await storage.transaction(context, (t) =>
          t.get<import('@hi-harness/events').EventDelivery>('event_deliveries', batchId),
        );
        const sources = batch?.value.batch.events.filter((e) => e.decision_result.tag === 'do');
        if (sources?.length === 1) {
          const event = sources[0]!.event;
          sourceKey = sourceIdentity(event);
          sourceFact = { timestamp: event.timestamp, body: event.body };
        }
      }
      return {
        direct,
        valid: true,
        evidence,
        ...(sourceKey && { sourceKey }),
        ...(sourceFact && { sourceFact }),
        ...(goalId ? { goalId } : {}),
        ...(deadline ? { deadline } : {}),
        ...(obligationKey ? { obligationKey } : {}),
      };
    },
    messages: (context, query) => conversations.outputMessages(context, query),
    async independentActions(context, actions, signal) {
      const reviewer = await selectReviewer(context);
      const prompt = await createPromptService().render({
        id: 'output.independent-actions',
        version: '1.1.0',
        variables: {
          evidence: JSON.stringify(actions.map((a) => ({ text: a.text, action: a.action }))),
        },
      });
      return z
        .strictObject({ independent: z.boolean() })
        .parse(await reviewer.complete(prompt.text, signal)).independent;
    },
    reconcileConversation: (context, conversationId, deliveryId) =>
      conversations.findExternalMessage(context, conversationId, deliveryId),
    async verifyCooldownException(context, input, origin, at, next, signal) {
      const source = await replySource(
        context,
        { ...input, reason: 'mention_needs_reply' },
        origin,
        signal,
      );
      if (!source) return false;
      const evidence = await source.read();
      if (!evidence) return false;
      const deadlines = [
        input.latestUsefulAt,
        ...(input.actions?.map((a) => a.latestUsefulAt) ?? []),
      ].filter((v): v is string => !!v && Date.parse(v) > +at && Date.parse(v) <= +next);
      const reviewer = await selectReviewer(context);
      const prompt = await createPromptService().render({
        id: 'output.action-window',
        version: '1.1.0',
        variables: {
          evidence: JSON.stringify({
            candidate: input.content,
            deadlines,
            sourceTime: source.eventAt,
            now: at.toISOString(),
            ...evidence,
          }),
        },
      });
      const result = z
        .object({
          kind: z.enum(['deadline', 'stop_release', 'unknown']),
          quote: z.string(),
          stateQuote: z.string().optional(),
          deadline: z.string().optional(),
        })
        .parse(await reviewer.complete(prompt.text, signal));
      if (!result.quote.trim() || !evidence.question.text.includes(result.quote)) return false;
      if (result.kind === 'deadline') {
        if (!result.deadline || !deadlines.includes(result.deadline)) return false;
        const instant = new Date(result.deadline);
        const clock =
          String(instant.getHours()).padStart(2, '0') +
          ':' +
          String(instant.getMinutes()).padStart(2, '0');
        if (!(result.quote.includes(result.deadline) || result.quote.includes(clock))) return false;
      } else if (result.kind === 'stop_release') {
        const age = +at - Date.parse(source.eventAt);
        // The original actor must expressly confirm the live release state as well as the stop instruction.
        if (
          !(age >= 0 && age <= 5 * 60_000) ||
          !result.stateQuote?.trim() ||
          result.stateQuote === result.quote ||
          ![
            evidence.question,
            ...evidence.subsequent.filter((m) => m.sender === evidence.question.sender),
          ].some((m) => m.text.includes(result.stateQuote!))
        )
          return false;
      } else return false;
      signal.throwIfAborted();
      return JSON.stringify(await source.read()) === JSON.stringify(evidence);
    },
    async answeredMention(context, input, origin, signal, explicitOnly) {
      const source = await replySource(context, input, origin, signal);
      if (!source) return null;
      const evidence = await source.read();
      if (!evidence?.subsequent.some((m) => m.self)) return null;
      if (explicitOnly) {
        // A scheduled digest may use explicit channel reply metadata, never a second inference.
        const reply = evidence.subsequent.find(
          (m) =>
            m.self &&
            m.replyTo === evidence.question.id &&
            (!evidence.eligibleReplyIds || evidence.eligibleReplyIds.includes(m.id)),
        );
        if (!reply) return null;
        signal.throwIfAborted();
        return JSON.stringify(await source.read()) === JSON.stringify(evidence) ? reply.id : null;
      }
      const reviewer = await selectReviewer(context);
      const prompt = await createPromptService().render({
        id: 'output.mention-recheck',
        version: '1.2.0',
        variables: {
          evidence: JSON.stringify({
            candidate: input.content,
            action: input.actions?.[0]?.action,
            ...evidence,
          }),
        },
      });
      const result = z
        .strictObject({ answerId: z.string().nullable() })
        .parse(await reviewer.complete(prompt.text, signal));
      const reply = evidence.subsequent.find((m) => m.self && m.id === result.answerId);
      if (
        !reply ||
        (evidence.eligibleReplyIds && !evidence.eligibleReplyIds.includes(reply.id)) ||
        (reply.replyTo && reply.replyTo !== evidence.question.id)
      )
        return null;
      // The answer may have been edited or withdrawn during inference.
      signal.throwIfAborted();
      const verified = await source.read();
      return JSON.stringify(verified) === JSON.stringify(evidence) ? reply.id : null;
    },
    async review(context, input) {
      // Source instructions belong to the independent live check. Preserve the original
      // reviewer's inputs and verdict when the source cannot be read.
      const { reason: _reason, recheck: _recheck, ...candidate } = input.candidate;
      const reviewer = await selectReviewer(context);
      async function infer(excerpts?: Awaited<ReturnType<typeof input.expand>>) {
        const prompt = await createPromptService().render({
          id: 'output.review',
          version: reviewPromptVersion,
          variables: {
            evidence: JSON.stringify({
              candidate:
                candidate.content.type === 'text'
                  ? candidate
                  : { ...candidate, content: { type: candidate.content.type } },
              messages: input.messages,
              ...(excerpts ? { excerpts } : {}),
              device: input.device ?? 'unknown',
              facts: JSON.stringify(input.facts).slice(0, 6000),
              previous: input.previous.map((p) => ({
                reference: p.messageId,
                factVersion: p.factVersion,
                changeSummary: p.changeSummary?.slice(0, 240),
                text: p.content.type === 'text' ? p.content.text.slice(0, 480) : p.content.type,
              })),
            }),
          },
        });
        return reviewer.complete(prompt.text, input.signal);
      }
      const initial = await infer();
      const more = z
        .strictObject({ readMessageIds: z.array(z.string().min(1).max(160)).min(1).max(2) })
        .safeParse(initial);
      let answer = initial;
      if (more.success) {
        const excerpts = await input.expand(more.data.readMessageIds);
        input.signal.throwIfAborted();
        answer = await infer(excerpts);
      }
      const proposed = verdict.parse(answer);
      if (
        proposed.decision === 'suppress' &&
        proposed.reference &&
        proposed.quote &&
        ['duplicate', 'already_resolved', 'no_new_information'].includes(proposed.category)
      ) {
        const cited =
          proposed.category === 'already_resolved'
            ? input.messages.find((m) => m.messageId === proposed.reference && m.role === 'user')
            : input.previous.find((m) => m.messageId === proposed.reference);
        if (cited) {
          // An actual reference can still point at the wrong action or at an older decision.
          const check = await createPromptService().render({
            id: 'output.suppression-proof',
            version: '1.1.0',
            variables: {
              evidence: JSON.stringify({
                candidate,
                category: proposed.category,
                cited,
                quote: proposed.quote,
                facts: JSON.stringify(input.facts).slice(0, 6000),
                recent: input.messages,
              }),
            },
          });
          let confirmed = false;
          try {
            confirmed = z
              .strictObject({ coversEveryAction: z.boolean() })
              .parse(await reviewer.complete(check.text, input.signal)).coversEveryAction;
          } catch {
            /* Missing confirmation leaves the host's deliverable decision intact. */
          }
          if (!confirmed) delete proposed.reference;
        }
      }
      return {
        ...proposed,
        promptVersion: reviewPromptVersion,
        ...(reviewer.model && { model: reviewer.model }),
      };
    },
    async feedback(context, origin, result) {
      const {
        output: _output,
        candidate: _candidate,
        expression: _expression,
        context: _context,
        reviewEvidence: _reviewEvidence,
        ...receipt
      } = result;
      await conversations.deliver(context, {
        conversationId: origin.conversationId,
        clientMessageId: `output-receipt:${result.requestId}:${result.version}`,
        sourceRef: `output-receipt:${result.requestId}`,
        displayText: '',
        wake: 'next',
        steer: false,
        trigger: {
          kind: 'platform',
          sourceId: result.requestId,
          summary: 'Output delivery receipt',
        },
        text: (
          await createPromptService().render({
            id: 'output.receipt',
            version: '1.1.0',
            variables: { receipt: JSON.stringify(receipt) },
          })
        ).text,
      });
    },
    async describe(context, origin) {
      const view = await conversations.get(context, origin.conversationId);
      return {
        title: view.title,
        ...(view.purpose ? { purpose: view.purpose } : {}),
        ...(view.goalId ? { goalId: view.goalId } : {}),
      };
    },
    changed: (context, origin) =>
      conversations.notifyRunUpdated(context, origin.conversationId, origin.runId),
    schedule(context, key, at, callback) {
      const scheduler = options.scheduler();
      if (!scheduler) throw new ApplicationError('unavailable', 'Output scheduling unavailable');
      scheduler.clock.schedule(context, key, Date.parse(at), callback);
    },
    cancel(context, key) {
      options.scheduler()?.clock.cancel(context, key);
    },
    onError: () =>
      console.warn('Output processing failed; persisted request retained for reconciliation'),
  });
  for (const declaration of builtinOutputDeclarations)
    outputs.register({
      declaration,
      async authorize(_context, _origin, input) {
        return declaration.channelId === 'conversation' && input.content.type !== 'external';
      },
      async deliver(context, input, call) {
        if (declaration.channelId !== 'conversation')
          throw new ApplicationError(
            'conflict',
            'Desktop delivery requires an authenticated client claim',
          );
        const { content } = input;
        if (content.type === 'text') {
          const message = await conversations.appendExternalMessage(context, {
            conversationId: call.origin.conversationId,
            messageKey: call.deliveryId,
            text: content.text,
            sourceRef: `speak:${call.origin.conversationId}:${call.origin.runId}`,
            ...(input.evidenceRefs?.length ? { evidenceRefs: input.evidenceRefs } : {}),
          });
          await options.onMessageWritten?.(
            context,
            call.origin.conversationId,
            message.messageId,
            input.reason,
          );
          return { state: 'written', messageId: message.messageId };
        }
        if (content.type === 'artifacts') {
          const value = presentArtifactsInput.parse(content.data);
          const artifacts = await conversations.presentArtifacts(
            context,
            { artifacts: artifactItems(value) },
            { origin: call.origin, callId: call.callId },
          );
          return { state: 'written', output: { artifacts } as unknown as JsonValue };
        }
        if (content.type === 'questionnaire' || content.type === 'form')
          return deliverCard(content.type, content.data, call);
        throw new ApplicationError('invalid_request', 'Unsupported conversation output');
      },
    });
  return outputs;
}
