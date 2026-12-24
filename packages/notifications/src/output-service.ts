import { createLogger } from '@hi-harness/observability';
import { createHash } from 'node:crypto';
import {
  ApplicationError,
  dataScopeKey,
  type RequestContext,
  type AttentionItem,
  type OutputInput,
  type OutputGateEvent,
  type OutputGateObserver,
  type OutputReviewCategory,
  type OutputResult,
  type OutputMessage,
  type OutputMessageQuery,
  type OutputPresence,
  type OutputContextStamp,
  type OutputService,
  type OutputChannel,
  type OutputChannelDeclaration,
  defaultOutputQuietHours,
  requireInferenceModel,
  type OutputSettings,
  type ToolOrigin,
  type JsonValue,
} from '@hi-harness/contracts';
import type { StorageService, StorageTransaction, OutputIndexQuery } from '@hi-harness/storage';
import { notificationText } from './notification-text.js';

// appendExternalMessage validates JavaScript string length, including the list markers.
const digestLimit = 32_000;
function digestBody(text: string) {
  const limit = digestLimit - 2;
  if (text.length <= limit) return text;
  // A single oversized item still owns one receipt. Never split a grapheme or a link.
  const prefix = text.slice(0, limit - 1);
  const link = prefix.lastIndexOf('[');
  // A label must end on the same line, before any unrelated bracket.
  const label = link < 0 ? undefined : /^\[[^\[\]\r\n]*\]\(/.exec(text.slice(link));
  let end =
    label && text.indexOf(')', link + label[0].length) >= prefix.length ? link : prefix.length;
  if (end === prefix.length && /\S/.test(text[end]!)) {
    // Search only the trailing token, without rescanning long runs of URL prefixes.
    let token = prefix.length;
    while (token > 0 && /\S/.test(prefix[token - 1]!)) token--;
    const url = prefix.slice(token).search(/https?:\/\//i);
    if (url >= 0) end = token + url;
  }
  const boundary = new Intl.Segmenter(undefined, { granularity: 'grapheme' })
    .segment(text)
    .containing(end);
  return text.slice(0, boundary?.index ?? end).trimEnd() + '\u2026';
}
interface DigestBatch {
  receipt?: { messageId: string; createdAt: string };
  conversationId: string;
  requestIds: string[];
  text: string;
}
function waitingDigest(r: Record) {
  return (
    !r.direct &&
    !r.mergedInto &&
    r.status === 'deferred' &&
    r.decision === 'digest' &&
    r.input.content.type === 'text' &&
    !r.input.content.purpose &&
    !!r.digestTarget &&
    !r.deliveries.length &&
    !!r.nextReviewAt &&
    !!r.expression
  );
}
interface Record extends OutputResult {
  digestKey?: string;
  digestRevision?: number;
  digestTarget?: string;
  callId: string;
  mergedVersion?: number;
  principalId: string;
  origin: ToolOrigin;
  input: OutputInput;
  createdAt: string;
  independentActions?: true;
  fingerprint: string;
  direct: boolean;
  lastDeliverableDecision?: 'inapp' | 'digest' | 'now';
  evidenceVersion: string;
  sourceKey?: string;
  obligationKey?: string;
  notifiedVersion: number;
  desktopOffer?: number;
  reservedAt?: string;
  /**
   * Conversation activity in the day after a background output was written. Presence and messages
   * cannot tell which message was visible or answered, so these never count as message exposure.
   */
  engagement?: { until: string; viewedAt?: string; messagedAt?: string; closed?: true };
}
type Engaged = Record & { engagement: NonNullable<Record['engagement']> };
const engagementWindow = 24 * 60 * 60_000;
export interface OutputFacts {
  /** A single user-visible receipt for this verified item revision in the current run. */
  receiptKey?: string;
  sourceFact?: { timestamp: string; body: JsonValue };
  deadline?: string;
  denialCode?: 'goal_background_contact';
  goalId?: string;
  direct: boolean;
  valid: boolean;
  reason?: string;
  evidence: JsonValue;
  sourceKey?: string;
  obligationKey?: string;
}
export interface OutputDependencies {
  digest?: {
    main(context: RequestContext): Promise<string>;
    append(
      context: RequestContext,
      conversationId: string,
      messageKey: string,
      text: string,
      beforeCommit: (tx: StorageTransaction) => Promise<void>,
    ): Promise<{ messageId: string; createdAt: string }>;
  };
  independentActions?(
    context: RequestContext,
    actions: NonNullable<OutputInput['actions']>,
    signal: AbortSignal,
  ): Promise<boolean>;
  reconcileConversation?(
    context: RequestContext,
    conversationId: string,
    deliveryId: string,
  ): Promise<{ messageId: string; createdAt: string } | null>;
  verifyCooldownException?(
    context: RequestContext,
    input: OutputInput,
    origin: ToolOrigin,
    at: Date,
    next: Date,
    signal: AbortSignal,
  ): Promise<boolean>;
  answeredMention?(
    context: RequestContext,
    input: OutputInput,
    origin: ToolOrigin,
    signal: AbortSignal,
    explicitOnly?: boolean,
  ): Promise<string | null>;
  onOutputGate?: OutputGateObserver;
  reviewModels?: OutputService['reviewModels'];
  storage: StorageService;
  channels?(context: RequestContext): Promise<OutputChannel[]>;
  resolve(context: RequestContext, input: OutputInput, origin: ToolOrigin): Promise<OutputFacts>;
  messages(context: RequestContext, query: OutputMessageQuery): Promise<OutputMessage[]>;
  review(
    context: RequestContext,
    input: {
      candidate: OutputInput;
      facts: JsonValue;
      previous: (OutputInput & { messageId: string; factVersion: string; sourceKey?: string })[];
      messages: OutputMessage[];
      device?: OutputPresence;
      expand(refs: string[]): Promise<OutputMessage[]>;
      signal: AbortSignal;
    },
    origin: ToolOrigin,
  ): Promise<{
    decision: 'inapp' | 'digest' | 'now' | 'suppress';
    reason: string;
    category?: OutputReviewCategory;
    reference?: string | undefined;
    quote?: string | undefined;
    model?: string;
    promptVersion?: string;
  }>;
  feedback(context: RequestContext, origin: ToolOrigin, result: OutputResult): Promise<void>;
  describe(
    context: RequestContext,
    origin: ToolOrigin,
  ): Promise<{ title: string; goalId?: string; purpose?: string }>;
  changed(context: RequestContext, origin: ToolOrigin): Promise<void>;
  schedule(context: RequestContext, key: string, at: string, callback: () => Promise<void>): void;
  cancel(context: RequestContext, key: string): void;
  now?: () => Date;
  onError(error: unknown): void;
}
const gateLog = createLogger('output-gate');
const hostReasons = new Set([
  'accepted',
  'user_request',
  'saved_confirmation',
  'authorized_destination',
  'proposal_requires_main',
  'isolated_output',
  'goal_inactive',
  'item_not_found',
  'task_resolved',
  'human_task_proposal',
  'item_muted',
  'interactive_output_requires_user_request',
  'quiet_or_budget',
  'expired',
  'item_changed',
  'context_changed',
  'conversation_changed',
  'context_unavailable',
  'review_unavailable',
  'already_viewing',
  'source_reply_confirmed',
  'channel_unavailable_or_unauthorized',
]);
// Free-form review reasons may quote a conversation. The scoped ledger retains the original.
function reasonCode(reason: string, fallback: string) {
  return hostReasons.has(reason) ? reason : fallback;
}
const collection = 'output-requests';
const desktopPreview = (text: string) => notificationText(text, 160);
const defaults: OutputSettings = {
  reviewModel: null,
  dailyLimit: 12,
  cooldownMinutes: 5,
  quietEnabled: true,
  ...defaultOutputQuietHours,
  mutedItems: [],
};
const hash = (value: unknown) => createHash('sha256').update(JSON.stringify(value)).digest('hex');
const key = (context: RequestContext, id: string) => `${dataScopeKey(context.scope)}:output:${id}`;
function result(record: Record): OutputResult {
  const {
    digestKey: _digestKey,
    digestRevision: _digestRevision,
    digestTarget: _digestTarget,
    callId: _callId,
    principalId: _p,
    origin: _o,
    input: _i,
    createdAt: _c,
    independentActions: _independentActions,
    fingerprint: _f,
    direct: _d,
    notifiedVersion: _n,
    desktopOffer: _desktopOffer,
    reservedAt: _r,

    lastDeliverableDecision: _last,
    evidenceVersion: _e,
    sourceKey: _sourceKey,
    obligationKey: _obligation,
    mergedVersion: _mergedVersion,
    engagement: _engagement,
    ...view
  } = record;
  if (view.expression)
    view.expression = { ...view.expression, preview: desktopPreview(view.expression.preview) };
  return view;
}
function storedSettings(value?: Partial<OutputSettings>): OutputSettings {
  const { customCooldown: _custom, ...preferences } = (value ?? {}) as Partial<OutputSettings> & {
    customCooldown?: boolean;
  };
  const settings = { ...defaults, ...preferences };
  if (
    value?.quietEnabled === undefined &&
    settings.quietStart === settings.quietEnd &&
    settings.quietStartMinute === settings.quietEndMinute
  )
    settings.quietEnabled = false;
  return settings;
}
function digestTime(at: Date) {
  const next = new Date(at);
  next.setHours(18, 0, 0, 0);
  if (next <= at) next.setDate(next.getDate() + 1);
  return next.toISOString();
}
function nextWindow(now: Date, settings: OutputSettings): Date | undefined {
  if (!settings.quietEnabled) return;
  const minute = now.getHours() * 60 + now.getMinutes();
  const start = settings.quietStart * 60 + settings.quietStartMinute;
  const end = settings.quietEnd * 60 + settings.quietEndMinute;
  if (!(start > end ? minute >= start || minute < end : minute >= start && minute < end)) return;
  const next = new Date(now);
  next.setHours(settings.quietEnd, settings.quietEndMinute, 0, 0);
  if (next <= now && minute < end) {
    // setHours chooses the earlier occurrence of a repeated local time. If we are
    // already in the later occurrence, use its offset before advancing a day.
    const repeated = new Date(
      +next + (now.getTimezoneOffset() - next.getTimezoneOffset()) * 60_000,
    );
    if (
      repeated > now &&
      repeated.getHours() === settings.quietEnd &&
      repeated.getMinutes() === settings.quietEndMinute
    )
      return repeated;
  }
  if (next <= now) next.setDate(next.getDate() + 1);
  return next;
}
function projectActions(
  actions: NonNullable<OutputInput['actions']>,
  known: NonNullable<OutputResult['actionOutcomes']>,
  at: number,
) {
  const outcomes = [...known];
  const remaining = actions.filter((action) => {
    if (known.some((o) => o.id === action.id)) return false;
    if (!action.latestUsefulAt || Date.parse(action.latestUsefulAt) > at) return true;
    outcomes.push({ id: action.id, state: 'expired' });
    return false;
  });
  return {
    outcomes,
    text: remaining.map((a) => a.text).join('\n\n'),
    empty: !remaining.length,
    reply: remaining.length ? null : (outcomes.find((o) => o.replyId)?.replyId ?? null),
  };
}
function earliestReview(
  next: Date,
  now: Date,
  input: OutputInput,
  outcomes?: OutputResult['actionOutcomes'],
  hostDeadline?: string,
) {
  const outstanding = outcomes
    ? (input.actions?.filter((a) => !outcomes.some((o) => o.id === a.id)) ?? [])
    : [];
  const dates = [input.latestUsefulAt, ...outstanding.map((a) => a.latestUsefulAt)];
  if (hostDeadline && Date.parse(hostDeadline) > +now) dates.push(hostDeadline);
  const nextTime = dates.reduce<number>(
    (at, date) => (date ? Math.min(at, Date.parse(date)) : at),
    +next,
  );
  return new Date(Math.max(+now, nextTime)).toISOString();
}
async function nextEligibleAt(
  t: StorageTransaction,
  principalId: string,
  exceptId: string,
  current: Date,
  settings: OutputSettings,
  deadline?: string,
  defaultCooldown = false,
  verifiedImmediate = false,
) {
  const midnight = new Date(current);
  midnight.setHours(0, 0, 0, 0);
  const cooldownMs = settings.cooldownMinutes * 60_000;
  const since = new Date(Math.min(+midnight, +current - cooldownMs)).toISOString();
  const records = await t.outputReservations(principalId, since, exceptId);
  let next = nextWindow(current, settings);
  let reason: NonNullable<Record['deferReason']> = 'quiet_hours';
  const spent = records.filter((at) => at >= midnight.toISOString()).length;
  if (spent >= settings.dailyLimit) {
    const day = new Date(current);
    day.setDate(day.getDate() + 1);
    day.setHours(0, 0, 0, 0);
    if (!next || day > next) {
      next = day;
      reason = 'daily_limit';
    }
  }
  if (cooldownMs && records[0]) {
    const cooldown = new Date(Date.parse(records[0]) + cooldownMs);
    const missesWindow =
      defaultCooldown &&
      deadline &&
      Date.parse(deadline) > +current &&
      Date.parse(deadline) <= +cooldown;
    if (
      !(defaultCooldown && verifiedImmediate) &&
      !missesWindow &&
      cooldown > current &&
      (!next || cooldown > next)
    ) {
      next = cooldown;
      reason = 'cooldown';
    }
  }
  return next ? { at: nextWindow(next, settings) ?? next, reason } : undefined;
}
export function createOutputService(deps: OutputDependencies): OutputService {
  const now = deps.now ?? (() => new Date());
  const channels = new Map<string, OutputChannel>();
  const claiming = new Map<string, Promise<void>>();
  const jobs = new Map<string, Promise<void>>();
  // Queue request IDs before fetching their messages or starting a model deadline.
  let busySlots = 0;
  const waiters = new Set<() => void>();
  async function backgroundSlot<T>(run: () => Promise<T>) {
    if (busySlots < 2) busySlots++;
    else await new Promise<void>((resolve) => waiters.add(resolve));
    try {
      return await run();
    } finally {
      const next = waiters.values().next().value;
      if (next) {
        waiters.delete(next);
        next();
      } else busySlots--;
    }
  }
  const scheduled = new Map<string, RequestContext>();
  const controllers = new Set<AbortController>();
  const presence = new Map<string, Map<string, OutputPresence>>();
  const presenceKey = (ctx: RequestContext) =>
    JSON.stringify([dataScopeKey(ctx.scope), ctx.principalId, ctx.delegationRef]);
  function device(context: RequestContext, r: Record) {
    const devices = presence.get(presenceKey(context));
    if (!devices) return;
    const fresh = [...devices.values()].filter((p) => +now() - p.observedAt <= 90_000);
    return fresh.sort(
      (a, b) => Number(viewing(b, r)) - Number(viewing(a, r)) || b.observedAt - a.observedAt,
    )[0];
  }
  function viewing(p: OutputPresence | undefined, r: Record) {
    return (
      !!p?.foreground &&
      p.active &&
      (p.conversationId === (r.digestTarget ?? r.origin.conversationId) ||
        (r.input.itemRef?.type === 'task' && p.taskId === r.input.itemRef.id))
    );
  }
  async function snapshot(context: RequestContext, r: Record, facts: OutputFacts) {
    const excludeMessageId = r.deliveries.find((d) => d.channelId === 'conversation')?.messageId;
    let messages: OutputMessage[] = [];
    let available = true;
    try {
      messages = await deps.messages(context, {
        conversationId: r.origin.conversationId,
        ...(facts.goalId ? { goalId: facts.goalId } : {}),
        ...(excludeMessageId ? { excludeMessageId } : {}),
        refs: r.input.evidenceRefs ?? [],
      });
    } catch (error) {
      available = false;
      deps.onError(error);
    }
    const d = device(context, r);
    const stamp: OutputContextStamp = {
      messageVersion: available ? hash(messages) : 'unavailable',
      messageRefs: messages.map((m) => m.messageId),
      observedAt: now().toISOString(),
      ...(d ? { device: d } : {}),
    };
    return { messages, stamp, available };
  }
  async function indexed(t: StorageTransaction, ctx: RequestContext, q: OutputIndexQuery) {
    const ids = await t.outputIds(ctx.principalId, q);
    return ids.length ? (await t.getMany<Record>(collection, ids)).map((row) => row.value) : [];
  }
  async function attentionSources(
    t: StorageTransaction,
    ctx: RequestContext,
    projected: AttentionItem[],
  ) {
    const records = await indexed(t, ctx, { kind: 'attention' });
    const published = new Set(
      records.filter((r) => r.deliveries.some((d) => d.messageId)).map((r) => r.origin.runId),
    );
    // A confirmed conversation write stays unread during cooldown and re-review, even if
    // its conversation checkpoint rolls over. Only replace the matching message copy.
    const silent = new Map<string, ToolOrigin>();
    for (const r of await indexed(t, ctx, { kind: 'pendingText' })) {
      const messageId = r.deliveries.find(
        (d) => d.channelId === 'conversation' && d.state === 'written',
      )?.messageId;
      if (!messageId) continue;
      silent.set(messageId, r.origin);
      records.push(r);
    }
    if (silent.size) records.sort((a, b) => b.createdAt.localeCompare(a.createdAt));
    const remaining = projected.filter((item) => {
      if (item.kind !== 'result' || !item.runId) return true;
      if (published.has(item.runId)) return false;
      const origin = item.messageId && silent.get(item.messageId);
      return (
        !origin || origin.runId !== item.runId || origin.conversationId !== item.conversationId
      );
    });
    // Conversation writes can precede desktop eligibility or outlive the recent output window.
    // Check only the remaining result runs, in the same transaction as the desktop offers.
    const runIds = remaining.flatMap((item) =>
      item.kind === 'result' && item.runId ? [item.runId] : [],
    );
    if (!runIds.length) return { records, remaining };
    const candidates = await indexed(t, ctx, { kind: 'textByRun', runIds });
    const managed = (item: AttentionItem) =>
      candidates.some(
        (r) =>
          r.origin.runId === item.runId &&
          r.origin.conversationId === item.conversationId &&
          r.deliveries.some(
            (d) =>
              d.channelId === 'conversation' &&
              (d.state === 'unknown_outcome' ||
                (d.state === 'written' && d.messageId && d.messageId === item.messageId)),
          ),
      );
    return {
      records,
      remaining: remaining.filter((item) => item.kind !== 'result' || !managed(item)),
    };
  }
  async function runReview(
    ctx: RequestContext,
    r: Record,
    facts: OutputFacts,
    latest: Awaited<ReturnType<typeof snapshot>>,
  ) {
    if (!latest.available)
      return {
        decision: 'inapp' as const,
        reason: 'context_unavailable',
        reviewSource: 'context_unavailable',
      };
    const item = r.input.itemRef;
    const previous = await tx(ctx, async (t) => {
      const scoped = await indexed(t, ctx, {
        kind: 'history',
        item: item ? `${item.type}:${item.id}` : 'conversation:' + r.origin.conversationId,
      });
      const related =
        r.input.reason === 'update'
          ? (await indexed(t, ctx, { kind: 'attention' }))
              .filter((x) => x.origin.conversationId === r.origin.conversationId)
              .slice(0, 5)
          : [];
      return [...new Map([...scoped, ...related].map((x) => [x.requestId, x])).values()]
        .filter((x) => x.requestId !== r.requestId)
        .flatMap((x) => {
          const delivery = x.deliveries.find(
            (d) => d.channelId === 'conversation' && d.state === 'written' && d.messageId,
          );
          if (!delivery?.messageId) return [];
          return [
            {
              ...x.input,
              ...(x.sourceKey && { sourceKey: x.sourceKey }),
              messageId: delivery.messageId,
              factVersion: x.evidenceVersion,
              ...(x.expression && {
                content: { type: 'text' as const, text: x.expression.conversation },
              }),
            },
          ];
        });
    });
    async function expand(refs: string[]) {
      const allowed = refs.filter((id) => latest.stamp.messageRefs.includes(id));
      if (!allowed.length || refs.length > 2 || allowed.length !== refs.length)
        throw new Error('invalid_output_reference');
      const rows = await deps.messages(ctx, {
        conversationId: r.origin.conversationId,
        ...(facts.goalId ? { goalId: facts.goalId } : {}),
        refs: allowed,
      });
      latest.stamp.expandedRefs = allowed;
      return rows.filter((m) => allowed.includes(m.messageId));
    }
    if (closed)
      return {
        decision: 'inapp' as const,
        reason: 'review_unavailable',
        reviewSource: 'review_unavailable',
      };
    const controller = new AbortController();
    controllers.add(controller);
    const timer = setTimeout(() => controller.abort(), 15_000);
    try {
      const verdict = await Promise.race([
        deps.review(
          ctx,
          {
            candidate: r.input,
            facts: facts.sourceFact
              ? { item: facts.evidence, source: facts.sourceFact }
              : facts.evidence,
            previous,
            messages: latest.messages,
            ...(latest.stamp.device ? { device: latest.stamp.device } : {}),
            signal: controller.signal,
            expand,
          },
          r.origin,
        ),
        new Promise<never>((_, reject) =>
          controller.signal.addEventListener(
            'abort',
            () => reject(new Error('output_review_timeout')),
            { once: true },
          ),
        ),
      ]);
      if (!['inapp', 'digest', 'now', 'suppress'].includes(verdict.decision) || !verdict.reason)
        throw new Error('invalid_output_review');
      if (
        verdict.decision === 'suppress' &&
        ['duplicate', 'no_new_information', 'already_resolved'].includes(verdict.category ?? '')
      ) {
        const quote = verdict.quote?.trim();
        const previousDelivery = previous.find(
          (p) =>
            p.messageId === verdict.reference &&
            p.content.type === 'text' &&
            quote &&
            p.content.text.includes(quote),
        );
        const sameItem =
          r.input.itemRef &&
          previousDelivery?.itemRef?.type === r.input.itemRef.type &&
          previousDelivery.itemRef.id === r.input.itemRef.id;
        const sameSource =
          sameItem ||
          !!(
            r.input.recheck &&
            previousDelivery?.recheck?.messageId === r.input.recheck.messageId &&
            previousDelivery.recheck.sourceApp === r.input.recheck.sourceApp
          ) ||
          !!r.input.evidenceRefs?.some(
            (id) =>
              latest.stamp.messageRefs.includes(id) && previousDelivery?.evidenceRefs?.includes(id),
          ) ||
          (!!facts.sourceKey && facts.sourceKey === previousDelivery?.sourceKey);
        const anchorTime = facts.sourceFact
          ? Date.parse(facts.sourceFact.timestamp)
          : facts.evidence &&
              typeof facts.evidence === 'object' &&
              'timestamp' in facts.evidence &&
              typeof facts.evidence.timestamp === 'string'
            ? Date.parse(facts.evidence.timestamp)
            : undefined;
        const quotedUser = latest.messages.find(
          (m) =>
            (anchorTime === undefined || Date.parse(m.createdAt) >= anchorTime) &&
            m.role === 'user' &&
            m.messageId === verdict.reference &&
            quote &&
            m.text.includes(quote),
        );
        const linkTargets =
          r.input.content.type === 'text'
            ? (r.input.content.text.match(/https?:\/\/[^\s<>）)]+/g) ?? [])
            : [];
        const newLink =
          previousDelivery?.content.type === 'text' &&
          linkTargets.some(
            (url) => !(previousDelivery.content as { text: string }).text.includes(url),
          );
        const verified =
          verdict.category === 'already_resolved'
            ? quotedUser
            : sameSource &&
              !newLink &&
              previousDelivery &&
              (verdict.category !== 'no_new_information' ||
                previousDelivery.factVersion === r.evidenceVersion);
        if (!verified || !verdict.reference || !quote)
          return {
            ...verdict,
            decision:
              r.lastDeliverableDecision ??
              (r.decision === 'now' || r.decision === 'digest' ? r.decision : ('inapp' as const)),
            reason: 'unverified_suppression',
            reviewSource: 'unverified_suppression',
          };
        return {
          ...verdict,
          reviewEvidence: { reference: verdict.reference, quote, factVersion: r.evidenceVersion },
          reviewSource: 'model_review',
        };
      }
      return { ...verdict, reviewSource: 'model_review' };
    } catch (error) {
      if (!closed) deps.onError(error);
      return {
        decision: r.lastDeliverableDecision ?? ('inapp' as const),
        reason: 'review_unavailable',
        reviewSource: 'review_unavailable',
      };
    } finally {
      clearTimeout(timer);
      controllers.delete(controller);
    }
  }
  function report(
    context: RequestContext,
    r: Pick<Record, 'requestId' | 'createdAt' | 'origin' | 'input' | 'direct' | 'version'>,
    fields: Pick<
      OutputGateEvent,
      | 'phase'
      | 'status'
      | 'reason_code'
      | 'decision'
      | 'merged_into'
      | 'desktop_state'
      | 'desktop_reason'
      | 'review_category'
      | 'first_now_at'
      | 'next_review_at'
      | 'planned_wake_at'
      | 'wake_source'
      | 'last_presence_at'
      | 'actual_wake_at'
      | 'written_at'
      | 'desktop_accepted_at'
      | 'latest_useful_at'
      | 'action_deadlines'
      | 'defer_reason'
      | 'reviewer_model'
      | 'prompt_version'
      | 'conversation_viewed_at'
      | 'conversation_message_at'
    >,
  ) {
    const event: OutputGateEvent = {
      event_time: +now(),
      requested_at: Date.parse(r.createdAt),
      request_id: r.requestId,
      agent_id: context.scope.agentId,
      conversation_id: r.origin.conversationId,
      run_id: r.origin.runId,
      trigger_kind: r.origin.trigger?.kind ?? 'unknown',
      content_type: r.input.content.type,
      item_type: r.input.itemRef?.type ?? 'none',
      version: r.version,
      direct: r.direct,
      ...fields,
    };
    gateLog.info('output.gate', { ...event });
    if (deps.onOutputGate) {
      void (async () => {
        let state: 'accepted' | 'failed' = 'accepted';
        try {
          await deps.onOutputGate!(context, event);
        } catch {
          state = 'failed';
          gateLog.warn('output.gate_report_failed', { request_id: event.request_id });
        }
        if (event.phase !== 'outcome' || closed) return;
        await tx(context, async (t) => {
          const row = await t.get<Record>(collection, r.requestId);
          if (!row || (row.value.outcomeReport?.version ?? 0) > event.version) return;
          row.value.outcomeReport = { version: event.version, state, at: now().toISOString() };
          await t.put(collection, {
            id: r.requestId,
            expectedRevision: row.revision,
            value: row.value,
          });
        });
      })().catch(deps.onError);
    }
  }
  async function evaluate(
    ctx: RequestContext,
    r: Record,
    facts: OutputFacts,
    latest: Awaited<ReturnType<typeof snapshot>>,
    phase: 'review' | 'claim_review',
  ) {
    const review: Awaited<ReturnType<OutputDependencies['review']>> & {
      reviewSource: string;
      reviewEvidence?: OutputResult['reviewEvidence'];
    } = await runReview(ctx, r, facts, latest);
    if (!closed)
      report(ctx, r, {
        phase,
        status: r.status,
        decision: review.decision,
        reason_code: review.reviewSource,
        ...(review.category && { review_category: review.category }),
        ...(review.model && {
          reviewer_model: /^[a-zA-Z0-9._/-]{1,160}$/.test(review.model) ? review.model : 'custom',
        }),
        ...(review.promptVersion && { prompt_version: review.promptVersion }),
      });
    return review;
  }
  let closed = false;
  const tx = <T>(context: RequestContext, fn: (t: StorageTransaction) => Promise<T>) =>
    deps.storage.transaction(context, fn);
  async function read(context: RequestContext, id: string) {
    return tx(context, async (t) => {
      const row = await t.get<Record>(collection, id);
      if (!row || row.value.principalId !== context.principalId)
        throw new ApplicationError('not_found', 'Output request not found');
      return row.value;
    });
  }
  async function update(context: RequestContext, id: string, change: (r: Record) => void | false) {
    return tx(context, async (t) => {
      const row = await t.get<Record>(collection, id);
      if (!row || row.value.principalId !== context.principalId)
        throw new ApplicationError('not_found', 'Output request not found');
      const r = row.value;
      if (change(r) === false) return r;
      r.version++;
      await t.put(collection, { id, expectedRevision: row.revision, value: r });
      return r;
    });
  }
  async function publish(context: RequestContext, r: Record) {
    if (!r.mergedInto && r.notifiedVersion < r.version) {
      const desktop = r.deliveries.find((d) =>
        ['desktop', 'desktop_notification', 'companion_bubble'].includes(d.channelId),
      );
      report(context, r, {
        phase: 'outcome',
        status: r.status,
        reason_code:
          (r.status === 'deferred' && r.deferReason) ||
          reasonCode(r.reason, r.reviewReason ? 'model_review' : 'host_policy'),
        ...(r.decision && { decision: r.decision }),
        ...(r.firstNowAt && { first_now_at: r.firstNowAt }),
        ...(r.plannedWakeAt && { planned_wake_at: r.plannedWakeAt }),
        ...(r.nextReviewAt && { next_review_at: r.nextReviewAt }),
        ...(r.wakeSource && { wake_source: r.wakeSource }),
        ...(r.lastPresenceAt && { last_presence_at: r.lastPresenceAt }),
        ...(r.lastWakeAt && { actual_wake_at: r.lastWakeAt }),
        ...(r.writtenAt && { written_at: r.writtenAt }),
        ...(r.desktopAcceptedAt && { desktop_accepted_at: r.desktopAcceptedAt }),
        ...(r.input.latestUsefulAt && { latest_useful_at: r.input.latestUsefulAt }),
        ...(r.input.actions && {
          action_deadlines: r.input.actions.flatMap((a) =>
            a.latestUsefulAt ? [a.latestUsefulAt] : [],
          ),
        }),
        ...(r.deferReason && { defer_reason: r.deferReason }),
        ...(r.sourceReplyId && { review_category: 'already_resolved' as const }),
        ...(desktop && { desktop_state: desktop.state }),
        ...(desktop?.reason && { desktop_reason: reasonCode(desktop.reason, 'model_review') }),
      });
    }
    await deps.changed(context, r.origin);
    if (r.notifiedVersion < r.version)
      try {
        await deps.feedback(context, r.origin, result(r));
        await tx(context, async (t) => {
          const row = await t.get<Record>(collection, r.requestId);
          if (row)
            await t.put(collection, {
              id: r.requestId,
              expectedRevision: row.revision,
              value: {
                ...row.value,
                notifiedVersion: Math.max(row.value.notifiedVersion, r.version),
              },
            });
        });
      } catch (error) {
        deps.onError(error);
        if (!closed) {
          const retryKey = key(context, r.requestId) + ':feedback';
          scheduled.set(retryKey, context);
          deps.schedule(context, retryKey, new Date(+now() + 30_000).toISOString(), async () => {
            scheduled.delete(retryKey);
            await publish(context, await read(context, r.requestId));
          });
        }
      }
    if (!r.mergedInto) {
      let after = '';
      for (;;) {
        const merged = await tx(context, async (t) => {
          const ids = await t.outputIds(context.principalId, {
            kind: 'children',
            parent: r.requestId,
            after,
          });
          const rows = ids.length ? await t.getMany<Record>(collection, ids) : [];
          const changed: Record[] = [];
          for (const row of rows) {
            const duplicate = row.value;
            if ((duplicate.mergedVersion ?? 0) >= r.version) continue;
            const { requestId: _id, version: _version, ...outcome } = result(r);
            delete duplicate.nextReviewAt;
            delete duplicate.output;
            delete duplicate.decision;
            delete duplicate.context;
            delete duplicate.expression;
            Object.assign(duplicate, outcome, {
              mergedVersion: r.version,
              version: duplicate.version + 1,
            });
            await t.put(collection, {
              id: duplicate.requestId,
              expectedRevision: row.revision,
              value: duplicate,
            });
            changed.push(duplicate);
          }
          return { changed, last: ids.at(-1) };
        });
        for (const duplicate of merged.changed) await publish(context, duplicate);
        if (!merged.last) break;
        after = merged.last;
      }
    }
  }
  async function finish(context: RequestContext, id: string, change: (r: Record) => void | false) {
    let changed = false;
    const r = await update(context, id, (row) => {
      changed = change(row) !== false;
      if (!changed) return false;
      if (
        ['expired', 'cancelled', 'failed', 'suppressed'].includes(row.status) &&
        row.deliveries.some((d) => d.channelId === 'conversation' && d.state === 'written')
      ) {
        // A deferred desktop notification can end after its conversation copy was written.
        row.deliveries.push({
          channelId: 'desktop',
          deliveryId: hash([id, 'desktop']),
          state: 'suppressed',
          reason: row.reason,
        });
        row.status = 'written';
        delete row.nextReviewAt;
        delete row.reservedAt;
      }
      if (row.status === 'written' && !row.direct && row.writtenAt && !row.engagement)
        row.engagement = {
          until: new Date(Date.parse(row.writtenAt) + engagementWindow).toISOString(),
          ...(viewing(device(context, row), row) && { viewedAt: now().toISOString() }),
        };
    });
    if (!changed) return r;
    await publish(context, r);
    // Analytics never blocks delivery; a window without a timer is closed on the next resume.
    if (r.engagement && !r.engagement.closed)
      try {
        watchEngagement(context, r);
      } catch (error) {
        deps.onError(error);
      }
    return r;
  }
  const observing = new Set<Promise<void>>();
  function track(work: Promise<void>) {
    const job: Promise<void> = work.catch(deps.onError).finally(() => observing.delete(job));
    observing.add(job);
  }
  // The attention index stops at 100 records. Keep the active digest members separately
  // so a large batch can restore every analytics window without scanning output history.
  type DigestWindow = { until: number; ids: string[] };
  const digestWindows = 'output-digest-windows';
  async function engagementIds(
    t: StorageTransaction,
    context: RequestContext,
    includeExpired = false,
  ) {
    const ids = await t.outputIds(context.principalId, { kind: 'attention' });
    const row = await t.get<DigestWindow[]>(digestWindows, hash(context.principalId));
    if (!row) return ids;
    const active = row.value.filter((w) => includeExpired || w.until > +now());
    return [...new Set([...ids, ...active.flatMap((w) => w.ids)])];
  }

  /** Engagement is analytics: it changes no version, delivery or receipt of the request. */
  async function engage(
    context: RequestContext,
    ids: string[] | 'attention',
    decide: (open: Engaged[]) => void,
  ) {
    const ended = await tx(context, async (t) => {
      const rows = (
        await t.getMany<Record>(
          collection,
          ids === 'attention' ? await engagementIds(t, context, decide === expire) : ids,
        )
      ).filter((row) => row.value.engagement && !row.value.engagement.closed);
      const before = rows.map((row) => JSON.stringify(row.value.engagement));
      decide(rows.map((row) => row.value as Engaged));
      const done: Engaged[] = [];
      for (const [i, row] of rows.entries()) {
        const r = row.value as Engaged;
        if (JSON.stringify(r.engagement) === before[i]) continue;
        await t.put(collection, { id: r.requestId, expectedRevision: row.revision, value: r });
        if (r.engagement.closed) done.push(r);
      }
      return done;
    });
    for (const { engagement: e, ...r } of ended)
      report(context, r, {
        phase: 'engagement',
        status: r.status,
        reason_code: e.messagedAt
          ? 'conversation_message'
          : e.viewedAt
            ? 'conversation_viewed'
            : 'no_conversation_activity',
        ...(r.decision && { decision: r.decision }),
        ...(r.writtenAt && { written_at: r.writtenAt }),
        ...(e.viewedAt && { conversation_viewed_at: e.viewedAt }),
        ...(e.messagedAt && { conversation_message_at: e.messagedAt }),
      });
  }
  function expire(open: Engaged[]) {
    for (const { engagement: e } of open) if (Date.parse(e.until) <= +now()) e.closed = true;
  }
  function watchEngagement(context: RequestContext, r: Record) {
    if (closed) return;
    const id = key(context, r.requestId) + ':engagement';
    scheduled.set(id, context);
    deps.schedule(context, id, r.engagement!.until, async () => {
      scheduled.delete(id);
      await engage(context, [r.requestId], expire);
    });
  }
  function schedule(context: RequestContext, r: Record) {
    if (!r.nextReviewAt || closed) return;
    const id = key(context, r.requestId);
    scheduled.set(id, context);
    deps.schedule(context, id, r.nextReviewAt, async () => {
      scheduled.delete(id);
      await jobs.get(id);
      await start(context, r.requestId, false, 'timer');
    });
  }
  async function boundedSourceCheck<T>(
    requestId: string,
    check: (signal: AbortSignal) => Promise<T>,
  ) {
    const controller = new AbortController();
    const { signal } = controller;
    controllers.add(controller);
    const timer = setTimeout(() => controller.abort(), 8000);
    try {
      return await Promise.race([
        check(signal),
        new Promise<never>((_, reject) =>
          signal.addEventListener('abort', () => reject(signal.reason), { once: true }),
        ),
      ]);
    } catch {
      if (!closed) gateLog.warn('output.source_recheck_unavailable', { request_id: requestId });
      return null;
    } finally {
      clearTimeout(timer);
      controllers.delete(controller);
    }
  }
  async function answeredMention(context: RequestContext, r: Record) {
    if (
      r.direct ||
      !(
        r.input.reason === 'mention_needs_reply' ||
        (r.input.reason === 'update' &&
          (r.input.itemRef?.type === 'event' || r.origin.trigger?.kind === 'event'))
      ) ||
      r.input.content.type !== 'text' ||
      r.input.content.purpose ||
      !deps.answeredMention
    )
      return null;
    return boundedSourceCheck(r.requestId, (signal) =>
      deps.answeredMention!(context, r.input, r.origin, signal, !!r.digestTarget),
    );
  }

  async function remainingActions(context: RequestContext, r: Record, alreadyWritten: boolean) {
    const input = r.input;
    if (!input.actions || r.direct || input.content.type !== 'text' || input.content.purpose)
      return {
        reply: await answeredMention(context, r),
        outcomes: undefined,
        text: undefined,
        empty: false,
      };
    const actions = input.actions;
    // Recompose only when every byte of the original is accounted for by independent paragraphs.
    if (
      actions.map((a) => a.text).join('\n\n') !== input.content.text ||
      new Set(actions.map((a) => a.id)).size !== actions.length
    )
      return { reply: null, outcomes: undefined, text: undefined, empty: false };
    if (!r.independentActions) {
      if (r.digestTarget)
        return { reply: null, outcomes: undefined, text: undefined, empty: false };
      if (
        !deps.independentActions ||
        !(await boundedSourceCheck(r.requestId, (signal) =>
          deps.independentActions!(context, actions, signal),
        ))
      )
        return { reply: null, outcomes: undefined, text: undefined, empty: false };
      // The original input is immutable; this check concerns only its paragraph boundaries.
      await update(context, r.requestId, (v) => {
        v.independentActions = true;
      });
    }
    const decided = await Promise.all(
      actions.map(async (action) => {
        const prior = alreadyWritten && r.actionOutcomes?.find((a) => a.id === action.id);
        if (prior) return prior;
        if (action.latestUsefulAt && Date.parse(action.latestUsefulAt) <= +now())
          return { id: action.id, state: 'expired' as const };
        if (action.action === 'deliver') return;
        const scoped: OutputInput = {
          ...input,
          actions: [action],
          reason: 'mention_needs_reply',
          content: { type: 'text', text: action.text },
        };
        if (action.recheck) scoped.recheck = action.recheck;
        const replyId = await answeredMention(context, { ...r, input: scoped });
        if (replyId) return { id: action.id, state: 'answered' as const, replyId };
      }),
    );
    return projectActions(
      actions,
      decided.filter((o) => o !== undefined),
      +now(),
    );
  }
  const digestJobs = new Map<string, Promise<void>>();
  async function flushDigest(context: RequestContext, trigger: Record) {
    const owner = hash([dataScopeKey(context.scope), context.principalId]);
    const previous = digestJobs.get(owner);
    const work = (async () => {
      await previous;
      if (closed) return;
      const current = await read(context, trigger.requestId);
      if (!waitingDigest(current) || Date.parse(current.nextReviewAt!) > +now()) return;
      try {
        await drainDigests(context, +now());
      } catch (error) {
        deps.onError(error);
        schedule(context, { ...current, nextReviewAt: new Date(+now() + 30000).toISOString() });
      }
    })();
    digestJobs.set(owner, work);
    try {
      await work;
    } finally {
      if (digestJobs.get(owner) === work) digestJobs.delete(owner);
    }
  }

  // Walk each due ID once. A one-shot timer can belong to any page in the scan.
  async function drainDigests(context: RequestContext, cutoff: number) {
    if (!deps.digest || !deps.reconcileConversation) throw new Error('output_digest_unavailable');
    const batches = 'output-digests';
    const superseded = new Error('output_digest_superseded');
    function matches(current: Record, member: Record) {
      return (
        waitingDigest(current) &&
        current.version === member.version &&
        current.digestKey === member.digestKey &&
        current.digestRevision === member.digestRevision
      );
    }
    async function settle(
      batch: DigestBatch,
      deliveryId: string,
      receipt: { messageId: string; createdAt: string },
    ) {
      if (!batch.receipt) {
        await tx(context, async (t) => {
          const row = await t.get<DigestBatch>(batches, deliveryId);
          if (!row) throw new Error('missing_output_digest');
          if (row.value.receipt) return;
          const id = hash(context.principalId);
          const windows = await t.get<DigestWindow[]>(digestWindows, id);
          const active = (windows?.value ?? []).filter((w) => w.until > +now());
          active.push({
            until: Date.parse(receipt.createdAt) + engagementWindow,
            ids: batch.requestIds,
          });
          await t.put(digestWindows, {
            id,
            expectedRevision: windows?.revision ?? null,
            value: active,
          });
          await t.put(batches, {
            id: deliveryId,
            expectedRevision: row.revision,
            value: { ...row.value, receipt },
          });
        });
      }
      for (const id of batch.requestIds) {
        if (closed) return;
        await finish(context, id, (v) => {
          // Compare and settle under the same transaction when two hosts reconcile together.
          if (!waitingDigest(v) || v.digestKey !== deliveryId) return false;
          v.status = 'written';
          v.writtenAt = receipt.createdAt;
          v.deliveries = [
            {
              channelId: 'conversation',
              deliveryId,
              state: 'written',
              messageId: receipt.messageId,
            },
          ];
          delete v.nextReviewAt;
          delete v.deferReason;
        });
      }
    }

    const digest = deps.digest;
    const reconcile = deps.reconcileConversation;
    const settings = await service.settings(context);
    function finishPending(member: Record, change: (v: Record) => void) {
      return finish(context, member.requestId, (v) => {
        if (!matches(v, member)) return false;
        change(v);
      });
    }
    async function postpone(rows: Record[], quiet: Date) {
      for (const r of rows) {
        const postponed = await finishPending(r, (v) => {
          v.nextReviewAt = quiet.toISOString();
          v.deferReason = 'quiet_hours';
        });
        if (waitingDigest(postponed)) schedule(context, postponed);
      }
    }
    const quiet = nextWindow(now(), settings);
    async function retry(rows: Record[], error: unknown) {
      // A recovering host can stop after revocation. Keep a bounded fallback for pending rows.
      if (error !== superseded) deps.onError(error);
      const retryAt = new Date(+now() + 30_000).toISOString();
      for (const row of rows) {
        const latest = await read(context, row.requestId);
        if (waitingDigest(latest)) {
          schedule(
            context,
            latest.nextReviewAt! > retryAt ? latest : { ...latest, nextReviewAt: retryAt },
          );
        }
      }
    }

    async function check(r: Record) {
      if (quiet) {
        await postpone([r], quiet);
        return false;
      }
      if (r.input.latestUsefulAt && Date.parse(r.input.latestUsefulAt) <= +now()) {
        await expireMember(r);
        return false;
      }
      const facts = await deps.resolve(context, r.input, r.origin);
      const item = r.input.itemRef;
      const muted = item && settings.mutedItems.includes(item.type + ':' + item.id);
      if (
        !facts.valid ||
        hash(facts.evidence) !== r.evidenceVersion ||
        facts.obligationKey !== r.obligationKey ||
        facts.sourceKey !== r.sourceKey ||
        muted
      ) {
        await finishPending(r, (v) => {
          v.status = muted ? 'suppressed' : 'cancelled';
          v.reason = muted ? 'item_muted' : 'item_changed';
          delete v.nextReviewAt;
        });
        return false;
      }
      const parts = await remainingActions(context, r, true);
      if (parts.outcomes) r.actionOutcomes = parts.outcomes;
      if (parts.reply) {
        await finishPending(r, (v) => {
          v.status = 'suppressed';
          v.reason = 'source_reply_confirmed';
          v.sourceReplyId = parts.reply!;
          if (parts.outcomes) v.actionOutcomes = parts.outcomes;
          delete v.nextReviewAt;
        });
        return false;
      }
      if (parts.empty) {
        await expireMember(r);
        return false;
      }
      setBody(r, parts.text ?? r.expression!.conversation);
      return true;
    }

    function setBody(r: Record, text: string) {
      const conversation = digestBody(text);
      r.expression = {
        version: r.expression!.version,
        conversation,
        preview: desktopPreview(conversation),
      };
    }
    async function expireMember(r: Record) {
      await finishPending(r, (v) => {
        v.status = 'expired';
        v.reason = 'expired';
        if (r.actionOutcomes) v.actionOutcomes = r.actionOutcomes;
        delete v.nextReviewAt;
      });
    }
    async function send(rows: Record[]) {
      if (closed || !rows.length) return;
      const members: Record[] = [];
      // Earlier rows may have crossed an action deadline while later sources were read.
      for (const r of rows) {
        const parts =
          r.input.actions && r.actionOutcomes
            ? projectActions(r.input.actions, r.actionOutcomes, +now())
            : undefined;
        if (parts) r.actionOutcomes = parts.outcomes;
        if (
          parts?.empty ||
          (r.input.latestUsefulAt && Date.parse(r.input.latestUsefulAt) <= +now())
        ) {
          await expireMember(r);
          continue;
        }
        if (parts) setBody(r, parts.text);
        members.push(r);
      }
      if (!members.length || closed) return;
      const conversationId = members[0]!.digestTarget!;
      const batch: DigestBatch = {
        conversationId,
        requestIds: members.map((r) => r.requestId),
        text: members.map((r) => '- ' + r.expression!.conversation).join('\n'),
      };
      const deliveryId = hash(['digest', context.principalId, batch]);
      // Reserve every member atomically before crossing the conversation write boundary.
      const reservation = await tx(context, async (t) => {
        const preferences = storedSettings(
          (await t.get<OutputSettings>('output-settings', context.principalId))?.value,
        );
        const openAt = nextWindow(now(), preferences);
        if (openAt) return { delayed: openAt };
        const previous = await t.get<DigestBatch>(batches, deliveryId);
        if (previous?.value.receipt) throw superseded;
        const { revision } = await t.put(batches, {
          id: deliveryId,
          expectedRevision: previous?.revision ?? null,
          value: batch,
        });
        for (const r of members) {
          const row = await t.get<Record>(collection, r.requestId);
          if (!row || !matches(row.value, r)) throw new Error('output_digest_changed');
          const value = row.value;
          value.digestKey = deliveryId;
          value.digestRevision = revision;
          if (r.actionOutcomes) value.actionOutcomes = r.actionOutcomes;
          value.expression = r.expression!;
          await t.put(collection, { id: r.requestId, expectedRevision: row.revision, value });
        }
        return { revision };
      });
      if (closed) return;
      if (reservation.delayed) return postpone(members, reservation.delayed);
      const receipt = await digest.append(
        context,
        conversationId,
        deliveryId,
        batch.text,
        async (t) => {
          // Compete with recovery on the same row in the message transaction.
          const current = await t.get<DigestBatch>(batches, deliveryId);
          if (!current || current.revision !== reservation.revision) throw superseded;
          await t.put(batches, {
            id: deliveryId,
            expectedRevision: current.revision,
            value: current.value,
          });
        },
      );
      await settle(batch, deliveryId, receipt);
    }

    async function flush(rows: Record[]) {
      try {
        await send(rows);
      } catch (error) {
        await retry(rows, error);
      }
    }
    async function recover(key: string) {
      // Revoke any in-flight append before looking for its receipt. If the append
      // won the transaction race, reconciliation below will see its committed message.
      const { batch, members } = await tx(context, async (t) => {
        const row = await t.get<DigestBatch>(batches, key);
        if (!row) throw new Error('missing_output_digest');
        const batch = row.value;
        if (batch.receipt) return { batch, members: [] };
        await t.put(batches, { id: key, expectedRevision: row.revision, value: batch });
        // Snapshot here so a concurrent re-reservation cannot be cancelled by stale checks.
        const members = await t.getMany<Record>(collection, batch.requestIds);
        return { batch, members };
      });
      const found = batch.receipt ?? (await reconcile(context, batch.conversationId, key));
      if (found) return settle(batch, key, found);
      const remaining: Record[] = [];
      for (const { value: member } of members) {
        if (
          member.principalId !== context.principalId ||
          !waitingDigest(member) ||
          member.digestKey !== key
        )
          continue;
        try {
          if (await check(member)) remaining.push(member);
        } catch (error) {
          await retry([member], error);
        }
      }
      await flush(remaining);
    }

    const recovered = new Set<string>();
    const pending = new Map<string, { rows: Record[]; length: number }>();
    let after = '';
    while (!closed) {
      const page = await tx(context, (t) => indexed(t, context, { kind: 'resume', after }));
      if (!page.length) break;
      after = page.at(-1)!.requestId;
      for (const r of page) {
        if (closed) return;
        if (!waitingDigest(r) || Date.parse(r.nextReviewAt!) > cutoff) continue;
        try {
          if (r.digestKey) {
            if (!recovered.has(r.digestKey)) {
              recovered.add(r.digestKey);
              await recover(r.digestKey);
            }
            continue;
          }
          if (!(await check(r))) continue;
          const target = r.digestTarget!;
          const group = pending.get(target) ?? { rows: [], length: 0 };
          const size = 2 + r.expression!.conversation.length;
          if (group.length + 1 + size > digestLimit && group.rows.length) {
            await flush(group.rows);
            group.rows = [];
            group.length = 0;
          }
          group.length += size + (group.rows.length ? 1 : 0);
          group.rows.push(r);
          pending.set(target, group);
        } catch (error) {
          await retry([r], error);
        }
      }
    }
    for (const group of pending.values()) await flush(group.rows);
  }

  async function process(
    context: RequestContext,
    id: string,
    retries = 1,
    wakeSource?: OutputResult['wakeSource'],
  ) {
    let r = await read(context, id);
    if (r.mergedInto || !['accepted', 'deferred'].includes(r.status)) {
      await publish(context, r);
      return;
    }
    if (waitingDigest(r)) {
      if (Date.parse(r.nextReviewAt!) > +now()) schedule(context, r);
      else await flushDigest(context, r);
      return;
    }
    const interrupted = r.deliveries.find(
      (d) => d.channelId === 'conversation' && d.state === 'unknown_outcome',
    );
    if (interrupted && r.input.content.type === 'text' && deps.reconcileConversation) {
      let found;
      try {
        found = await deps.reconcileConversation(
          context,
          r.origin.conversationId,
          interrupted.deliveryId,
        );
      } catch (error) {
        deps.onError(error);
        await finish(context, id, (v) => {
          v.status = 'unknown_outcome';
        });
        return;
      }
      r = await update(context, id, (v) => {
        if (found) {
          v.deliveries = [{ ...interrupted, state: 'written', messageId: found.messageId }];
          v.writtenAt = found.createdAt;
        } else {
          v.deliveries = [];
          delete v.reservedAt;
        }
      });
    }
    const wasWritten = r.deliveries.find(
      (d) => d.channelId === 'conversation' && d.state === 'written' && d.messageId,
    );
    if (r.status === 'deferred')
      r = await update(context, id, (v) => {
        v.lastWakeAt = now().toISOString();
        if (wakeSource) v.wakeSource = wakeSource;
        const seen = device(context, r);
        if (seen) v.lastPresenceAt = new Date(seen.observedAt).toISOString();
      });
    const facts = await deps.resolve(context, r.input, r.origin);
    const latestUsefulAt = r.input.latestUsefulAt;
    if (
      (r.obligationKey !== undefined && facts.obligationKey !== r.obligationKey) ||
      (!r.direct && r.evidenceVersion !== hash(facts.evidence)) ||
      !facts.valid ||
      (latestUsefulAt && Date.parse(latestUsefulAt) <= +now())
    ) {
      await finish(context, id, (v) => {
        v.status =
          facts.valid && latestUsefulAt && Date.parse(latestUsefulAt) <= +now()
            ? 'expired'
            : 'cancelled';
        v.reason = facts.reason ?? (v.status === 'expired' ? 'expired' : 'item_changed');
        delete v.nextReviewAt;
      });
      return;
    }
    let settings = await service.settings(context);
    const item = r.input.itemRef ? `${r.input.itemRef.type}:${r.input.itemRef.id}` : undefined;
    if (!r.direct && item && settings.mutedItems.includes(item)) {
      await finish(context, id, (v) => {
        v.status = 'suppressed';
        delete v.nextReviewAt;
        v.reason = 'item_muted';
      });
      return;
    }
    const recovering = r.deliveries.some(
      (d) => d.channelId === 'conversation' && d.state === 'unknown_outcome',
    );
    const proposal =
      r.input.content.type === 'text' && r.input.content.purpose === 'human_task_proposal';
    const latest =
      !proposal && !r.direct && !recovering ? await snapshot(context, r, facts) : undefined;
    if (!r.decision || (latest && latest.stamp.messageVersion !== r.context?.messageVersion)) {
      if (proposal)
        r = await update(context, id, (v) => {
          v.decision = 'inapp';
          v.reason = 'human_task_proposal';
        });
      else if (r.direct)
        r = await update(context, id, (v) => {
          v.decision = 'direct';
          v.reason =
            v.input.content.type === 'external'
              ? 'authorized_destination'
              : v.obligationKey
                ? 'saved_confirmation'
                : 'user_request';
        });
      else {
        r = await update(context, id, (v) => {
          v.status = 'reviewing';
        });
        const review = await evaluate(context, r, facts, latest!, 'review');
        if (closed) {
          await update(context, id, (v) => {
            v.status = 'accepted';
          });
          return;
        }
        settings = await service.settings(context);
        r = await update(context, id, (v) => {
          v.context = latest!.stamp;
          v.reviewReason = review.reason.slice(0, 240);
          v.decision = item && settings.mutedItems.includes(item) ? 'suppress' : review.decision;
          v.reason = v.decision !== review.decision ? 'item_muted' : review.reason.slice(0, 240);
          if (v.decision !== 'suppress') v.lastDeliverableDecision = v.decision;
          if (v.decision === 'now') v.firstNowAt ??= now().toISOString();
          if (review.reviewEvidence) v.reviewEvidence = review.reviewEvidence;
          else delete v.reviewEvidence;
          if (!wasWritten) delete v.expression;
        });
      }
    }
    let parts =
      !recovering && r.decision !== 'suppress'
        ? await remainingActions(context, r, !!wasWritten)
        : undefined;
    const reply = parts?.reply;
    if (reply || parts?.empty || r.decision === 'suppress') {
      await finish(context, id, (v) => {
        if (reply) {
          v.reason = 'source_reply_confirmed';
          v.decision = 'suppress';
          v.sourceReplyId = reply;
          delete v.reservedAt;
        }
        if (parts?.outcomes) v.actionOutcomes = parts.outcomes;
        v.status = parts?.empty && !reply ? 'expired' : 'suppressed';
        if (v.status === 'expired') v.reason = 'expired';
        delete v.reservedAt;
        delete v.nextReviewAt;
      });
      return;
    }
    // Native cards require the requesting Run's tool result. A delayed question remains an internal candidate.
    if (!r.direct && r.input.content.type !== 'text') {
      await finish(context, id, (v) => {
        v.status = 'suppressed';
        delete v.nextReviewAt;
        v.reason = 'interactive_output_requires_user_request';
      });
      return;
    }
    const alreadyViewing = viewing(device(context, r), r);
    let desktopWake: string | undefined;
    let verifiedImmediate = false;
    if (r.decision === 'now' && (!recovering || r.nextReviewAt) && !alreadyViewing) {
      async function eligible(t: StorageTransaction, at: Date, skipCooldown = false) {
        const preferences = await t.get<OutputSettings & { customCooldown?: boolean }>(
          'output-settings',
          context.principalId,
        );
        const saved = preferences?.value;
        const custom = saved?.customCooldown ?? saved?.cooldownMinutes !== undefined;
        return nextEligibleAt(
          t,
          context.principalId,
          id,
          at,
          storedSettings(saved),
          facts.deadline,
          !custom,
          skipCooldown,
        );
      }
      if (
        deps.verifyCooldownException &&
        !facts.deadline &&
        (r.input.recheck || r.input.itemRef?.type === 'event' || r.origin.trigger?.kind === 'event')
      ) {
        const at = now();
        const delay = await tx(context, (t) => eligible(t, at));
        if (
          delay &&
          (delay.reason !== 'cooldown' ||
            r.input.recheck ||
            r.input.latestUsefulAt ||
            r.input.reason === 'mention_needs_reply' ||
            r.input.reason === 'update')
        ) {
          verifiedImmediate = !!(await boundedSourceCheck(r.requestId, (signal) =>
            deps.verifyCooldownException!(context, r.input, r.origin, at, delay.at, signal),
          ));
        }
      }
      const deferred = await tx(context, async (t) => {
        const delay = await eligible(t, now(), verifiedImmediate);
        const current = now();
        const row = (await t.get<Record>(collection, id))!;
        if (!delay) {
          await t.put(collection, {
            id,
            expectedRevision: row.revision,
            value: { ...row.value, reservedAt: current.toISOString() },
          });
          return;
        }
        const next = delay.at;
        const until = earliestReview(next, current, r.input, parts?.outcomes, facts.deadline);
        const value = {
          ...row.value,
          version: row.value.version + 1,
          status: 'deferred' as const,
          reason: 'quiet_or_budget',
          deferReason: delay.reason,
          ...(latest?.stamp.device && {
            lastPresenceAt: new Date(latest.stamp.device.observedAt).toISOString(),
          }),
          plannedWakeAt: until,
          nextReviewAt: until,
        };
        await t.put(collection, { id, expectedRevision: row.revision, value });
        return value;
      });
      if (
        deferred &&
        (wasWritten ||
          !(
            facts.deadline ||
            verifiedImmediate ||
            r.input.latestUsefulAt ||
            r.input.actions?.some((a) => a.latestUsefulAt)
          ))
      ) {
        schedule(context, deferred);
        await publish(context, deferred);
        return;
      }
      desktopWake = deferred?.nextReviewAt;
    }
    if (closed) {
      await update(context, id, (v) => {
        v.status = 'accepted';
      });
      return;
    }
    // Recheck state after inference, immediately before a side effect.
    const latestFacts = await deps.resolve(context, r.input, r.origin);
    if (
      !latestFacts.valid ||
      (r.obligationKey !== undefined && latestFacts.obligationKey !== r.obligationKey) ||
      (!r.direct && hash(latestFacts.evidence) !== r.evidenceVersion) ||
      (latestUsefulAt && Date.parse(latestUsefulAt) <= +now())
    ) {
      await finish(context, id, (v) => {
        v.status = 'cancelled';
        v.reason = 'item_changed';
        delete v.reservedAt;
      });
      return;
    }
    const channelId =
      r.input.content.type === 'external' ? r.input.content.channelId : 'conversation';
    const channel =
      channels.get(channelId) ??
      (await deps.channels?.(context))?.find((c) => c.declaration.channelId === channelId);
    if (!channel || !(await channel.authorize(context, r.origin, r.input))) {
      await finish(context, id, (v) => {
        v.status = 'failed';
        v.reason = 'channel_unavailable_or_unauthorized';
        delete v.reservedAt;
      });
      return;
    }
    const verified = latest ? await snapshot(context, r, latestFacts) : undefined;
    if (verified && !verified.available) {
      r = await update(context, id, (v) => {
        v.decision = 'inapp';
        v.reason = 'context_unavailable';
        delete v.reservedAt;
      });
    } else if (verified && verified.stamp.messageVersion !== r.context?.messageVersion) {
      const revised = await update(context, id, (v) => {
        delete v.reservedAt;
        delete v.decision;
        if (!wasWritten) delete v.expression;
        v.status = retries ? 'accepted' : 'deferred';
        v.reason = 'conversation_changed';
        if (!retries) v.nextReviewAt = new Date(+now() + 30_000).toISOString();
      });
      if (retries) await process(context, id, retries - 1);
      else {
        schedule(context, revised);
        await publish(context, revised);
      }
      return;
    }
    // A source or conversation read may span several action deadlines.
    if (r.input.actions && parts?.outcomes) {
      parts = projectActions(r.input.actions, parts.outcomes, +now());
      if (parts.empty) {
        const outcomes = parts.outcomes;
        await finish(context, id, (v) => {
          v.actionOutcomes = outcomes;
          v.status = 'expired';
          v.reason = 'expired';
          delete v.reservedAt;
          delete v.nextReviewAt;
        });
        return;
      }
    }
    if (
      !r.direct &&
      !wasWritten &&
      r.decision === 'digest' &&
      r.input.content.type === 'text' &&
      !r.input.content.purpose
    ) {
      if (!deps.digest) throw new Error('output_digest_unavailable');
      const target = await deps.digest.main(context);
      const text = parts?.text ?? r.input.content.text;
      const waiting = await finish(context, id, (v) => {
        v.expression = {
          version: v.version + 1,
          conversation: text,
          preview: desktopPreview(text),
        };
        if (parts?.outcomes) v.actionOutcomes = parts.outcomes;
        v.status = 'deferred';
        v.digestTarget = target;
        v.nextReviewAt = digestTime(now());
        delete v.reservedAt;
      });
      schedule(context, waiting);
      return;
    }
    const here = alreadyViewing || viewing(device(context, r), r);
    const deliveryId = hash([id, channelId]);
    r = await update(context, id, (v) => {
      if (verified)
        v.context = {
          ...verified.stamp,
          ...(r.context?.expandedRefs ? { expandedRefs: r.context.expandedRefs } : {}),
        };
      if (!wasWritten && v.input.content.type === 'text' && (!recovering || !v.expression))
        v.expression = {
          version: v.version + 1,
          conversation: parts?.text ?? v.input.content.text,
          preview: desktopPreview(parts?.text ?? v.input.content.text),
        };
      if (parts?.outcomes) v.actionOutcomes = parts.outcomes;
      if (wasWritten && v.expression && parts?.text) {
        const preview = desktopPreview(parts.text);
        if (v.expression.preview !== preview) {
          v.expression.preview = preview;
          v.expression.previewVersion = v.version + 1;
        }
      }
      if (here) {
        delete v.reservedAt;
      }
      if (v.reviewReason && v.reason === 'quiet_or_budget') v.reason = v.reviewReason;
      if (here && !v.context) {
        const seen = device(context, r);
        v.context = {
          messageVersion: 'direct',
          messageRefs: [],
          observedAt: now().toISOString(),
          ...(seen ? { device: seen } : {}),
        };
      }
      if (!wasWritten) {
        v.status = 'unknown_outcome';
        v.deliveries = [{ channelId, deliveryId, state: 'unknown_outcome' }];
      }
      if (!desktopWake) delete v.nextReviewAt;
    });
    let receipt;
    try {
      const payload =
        r.expression && r.input.content.type === 'text'
          ? { ...r.input, content: { type: 'text' as const, text: r.expression.conversation } }
          : r.input;
      receipt = wasWritten
        ? { state: 'written' as const, messageId: wasWritten.messageId }
        : await channel.deliver(context, payload, {
            origin: r.origin,
            deliveryId,
            callId: r.callId,
          });
    } catch (error) {
      deps.onError(error);
      await publish(context, await read(context, id));
      return;
    }
    const delivered = await finish(context, id, (v) => {
      v.deliveries = [
        {
          channelId,
          deliveryId,
          state: receipt.state,
          ...(v.expression ? { expressionVersion: v.expression.version } : {}),
          ...(v.context ? { messageVersion: v.context.messageVersion } : {}),
          ...(receipt.messageId ? { messageId: receipt.messageId } : {}),
        },
      ];
      v.status =
        receipt.state === 'written' || receipt.state === 'accepted' ? 'written' : receipt.state;
      if ('output' in receipt && receipt.output !== undefined) v.output = receipt.output;
      if (receipt.state === 'written') v.writtenAt ??= now().toISOString();
      if (desktopWake && receipt.state === 'written' && v.decision === 'now' && !here) {
        v.status = 'deferred';
        v.reason = 'quiet_or_budget';
        v.nextReviewAt = desktopWake;
        return;
      }
      delete v.nextReviewAt;
      if (receipt.state === 'failed') delete v.reservedAt;
      if (receipt.messageId && !proposal && (v.direct || v.decision === 'now'))
        v.deliveries.push({
          channelId: 'desktop',
          deliveryId: hash([id, 'desktop']),
          state: here ? 'suppressed' : 'pending',
          ...(here ? { reason: 'already_viewing' } : {}),
        });
    });
    if (delivered.status === 'deferred') schedule(context, delivered);
  }
  const updatesInProgress = new Map<string, Promise<void>>();
  async function processQueued(
    context: RequestContext,
    id: string,
    wakeSource?: OutputResult['wakeSource'],
  ) {
    const r = await read(context, id);
    if (r.input.reason !== 'update') return process(context, id, 1, wakeSource);
    // Compare semantic updates after any earlier write for the same subject becomes visible.
    const keys = [[presenceKey(context), 'conversation', r.origin.conversationId]];
    if (r.input.itemRef)
      keys.push([presenceKey(context), r.input.itemRef.type, r.input.itemRef.id]);
    const subjects = keys.map((k) => JSON.stringify(k));
    const preceding = subjects.flatMap((k) => updatesInProgress.get(k) ?? []);
    const current = Promise.allSettled(preceding).then(() => {
      if (!closed) return process(context, id, 1, wakeSource);
    });
    subjects.forEach((k) => updatesInProgress.set(k, current));
    try {
      await current;
    } finally {
      for (const k of subjects)
        if (updatesInProgress.get(k) === current) updatesInProgress.delete(k);
    }
  }
  function start(
    context: RequestContext,
    id: string,
    direct = false,
    wakeSource?: OutputResult['wakeSource'],
  ) {
    const jobKey = key(context, id);
    if (closed) return Promise.resolve();
    const existing = jobs.get(jobKey);
    if (existing) return existing;
    const run = () => (closed ? Promise.resolve() : process(context, id, 1, wakeSource));
    const job = (
      direct ? run() : backgroundSlot(() => processQueued(context, id, wakeSource))
    ).finally(() => jobs.delete(jobKey));
    jobs.set(jobKey, job);
    return job;
  }
  const presenceScans = new Map<string, { at: number; work: Promise<void> }>();
  function checkOverdueOnPresence(context: RequestContext) {
    const owner = presenceKey(context);
    const at = +now();
    const previous = presenceScans.get(owner);
    if (closed || (previous && at >= previous.at && at - previous.at < 60_000)) return;
    const work = (async () => {
      let after = '';
      while (!closed) {
        const page = await tx(context, (t) => indexed(t, context, { kind: 'resume', after }));
        if (!page.length) break;
        for (const r of page) {
          if (
            !r.mergedInto &&
            r.status === 'deferred' &&
            r.nextReviewAt &&
            Date.parse(r.nextReviewAt) <= +now()
          )
            await start(context, r.requestId, false, 'presence');
        }
        after = page.at(-1)!.requestId;
      }
    })().catch(deps.onError);
    presenceScans.delete(owner);
    presenceScans.set(owner, { at, work });
    if (presenceScans.size > 256) presenceScans.delete(presenceScans.keys().next().value!);
  }
  const service: OutputService = {
    reviewModels: deps.reviewModels ?? (async () => ({ options: [], incomplete: false })),
    observePresence(context, sample) {
      const current = +now();
      if (sample.observedAt < current - 90_000 || sample.observedAt > current + 5000) return;
      const id = presenceKey(context);
      const devices = presence.get(id) ?? new Map<string, OutputPresence>();
      if ((devices.get(sample.deviceId)?.observedAt ?? 0) >= sample.observedAt) return;
      devices.delete(sample.deviceId);
      devices.set(sample.deviceId, { ...sample });
      if (devices.size > 8) devices.delete(devices.keys().next().value!);
      presence.delete(id);
      presence.set(id, devices);
      if (presence.size > 256) presence.delete(presence.keys().next().value!);
      checkOverdueOnPresence(context);
      if (closed || !sample.foreground || !sample.active) return;
      track(
        engage(context, 'attention', (open) => {
          for (const r of open)
            if (
              viewing(sample, r) &&
              Date.parse(r.writtenAt!) <= sample.observedAt &&
              Date.parse(r.engagement.until) > sample.observedAt
            )
              r.engagement.viewedAt ??= new Date(sample.observedAt).toISOString();
        }),
      );
    },
    observeUserMessage(context, conversationId) {
      if (closed) return;
      track(
        engage(context, 'attention', (open) => {
          const at = now().toISOString();
          for (const r of open)
            if (
              (r.digestTarget ?? r.origin.conversationId) === conversationId &&
              r.engagement.until > at
            )
              r.engagement.messagedAt ??= at;
        }),
      );
    },
    register(channel) {
      const id = channel.declaration.channelId;
      if (channels.has(id)) throw new Error('duplicate_output_channel: ' + id);
      channels.set(id, channel);
      return () => channels.delete(id);
    },
    channels: async (context) =>
      [...channels.values(), ...((await deps.channels?.(context)) ?? [])].map((x) =>
        structuredClone(x.declaration),
      ),
    async request(context, input, call) {
      if (closed) throw new ApplicationError('unavailable', 'Output service is closed');
      const id = hash([context.principalId, call.origin.runId, call.callId]);
      const existing = await tx(context, (t) => t.get<Record>(collection, id));
      if (existing) {
        if (JSON.stringify(existing.value.input) !== JSON.stringify(input))
          throw new ApplicationError(
            'conflict',
            'Output call identity reused with different content',
          );
        return result(await read(context, id));
      }
      const facts = await deps.resolve(context, input, call.origin);
      const candidate = {
        requestId: id,
        createdAt: now().toISOString(),
        input,
        origin: call.origin,
        direct: facts.direct,
        version: 0,
      };
      if (!facts.valid && !call.origin.replyToRunId) {
        report(context, candidate, {
          phase: 'request',
          status: 'denied',
          reason_code: facts.denialCode ?? reasonCode(facts.reason ?? '', 'origin_or_item_invalid'),
        });
        throw new ApplicationError('forbidden', facts.reason ?? 'Output origin or item is invalid');
      }
      if (input.content.type === 'external') {
        const channel =
          (await deps.channels?.(context))?.find(
            (c) => c.declaration.channelId === (input.content as { channelId: string }).channelId,
          ) ?? channels.get(input.content.channelId);
        if (
          !channel ||
          !channel.declaration.purposes.includes('authorized_external') ||
          !(await channel.authorize(context, call.origin, input))
        ) {
          report(context, candidate, {
            phase: 'request',
            status: 'denied',
            reason_code: 'destination_not_authorized',
          });
          throw new ApplicationError('forbidden', 'Output channel has no destination grant');
        }
        facts.direct = true;
      }
      const fingerprint = facts.receiptKey
        ? hash(['item-receipt', call.origin.runId, facts.receiptKey])
        : hash([
            // Without a trusted subject, identical wording can refer to different calls in one batch.
            ...(!facts.direct &&
            input.reason === 'update' &&
            !input.itemRef &&
            !facts.sourceKey &&
            !input.recheck
              ? [id]
              : []),
            ...(input.reason || input.recheck
              ? [
                  input.reason,
                  input.recheck?.method,
                  input.recheck?.sourceApp,
                  input.recheck?.eventId,
                  input.recheck?.messageId,
                  input.reason === 'mention_needs_reply' &&
                  !input.itemRef &&
                  !input.recheck?.eventId
                    ? call.origin.trigger
                    : null,
                ]
              : []),
            ...(input.actions ||
            input.latestUsefulAt ||
            input.changeSummary ||
            input.evidenceRefs?.length
              ? [input.actions, input.latestUsefulAt, input.changeSummary, input.evidenceRefs]
              : []),
            ...(facts.sourceKey && !input.itemRef ? [facts.sourceKey] : []),
            input.itemRef ?? call.origin.conversationId,
            facts.obligationKey ?? input.content,
            facts.obligationKey ? null : hash(facts.evidence),
          ]);
      const { record, inserted } = await tx(context, async (t) => {
        const existing = await t.get<Record>(collection, id);
        if (existing) return { record: existing.value, inserted: false };
        const [duplicate] = await indexed(t, context, {
          kind: 'duplicate',
          fingerprint,
          ...(facts.direct && !facts.obligationKey ? { runId: call.origin.runId } : {}),
        });
        const value: Record = {
          requestId: id,
          version: 1,
          principalId: context.principalId,
          origin: call.origin,
          callId: call.callId,
          input,
          direct: facts.direct,
          evidenceVersion: hash(facts.evidence),
          ...(facts.obligationKey ? { obligationKey: facts.obligationKey } : {}),
          fingerprint,
          ...(facts.sourceKey && { sourceKey: facts.sourceKey }),
          createdAt: candidate.createdAt,
          notifiedVersion: 0,
          status: facts.valid ? (duplicate?.status ?? 'accepted') : 'cancelled',
          reason: facts.valid
            ? (duplicate?.reason ?? 'accepted')
            : (facts.reason ?? 'item_changed'),
          deliveries: duplicate?.deliveries ?? [],
          ...(duplicate?.decision ? { decision: duplicate.decision } : {}),
          ...(duplicate
            ? {
                ...result(duplicate),
                requestId: id,
                version: 1,
                mergedInto: duplicate.requestId,
                mergedVersion: duplicate.version,
              }
            : {}),
        };
        await t.put(collection, { id, expectedRevision: null, value });
        return { record: value, inserted: true };
      });
      if (!inserted) {
        if (JSON.stringify(record.input) !== JSON.stringify(input))
          throw new ApplicationError(
            'conflict',
            'Output call identity reused with different content',
          );
        return result(record);
      }
      report(context, record, {
        phase: 'request',
        status: record.mergedInto ? 'merged' : record.status,
        reason_code: record.mergedInto
          ? 'duplicate_candidate'
          : reasonCode(record.reason, 'host_policy'),
        ...(record.mergedInto && { merged_into: record.mergedInto }),
      });
      if (record.mergedInto || record.status === 'cancelled') {
        await publish(context, record);
        return result(await read(context, id));
      }
      if (facts.direct) {
        await start(context, id, true);
        return result(await read(context, id));
      }
      void start(context, id).catch(deps.onError);
      return result(record);
    },
    async get(context, id) {
      const record = await read(context, id);
      return { ...result(record), candidate: record.input };
    },
    async settings(context, update) {
      if (update?.reviewModel) {
        requireInferenceModel(
          await service.reviewModels(context),
          update.reviewModel,
          'Output reviewer model unavailable',
        );
      }
      const pending: string[] = [];
      const value = await tx(context, async (t) => {
        const row = await t.get<OutputSettings & { customCooldown?: boolean }>(
          'output-settings',
          context.principalId,
        );
        const previous = storedSettings(row?.value);
        if (!update) return previous;
        const settings = { ...previous, ...update };
        // An hour-only caller used identical endpoints to disable the old window.
        if (
          update.quietEnabled === undefined &&
          (update.quietStart !== undefined || update.quietEnd !== undefined) &&
          previous.quietStart === previous.quietEnd &&
          previous.quietStartMinute === previous.quietEndMinute
        )
          settings.quietEnabled = true;
        if (
          settings.quietStart === settings.quietEnd &&
          settings.quietStartMinute === settings.quietEndMinute
        ) {
          if (update.quietEnabled === true)
            throw new ApplicationError(
              'invalid_request',
              'Quiet hours must have different start and end times',
            );
          settings.quietEnabled = false;
        }
        await t.put('output-settings', {
          id: context.principalId,
          expectedRevision: row?.revision ?? null,
          value: {
            ...settings,
            customCooldown:
              update.cooldownMinutes !== undefined ||
              (row?.value.customCooldown ?? row?.value.cooldownMinutes !== undefined),
          },
        });
        if (
          previous.cooldownMinutes === settings.cooldownMinutes &&
          previous.dailyLimit === settings.dailyLimit &&
          previous.quietEnabled === settings.quietEnabled &&
          (!settings.quietEnabled ||
            (previous.quietStart === settings.quietStart &&
              previous.quietEnd === settings.quietEnd &&
              previous.quietStartMinute === settings.quietStartMinute &&
              previous.quietEndMinute === settings.quietEndMinute))
        )
          return settings;
        // A timing or budget change can move a waiting reminder. Persist the wake-up with the preference
        // so a restart also checks the new window, cooldown, quota and validity.
        const current = now();
        const delay = await nextEligibleAt(t, context.principalId, '', current, settings);
        const next = delay?.at ?? current;
        let after = '';
        for (;;) {
          const ids = await t.outputIds(context.principalId, { kind: 'resume', after });
          if (!ids.length) break;
          for (const row of await t.getMany<Record>(collection, ids)) {
            const r = row.value;
            if (r.mergedInto || r.status !== 'deferred' || r.reason !== 'quiet_or_budget') continue;
            const at = earliestReview(next, current, r.input, r.actionOutcomes);
            if (at === r.nextReviewAt && r.deferReason === delay?.reason) continue;
            if (delay) r.deferReason = delay.reason;
            else delete r.deferReason;
            r.plannedWakeAt = at;
            r.nextReviewAt = at;
            r.version++;
            await t.put(collection, { id: r.requestId, expectedRevision: row.revision, value: r });
            pending.push(r.requestId);
          }
          after = ids.at(-1)!;
        }
        return settings;
      });
      for (const id of pending) {
        const owner = scheduled.get(key(context, id)) ?? context;
        const r = await read(owner, id);
        if (r.status === 'deferred') {
          schedule(owner, r);
          await publish(owner, r);
        }
      }
      return value;
    },
    async attention(context, snapshot) {
      const { records, remaining } = await tx(context, (t) =>
        attentionSources(t, context, snapshot.items),
      );
      const items = [];
      const descriptions = new Map<string, Awaited<ReturnType<typeof deps.describe>>>();
      for (const r of records.reverse()) {
        if (r.decision === 'digest' && r.digestKey) continue;
        const messageId = r.deliveries.find((d) => d.messageId)?.messageId;
        if (!messageId) continue;
        const description =
          descriptions.get(r.origin.conversationId) ?? (await deps.describe(context, r.origin));
        descriptions.set(r.origin.conversationId, description);
        const title = notificationText(description.title);
        const pending =
          r.status === 'written' &&
          r.deliveries.some((d) => d.channelId === 'desktop' && d.state === 'pending');
        const bubble =
          r.status === 'written' &&
          r.deliveries.some((d) => d.channelId === 'companion_bubble' && d.state === 'accepted');
        items.push({
          key: 'output:' + r.requestId,
          kind: 'result' as const,
          conversationId: r.origin.conversationId,
          runId: r.origin.runId,
          messageId,
          title,
          sourceLabel: title,
          ...(description.goalId ||
          description.purpose === 'history' ||
          description.purpose === 'main'
            ? {
                presentation: {
                  source: description.goalId
                    ? ('goal' as const)
                    : description.purpose === 'history'
                      ? ('side' as const)
                      : ('main' as const),
                  ...(description.goalId || description.purpose === 'history'
                    ? { conversationTitle: title }
                    : {}),
                  variant: 'result' as const,
                },
              }
            : {}),
          ...(description.goalId ? { goalId: description.goalId } : {}),
          ...(description.purpose === 'history' ? { conversationPurpose: 'history' as const } : {}),
          summary: desktopPreview(
            r.expression?.preview ?? (r.input.content.type === 'text' ? r.input.content.text : ''),
          ),
          createdAt: r.createdAt,
          requiresAction: false,
          systemNotification: pending,
          outputRequestId: r.requestId,
          ...(r.desktopOffer !== undefined && { outputOffer: r.desktopOffer }),
          outputChannels: pending
            ? ['companion_bubble', 'desktop_notification']
            : bubble
              ? ['companion_bubble']
              : [],
        });
      }
      return { ...snapshot, items: [...remaining, ...items] };
    },
    async claim(context, id, channelId) {
      if (
        !channels.has(channelId) ||
        !['companion_bubble', 'desktop_notification'].includes(channelId)
      )
        throw new ApplicationError('invalid_request', 'Unknown desktop channel');
      let current = await read(context, id);
      if (
        current.status === 'deferred' &&
        current.writtenAt &&
        current.nextReviewAt &&
        Date.parse(current.nextReviewAt) <= +now()
      ) {
        await start(context, id, false, 'timer');
        current = await read(context, id);
      }
      if (current.mergedInto) return service.claim(context, current.mergedInto, channelId);
      if (!current.deliveries.some((d) => d.channelId === 'desktop' && d.state === 'pending'))
        return {};
      const lock = key(context, id);
      if (claiming.has(lock) || closed) return {};
      let release!: () => void;
      claiming.set(
        lock,
        new Promise<void>((resolve) => {
          release = resolve;
        }),
      );
      try {
        let reason: string | undefined;
        let latest: Awaited<ReturnType<typeof snapshot>> | undefined;
        let claimReason: string | undefined;
        let preview = current.expression && desktopPreview(current.expression.preview);
        let reviewEvidence = current.reviewEvidence;
        const expired = () => {
          const deadline = current.input.latestUsefulAt;
          return !!deadline && Date.parse(deadline) <= +now();
        };
        const invalid = (f: OutputFacts) =>
          !f.valid ||
          (current.obligationKey !== undefined && f.obligationKey !== current.obligationKey) ||
          (!current.direct && hash(f.evidence) !== current.evidenceVersion);
        let facts = await deps.resolve(context, current.input, current.origin);
        if (expired() || invalid(facts))
          reason = facts.reason ?? (expired() ? 'expired' : 'item_changed');
        else if (viewing(device(context, current), current)) reason = 'already_viewing';
        else if (!current.direct) {
          latest = await snapshot(context, current, facts);
          if (!latest.available) reason = 'context_unavailable';
          else if (latest.stamp.messageVersion !== current.context?.messageVersion) {
            const basis = latest;
            const review = await backgroundSlot(() =>
              evaluate(context, current, facts, basis, 'claim_review'),
            );
            if (closed) return {};
            reviewEvidence = review.reviewEvidence;
            facts = await deps.resolve(context, current.input, current.origin);
            const verified = await snapshot(context, current, facts);
            if (invalid(facts) || verified.stamp.messageVersion !== latest.stamp.messageVersion)
              reason = 'context_changed';
            else if (review.decision !== 'now') reason = review.reason;
            else claimReason = review.reason;
          }
        }
        let parts = !reason ? await remainingActions(context, current, true) : undefined;
        const reply = parts?.reply;
        if (reply) reason = 'source_reply_confirmed';
        else if (parts?.empty) reason = 'expired';
        if (parts?.text) preview = desktopPreview(parts.text);
        const committed = await tx(context, async (t) => {
          const row = (await t.get<Record>(collection, id))!;
          const r = row.value;
          const pending = r.deliveries.find(
            (d) => d.channelId === 'desktop' && d.state === 'pending',
          );
          if (!pending || closed) return;
          const d = device(context, r);
          if (viewing(d, r)) reason = 'already_viewing';
          if (!reason && parts?.outcomes && r.input.actions) {
            parts = projectActions(r.input.actions, parts.outcomes, +now());
            if (parts.empty) reason = 'expired';
            else preview = desktopPreview(parts.text);
          }
          if (expired()) reason = 'expired';
          if (!current.direct && !reason) {
            const preferences = storedSettings(
              (await t.get<OutputSettings>('output-settings', context.principalId))?.value,
            );
            const item = r.input.itemRef;
            if (item && preferences.mutedItems.includes(`${item.type}:${item.id}`))
              reason = 'item_muted';
            const openAt = nextWindow(now(), preferences);
            if (openAt && !reason) {
              const until = earliestReview(openAt, now(), r.input, parts?.outcomes);
              r.status = 'deferred';
              r.reason = 'quiet_or_budget';
              r.deferReason = 'quiet_hours';
              r.nextReviewAt = until;
              r.plannedWakeAt = until;
              // No claim was granted. A later offer must be distinguishable even if
              // the client misses the quiet snapshot or loses this response.
              r.desktopOffer = (r.desktopOffer ?? 0) + 1;
              r.deliveries = r.deliveries.filter((d) => d !== pending);
              delete r.reservedAt;
              r.version++;
              await t.put(collection, { id, expectedRevision: row.revision, value: r });
              return { r, claim: {} };
            }
          }
          if (latest || r.context) {
            const stamp = latest?.stamp ?? r.context!;
            const { device: _prior, ...rest } = stamp;
            r.context = { ...rest, observedAt: now().toISOString(), ...(d ? { device: d } : {}) };
          }
          if (reviewEvidence) r.reviewEvidence = reviewEvidence;
          else delete r.reviewEvidence;
          if (parts?.outcomes) r.actionOutcomes = parts.outcomes;
          if (r.expression && preview && r.expression.preview !== preview) {
            r.expression.preview = preview;
            r.expression.previewVersion = r.version + 1;
          }
          if (r.context) pending.messageVersion = r.context.messageVersion;
          if (reason) {
            if (reply) r.sourceReplyId = reply;
            pending.state = 'suppressed';
            pending.reason = reason.slice(0, 240);
            delete r.reservedAt;
          } else {
            if (claimReason) pending.reason = claimReason.slice(0, 240);
            pending.channelId = channelId;
            pending.state = 'unknown_outcome';
            if (r.expression)
              pending.expressionVersion = r.expression.previewVersion ?? r.expression.version;
          }
          r.version++;
          await t.put(collection, { id, expectedRevision: row.revision, value: r });
          return {
            r,
            claim: reason
              ? {}
              : { deliveryId: pending.deliveryId, ...(preview !== undefined ? { preview } : {}) },
          };
        });
        if (!committed) return {};
        if (committed.r.status === 'deferred') schedule(context, committed.r);
        await publish(context, committed.r);
        return committed.claim;
      } finally {
        claiming.delete(lock);
        release();
      }
    },
    async receipt(context, id, deliveryId, state) {
      const current = await read(context, id);
      if (current.mergedInto) {
        await service.receipt(context, current.mergedInto, deliveryId, state);
        return result(await read(context, id));
      }
      const r = await tx(context, async (t) => {
        const row = (await t.get<Record>(collection, id))!;
        const value = row.value;
        const delivery = value.deliveries.find((d) => d.deliveryId === deliveryId);
        if (!delivery || !['companion_bubble', 'desktop_notification'].includes(delivery.channelId))
          throw new ApplicationError('invalid_request', 'Unknown delivery');
        if (delivery.state === 'accepted' || delivery.state === state) return value;
        delivery.state = state;
        if (state === 'accepted') value.desktopAcceptedAt ??= now().toISOString();
        value.version++;
        await t.put(collection, { id, expectedRevision: row.revision, value });
        return value;
      });
      await publish(context, r);
      return result(r);
    },
    async resume(context) {
      let after = '';
      for (;;) {
        const page = await tx(context, (t) => indexed(t, context, { kind: 'resume', after }));
        if (!page.length) break;
        after = page.at(-1)!.requestId;
        for (let r of page) {
          if (r.mergedInto) {
            if (r.notifiedVersion < r.version) await publish(context, r);
            continue;
          }
          if (r.status === 'reviewing')
            r = await update(context, r.requestId, (v) => {
              v.status = 'accepted';
            });
          if (
            r.status === 'unknown_outcome' &&
            r.deliveries.every((d) => channels.get(d.channelId)?.declaration.idempotent)
          )
            r = await update(context, r.requestId, (v) => {
              v.status = 'accepted';
            });
          if (r.status === 'accepted')
            void start(context, r.requestId, r.direct).catch(deps.onError);
          else if (r.status === 'deferred') {
            if (r.nextReviewAt && Date.parse(r.nextReviewAt) <= +now())
              void start(context, r.requestId, false, 'resume').catch(deps.onError);
            else schedule(context, r);
          }
          if (r.notifiedVersion < r.version) await publish(context, r);
        }
      }
      await engage(context, 'attention', expire);
      const windows = await tx(context, async (t) =>
        t.getMany<Record>(collection, await engagementIds(t, context)),
      );
      for (const { value: r } of windows)
        if (r.engagement && !r.engagement.closed) watchEngagement(context, r);
    },
    isIdle: () => jobs.size === 0 && claiming.size === 0 && observing.size === 0,
    async close() {
      closed = true;
      for (const [id, context] of scheduled) deps.cancel(context, id);
      for (const c of controllers) c.abort();
      await Promise.allSettled([
        ...jobs.values(),
        ...claiming.values(),
        ...observing,
        ...[...presenceScans.values()].map((s) => s.work),
      ]);
    },
  };
  return service;
}
export const builtinOutputDeclarations: OutputChannelDeclaration[] = [
  {
    channelId: 'conversation',
    purposes: ['reply', 'self_notice'],
    modes: ['text', 'questionnaire', 'form', 'artifacts'],
    priority: 0,
    interruption: 0,
    receipts: ['written'],
    idempotent: true,
  },
  {
    channelId: 'companion_bubble',
    purposes: ['self_notice'],
    modes: ['bubble'],
    priority: 10,
    interruption: 1,
    receipts: ['accepted'],
    idempotent: false,
  },
  {
    channelId: 'desktop_notification',
    purposes: ['self_notice'],
    modes: ['banner'],
    priority: 20,
    interruption: 2,
    receipts: ['accepted'],
    idempotent: false,
  },
];
