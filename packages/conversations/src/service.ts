import { withModelUsageSource } from '@hi-harness/model-usage';
import { extractAttachmentLinks } from '@hi-harness/contracts/chat-attachment';
import { forkTranscript, requireSidechatOwner } from './sidechat-fork.js';
import { indexTranscriptMessage } from './session-transcript.js';
import { rowOutputMessages } from './output-context.js';
import { conversationMessageKey } from '@hi-harness/storage';
import { attentionInput } from './attention-input.js';
import { recoveryHistory } from './recovery-history.js';
import {
  createLogger,
  createPreparationTiming,
  observePreparation,
} from '@hi-harness/observability';
import { recordWait, tracedSpan, traceServiceObject, traceScope } from './spans.js';
import { createHash, randomUUID } from 'node:crypto';
import { createPromptService } from '@hi-harness/prompts';
import {
  goalTitleLimit,
  ApplicationError,
  backgroundPauseChanged,
  backgroundPauseFor,
  isBackgroundPauseReason,
  type BackgroundPause,
  type BackgroundPauseReason,
  modelUsageSourceForTrigger,
  MessageEventReferenceSchema,
  MessageReferencesSchema,
  SaveConversationArtifactsInputSchema,
  SidechatCommandSchema,
  cardResponseSchema,
  cardResponseText,
  parseCardResult,
  dataScopeKey,
  type ConversationChange,
  type ConversationView,
  type MessageView,
  type RequestContext,
  type TurnView,
  type RuntimeModelSelection,
  type RuntimeControlReceipt,
  type RunTrigger,
} from '@hi-harness/contracts';
import type {
  BackgroundRunPolicy,
  BackgroundRunTarget,
  MessageReceipt,
  SendMessageInput,
} from '@hi-harness/contracts';
import type { ConversationService, DeliverMessageInput, DeliveryReceipt } from './api.js';
import type {
  ConversationDependencies,
  ConversationRunUpdate,
  SidechatTitleInput,
} from './ports.js';
import { getRunBodies, getRunDetail, getRunDetails, putRunDetail } from './run-details.js';
import {
  saveConversationArtifacts,
  listConversationArtifacts,
  readArtifactRecord,
} from './artifacts.js';
import {
  deleteGoalModelSelection,
  readRuntimeSelection,
  readGoalModelSelection,
  selectRuntimePermission,
  initialSidechatPermission,
  withRuntimeSelection as readSelectedRuntime,
  writeGoalModelSelection,
  writeRuntimeSelection,
} from './runtime-selection.js';
import {
  receiveSidechatResult,
  reportSidechatResults,
  sidechatHandoffCollection,
  sidechatHandoffView,
  sidechatResultRef,
  dispatchedSidechatResult,
} from './sidechat-handoffs.js';
import { deleteWorkRequest, getWorkRequest, putWorkRequest } from './work-requests.js';

import {
  activeSteeringCollection,
  ConversationRows,
  type ActiveSteering,
  type Control,
  type Delivery,
  type Work,
} from './conversation-rows.js';
import type { StorageTransaction } from '@hi-harness/storage';

const backgroundWorkLog = createLogger('background-work');
const recentMainWindowMs = 30 * 60_000;
const recentMainMessageLimit = 24;

function logBackgroundBlock(
  taskId: string,
  pause: BackgroundPause,
  previousReason?: BackgroundPauseReason,
) {
  backgroundWorkLog.info('background_work.blocked', {
    taskType: 'conversation',
    taskId,
    previousReason,
    reason: pause.reason,
    budget: pause.budget,
  });
}

const createControl = (tx: StorageTransaction) =>
  tx.put<Control>('conversation-control', {
    id: 'main',
    expectedRevision: null,
    value: { streamId: randomUUID(), cursor: 0, floor: 0 },
  });
async function requireConversation(state: ConversationRows, id: string) {
  const item = await state.get('conversation-views', id);
  if (!item) throw new ApplicationError('not_found', 'Conversation not found');
  return item;
}
async function readAuthorizedArtifact(
  state: ConversationRows,
  context: RequestContext,
  conversationId: string,
  artifactId: string,
  progress: boolean,
) {
  const view = await requireConversation(state, conversationId);
  const row = await readArtifactRecord(state.tx, artifactId, progress);
  if (
    !row ||
    row.value.conversationId !== conversationId ||
    row.value.principalId !== context.principalId
  )
    return null;
  if (view.purpose === 'history') {
    const { runId } = row.value;
    if (!runId) return null;
    await requireSidechatOwner(state.tx, context, { runId });
  }
  return row.value;
}
function dispatchWork(work: Work | undefined) {
  if (!work) return null;
  return {
    phase: work.phase,
    forceFullHistory: work.forceFullHistory,
    dispatchPermission: work.dispatchPermission,
    enqueuedAt: work.enqueuedAt,
    view: {
      turnId: work.view.turnId,
      messageId: work.view.messageId,
      reason: work.view.reason,
      ...(work.view.runId ? { runId: work.view.runId } : {}),
    },
    origin: work.origin,
    ...(work.trigger ? { trigger: work.trigger } : {}),
    ...(work.background ? { background: work.background } : {}),
  };
}
async function forkTitle(state: ConversationRows, source: ConversationView) {
  // Allocate the suffix in the same transaction that publishes the chat.
  const used = new Set((await state.views({ recentSidechats: {} })).map((view) => view.title));
  const title = source.title.trim() || '新旁聊';
  const automatic =
    source.historySession?.localTranscript &&
    !(await state.get('sidechat-title-policy', source.conversationId));
  const base = automatic ? title.replace(/(?: \(\d+\)|（\d+）)$/u, '') : title;
  const wide = /\p{Script=Han}/u.test(base);
  for (let n = 2; ; n++) {
    const suffix = wide ? '（' + n + '）' : ' (' + n + ')';
    const prefix = base
      .slice(0, 120 - suffix.length)
      .replace(/[\uD800-\uDBFF]$/, '')
      .trimEnd();
    const candidate = prefix + suffix;
    if (candidate !== title && !used.has(candidate)) return candidate;
  }
}

async function copyForkTranscript(
  state: ConversationRows,
  context: RequestContext,
  conversationId: string,
  end: MessageView,
) {
  // Copy display data only. Never clone work, approvals, deliveries or tool calls.
  const rows = await forkTranscript(state.tx, context, end);
  const ids = new Map<string, string>();
  let seq = 0;
  for (const { message: row, runId: forkSourceRunId } of rows) {
    const messageId = randomUUID();
    ids.set(row.messageId, messageId);
    const copy: MessageView = {
      conversationId,
      messageId,
      seq: ++seq,
      role: row.role,
      text: row.displayText ?? row.text,
      ...(row.role === 'system' && { displayText: '' }),
      ...(row.messageId === end.messageId && { forkedFromConversationId: end.conversationId }),
      createdAt: row.createdAt,
      ...(forkSourceRunId && { forkSourceRunId }),
      ...(row.quote && {
        quote: { ...row.quote, messageId: ids.get(row.quote.messageId) ?? row.quote.messageId },
      }),
      ...(row.references && { references: row.references }),
      ...(row.eventReference && { eventReference: row.eventReference }),
    };
    await state.insert('conversation-messages', conversationMessageKey(conversationId, seq), copy);
  }
}
function dispatchCandidates(unfinished: Work[]) {
  const head = unfinished.find((item) => item.phase !== 'queued') ?? unfinished[0];
  const preferred =
    head?.phase === 'queued' && head.background
      ? unfinished.filter((w) => !w.background && (!w.trigger || w.trigger.kind === 'human'))
      : [];
  return { head, preferred };
}
function humanMessage(message?: MessageView) {
  return message?.role === 'user' && !message.origin;
}
function submittedAttachments(message: MessageView) {
  if (!humanMessage(message) || message.cardResponse || message.userInputReply) return [];
  // Quotes and references expand text with material that the user did not attach.
  const body = message.displayText ?? message.text;
  return body.includes('/.hh-attachments/') ? extractAttachmentLinks(body).attachments : [];
}
async function selectDispatchWork(state: ConversationRows, conversationId: string) {
  const { head, preferred } = dispatchCandidates(
    await state.work({ conversationId, unfinished: true }),
  );
  if (
    preferred.length &&
    ((await requireConversation(state, conversationId)).purpose ?? 'main') === 'main'
  ) {
    for (const w of preferred)
      if (w.trigger || humanMessage(await state.message(conversationId, w.view.messageId)))
        return dispatchWork(w);
  }
  return dispatchWork(head);
}
async function withRuntimeSelection(state: ConversationRows, view: ConversationView) {
  return readSelectedRuntime(state.tx, view, (await state.views({ main: true, limit: 1 }))[0]);
}
type Payload<T> = T extends { cursor: string } ? Omit<T, 'cursor'> : never;
/** Preparation failed before the execution port could dispatch a native Run. */
export class ContinuationUnavailable extends Error {}

export class ConversationPreparationError extends Error {
  constructor(cause: unknown) {
    super('runtime_preparation_failed', { cause });
  }
}
const terminal = (state: TurnView['state']) => ['succeeded', 'failed', 'cancelled'].includes(state);
export const retryingPreparation = 'sidechat_preparation_retry';
export const preparationTimeout = 'Conversation preparation timed out';
export const unconfirmedExecution = 'Execution ended without a confirmed result';
export const backgroundExpired = 'background_start_expired';
export const backgroundBudgetExhausted = 'background_budget_exhausted';
const backgroundTrigger = (trigger: RunTrigger | undefined) =>
  modelUsageSourceForTrigger(trigger) === 'background';
const resultText = (result: ConversationRunUpdate) =>
  result.outputs.map((output) => output.text).join('\n') ||
  result.detail?.run.messages
    .filter((m) => m.role === 'assistant' && m.phase !== 'commentary')
    .flatMap((m) => m.content.flatMap((part) => (part.type === 'text' ? [part.text] : [])))
    .join('\n') ||
  '';
const digest = (value: unknown) => createHash('sha256').update(JSON.stringify(value)).digest('hex');
const key = (context: RequestContext) => dataScopeKey(context.scope);
const now = () => new Date().toISOString();
const identifier = (value: string) => {
  if (typeof value !== 'string' || !/^[A-Za-z0-9_.:-]{1,160}$/.test(value))
    throw new ApplicationError('invalid_request', 'Invalid identifier');
};
const textInput = (value: string, max: number) => {
  if (typeof value !== 'string' || !value.trim() || value.length > max)
    throw new ApplicationError('invalid_request', 'Text is empty or too long');
};

async function humanInputsForTurn(
  state: ConversationRows,
  work: Work,
  trigger: MessageView,
  runId: string,
) {
  const human = (m: MessageView) => m.role === 'user' && !m.origin;
  const steering = await state.messages({
    conversationId: work.view.conversationId,
    steeringRunId: runId,
  });
  return [trigger, ...steering.filter((m) => m.messageId !== trigger.messageId)]
    .filter(
      (m) =>
        human(m) &&
        ((m.messageId === trigger.messageId && (!work.trigger || work.trigger.kind === 'human')) ||
          (m.steering?.runId === runId && m.steering.receipt.status === 'accepted')),
    )
    .sort((a, b) => a.seq - b.seq);
}

function deliveryFingerprint(
  context: RequestContext,
  input: DeliverMessageInput,
  transcriptOnly: boolean = input.transcriptOnly === true,
) {
  return digest([
    input.text,
    ...(input.quote
      ? [input.quote, input.displayText]
      : input.displayText !== undefined
        ? [input.displayText]
        : []),
    input.wake,
    ...(input.steer === false ? [false] : []),
    ...(transcriptOnly ? ['transcriptOnly'] : []),
    input.trigger ?? null,
    input.sourceRef ?? null,
    ...(input.cardResponse ? [input.cardResponse] : []),
    context.principalId,
    context.delegationRef ?? null,
    ...(input.displayText === undefined ? [] : [input.displayText]),
    ...(input.references === undefined ? [] : [input.references]),
    ...(input.eventReference === undefined ? [] : [input.eventReference]),
    ...(input.sidechatDispatch ? ['sidechat-dispatch'] : []),
    ...(input.sidechatResult
      ? ['sidechat-result', input.sidechatResult.conversationId, input.sidechatResult.turnId]
      : []),
  ]);
}

async function matchesLegacyTranscriptReceipt(
  state: ConversationRows,
  context: RequestContext,
  input: DeliverMessageInput,
  previous: Delivery,
) {
  // The legacy fingerprint alone also matches ordinary held text.
  if (
    !input.transcriptOnly ||
    !input.legacyTranscriptReceipt ||
    previous.status !== 'held' ||
    previous.fingerprint !== deliveryFingerprint(context, input, false)
  )
    return false;
  const { messageKey, sourceRef } = input.legacyTranscriptReceipt(previous.messageId);
  const entry = await state.get(
    'conversation-external',
    digest([input.conversationId, messageKey]),
  );
  if (!entry) return false;
  const receipt = await state.message(input.conversationId, entry.messageId);
  return receipt?.role === 'system' && receipt.sourceRef === sourceRef;
}

export function createConversationService(deps: ConversationDependencies): ConversationService {
  return createManagedConversationService(deps);
}

export function createManagedConversationService(
  deps: ConversationDependencies,
  runtime?: {
    sidechatRuntimeIds(context: RequestContext, view: ConversationView): string[] | undefined;
    permissionModes(
      context: RequestContext,
      profileId: string,
    ): readonly import('@hi-harness/contracts').RuntimePermission[];
  },
): ConversationService {
  async function checkSidechatOwner(
    state: ConversationRows,
    context: RequestContext,
    view: ConversationView,
  ) {
    const { conversationId } = view;
    if (view.historySession?.localTranscript) {
      await requireSidechatOwner(state.tx, context, { conversationId });
      return;
    }
    // An external system message can precede the first human turn without creating work.
    const owner =
      (await state.work({ conversationId, limit: 1 }))[0]?.origin ??
      (await state.deliveries({ conversationId, limit: 1 }))[0]?.origin;
    if (owner && !sameAuthority(owner, context))
      throw new ApplicationError('forbidden', 'Conversation input owner mismatch');
  }
  const contexts = new Map<string, RequestContext>();
  const lanes = new Map<string, Promise<void>>();
  // Per-turn signal that stops awaiting known-unsubmitted preparation (authorize/compile).
  const preparationCancels = new Map<string, () => void>();
  const retryCancels = new Set<() => void>();
  const cancelledPreparation = new Error('Preparation cancelled');
  // Rebuilt from committed state on resume; only unfinished lanes need polling.
  const pending = new Map<
    string,
    {
      revision: number;
      conversations: string[];
      expires: Record<string, number>;
    }
  >();
  const retention = Math.max(10, deps.changeRetention ?? 1000);
  let closed = false;
  const titleShutdown = new AbortController();
  let stopping = false;
  let closing: Promise<void> | undefined;
  let dispatchPaused = false;
  const cursor = (state: ConversationRows) =>
    state.control.value.streamId + ':' + state.control.value.cursor;
  function observeQuery(context: RequestContext, message: MessageView, trigger?: RunTrigger) {
    if (!deps.onQuery || message.cardResponse || message.userInputReply) return;
    // 通知在消息事务提交后执行，不等待上报，也不因观察器失败重放业务。
    void read(context, async (state) =>
      withRuntimeSelection(state, await requireConversation(state, message.conversationId)),
    )
      .then((conversation) =>
        deps.onQuery?.(context, { conversation, message, ...(trigger ? { trigger } : {}) }),
      )
      .catch(() => {});
  }
  function change(state: ConversationRows, payload: Payload<ConversationChange>) {
    return state.change(payload, retention);
  }
  async function update(state: ConversationRows, work: Work, patch: Partial<TurnView>) {
    work.view = { ...work.view, ...patch, updatedAt: now() };
    if (work.view.reason === '') delete work.view.reason;
    if (work.view.state !== 'queued' || work.view.backgroundPause?.reason !== work.view.reason)
      delete work.view.backgroundPause;
    await change(state, { type: 'turn.updated', turn: { ...work.view } });
  }
  async function checkBackgroundPause(context: RequestContext) {
    try {
      return backgroundPauseFor(await deps.canStartBackground?.(context));
    } catch {
      // The queued-work transition records read failures when the reason changes.
      return { reason: 'background_budget_unavailable' } as const;
    }
  }
  async function settleUnconfirmed(
    state: ConversationRows,
    work: Work,
    reason = unconfirmedExecution,
    runId = work.view.runId,
  ) {
    work.phase = 'settled';
    work.outcomeUnconfirmed = true;
    await update(state, work, {
      state: 'failed',
      reason,
      outcomeUnconfirmed: true,
      ...(runId ? { runId } : {}),
    });
  }
  async function reconcileDuplicate<T extends MessageReceipt | DeliveryReceipt>(
    context: RequestContext,
    receipt: T,
  ): Promise<T> {
    if (
      receipt.duplicate &&
      'turn' in receipt &&
      receipt.turn.outcomeUnconfirmed &&
      receipt.turn.runId
    ) {
      const { conversationId, turnId } = receipt.turn;
      try {
        receipt.turn = await service.reconcileTurn(context, conversationId, turnId);
      } catch (error) {
        if (error instanceof ApplicationError && error.message !== 'Turn owner mismatch')
          throw error;
        deps.onError?.(error, context, conversationId, 'conversation.reconcile');
      }
    }
    return receipt;
  }
  async function append(
    state: ConversationRows,
    input: Omit<MessageView, 'messageId' | 'seq' | 'createdAt'>,
  ) {
    if (input.role === 'user' && !input.origin && !input.cardResponse && !input.userInputReply) {
      const view = await requireConversation(state, input.conversationId);
      if (
        view.sidechatOrigin === 'hh' &&
        (!view.title || view.title === '新旁聊') &&
        !(await state.get('sidechat-title-policy', input.conversationId)) &&
        !(await state.messages({ conversationId: input.conversationId, human: true, limit: 1 }))
          .length
      ) {
        const opening = extractAttachmentLinks(input.displayText ?? input.text);
        const title = (opening.text || opening.attachments[0]?.name || '')
          .replace(/\s+/g, ' ')
          .trim();
        if (title) {
          view.title = Array.from(title).slice(0, 40).join('');
          const selection =
            opening.text && deps.generateSidechatTitle
              ? await readSelectedRuntime(state.tx, view)
              : undefined;
          if (selection?.runtimeProfileId) {
            state.sidechatTitle = {
              conversationId: view.conversationId,
              profileId: selection.runtimeProfileId,
              model: selection.runtimeModel,
              user: opening.text,
            };
            await state.put('sidechat-title-policy', input.conversationId, 'suggest');
          }
          await change(state, { type: 'conversation.created', conversation: view });
        }
      }
    }
    const seq = (await state.lastMessageSeq(input.conversationId)) + 1;
    const message: MessageView = { ...input, messageId: randomUUID(), seq, createdAt: now() };
    await state.insert(
      'conversation-messages',
      conversationMessageKey(message.conversationId, message.seq),
      message,
    );
    await indexTranscriptMessage(state.tx, message);
    await change(state, { type: 'message.created', message: structuredClone(message) });
    return message;
  }
  const sameAuthority = (a: RequestContext, b: RequestContext) =>
    a.principalId === b.principalId &&
    dataScopeKey(a.scope) === dataScopeKey(b.scope) &&
    a.delegationRef === b.delegationRef;
  async function enqueue(
    state: ConversationRows,
    context: RequestContext,
    input: {
      conversationId: string;
      clientMessageId: string;
      trigger?: RunTrigger;
    },
    message: MessageView,
    background?: BackgroundRunPolicy,
    pause?: BackgroundPause,
    dispatchPermission?: import('@hi-harness/contracts').RuntimePermission | null,
  ) {
    const view: TurnView = {
      turnId: randomUUID(),
      conversationId: input.conversationId,
      messageId: message.messageId,
      state: 'queued',
      ...(pause ? { reason: pause.reason, backgroundPause: pause } : {}),
      updatedAt: now(),
    };
    await state.insert('conversation-work', view.turnId, {
      view,
      origin: structuredClone(context),
      enqueuedAt: Date.now(),
      ...(dispatchPermission !== undefined ? { dispatchPermission } : {}),
      clientMessageId: input.clientMessageId,
      ...(input.trigger ? { trigger: structuredClone(input.trigger) } : {}),
      ...(background ? { background: structuredClone(background) } : {}),
      phase: 'queued',
      cancelRequested: false,
      receipts: {},
      outputIds: [],
    });
    await change(state, { type: 'turn.updated', turn: { ...view } });
    return view;
  }
  async function deliveryReceipt(
    state: ConversationRows,
    conversationId: string,
    requestKey: string,
    duplicate: boolean,
  ): Promise<DeliveryReceipt> {
    const delivery = (await state.get('conversation-deliveries', requestKey))!;
    const message = (await state.message(conversationId, delivery.messageId))!;
    if (delivery.status === 'queued')
      return {
        status: 'queued',
        message,
        duplicate,
        turn: (await state.work({ conversationId, messageIds: [message.messageId], limit: 1 }))[0]!
          .view,
      };
    return { status: delivery.status, message, duplicate };
  }
  async function transaction<T>(
    context: RequestContext,
    operation: (state: ConversationRows) => T | Promise<T>,
    writable = true,
  ): Promise<T> {
    if (closed) throw new ApplicationError('unavailable', 'Conversation service is closed');
    identifier(context.principalId);
    const scope = key(context);
    const committed = await deps.storage.transaction(context, async (tx) => {
      const control =
        (await tx.get<Control>('conversation-control', 'main')) ?? (await createControl(tx));
      let initialQueue: Work[] | undefined;
      let recoveredSteerPending = false;
      if (!pending.has(scope)) {
        const state = new ConversationRows(tx, control, true);
        initialQueue = await state.work({ unfinished: true });
        for (const work of initialQueue) {
          if (work.phase === 'blocked' && work.view.state === 'unknown_outcome')
            await settleUnconfirmed(state, work);
          else if (work.requestRef && (work.phase === 'submitted' || work.phase === 'dispatching'))
            work.recoveringAfterRestart = true;
        }
        recoveredSteerPending = await recoverSteering(state);
        state.control.revision = await state.flush();
      }
      const state = new ConversationRows(tx, control, writable);
      const result = await operation(state);
      const revision = await state.flush();
      if (pending.get(scope)?.revision === revision)
        return { result, sidechatTitle: state.sidechatTitle };
      const heads = new Map<string, Work>();
      const expires: Record<string, number> = {};
      const queue =
        !writable && !recoveredSteerPending && initialQueue
          ? initialQueue
          : await state.work({ unfinished: true });
      for (const work of queue) {
        if (work.phase === 'settled') continue;
        const id = work.view.conversationId;
        if (work.phase === 'queued' && work.background?.latestStartAt !== undefined)
          expires[id] = Math.min(expires[id] ?? Infinity, work.background.latestStartAt);
        const head = heads.get(id);
        if (!head || (head.phase === 'queued' && work.phase !== 'queued')) heads.set(id, work);
      }
      return {
        result,
        sidechatTitle: state.sidechatTitle,
        recoveredSteerPending,
        queue: {
          revision,
          expires,
          conversations: [...heads].filter(([, w]) => w.phase !== 'blocked').map(([id]) => id),
        },
      };
    });
    if (committed.queue && committed.queue.revision >= (pending.get(scope)?.revision ?? 0))
      pending.set(scope, committed.queue);
    if (committed.recoveredSteerPending) wake(context);
    if (committed.sidechatTitle && !stopping)
      void suggestTitle(structuredClone(context), committed.sidechatTitle).catch(() => {
        // The fallback title was saved with the message. Optional inference is attempted once.
      });
    return committed.result;
  }
  function read<T>(
    context: RequestContext,
    operation: (state: ConversationRows) => T | Promise<T>,
  ) {
    return transaction(context, operation, false);
  }
  function wake(context: RequestContext) {
    if (stopping) return;
    contexts.set(key(context), structuredClone(context));
    tick();
  }
  async function admitSteer(
    state: ConversationRows,
    requestKey: string,
    principalId: string,
    message: MessageView,
    runId: string,
  ) {
    await state.insert(activeSteeringCollection, requestKey, {
      conversationId: message.conversationId,
      runId,
      inputId: message.messageId,
      seq: message.seq,
    });
    await state.insert('conversation-steering', requestKey, {
      messageId: message.messageId,
      principalId,
      runId,
      phase: 'pending',
    });
  }

  function markSending(context: RequestContext, requestKey: string, attemptId: string) {
    return transaction(context, async (state) => {
      const steering = await state.get('conversation-steering', requestKey);
      if (steering?.phase !== 'pending') return false;
      steering.phase = 'sending';
      steering.attemptId = attemptId;
      return true;
    });
  }

  async function recoverSteering(state: ConversationRows): Promise<boolean> {
    let queued = false;
    let cursor: string | undefined;
    // The index is keyed by a digest. Restore message order before queueing
    // multiple pending follow-ups from the same conversation across pages.
    const active: (ActiveSteering & { requestKey: string })[] = [];
    do {
      const page = await state.tx.list<ActiveSteering>(activeSteeringCollection, {
        limit: 100,
        ...(cursor !== undefined ? { cursor } : {}),
      });
      for (const { id, value } of page.items) {
        active.push({ ...value, requestKey: id });
      }
      cursor = page.nextCursor;
    } while (cursor !== undefined);
    for (const value of active.sort((a, b) => a.seq - b.seq)) {
      const id = value.requestKey;
      const steering = await state.get('conversation-steering', id);
      if (steering?.phase === 'pending' || steering?.phase === 'sending') {
        const result = await applySteerReceiptInTx(
          state,
          {
            ...value,
            ...(steering.attemptId !== undefined ? { attemptId: steering.attemptId } : {}),
            receipt:
              steering.phase === 'sending'
                ? { status: 'unknown' }
                : {
                    status: 'not_supported',
                    disposition: 'next-turn',
                    reason: 'runtime_restarted_before_send',
                  },
          },
          true,
        );
        queued ||= result.shouldWake;
      }
      await state.tx.delete(activeSteeringCollection, id);
    }
    return queued;
  }

  async function applySteerReceiptInTx(
    state: ConversationRows,
    input: Omit<ActiveSteering, 'seq'> & {
      attemptId?: string;
      requestKey?: string;
      principalId?: string;
      receipt: RuntimeControlReceipt;
    },
    recovering = false,
  ): Promise<{ shouldWake: boolean; message?: MessageView }> {
    const message = await state.message(input.conversationId, input.inputId);
    if (!message?.steering || message.steering.runId !== input.runId)
      return { shouldWake: false, ...(message ? { message } : {}) };
    let requestKey = input.requestKey;
    if (!requestKey) {
      const clientMessageId =
        message.clientMessageId ??
        (await state.deliveries({ messageIds: [input.inputId], limit: 1 }))[0]?.steer
          ?.clientMessageId;
      if (!clientMessageId) return { shouldWake: false, message };
      requestKey = digest([input.conversationId, clientMessageId]);
    }

    const steering = await state.get('conversation-steering', requestKey);
    if (
      steering?.messageId !== input.inputId ||
      steering.runId !== input.runId ||
      (input.principalId !== undefined && steering.principalId !== input.principalId) ||
      steering.attemptId !== input.attemptId ||
      steering.phase === 'accepted' ||
      steering.phase === 'not_delivered' ||
      (steering.phase === 'pending' &&
        (!input.requestKey || input.receipt.status !== 'not_supported')) ||
      (steering.phase === 'unknown' && input.receipt.status === 'unknown')
    )
      return { shouldWake: false, message };

    const { receipt } = input;
    steering.phase =
      receipt.status === 'accepted'
        ? 'accepted'
        : receipt.status === 'not_supported'
          ? 'not_delivered'
          : 'unknown';
    if (!recovering) await state.tx.delete(activeSteeringCollection, requestKey);
    const delivery = await state.get('conversation-deliveries', requestKey);
    if (delivery) delivery.receipt = receipt;
    let shouldWake = false;
    // An uncertain steer is already visible. If rejected, detach it before its wake policy
    // can move it to a different session. Replayed receipts repair the same index entry.
    await indexTranscriptMessage(state.tx, message, { remove: receipt.status === 'not_supported' });
    if (receipt.status === 'not_supported' && delivery?.steer) {
      delete message.steering;
      await state.deleteSteering(requestKey);
      delivery.status = delivery.steer.wake === 'now' ? 'queued' : 'held';
      shouldWake = delivery.status === 'queued';
      if (shouldWake) {
        await enqueue(
          state,
          delivery.origin,
          {
            conversationId: input.conversationId,
            clientMessageId: delivery.steer.clientMessageId,
            ...(delivery.steer.trigger ? { trigger: delivery.steer.trigger } : {}),
          },
          message,
        );
      }
    } else {
      message.steering.receipt = receipt;
    }
    await change(state, { type: 'message.updated', message: structuredClone(message) });
    return { shouldWake, message };
  }
  type ReplyFallback = {
    context: RequestContext;
    text: string;
    origin: import('@hi-harness/contracts').ToolOrigin;
  };
  async function deliverReplyFallbacks(context: RequestContext) {
    if (!deps.deliverReplyFallback) return;
    let cursor: string | undefined;
    do {
      const page = await deps.storage.transaction(context, async (tx) => {
        const pending = await tx.list<ReplyFallback>('conversation-reply-fallbacks', {
          limit: 100,
          ...(cursor ? { cursor } : {}),
        });
        const owned = pending.items.filter(
          (row) => row.value.context.principalId === context.principalId,
        );
        if (!owned.length) return { ...pending, items: [] };
        const views = await tx.getMany(
          'conversation-views',
          owned.map((row) => row.value.origin.conversationId),
        );
        const viewIds = new Set(views.map((view) => view.id));
        return {
          ...pending,
          items: owned.filter((row) => viewIds.has(row.value.origin.conversationId)),
        };
      });
      for (const row of page.items) {
        await deps.deliverReplyFallback(row.value.context, row.value.text, row.value.origin);
        await deps.storage.transaction(context, (tx) =>
          tx.delete('conversation-reply-fallbacks', row.id),
        );
      }
      cursor = page.nextCursor ?? undefined;
    } while (cursor);
  }
  async function suggestTitle(context: RequestContext, input: SidechatTitleInput) {
    const signal = AbortSignal.any([titleShutdown.signal, AbortSignal.timeout(30_000)]);
    await deps.authorizeDispatch(context);
    if ((await checkBackgroundPause(context)) || signal.aborted) return;
    if (
      (await read(context, (state) => state.get('sidechat-title-policy', input.conversationId))) !==
      'suggest'
    )
      return;
    const title = (await deps.generateSidechatTitle!(context, input, signal))?.trim();
    if (!title || signal.aborted || /[\r\n]/.test(title) || Array.from(title).length > 80) return;
    await transaction(context, async (state) => {
      if (
        signal.aborted ||
        (await state.get('sidechat-title-policy', input.conversationId)) !== 'suggest'
      )
        return;
      const view = await requireConversation(state, input.conversationId);
      view.title = title;
      await state.tx.delete('sidechat-title-policy', input.conversationId);
      await change(state, { type: 'conversation.created', conversation: view });
    });
  }
  async function accept(context: RequestContext, turnId: string, result: ConversationRunUpdate) {
    if (dataScopeKey(result.scope) !== dataScopeKey(context.scope))
      throw new ApplicationError('conflict', 'Result scope does not match submitted work');
    await transaction(context, async (state) => {
      const work = await state.get('conversation-work', turnId);
      if (
        !work?.requestRef ||
        result.owner.kind !== 'conversation' ||
        result.owner.conversationId !== work.view.conversationId
      )
        throw new ApplicationError('conflict', 'Result owner does not match submitted work');
      identifier(result.resultId);
      identifier(result.runId);
      identifier(result.attemptId);
      const receiptKey = digest(result.resultId);
      const existing = work.receipts[receiptKey];
      if (existing) {
        if (existing !== digest(result))
          throw new ApplicationError('conflict', 'Result key reused with different content');
        return;
      }
      if (
        (work.view.runId && work.view.runId !== result.runId) ||
        (work.attemptId && work.attemptId !== result.attemptId)
      )
        throw new ApplicationError('conflict', 'Result execution does not match');
      const binding = await state.get('conversation-bindings', work.view.conversationId);
      const isolated = work.background?.sessionPolicy === 'fresh';
      if (
        !Number.isSafeInteger(result.binding.sessionEpoch) ||
        result.binding.sessionEpoch < 1 ||
        !Number.isSafeInteger(result.binding.acceptedThroughSeq) ||
        result.binding.acceptedThroughSeq < 0
      )
        throw new ApplicationError('conflict', 'Invalid binding receipt');
      if (
        !isolated &&
        binding &&
        !(
          work.attemptId === undefined &&
          work.requestRef.binding?.bindingId === binding.bindingId &&
          result.binding.sessionEpoch === binding.sessionEpoch + 1
        ) &&
        (binding.bindingId !== result.binding.bindingId ||
          binding.sessionEpoch !== result.binding.sessionEpoch)
      )
        throw new ApplicationError('conflict', 'Stale session binding');
      if (
        isolated &&
        work.executionBinding &&
        (work.executionBinding.bindingId !== result.binding.bindingId ||
          work.executionBinding.sessionEpoch !== result.binding.sessionEpoch)
      )
        throw new ApplicationError('conflict', 'Stale background session binding');
      work.receipts[receiptKey] = digest(result);
      // Preserve late receipts for audit; settled work cannot reopen or release a second reply.
      if (work.phase === 'settled') return;
      if (result.detail) {
        await state.put('conversation-run-index', result.runId, result.detail.run.conversationId);
        await putRunDetail(state.tx, structuredClone(result.detail));
        for (const event of result.detail.events) {
          if (
            event.type !== 'user_input_required' ||
            (
              await state.messages({
                requestRunId: result.runId,
                requestId: event.request.id,
                limit: 1,
              })
            ).length
          )
            continue;
          await append(state, {
            conversationId: work.view.conversationId,
            role: 'assistant',
            text: event.request.questions.map((q) => q.question).join('\n'),
            userInputRequest: { runId: result.runId, requestId: event.request.id },
          });
        }
        await change(state, {
          type: 'run.updated',
          conversationId: result.detail.run.conversationId,
          runId: result.runId,
        });
      }
      work.attemptId = result.attemptId;
      if (isolated) work.executionBinding = result.binding;
      else
        await state.put('conversation-bindings', work.view.conversationId, {
          ...result.binding,
          acceptedThroughSeq: Math.max(
            binding?.acceptedThroughSeq ?? 0,
            result.binding.acceptedThroughSeq,
          ),
        });
      if (result.state === 'unknown_outcome') {
        await settleUnconfirmed(state, work, result.reason || unconfirmedExecution, result.runId);
        if (!work.recoveringAfterRestart) return;
      } else {
        work.phase = terminal(result.state) ? 'settled' : 'submitted';
        await update(state, work, {
          runId: result.runId,
          state: result.state,
          reason: result.reason ?? '',
        });
      }
      const conversation = await requireConversation(state, work.view.conversationId);
      const trigger = (await state.message(work.view.conversationId, work.view.messageId))!;
      const spoken =
        (
          await state.messages({
            conversationId: conversation.conversationId,
            sourceRef: `speak:${conversation.conversationId}:${result.runId}`,
            limit: 1,
          })
        ).length > 0;
      const continuedRunId =
        work.trigger?.kind === 'platform' &&
        work.trigger.sourceId === 'hh.wake-continue' &&
        trigger.origin === 'platform' &&
        trigger.sourceRef?.startsWith('wake-continue:')
          ? trigger.sourceRef.slice('wake-continue:'.length)
          : undefined;
      const human = (!work.trigger || work.trigger.kind === 'human') && humanMessage(trigger);
      const outputAttempted = result.detail?.events.some(
        (event) => event.type === 'tool_started' && event.name === 'request_output',
      );
      const recoverUserReply =
        work.recoveringAfterRestart &&
        human &&
        !work.background &&
        !work.cancelRequested &&
        !spoken &&
        !outputAttempted;
      const restartInterrupted =
        recoverUserReply &&
        (result.state === 'unknown_outcome' ||
          result.state === 'cancelled' ||
          (result.state === 'succeeded' && !resultText(result).trim()));
      const wakeInterrupted =
        result.state === 'failed' && result.reason === 'runtime_wake_interrupted';
      if (
        restartInterrupted ||
        (wakeInterrupted &&
          !work.cancelRequested &&
          !work.background &&
          (continuedRunId || human) &&
          !(
            await state.work({ conversationId: conversation.conversationId, unfinished: true })
          ).some((item) => item.view.turnId !== turnId && !item.background))
      ) {
        const sourceRef = 'wake-continue:' + result.runId;
        const message = await append(state, {
          conversationId: conversation.conversationId,
          role: 'system',
          origin: 'platform',
          sourceRef,
          text: restartInterrupted
            ? (
                await createPromptService().render({
                  id: 'conversation.restart-reply',
                  version: '1.0.0',
                  variables: { user_message: trigger.text },
                })
              ).text
            : 'The system pause interrupted the previous run. Resume the last user request. Verify completed steps and tool outcomes first, then do only the remaining work.',
          displayText: '',
        });
        await enqueue(
          state,
          work.origin,
          {
            conversationId: conversation.conversationId,
            clientMessageId: sourceRef,
            trigger: {
              kind: 'platform',
              sourceId: 'hh.wake-continue',
              summary: 'Resume interrupted work',
            },
          },
          message,
          undefined,
          undefined,
          work.dispatchPermission,
        );
      }
      if (restartInterrupted || result.state === 'unknown_outcome') return;
      const recoveredReply =
        recoverUserReply && conversation.purpose !== 'history' && result.state === 'succeeded';
      const nativeReply =
        result.detail?.session.nativeFinalReply &&
        human &&
        !work.background &&
        conversation.purpose !== 'history' &&
        !outputAttempted;
      const replyToRunId =
        trigger.replyToRunId ??
        (recoveredReply || nativeReply ? result.runId : undefined) ??
        (conversation.purpose !== 'history' ? continuedRunId : undefined);
      const fallback = replyToRunId && !spoken ? resultText(result) : '';
      if (
        fallback &&
        deps.deliverReplyFallback &&
        result.state === 'succeeded' &&
        !work.cancelRequested
      ) {
        await state.tx.put<ReplyFallback>('conversation-reply-fallbacks', {
          id: result.runId,
          expectedRevision: null,
          value: {
            context: work.origin,
            text: fallback,
            origin: {
              conversationId: conversation.conversationId,
              runId: result.runId,
              replyToRunId: replyToRunId!,
              ...(work.trigger ? { trigger: work.trigger } : {}),
            },
          },
        });
      }
      const outputs: ConversationRunUpdate['outputs'] = fallback
        ? deps.deliverReplyFallback
          ? result.outputs
          : [{ outputItemId: `reply-fallback:${result.runId}`, text: fallback }]
        : result.outputs;
      if (isolated && result.state === 'succeeded' && !work.cancelRequested) {
        const outputId = 'background-summary-' + result.runId;
        const summary = resultText(result).trim();
        if (summary && !work.outputIds.includes(outputId)) {
          await append(state, {
            conversationId: work.view.conversationId,
            role: 'system',
            origin: 'platform',
            sourceRef: outputId,
            text: summary,
            displayText: '',
          });
          work.outputIds.push(outputId);
        }
      }
      if (!isolated && result.state === 'succeeded')
        for (const output of outputs) {
          identifier(output.outputItemId);
          textInput(output.text, 200_000);
          if (work.outputIds.includes(output.outputItemId)) continue;
          await append(state, {
            conversationId: work.view.conversationId,
            role: 'assistant',
            text: output.text,
            ...(output.displayText === undefined ? {} : { displayText: output.displayText }),
            originRunId: result.runId,
          });
          work.outputIds.push(output.outputItemId);
        }
      if (result.state !== 'succeeded' || work.cancelRequested || !work.requestRef) return;
      if (work.background || conversation.purpose === 'history' || trigger.replyToRunId) return;
      const humanMessages = await humanInputsForTurn(state, work, trigger, result.runId);
      if (!humanMessages.length || spoken || (recoveredReply && fallback)) return;
      const request = await getWorkRequest(state.tx, work.view.turnId, work.requestRef);
      if (!request.context.runtime?.toolNames?.includes('request_output')) return;
      // A dispatched output request without a committed message may have an unknown side effect.
      // Only a completely omitted tool call is safe to repair automatically.
      if (
        result.detail?.run.messages.some((m) =>
          m.content.some((part) => part.type === 'tool_call' && part.name === 'request_output'),
        )
      )
        return;
      const reminder = await createPromptService().render({
        id:
          conversation.purpose === 'goal'
            ? 'conversation.goal-reply-reminder'
            : 'conversation.reply-reminder',
        version: '1.2.0',
        variables: {
          user_messages: humanMessages.map((m) => m.text).join('\n\n'),
          result:
            resultText(result) ||
            '(The previous turn had no final text. Answer briefly using the original question and available context.)',
        },
      });
      const message = await append(state, {
        conversationId: conversation.conversationId,
        role: 'system',
        origin: 'platform',
        sourceRef: `reply:${result.runId}`,
        replyToRunId: result.runId,
        text: reminder.text,
        displayText: '',
      });
      await enqueue(
        state,
        work.origin,
        {
          conversationId: conversation.conversationId,
          clientMessageId: `reply:${result.runId}`,
          trigger: {
            kind: 'platform',
            sourceId: 'hh.reply-reminder',
            summary: 'Recover the user reply',
          },
        },
        message,
      );
    });
    await deliverReplyFallbacks(context);
  }
  async function expireQueued(context: RequestContext, conversationId: string) {
    await transaction(context, async (state) => {
      for (const work of await state.work({ conversationId, unfinished: true }))
        if (
          work.view.conversationId === conversationId &&
          work.phase === 'queued' &&
          work.background?.latestStartAt !== undefined &&
          Date.now() >= work.background.latestStartAt
        ) {
          work.phase = 'settled';
          await update(state, work, { state: 'cancelled', reason: backgroundExpired });
        }
    });
  }
  async function advance(context: RequestContext, conversationId: string) {
    const expiry = pending.get(key(context))?.expires[conversationId];
    if (expiry !== undefined && Date.now() >= expiry) await expireQueued(context, conversationId);
    let next = await read(context, (state) => selectDispatchWork(state, conversationId));
    if (!next || next.phase === 'blocked') return;
    if (next.phase === 'queued' && backgroundTrigger(next.trigger) && deps.canStartBackground) {
      // User work must remain runnable even if the budget store is unavailable. Submitted
      // work is selected ahead of this branch and is never bypassed or interrupted.
      const user = await read(context, async (state) =>
        dispatchWork(
          (await state.work({ conversationId, unfinished: true })).find(
            (item) => item.phase === 'queued' && !backgroundTrigger(item.trigger),
          ),
        ),
      );
      if (user) next = user;
      else {
        const pause = await checkBackgroundPause(next.origin);
        if (pause || isBackgroundPauseReason(next.view.reason)) {
          const turnId = next.view.turnId;
          const transition = await transaction(context, async (state) => {
            const current = await state.get('conversation-work', turnId);
            if (current?.phase !== 'queued') return;
            const reason = current.view.reason;
            const previousReason = isBackgroundPauseReason(reason) ? reason : undefined;
            if (pause) {
              if (!backgroundPauseChanged(current.view.backgroundPause, pause)) return;
              await update(state, current, { reason: pause.reason, backgroundPause: pause });
            } else {
              if (!previousReason) return;
              await update(state, current, { reason: '' });
            }
            return { previousReason };
          });
          if (transition) {
            if (pause) logBackgroundBlock(turnId, pause, transition.previousReason);
            else
              backgroundWorkLog.info('background_work.admitted', {
                taskType: 'conversation',
                taskId: turnId,
                previousReason: transition.previousReason,
              });
          }
        }
        if (pause) return;
      }
    }
    if (
      next.phase === 'queued' &&
      next.trigger &&
      next.trigger.kind !== 'human' &&
      deps.goalState
    ) {
      const { conversation, reply } = await read(context, async (state) => ({
        conversation: await requireConversation(state, conversationId),
        reply: (await state.message(conversationId, next!.view.messageId))?.replyToRunId,
      }));
      if (conversation.purpose === 'goal' && !reply) {
        const goalState = await deps.goalState(next.origin, conversation.goalId!);
        if (goalState === 'paused') {
          // Only undispatched automatic turns can be passed by human conversation.
          next = await read(context, async (state) => {
            for (const item of await state.work({ conversationId, unfinished: true })) {
              if (
                item.phase === 'queued' &&
                item.trigger &&
                item.trigger.kind !== 'human' &&
                !(await state.message(item.view.conversationId, item.view.messageId))?.replyToRunId
              )
                continue;
              return dispatchWork(item);
            }
            return null;
          });
          if (!next || next.phase === 'blocked') return;
        } else if (goalState === 'achieved' || goalState === 'cancelled') {
          await service.cancelTurn(context, conversationId, next.view.turnId);
          return;
        }
      }
    }
    return tracedSpan(
      'conversation.turn',
      {
        ...traceScope(next.origin),
        'hh.conversation.id': conversationId,
        'hh.turn.id': next.view.turnId,
      },
      async () => {
        if (next!.enqueuedAt !== undefined)
          recordWait('conversation.queue.wait', traceScope(next!.origin), next!.enqueuedAt);
        await advanceWork(context, conversationId, next!);
      },
    );
  }
  async function advanceWork(
    context: RequestContext,
    conversationId: string,
    work: NonNullable<ReturnType<typeof dispatchWork>>,
  ) {
    const execution = deps.execution;
    const compiler = deps.context
      ? traceServiceObject('conversation.context', deps.context)
      : undefined;
    if (!execution || !compiler) {
      await transaction(context, async (state) => {
        const current = (await state.get('conversation-work', work.view.turnId))!;
        if (current.view.reason !== 'Execution / Context dependency is not configured')
          await update(state, current, {
            reason: 'Execution / Context dependency is not configured',
          });
      });
      return;
    }
    const retry = work.phase === 'queued' && work.view.reason === retryingPreparation;
    if (retry && (dispatchPaused || stopping)) return;
    let runtimeProfileId: string | undefined;
    let scene = 'conversation.prepare';
    let requestPersisted = Boolean(work.view.runId);
    let cancelPreparation!: () => void;
    const preparationCancelled = new Promise<never>((_, reject) => {
      cancelPreparation = () => reject(cancelledPreparation);
    });
    preparationCancelled.catch(() => {});
    const preparationStartedAt = performance.now();
    const timeoutMs = deps.preparationTimeoutMs ?? 30_000;
    let preparationStage = '授权校验';
    let stageStartedAt = preparationStartedAt;
    const timing = createPreparationTiming({ monitorLoop: !retry });
    const measurePreparation = <T>(name: string, action: () => Promise<T>) =>
      timing.run(() => observePreparation(name, action));
    let timeout: ReturnType<typeof setTimeout> | undefined;
    let deadlineError: Error | undefined;
    const preparationTimedOut = new Promise<never>((_, reject) => {
      // A slow retry keeps its queue position. Do not spawn more overlapping compilers.
      if (retry) return;
      timeout = setTimeout(() => {
        const timedOutAt = performance.now();
        // 在超时发生时冻结诊断；迟到的准备结果不能改变告警中的现场。
        deadlineError = new Error(preparationTimeout, {
          cause: new Error(
            `会话准备超过总时间预算；超时步骤：${preparationStage}；尚未进入本次执行提交或结果核对\n` +
              `timeoutMs=${timeoutMs}; elapsedMs=${Math.round(timedOutAt - preparationStartedAt)}; stageElapsedMs=${Math.round(timedOutAt - stageStartedAt)}\n准备动作：${timing.describe(timedOutAt)}\n` +
              `conversationId=${conversationId}; turnId=${work.view.turnId}; messageId=${work.view.messageId}; runId=${work.view.runId ?? '尚未关联'}\n` +
              `runtimeProfileId=${runtimeProfileId ?? '尚未解析'}; requestId=${work.origin.requestId}; traceId=${work.origin.traceId}`,
          ),
        });
        reject(deadlineError);
      }, timeoutMs);
    });
    preparationTimedOut.catch(() => {});
    // Only for steps before the request is persisted; a late result is dropped, never submitted.
    const prepare = <T>(step: Promise<T>) =>
      Promise.race([step, preparationCancelled, preparationTimedOut]);
    preparationCancels.set(work.view.turnId, cancelPreparation);
    if (retry) retryCancels.add(cancelPreparation);
    try {
      await prepare(
        tracedSpan('conversation.prepare.authorize', traceScope(work.origin), () =>
          measurePreparation('authorize_dispatch', () => deps.authorizeDispatch(work.origin)),
        ),
      );
      preparationStage = '读取已冻结请求';
      stageStartedAt = performance.now();
      // Settling deletes the record; a turn that settled meanwhile must not be resent.
      const frozen = await tracedSpan(
        'conversation.prepare.read_request',
        traceScope(work.origin),
        () =>
          measurePreparation('read_frozen_request', () =>
            read(context, async (state) => {
              const current = (await state.get('conversation-work', work.view.turnId))!;
              if (current.phase === 'settled') return null;
              return current.requestRef
                ? getWorkRequest(state.tx, work.view.turnId, current.requestRef)
                : undefined;
            }),
          ),
      );
      if (frozen === null) return;
      let request = frozen;
      runtimeProfileId = request?.runtimeProfileId;
      requestPersisted ||= Boolean(frozen);
      if (!request) {
        preparationStage = '读取会话历史和运行配置';
        stageStartedAt = performance.now();
        const { turnAttachments, ...input } = await tracedSpan(
          'conversation.prepare.history',
          traceScope(work.origin),
          () =>
            measurePreparation('read_history', () =>
              read(context, async (state) => {
                const trigger = (await state.message(conversationId, work.view.messageId))!;
                const review = work.background?.communicationReview;
                const held = new Set<string>();
                const visibleMessages = async (rows: MessageView[]) => {
                  if (!rows.length) return rows;
                  const owners = new Map<string, RequestContext>();
                  for (const d of await state.deliveries({
                    messageIds: rows.map((m) => m.messageId),
                  })) {
                    if (!owners.has(d.messageId)) owners.set(d.messageId, d.origin);
                    if (d.status === 'held') held.add(d.messageId);
                  }
                  return rows.filter((m) => {
                    if (m.transcriptOnly) return false;
                    const owner = owners.get(m.messageId);
                    return !owner || sameAuthority(owner, work.origin);
                  });
                };
                let compiledTrigger = trigger;
                if (review) {
                  const day = new Intl.DateTimeFormat('en-CA', { timeZone: review.timezone });
                  const date = day.format(Date.parse(review.plannedAt));
                  const rows = (
                    await visibleMessages(await state.messages({ conversationId }))
                  ).filter(
                    (m) =>
                      m.conversationId === conversationId &&
                      m.createdAt <= review.plannedAt &&
                      day.format(Date.parse(m.createdAt)) === date &&
                      (m.role === 'assistant' ||
                        m.sourceRef?.startsWith('speak:') ||
                        (m.role === 'user' && !m.origin)) &&
                      (m.displayText ?? m.text).trim(),
                  );
                  const sample = rows
                    .slice(-100)
                    .map((m) => [
                      m.createdAt,
                      m.role === 'user' ? 'user' : 'assistant',
                      (m.displayText ?? m.text).slice(0, 500),
                    ]);
                  compiledTrigger = {
                    ...trigger,
                    text:
                      trigger.text +
                      '\n' +
                      JSON.stringify({
                        date,
                        timezone: review.timezone,
                        total: rows.length,
                        conversationId,
                        speakDelivered: rows.filter((m) =>
                          m.sourceRef?.startsWith(`speak:${conversationId}:`),
                        ).length,
                        messageExcerpts: sample,
                      }),
                  };
                }
                const binding = await state.get('conversation-bindings', conversationId);
                const conversation = await withRuntimeSelection(
                  state,
                  await requireConversation(state, conversationId),
                );
                if (work.dispatchPermission !== undefined) {
                  const permission = work.dispatchPermission;
                  if (
                    conversation.purpose !== 'history' ||
                    !conversation.runtimeProfileId ||
                    (permission &&
                      !runtime
                        ?.permissionModes(work.origin, conversation.runtimeProfileId)
                        .includes(permission))
                  )
                    throw new ApplicationError(
                      'unavailable',
                      'Dispatched permission is no longer supported',
                    );
                  // Never restore broader access after a change or let a later grant expand this turn.
                  if (permission === 'ask') conversation.runtimePermission = 'ask';
                  else if ((conversation.runtimePermission ?? null) !== permission)
                    throw new ApplicationError(
                      'conflict',
                      'Worker permission changed before dispatch',
                    );
                }
                const continuationOnly =
                  !work.forceFullHistory &&
                  !work.background &&
                  conversation.purpose !== 'history' &&
                  binding &&
                  deps.canContinue?.(work.origin, conversation, binding);
                const historyWork = work.background
                  ? []
                  : await state.work({ conversationId, historyExceptionsAfter: work.view.turnId });
                const unconfirmedRuns = new Set(
                  historyWork
                    .filter((item) => item.outcomeUnconfirmed)
                    .map((item) => item.view.runId),
                );
                const isolatedRuns = new Set(
                  historyWork
                    .filter((item) => item.background?.sessionPolicy === 'fresh')
                    .flatMap((item) => (item.view.runId ? [item.view.runId] : [])),
                );
                const unprocessedTriggers = new Set(
                  historyWork
                    .filter((item) => item.view.turnId !== work.view.turnId)
                    .map((item) => item.view.messageId),
                );
                const eligible = (m: MessageView) =>
                  (!m.steering || m.steering.receipt.status === 'accepted') &&
                  (!m.originRunId || !isolatedRuns.has(m.originRunId)) &&
                  !unprocessedTriggers.has(m.messageId);
                let recentMainMessages: MessageView[] | undefined;
                if (
                  deps.context?.prepareRecentMainMessages &&
                  !work.background &&
                  (conversation.purpose ?? 'main') === 'main' &&
                  (!work.trigger || work.trigger.kind === 'human') &&
                  trigger.role === 'user' &&
                  !trigger.origin &&
                  !trigger.eventReference &&
                  !trigger.cardResponse &&
                  !trigger.userInputReply &&
                  !trigger.steering &&
                  trigger.seq > 1
                ) {
                  const triggerTime = Date.parse(trigger.createdAt);
                  if (Number.isFinite(triggerTime)) {
                    const rows = await state.messages({
                      conversationId,
                      from: new Date(triggerTime - recentMainWindowMs).toISOString(),
                      to: trigger.createdAt,
                      throughSeq: trigger.seq - 1,
                      latest: true,
                      excludeTranscriptOnly: true,
                      limit: recentMainMessageLimit,
                    });
                    recentMainMessages = (await visibleMessages(rows)).filter(
                      (message) =>
                        eligible(message) &&
                        (message.role === 'user' || message.role === 'assistant') &&
                        !message.origin &&
                        !message.eventReference &&
                        !message.cardResponse &&
                        !message.userInputRequest &&
                        !message.userInputReply &&
                        message.text.trim(),
                    );
                  }
                }
                let messages: MessageView[];
                let truncated = false;
                if (work.background) messages = [compiledTrigger];
                else if (continuationOnly) {
                  const through = Math.min(binding.acceptedThroughSeq, trigger.seq - 1);
                  const delta = (
                    await visibleMessages(
                      await state.messages({ conversationId, afterSeq: through }),
                    )
                  ).filter(eligible);
                  let previous: MessageView | undefined;
                  // Preserve one earlier eligible message for recall even across hidden or delegated inputs.
                  for await (const rows of historyPages(through, 16)) {
                    previous = rows.reverse().find(eligible);
                    if (previous) break;
                  }
                  messages = previous ? [previous, ...delta] : delta;
                } else {
                  ({ messages, truncated } = await recoveryHistory(
                    historyPages(),
                    eligible,
                    trigger.messageId,
                    binding?.acceptedThroughSeq,
                  ));
                }
                async function* historyPages(throughSeq?: number, size = 512) {
                  while (throughSeq === undefined || throughSeq > 0) {
                    const rows = await state.messages({
                      conversationId,
                      latest: true,
                      limit: size,
                      ...(throughSeq !== undefined && { throughSeq }),
                    });
                    if (!rows.length) return;
                    yield await visibleMessages(rows);
                    if (rows.length < size) return;
                    throughSeq = rows[0]!.seq - 1;
                  }
                }
                let windowRuns: Set<string | undefined> | undefined;
                if (truncated) {
                  const turns = await state.work({
                    conversationId,
                    messageIds: messages.map((m) => m.messageId),
                  });
                  windowRuns = new Set([
                    ...messages.map((m) => m.originRunId),
                    ...turns.map((w) => w.view.runId),
                  ]);
                }
                const history =
                  work.background || continuationOnly
                    ? []
                    : await tracedSpan(
                        'conversation.prepare.run_history',
                        traceScope(work.origin),
                        async () =>
                          getRunBodies(
                            state.tx,
                            (await state.runIds(conversationId)).filter(
                              (id) =>
                                !unconfirmedRuns.has(id) &&
                                !isolatedRuns.has(id) &&
                                (!windowRuns || windowRuns.has(id)),
                            ),
                          ),
                      );
                const heldMessages =
                  held.size && !work.background
                    ? messages.filter(
                        (m) =>
                          held.has(m.messageId) &&
                          m.role === 'user' &&
                          !m.steering &&
                          m.seq > (binding?.acceptedThroughSeq ?? 0),
                      )
                    : [];
                return {
                  conversation,
                  heldMessageSeqs: heldMessages.map((m) => m.seq),
                  turnAttachments: [
                    ...heldMessages.flatMap(submittedAttachments),
                    ...submittedAttachments(trigger),
                  ],
                  trigger: compiledTrigger,
                  ...(truncated ? { truncatedHistory: true as const } : {}),
                  messages,
                  ...(recentMainMessages?.length ? { recentMainMessages } : {}),
                  ...(continuationOnly ? { continuationOnly: true as const } : {}),
                  ...(work.trigger ? { runTrigger: work.trigger } : {}),
                  ...(work.background ? { background: work.background } : {}),
                  ...(binding ? { binding } : {}),
                  runs: history.map((row) => row.value),
                  runRevisions: history.map((row) => row.revision),
                };
              }),
            ),
        );
        runtimeProfileId = input.conversation.runtimeProfileId ?? deps.runtimeProfileId;
        preparationStage = '编译上下文（含模型配置解析）';
        stageStartedAt = performance.now();
        const {
          replyToRunId: _compilerReply,
          latestStartAt: _compilerCutoff,
          turnAttachments: _compilerAttachments,
          ...compiled
        } = await prepare(
          timing.run(() =>
            observePreparation('context.compile', () =>
              withModelUsageSource(
                work.origin,
                modelUsageSourceForTrigger(
                  work.trigger ?? { kind: 'human', messageId: work.view.messageId },
                ),
                () => compiler.compile(work.origin, input),
              ),
            ),
          ),
        );
        const pack = {
          ...compiled,
          ...(turnAttachments.length ? { turnAttachments } : {}),
          ...(input.trigger.replyToRunId ? { replyToRunId: input.trigger.replyToRunId } : {}),
          ...(work.background?.latestStartAt !== undefined
            ? { latestStartAt: work.background.latestStartAt }
            : {}),
        };
        if (pack.owner.kind !== 'conversation' || pack.owner.conversationId !== conversationId)
          throw new ApplicationError('conflict', 'Context owner mismatch');
        if (dataScopeKey(pack.scope) !== dataScopeKey(work.origin.scope))
          throw new ApplicationError('conflict', 'Context account or Agent mismatch');
        if (
          pack.agentDefinition &&
          dataScopeKey(pack.agentDefinition.scope) !== dataScopeKey(work.origin.scope)
        )
          throw new ApplicationError('conflict', 'Agent definition scope mismatch');
        if (
          work.trigger &&
          work.trigger.kind !== 'human' &&
          !input.trigger.replyToRunId &&
          input.conversation.purpose === 'goal' &&
          deps.goalState
        ) {
          const state = await measurePreparation('read_goal_state', () =>
            deps.goalState!(work.origin, input.conversation.goalId!),
          );
          if (state === 'paused') return;
          if (state === 'achieved' || state === 'cancelled') {
            await service.cancelTurn(context, conversationId, work.view.turnId);
            return;
          }
        }
        request = {
          requestKey: work.view.turnId,
          owner: { kind: 'conversation', conversationId },
          triggerMessageId: work.view.messageId,
          ...(input.heldMessageSeqs.length && { heldMessageSeqs: input.heldMessageSeqs }),
          triggerText: input.trigger.text,
          context: pack,
          runtimeProfileId: input.conversation.runtimeProfileId ?? deps.runtimeProfileId,
          ...(work.trigger ? { trigger: work.trigger } : {}),
          ...(work.background ? { background: work.background } : {}),
          sessionPolicy: 'reuse_main',
          ...(input.continuationOnly
            ? { historyMode: 'continuation' }
            : work.forceFullHistory
              ? { historyMode: 'restore' }
              : {}),
          ...(input.binding ? { binding: input.binding } : {}),
        };
        const prepared = await measurePreparation('persist_prepared_request', () =>
          transaction(context, async (state) => {
            const current = (await state.get('conversation-work', work.view.turnId))!;
            if (current.phase === 'settled') return false;
            if (
              current.background?.latestStartAt !== undefined &&
              Date.now() >= current.background.latestStartAt
            ) {
              current.phase = 'settled';
              await update(state, current, { state: 'cancelled', reason: backgroundExpired });
              return false;
            }
            current.requestRef = await putWorkRequest(state.tx, current.view.turnId, request!);
            current.phase = 'dispatching';
            await update(state, current, { state: 'starting', reason: '' });
            return true;
          }),
        );
        if (!prepared) return;
        requestPersisted = true;
      }
      timing.stop();
      scene = work.view.runId ? 'conversation.reconcile' : 'conversation.dispatch';
      let result = work.view.runId
        ? await execution.reconcile(work.origin, work.view.runId)
        : await execution.submit(work.origin, request);
      await accept(context, work.view.turnId, result);
      const cancel = await read(
        context,
        async (state) => (await state.get('conversation-work', work.view.turnId))!.cancelRequested,
      );
      if (cancel && !terminal(result.state) && result.state !== 'unknown_outcome') {
        result = await execution.cancel(work.origin, result.runId);
        await accept(context, work.view.turnId, result);
      }
    } catch (error) {
      // Cancellation settles the turn. Shutdown and pause leave an interrupted retry queued.
      if (error === cancelledPreparation) return;
      const preparationReason =
        error instanceof ConversationPreparationError && error.cause instanceof Error
          ? error.cause.message
          : undefined;
      await transaction(context, async (state) => {
        const current = (await state.get('conversation-work', work.view.turnId))!;
        if (current.phase === 'settled') return;
        if (
          deadlineError &&
          error === deadlineError &&
          current.phase === 'queued' &&
          !current.requestRef &&
          !current.view.runId &&
          !current.cancelRequested &&
          !current.background &&
          (!current.trigger || current.trigger.kind === 'human') &&
          (await requireConversation(state, conversationId)).purpose === 'history' &&
          humanMessage(await state.message(conversationId, current.view.messageId))
        ) {
          // Reuse the durable turn and its request key. The next dispatch rechecks authority.
          await update(state, current, { reason: retryingPreparation });
          return;
        }
        if (error instanceof ContinuationUnavailable && current.requestRef && !current.view.runId) {
          await deleteWorkRequest(state.tx, current.view.turnId);
          delete current.requestRef;
          current.forceFullHistory = true;
          current.phase = 'queued';
          await update(state, current, { state: 'queued', reason: '' });
          return;
        }
        if (current.requestRef && !(error instanceof ConversationPreparationError)) {
          await settleUnconfirmed(state, current);
          return;
        }
        current.phase = 'settled';
        await update(state, current, {
          state: preparationReason === backgroundExpired ? 'cancelled' : 'failed',
          reason:
            preparationReason === unconfirmedExecution ||
            preparationReason === 'runtime_session_busy' ||
            preparationReason === backgroundExpired
              ? preparationReason
              : error instanceof Error && error.message === preparationTimeout
                ? preparationTimeout
                : error instanceof ApplicationError
                  ? error.message
                  : 'Execution preparation failed',
        });
      });
      if (error instanceof ContinuationUnavailable || preparationReason === backgroundExpired)
        return;
      if (!requestPersisted && error !== cancelledPreparation && !work.background)
        await deps.onPreparationAborted?.(work.origin, conversationId);
      deps.onError?.(error, work.origin, conversationId, scene, runtimeProfileId);
    } finally {
      timing.stop();
      if (timeout) clearTimeout(timeout);
      preparationCancels.delete(work.view.turnId);
      retryCancels.delete(cancelPreparation);
    }
  }
  function tick() {
    if (closed || stopping || dispatchPaused) return;
    for (const context of contexts.values()) {
      const queued = pending.get(key(context));
      const due = Object.entries(queued?.expires ?? {})
        .filter(([, at]) => Date.now() >= at)
        .map(([id]) => id);
      for (const conversationId of new Set([...(queued?.conversations ?? []), ...due])) {
        const lane = key(context) + ':' + conversationId;
        if (lanes.has(lane) || closed || stopping) continue;
        const task = advance(context, conversationId)
          .catch((error: unknown) =>
            deps.onError?.(error, context, conversationId, 'conversation.schedule'),
          )
          .finally(() => lanes.delete(lane));
        lanes.set(lane, task);
      }
    }
  }
  const timer = setInterval(tick, deps.pollIntervalMs ?? 200);
  timer.unref();

  async function enqueueMessage(
    context: RequestContext,
    supplied: SendMessageInput & { trigger?: RunTrigger },
    background?: BackgroundRunPolicy,
    expectedTarget?: BackgroundRunTarget,
  ): Promise<MessageReceipt> {
    let input = structuredClone(supplied);
    if (input.eventReference !== undefined) {
      const parsed = MessageEventReferenceSchema.safeParse(input.eventReference);
      if (!parsed.success) throw new ApplicationError('invalid_request', 'Invalid event reference');
      input = { ...input, eventReference: parsed.data };
    }
    identifier(input.clientMessageId);
    textInput(input.text, 32_000);
    if (
      input.displayText !== undefined &&
      !(input.displayText === '' && (background || input.quote))
    )
      textInput(input.displayText, 32_000);
    if (input.references !== undefined) {
      const parsed = MessageReferencesSchema.safeParse(input.references);
      if (!parsed.success)
        throw new ApplicationError('invalid_request', 'Invalid message references');
      input = { ...input, references: parsed.data };
    }
    const receipt = await transaction(context, async (state) => {
      const conversation = await state.get('conversation-views', input.conversationId);
      if (
        expectedTarget &&
        (!conversation ||
          (expectedTarget.purpose === 'goal'
            ? conversation.purpose !== 'goal' || conversation.goalId !== expectedTarget.goalId
            : conversation.purpose === 'goal' || conversation.purpose === 'history'))
      )
        throw new ApplicationError(
          'background_target_mismatch',
          'Background target no longer matches the expected managed conversation',
        );
      if (!conversation) throw new ApplicationError('not_found', 'Conversation not found');
      if (conversation.purpose === 'history')
        await checkSidechatOwner(state, context, conversation);
      if (background && conversation.purpose === 'history')
        throw new ApplicationError(
          'invalid_request',
          'Background work requires a managed conversation',
        );
      const requestKey = digest([input.conversationId, input.clientMessageId]);
      if (
        (await state.get('conversation-external', requestKey)) ||
        (await state.get('conversation-steering', requestKey))
      )
        throw new ApplicationError('conflict', 'Message key already used for delivery');
      const previous = (
        await state.work({
          conversationId: input.conversationId,
          clientMessageId: input.clientMessageId,
          limit: 1,
        })
      )[0];
      if (previous) {
        const message = (await state.message(input.conversationId, previous.view.messageId))!;
        if ((background || previous.background) && !sameAuthority(previous.origin, context))
          throw new ApplicationError('forbidden', 'Background owner mismatch');
        if (
          message.text !== input.text ||
          message.displayText !== input.displayText ||
          JSON.stringify(message.references) !== JSON.stringify(input.references) ||
          JSON.stringify(message.quote) !== JSON.stringify(input.quote) ||
          JSON.stringify(message.eventReference) !== JSON.stringify(input.eventReference) ||
          JSON.stringify(previous.trigger) !== JSON.stringify(input.trigger) ||
          JSON.stringify(previous.background) !== JSON.stringify(background)
        )
          throw new ApplicationError('conflict', 'Message key reused with different content');
        return { message, turn: previous.view, duplicate: true };
      }
      if (await state.get('conversation-deliveries', requestKey))
        throw new ApplicationError('conflict', 'Message key already used for delivery');
      if (background) {
        const owner =
          (await state.work({ conversationId: input.conversationId, limit: 1 }))[0]?.origin ??
          (await state.deliveries({ conversationId: input.conversationId, limit: 1 }))[0]?.origin;
        if (owner && !sameAuthority(owner, context))
          throw new ApplicationError('forbidden', 'Background owner mismatch');
      }
      const message = await append(state, {
        conversationId: input.conversationId,
        role: input.trigger && input.trigger.kind !== 'human' ? 'system' : 'user',
        text: input.text,
        ...(input.displayText === undefined ? {} : { displayText: input.displayText }),
        ...(input.references === undefined ? {} : { references: input.references }),
        ...(input.eventReference ? { eventReference: input.eventReference } : {}),
        ...(input.quote ? { quote: input.quote } : {}),
        ...(input.trigger && input.trigger.kind !== 'human' ? { origin: input.trigger.kind } : {}),
      });
      const view = await enqueue(
        state,
        context,
        {
          conversationId: input.conversationId,
          clientMessageId: input.clientMessageId,
          ...(input.trigger ? { trigger: input.trigger } : {}),
        },
        message,
        background,
      );
      return { message, turn: view, duplicate: false };
    });
    if (!receipt.duplicate) observeQuery(context, receipt.message, input.trigger);
    wake(context);
    return reconcileDuplicate(context, receipt);
  }

  const service: ConversationService = {
    async saveSidechatFork(context, input, creationKey, nativeSessionId) {
      identifier(nativeSessionId);
      if (input.title !== undefined) textInput(input.title, 120);
      return transaction(context, async (state) => {
        const previous = await state.get('conversation-creations', creationKey);
        if (previous) return previous;
        const source = await withRuntimeSelection(
          state,
          await requireConversation(state, input.conversationId),
        );
        const profileId = source.runtimeProfileId;
        const end = await state.message(input.conversationId, input.messageId);
        if (
          !profileId ||
          source.purpose !== 'history' ||
          source.sidechatOrigin !== 'hh' ||
          !end ||
          end.role !== 'assistant' ||
          !(end.originRunId || end.forkSourceRunId)
        )
          throw new ApplicationError('conflict', 'Side chat fork point is unavailable');
        // Native dispatch can overlap a profile switch. Never publish its ID under another profile.
        const runId = end.forkSourceRunId ?? end.originRunId!;
        if ((await getRunDetail(state.tx, runId))?.value.session.profileId !== profileId)
          throw new ApplicationError('conflict', 'Side chat Runtime changed during fork');
        const conversationId = randomUUID();
        const fork: ConversationView = {
          accountId: context.scope.accountId,
          agentId: context.scope.agentId,
          conversationId,
          title: input.title ?? (await forkTitle(state, source)),
          purpose: 'history',
          sidechatOrigin: 'hh',
          ...(source.sidechatFolderId && { sidechatFolderId: source.sidechatFolderId }),
          runtimeProfileId: profileId,
          historySession: {
            profileId,
            nativeSessionId,
            nativeSessionVersion: nativeSessionId,
            localTranscript: true,
            ...(source.historySession?.cwd && { cwd: source.historySession.cwd }),
          },
          createdAt: now(),
        };
        await state.insert('conversation-views', conversationId, fork);
        if (input.title !== undefined)
          await state.put('sidechat-title-policy', conversationId, 'manual');
        await state.insert('conversation-creations', creationKey, conversationId);
        await state.tx.delete('sidechat-fork-intents', creationKey);
        await writeRuntimeSelection(
          state.tx,
          {
            profileId,
            ...(source.runtimeModel && { model: source.runtimeModel }),
            ...(source.runtimePermission && { permission: source.runtimePermission }),
          },
          conversationId,
        );
        await copyForkTranscript(state, context, conversationId, end);
        await change(state, { type: 'conversation.created', conversation: fork });
        return conversationId;
      });
    },
    async bindConversation(context, input) {
      identifier(input.profileId);
      identifier(input.nativeSessionId);
      textInput(input.title, 120);
      if (input.cwd !== undefined) textInput(input.cwd, 4096);
      return transaction(context, async (state) => {
        const existing = (
          await state.views({
            history: { nativeSessionId: input.nativeSessionId, profileId: input.profileId },
            limit: 1,
          })
        )[0];
        if (existing) {
          if (
            !input.summaryOnly &&
            existing.historySession!.nativeSessionVersion !== input.nativeSessionVersion
          )
            throw new ApplicationError('conflict', 'Native session identity changed');
          return withRuntimeSelection(state, existing);
        }
        const binding = {
          profileId: input.profileId,
          nativeSessionId: input.nativeSessionId,
          nativeSessionVersion: input.nativeSessionVersion,
          ...(input.cwd ? { cwd: input.cwd } : {}),
          ...(input.summaryOnly ? { summaryOnly: true as const } : {}),
        };
        if (input.conversationId) {
          const draft = await requireConversation(state, input.conversationId);
          if (
            draft.purpose !== 'history' ||
            draft.runtimeProfileId !== input.profileId ||
            draft.historySession
          )
            throw new ApplicationError('conflict', 'History draft binding changed');
          draft.historySession = binding;
          if (draft.sidechatOrigin !== 'hh') draft.title = input.title;
          await change(state, { type: 'conversation.created', conversation: draft });
          return withRuntimeSelection(state, draft);
        }
        const conversation: ConversationView = {
          accountId: context.scope.accountId,
          agentId: context.scope.agentId,
          conversationId: randomUUID(),
          title: input.title,
          purpose: 'history',
          ...(input.sidechatOrigin ? { sidechatOrigin: input.sidechatOrigin } : {}),
          historySession: binding,
          createdAt: now(),
        };
        await state.insert('conversation-views', conversation.conversationId, conversation);
        await change(state, { type: 'conversation.created', conversation });
        return withRuntimeSelection(state, conversation);
      });
    },
    async create(context, input) {
      identifier(input.clientConversationId);
      if (input.historyProfileId) identifier(input.historyProfileId);
      if (!input.historyProfileId || input.title) textInput(input.title, 120);
      const creationKey = digest(input.clientConversationId);
      async function existingCreation(state: ConversationRows) {
        const id = await state.get('conversation-creations', creationKey);
        if (!id) return;
        const conversation = await requireConversation(state, id);
        if (
          input.historyProfileId
            ? conversation.purpose !== 'history' ||
              (conversation.historySession?.profileId ?? conversation.runtimeProfileId) !==
                input.historyProfileId
            : conversation.purpose === 'history' || conversation.title !== input.title
        )
          throw new ApplicationError('conflict', 'Conversation key reused');
        return withRuntimeSelection(state, conversation);
      }
      let model: RuntimeModelSelection | undefined;
      if (input.historyProfileId && input.prepareHistoryModel) {
        // Recover lost replies before consulting the catalog. Keep model discovery outside storage.
        const previous = await read(context, existingCreation);
        if (previous) return previous;
        try {
          model = await input.prepareHistoryModel();
        } catch (error) {
          const committed = await read(context, existingCreation);
          if (committed) return committed;
          throw error;
        }
      }
      return transaction(context, async (state) => {
        const previous = await existingCreation(state);
        if (previous) return previous;
        const main = (await state.views({ main: true, limit: 1 }))[0];
        if (main && !input.historyProfileId) return main;
        const conversation: ConversationView = {
          accountId: context.scope.accountId,
          agentId: context.scope.agentId,
          conversationId: randomUUID(),
          title: input.title,
          createdAt: now(),
          ...(input.historyProfileId
            ? { purpose: 'history', runtimeProfileId: input.historyProfileId, sidechatOrigin: 'hh' }
            : {}),
        };
        await state.insert('conversation-views', conversation.conversationId, conversation);
        await state.insert('conversation-creations', creationKey, conversation.conversationId);
        if (input.historyProfileId) {
          // A dispatched worker must never pick up a stale choice for an inactive profile.
          const permission =
            input.dispatchPermission === undefined
              ? await initialSidechatPermission(state.tx, input.historyProfileId, main)
              : input.dispatchPermission;
          if (permission || model)
            await writeRuntimeSelection(
              state.tx,
              {
                profileId: input.historyProfileId,
                ...(permission ? { permission } : {}),
                ...(model ? { model } : {}),
              },
              conversation.conversationId,
            );
        }
        const selected = await withRuntimeSelection(state, conversation);
        await change(state, { type: 'conversation.created', conversation: selected });
        return selected;
      });
    },
    async goal(context, input) {
      identifier(input.goalId);
      const existing = await read(context, async (state) => {
        const found = (await state.views({ goalId: input.goalId, limit: 1 }))[0];
        return found && withRuntimeSelection(state, found);
      });
      if (existing) return existing;
      return transaction(context, async (state) => {
        const existing = (await state.views({ goalId: input.goalId, limit: 1 }))[0];
        if (existing) return withRuntimeSelection(state, existing);
        textInput(input.title, goalTitleLimit);
        const conversation: ConversationView = {
          accountId: context.scope.accountId,
          agentId: context.scope.agentId,
          conversationId: randomUUID(),
          title: input.title,
          purpose: 'goal',
          goalId: input.goalId,
          createdAt: now(),
        };
        await state.insert('conversation-views', conversation.conversationId, conversation);
        const main = (await state.views({ main: true, limit: 1 }))[0];
        const selected = await readSelectedRuntime(state.tx, conversation, main);
        await change(state, { type: 'conversation.created', conversation: selected });
        return selected;
      });
    },
    async selectProfile(context, id, profileId, model, permission, sidechatDefault) {
      identifier(profileId);
      const affected = await transaction(context, async (state) => {
        const stored = await requireConversation(state, id);
        const main = (await state.views({ main: true, limit: 1 }))[0];
        const view = await readSelectedRuntime(state.tx, stored, main);
        const history = view.purpose === 'history';
        const goal = view.purpose === 'goal';
        const profileChanged = view.runtimeProfileId !== profileId;
        // A delayed default-model lookup must not undo a later explicit switch.
        if (history && profileChanged && sidechatDefault) return [];
        if (history && profileChanged) {
          if (!runtime?.sidechatRuntimeIds(context, view)?.includes(profileId))
            throw new ApplicationError('forbidden', 'Runtime unavailable for this side chat');
          if ((await state.work({ conversationId: id, unfinished: true, limit: 1 })).length)
            throw new ApplicationError('conflict', 'Cannot switch Runtime during an active turn');
          await checkSidechatOwner(state, context, view);
        }
        const selected =
          model === undefined && !profileChanged
            ? (view.runtimeModel ?? (history ? sidechatDefault : undefined))
            : (model ?? undefined);
        const modes = runtime?.permissionModes(context, profileId);
        const requested = await selectRuntimePermission(state.tx, view, profileId, permission);
        const level = !modes || (requested && modes.includes(requested)) ? requested : undefined;
        const changed =
          profileChanged ||
          view.runtimePermission !== level ||
          JSON.stringify(view.runtimeModel) !== JSON.stringify(selected);
        if (!changed && (!goal || (await readRuntimeSelection(state.tx, id)))) return [];

        await writeRuntimeSelection(
          state.tx,
          {
            profileId,
            ...(selected ? { model: structuredClone(selected) } : {}),
            ...(level ? { permission: level } : {}),
          },
          goal || history ? id : undefined,
        );
        if (goal) await deleteGoalModelSelection(state.tx, id);
        if (!changed) return [];

        const affected: string[] = [];
        for (const conversation of goal || history ? [stored] : await state.views()) {
          const peer = conversation.conversationId !== id;
          if (peer) {
            if (
              conversation.purpose !== 'goal' ||
              (await readRuntimeSelection(state.tx, conversation.conversationId))
            )
              continue;
            const legacy = await readGoalModelSelection(state.tx, conversation.conversationId);
            if (legacy && profileChanged)
              await deleteGoalModelSelection(state.tx, conversation.conversationId);
            else if (legacy?.profileId === profileId && view.runtimePermission === level) continue;
          }
          affected.push(conversation.conversationId);
          await change(state, {
            type: 'conversation.created',
            conversation: await readSelectedRuntime(state.tx, conversation, main),
          });
        }
        return affected;
      });
      void affected;
    },
    async main(context) {
      const existing = await read(context, async (state) => {
        const found = (await state.views({ main: true, limit: 1 }))[0];
        return found && withRuntimeSelection(state, found);
      });
      if (existing) return existing;
      return transaction(context, async (state) => {
        const main = (await state.views({ main: true, limit: 1 }))[0];
        if (main) return withRuntimeSelection(state, main);
        const conversation = {
          accountId: context.scope.accountId,
          agentId: context.scope.agentId,
          conversationId: randomUUID(),
          title: '主聊',
          createdAt: now(),
        };
        await state.insert('conversation-views', conversation.conversationId, conversation);
        await change(state, { type: 'conversation.created', conversation });
        return withRuntimeSelection(state, conversation);
      });
    },
    sidechatConversations: (context, page) =>
      transaction(context, async (state) => {
        const anchor = page?.before ? await requireConversation(state, page.before) : undefined;
        if (anchor && anchor.purpose !== 'history')
          throw new ApplicationError('invalid_request', 'Invalid sidechat cursor');
        const views = page
          ? await state.views({
              recentSidechats: {
                ...(page.onlyId ? { onlyId: page.onlyId } : {}),
                ...(page.archived ? { archived: true } : {}),
                ...(anchor
                  ? { before: { createdAt: anchor.createdAt, id: anchor.conversationId } }
                  : {}),
              },
              limit: page.limit,
            })
          : (await state.views()).filter((view) => view.purpose === 'history');
        const legacy = views.filter((view) => !view.sidechatOrigin && view.historySession);
        const creations = legacy.length
          ? await state.createdConversationIds(legacy.map((view) => view.conversationId))
          : new Set<string>();
        return Promise.all(
          views.map(async (view) => {
            if (
              !view.sidechatOrigin &&
              (!view.historySession || creations.has(view.conversationId))
            )
              view.sidechatOrigin = 'hh';
            return readSelectedRuntime(state.tx, view);
          }),
        );
      }),
    async setSidechatOrigin(context, id, origin) {
      await transaction(context, async (state) => {
        const view = await requireConversation(state, id);
        if (view.purpose !== 'history')
          throw new ApplicationError('invalid_request', 'Not a sidechat');
        view.sidechatOrigin ??= origin;
      });
    },
    sidechatFolders: (context) =>
      deps.storage.transaction(context, async (tx) => {
        const folders: import('@hi-harness/contracts').SidechatFolder[] = [];
        let cursor: string | undefined;
        do {
          const page = await tx.list<import('@hi-harness/contracts').SidechatFolder>(
            'sidechat-folders',
            {
              limit: 200,
              ...(cursor ? { cursor } : {}),
            },
          );
          folders.push(
            ...page.items.map((row) => ({ ...row.value, parentId: row.value.parentId ?? null })),
          );
          cursor = page.nextCursor;
        } while (cursor);
        return folders;
      }),
    async manageSidechats(context, command) {
      const parsed = SidechatCommandSchema.safeParse(command);
      if (!parsed.success)
        throw new ApplicationError('invalid_request', 'Invalid sidechat command');
      const input = parsed.data;
      await transaction(context, async (state) => {
        if (
          input.action === 'folder-create' ||
          input.action === 'folder-rename' ||
          input.action === 'folder-move' ||
          input.action === 'folder-delete'
        ) {
          const folderId = input.folderId;
          const stored = await state.tx.get<import('@hi-harness/contracts').SidechatFolder>(
            'sidechat-folders',
            folderId,
          );
          if (input.action === 'folder-create' || input.action === 'folder-move') {
            if (input.action === 'folder-create' && stored) {
              if (
                stored.value.name !== input.name ||
                (stored.value.parentId ?? null) !== (input.parentId ?? null)
              )
                throw new ApplicationError('conflict', 'Folder key reused');
              return;
            }
            if (input.action === 'folder-move' && !stored)
              throw new ApplicationError('not_found', 'Folder not found');
            // Check the full ancestry in this write transaction, including concurrent moves.
            let parentId = input.parentId ?? null;
            while (parentId) {
              if (parentId === folderId)
                throw new ApplicationError('invalid_request', 'Folder cannot contain itself');
              const parent = await state.tx.get<import('@hi-harness/contracts').SidechatFolder>(
                'sidechat-folders',
                parentId,
              );
              if (!parent) throw new ApplicationError('not_found', 'Parent folder not found');
              parentId = parent.value.parentId ?? null;
            }
          }
          if (input.action === 'folder-create') {
            await state.tx.put('sidechat-folders', {
              id: folderId,
              expectedRevision: null,
              value: { id: folderId, name: input.name, parentId: input.parentId ?? null },
            });
          } else if (input.action === 'folder-rename' || input.action === 'folder-move') {
            if (!stored) throw new ApplicationError('not_found', 'Folder not found');
            await state.tx.put('sidechat-folders', {
              id: folderId,
              expectedRevision: stored.revision,
              value: {
                id: folderId,
                name: input.action === 'folder-rename' ? input.name : stored.value.name,
                parentId:
                  input.action === 'folder-move' ? input.parentId : (stored.value.parentId ?? null),
              },
            });
          } else if (input.action === 'folder-delete') {
            if (!stored) throw new ApplicationError('not_found', 'Folder not found');
            const parentId = stored.value.parentId ?? null;
            for (const view of await state.views()) {
              if (view.purpose === 'history' && view.sidechatFolderId === folderId) {
                if (parentId) view.sidechatFolderId = parentId;
                else delete view.sidechatFolderId;
                await change(state, { type: 'conversation.created', conversation: view });
              }
            }
            let cursor: string | undefined;
            do {
              const page = await state.tx.list<import('@hi-harness/contracts').SidechatFolder>(
                'sidechat-folders',
                { limit: 200, ...(cursor ? { cursor } : {}) },
              );
              for (const child of page.items) {
                if (child.value.parentId === folderId)
                  await state.tx.put('sidechat-folders', {
                    id: child.id,
                    expectedRevision: child.revision,
                    value: { ...child.value, parentId },
                  });
              }
              cursor = page.nextCursor;
            } while (cursor);
            await state.tx.delete('sidechat-folders', folderId);
          }
          return;
        }
        const view = await requireConversation(state, input.conversationId);
        if (view.purpose !== 'history' || view.sidechatOrigin !== 'hh')
          throw new ApplicationError('not_found', 'hi harness sidechat not found');
        if (input.action === 'rename') {
          view.title = input.name;
          await state.put('sidechat-title-policy', input.conversationId, 'manual');
        }
        if (input.action === 'move') {
          if (input.folderId) {
            if (!(await state.tx.get('sidechat-folders', input.folderId)))
              throw new ApplicationError('not_found', 'Folder not found');
            view.sidechatFolderId = input.folderId;
          } else delete view.sidechatFolderId;
        }
        if (input.action === 'archive') view.sidechatArchived = input.archived;
        await change(state, { type: 'conversation.created', conversation: view });
      });
    },
    async upgradeModels(context, upgrade, resolve) {
      const collection = 'conversation-model-upgrades';
      const candidates = await read(context, async (state) => {
        if (await state.tx.get(collection, upgrade.id)) return;
        const main = (await state.views({ main: true, limit: 1 }))[0];
        const matches = new Map<string, { profileId: string; model: RuntimeModelSelection }>();
        for (const view of await state.views()) {
          const selected = await readSelectedRuntime(state.tx, view, main);
          if (
            selected.runtimeProfileId &&
            selected.runtimeModel &&
            upgrade.matches(selected.runtimeModel)
          )
            matches.set(view.conversationId, {
              profileId: selected.runtimeProfileId,
              model: selected.runtimeModel,
            });
        }
        return matches;
      });
      if (!candidates) return;

      // Catalog discovery can do I/O. Recheck each selection at commit time in case it changed.
      const profiles = new Set([...candidates.values()].map(({ profileId }) => profileId));
      const replacements = new Map(
        await Promise.all(
          [...profiles].map(async (profileId) => [profileId, await resolve(profileId)] as const),
        ),
      );
      await transaction(context, async (state) => {
        if (await state.tx.get(collection, upgrade.id)) return;
        const views = candidates.size ? await state.views() : [];
        const main = views.find((view) => !view.purpose || view.purpose === 'main');
        const changed: {
          view: ConversationView;
          profileId: string;
          model: RuntimeModelSelection;
          previous: RuntimeModelSelection;
          permission: ConversationView['runtimePermission'];
        }[] = [];
        for (const view of views) {
          const before = candidates.get(view.conversationId);
          const model = before && replacements.get(before.profileId);
          if (!before || !model) continue;
          const selected = await readSelectedRuntime(state.tx, view, main);
          if (
            before.profileId !== selected.runtimeProfileId ||
            JSON.stringify(before.model) !== JSON.stringify(selected.runtimeModel)
          )
            continue;
          changed.push({
            view,
            profileId: before.profileId,
            model,
            previous: before.model,
            permission: selected.runtimePermission,
          });
        }
        for (const { view, profileId, model, permission } of changed) {
          if (
            view.purpose === 'goal' &&
            !(await readRuntimeSelection(state.tx, view.conversationId))
          ) {
            const saved = await readGoalModelSelection(state.tx, view.conversationId);
            if (saved?.profileId === profileId)
              await writeGoalModelSelection(state.tx, view.conversationId, { profileId, model });
            continue;
          }
          await writeRuntimeSelection(
            state.tx,
            { profileId, model, ...(permission ? { permission } : {}) },
            view.purpose === 'history' || view.purpose === 'goal' ? view.conversationId : undefined,
          );
        }
        for (const { view, previous } of changed) {
          const conversation = await readSelectedRuntime(state.tx, view, main);
          if (JSON.stringify(previous) !== JSON.stringify(conversation.runtimeModel))
            await change(state, { type: 'conversation.created', conversation });
        }
        await state.tx.put(collection, { id: upgrade.id, expectedRevision: null, value: true });
      });
    },
    list: (context) =>
      read(context, async (state) =>
        Promise.all((await state.views()).map((view) => withRuntimeSelection(state, view))),
      ),
    get: (context, id) =>
      read(context, async (state) =>
        withRuntimeSelection(state, await requireConversation(state, id)),
      ),
    notifyRunUpdated(context, conversationId, runId) {
      return transaction(context, async (state) => {
        await requireConversation(state, conversationId);
        await change(state, { type: 'run.updated', conversationId, runId });
      });
    },
    async presentArtifacts(context, input, call) {
      const parsed = SaveConversationArtifactsInputSchema.safeParse(input);
      if (!parsed.success)
        throw new ApplicationError('invalid_request', 'Invalid conversation artifacts');
      return transaction(context, async (state) => {
        const conversation = await requireConversation(state, call.origin.conversationId);
        const items = await saveConversationArtifacts(
          state.tx,
          conversation,
          context.principalId,
          parsed.data,
          call,
        );
        await change(state, {
          type: 'run.updated',
          conversationId: conversation.conversationId,
          runId: call.origin.runId,
        });
        return items;
      });
    },
    listArtifacts(context, conversationId) {
      return read(context, async (state) => {
        await requireConversation(state, conversationId);
        return listConversationArtifacts(state.tx, conversationId, context.principalId);
      });
    },
    getArtifactSource(context, conversationId, artifactId) {
      return read(context, async (state) => {
        const artifact = await readAuthorizedArtifact(
          state,
          context,
          conversationId,
          artifactId,
          true,
        );
        if (!artifact) return null;
        return {
          id: artifact.id,
          conversationId: artifact.conversationId,
          ...(artifact.title !== undefined ? { title: artifact.title } : {}),
          ...(artifact.path !== undefined ? { path: artifact.path } : {}),
          ...(artifact.subtype !== undefined ? { subtype: artifact.subtype } : {}),
          ...(artifact.fileRoot !== undefined ? { fileRoot: artifact.fileRoot } : {}),
        };
      });
    },
    async previewArtifact(context, conversationId, artifactId, purpose) {
      const { artifact, session } = await read(context, async (state) => {
        const artifact = await readAuthorizedArtifact(
          state,
          context,
          conversationId,
          artifactId,
          purpose === 'progress',
        );
        if (!artifact) throw new ApplicationError('not_found', 'Artifact not found');
        const detail =
          artifact.path && artifact.fileRoot && artifact.runId
            ? (await getRunDetail(state.tx, artifact.runId))?.value
            : undefined;
        return {
          artifact,
          session: detail?.run.conversationId === conversationId ? detail.session : undefined,
        };
      });
      if (artifact.url) {
        let url: URL;
        try {
          url = new URL(artifact.url);
        } catch {
          return {
            kind: 'unavailable',
            reasonCode: 'invalid_url',
            reason: 'The output link is invalid.',
          };
        }
        if (url.protocol === 'http:' || url.protocol === 'https:')
          return { kind: 'link', url: url.href };
        return {
          kind: 'unavailable',
          reasonCode: 'unsupported_protocol',
          reason: 'This link protocol is not supported.',
        };
      }
      if (artifact.path && artifact.fileRoot && deps.previewArtifactFile)
        return deps.previewArtifactFile(artifact.fileRoot, artifact.path, session);
      return {
        kind: 'unavailable',
        reasonCode: 'no_local_preview',
        reason: artifact.appCode
          ? 'This output only provides an app identifier and has no inline preview link.'
          : 'This output does not have an authorized local file preview.',
      };
    },
    async saveArtifacts(context, conversationId, input) {
      const parsed = SaveConversationArtifactsInputSchema.safeParse(input);
      if (!parsed.success)
        throw new ApplicationError('invalid_request', 'Invalid conversation artifacts');
      return transaction(context, async (state) =>
        saveConversationArtifacts(
          state.tx,
          await requireConversation(state, conversationId),
          context.principalId,
          parsed.data,
        ),
      );
    },
    async submitCard(context, input) {
      const { conversationId, ...response } = input;
      const parsed = cardResponseSchema.safeParse(response);
      if (!parsed.success) throw new ApplicationError('invalid_request', 'Invalid card response');
      return service.deliver(context, {
        conversationId,
        clientMessageId: 'card-' + digest([response.runId, response.callId, response.cardId]),
        text: cardResponseText(parsed.data),
        wake: 'now',
        cardResponse: parsed.data,
      });
    },
    async eventDeliveryAdmission(context, conversationId, deliveryId) {
      const candidate = await read(context, async (state) => {
        await requireConversation(state, conversationId);
        if (deliveryId) {
          const receipt = await state.get(
            'conversation-deliveries',
            digest([conversationId, deliveryId]),
          );
          const legacy = receipt
            ? undefined
            : (await state.work({ conversationId, clientMessageId: deliveryId, limit: 1 }))[0];
          const owner = receipt?.origin ?? legacy?.origin;
          if (owner) {
            if (!sameAuthority(owner, context))
              throw new ApplicationError('forbidden', 'Delivery owner mismatch');
            return { status: 'accepted' as const };
          }
        }
        const work = await state.work({ conversationId, unfinished: true, limit: 2 });
        if (work.some((item) => item.phase === 'queued')) return { status: 'deferred' as const };
        const active = work[0];
        if (!active) return { status: 'ready' as const, runId: null };
        if (
          !backgroundTrigger(active.trigger) ||
          active.background ||
          active.phase !== 'submitted' ||
          !['running', 'awaiting_approval'].includes(active.view.state) ||
          !active.view.runId
        )
          return { status: 'deferred' as const };
        return { status: 'ready' as const, runId: active.view.runId };
      });
      if (
        candidate.status === 'ready' &&
        candidate.runId &&
        !(await deps.execution?.canSteerCurrent?.(context, candidate.runId))
      )
        return { status: 'deferred' };
      return candidate;
    },
    async deliver(context, input, dispatchPermission) {
      if (input.eventReference !== undefined) {
        const parsed = MessageEventReferenceSchema.safeParse(input.eventReference);
        if (!parsed.success)
          throw new ApplicationError('invalid_request', 'Invalid event reference');
        input = { ...input, eventReference: parsed.data };
      }
      identifier(input.clientMessageId);
      // Event material is already persisted and must reach Runtime intact, including held events.
      textInput(input.text, input.trigger?.kind === 'event' ? Number.MAX_SAFE_INTEGER : 32_000);
      if (input.displayText !== undefined && input.displayText !== '')
        textInput(input.displayText, 32_000);
      if (input.references !== undefined) {
        const parsed = MessageReferencesSchema.safeParse(input.references);
        if (!parsed.success)
          throw new ApplicationError('invalid_request', 'Invalid message references');
        input = { ...input, references: parsed.data };
      }
      if (input.wake !== 'now' && input.wake !== 'next')
        throw new ApplicationError('invalid_request', 'Invalid wake policy');
      if (input.transcriptOnly && (input.wake !== 'next' || input.steer !== false))
        throw new ApplicationError(
          'invalid_request',
          'Transcript-only messages cannot wake or steer',
        );
      if (input.sourceRef !== undefined) textInput(input.sourceRef, 1000);
      if (
        input.sidechatResult &&
        input.clientMessageId !== sidechatResultRef(input.sidechatResult.turnId)
      )
        throw new ApplicationError('invalid_request', 'Invalid sidechat result message ID');
      await deps.authorizeDispatch(context);
      const requestKey = digest([input.conversationId, input.clientMessageId]);
      const fingerprint = deliveryFingerprint(context, input);
      const pause = backgroundTrigger(input.trigger)
        ? await checkBackgroundPause(context)
        : undefined;
      const backgroundAllowed = pause === undefined;
      const admitted = await transaction(context, async (state) => {
        const target = await requireConversation(state, input.conversationId);
        if (
          input.sidechatDispatch &&
          (target.purpose !== 'history' || input.wake !== 'now' || input.steer !== false)
        )
          throw new ApplicationError(
            'invalid_request',
            'Sidechat dispatch requires a dedicated worker turn',
          );
        if (input.sidechatResult && (target.purpose ?? 'main') !== 'main')
          throw new ApplicationError('invalid_request', 'Sidechat results must go to Main Chat');
        if (input.cardResponse) {
          const response = input.cardResponse;
          const detail = (await getRunDetail(state.tx, response.runId))?.value;
          const work = (await state.work({ runIds: [response.runId], limit: 1 }))[0];
          if (!detail || detail.run.conversationId !== input.conversationId || !work)
            throw new ApplicationError('not_found', 'Card not found');
          if (!sameAuthority(work.origin, context))
            throw new ApplicationError('forbidden', 'Card owner mismatch');
          const result = detail.run.messages
            .flatMap((m) => m.content)
            .find((c) => c.type === 'tool_result' && c.callId === response.callId);
          const card =
            result?.type === 'tool_result' && !result.isError
              ? parseCardResult(result.name, result.result ?? result.content)
              : undefined;
          if (!card || card.cardId !== response.cardId)
            throw new ApplicationError('not_found', 'Card not found');
          if (response.action === 'skip' && card.interactionLock?.disallowSkip)
            throw new ApplicationError('invalid_request', 'This card cannot be skipped');
        }
        const previous = await state.get('conversation-deliveries', requestKey);
        if (previous) {
          if (!sameAuthority(previous.origin, context))
            throw new ApplicationError('forbidden', 'Delivery owner mismatch');
          if (
            previous.fingerprint !== fingerprint &&
            !(await matchesLegacyTranscriptReceipt(state, context, input, previous))
          )
            throw new ApplicationError('conflict', 'Message key reused with different content');
          return { duplicate: true };
        }
        // A retry of an old command returns its old receipt; upgrading never re-delivers it.
        const oldWork = (
          await state.work({
            conversationId: input.conversationId,
            clientMessageId: input.clientMessageId,
            limit: 1,
          })
        )[0];
        const oldExternal = await state.get('conversation-external', requestKey);
        if (oldWork) {
          const message = (await state.message(input.conversationId, oldWork.view.messageId))!;
          if (!sameAuthority(oldWork.origin, context))
            throw new ApplicationError('forbidden', 'Delivery owner mismatch');
          if (
            oldWork.background ||
            input.wake !== 'now' ||
            message.text !== input.text ||
            message.displayText !== input.displayText ||
            JSON.stringify(message.references) !== JSON.stringify(input.references) ||
            JSON.stringify(message.quote) !== JSON.stringify(input.quote) ||
            JSON.stringify(message.eventReference) !== JSON.stringify(input.eventReference) ||
            JSON.stringify(oldWork.trigger) !== JSON.stringify(input.trigger)
          )
            throw new ApplicationError('conflict', 'Message key reused with different content');
          return {
            duplicate: true,
            legacy: { status: 'queued' as const, message, turn: oldWork.view, duplicate: true },
          };
        }
        if (oldExternal) {
          const original = {
            conversationId: input.conversationId,
            messageKey: input.clientMessageId,
            text: input.text,
            ...(input.displayText === undefined ? {} : { displayText: input.displayText }),
            ...(input.references === undefined
              ? {}
              : { references: structuredClone(input.references) }),
            ...(input.eventReference ? { eventReference: input.eventReference } : {}),
            ...(input.quote ? { quote: input.quote } : {}),
            sourceRef: input.sourceRef,
          };
          if (input.wake !== 'next' || oldExternal.digest !== digest(original))
            throw new ApplicationError('conflict', 'Message key reused with different content');
          const message = (await state.message(input.conversationId, oldExternal.messageId))!;
          return { duplicate: true, legacy: { status: 'held' as const, message, duplicate: true } };
        }
        if (await state.get('conversation-steering', requestKey))
          throw new ApplicationError(
            'conflict',
            'Message key belongs to an existing steering delivery',
          );
        const work = (
          await state.work({ conversationId: input.conversationId, unfinished: true })
        ).find((w) => w.phase !== 'queued');
        const owner =
          work?.origin ??
          (await state.work({ conversationId: input.conversationId, limit: 1 }))[0]?.origin ??
          (await state.deliveries({ conversationId: input.conversationId, limit: 1 }))[0]?.origin;
        if (!owner && target.historySession?.localTranscript)
          await requireSidechatOwner(state.tx, context, { conversationId: input.conversationId });
        if (owner && !sameAuthority(owner, context))
          throw new ApplicationError('forbidden', 'Conversation input owner mismatch');
        if (input.eventAdmission) {
          if (input.trigger?.kind !== 'event')
            throw new ApplicationError('invalid_request', 'Event admission requires event trigger');
          const unfinished = await state.work({
            conversationId: input.conversationId,
            unfinished: true,
            limit: 2,
          });
          const eligible =
            !unfinished.some((item) => item.phase === 'queued') &&
            (work
              ? work.view.runId === input.eventAdmission.runId &&
                backgroundAllowed &&
                backgroundTrigger(work.trigger) &&
                !work.background &&
                work.phase === 'submitted' &&
                ['running', 'awaiting_approval'].includes(work.view.state)
              : input.eventAdmission.runId === null);
          if (!eligible) throw new ApplicationError('conflict', 'event_target_busy');
        }
        const runId =
          input.steer !== false &&
          backgroundAllowed &&
          (!backgroundTrigger(input.trigger) || backgroundTrigger(work?.trigger)) &&
          !work?.background &&
          work?.phase === 'submitted' &&
          ['running', 'awaiting_approval'].includes(work.view.state)
            ? work.view.runId
            : undefined;
        await input.bindAttachments?.(state.tx);
        const origin =
          input.trigger && input.trigger.kind !== 'human' ? input.trigger.kind : undefined;
        const message = await append(state, {
          conversationId: input.conversationId,
          text: input.text,
          ...(input.displayText === undefined ? {} : { displayText: input.displayText }),
          ...(input.references === undefined
            ? {}
            : { references: structuredClone(input.references) }),
          ...(input.eventReference ? { eventReference: input.eventReference } : {}),
          ...(input.quote ? { quote: input.quote } : {}),
          role: origin || input.sourceRef ? 'system' : 'user',
          ...(input.transcriptOnly && { transcriptOnly: true }),
          ...(origin ? { origin } : {}),
          ...(input.sourceRef ? { sourceRef: input.sourceRef } : {}),
          ...(input.cardResponse ? { cardResponse: input.cardResponse } : {}),
          ...(origin || input.sourceRef ? {} : { clientMessageId: input.clientMessageId }),
          ...(runId ? { steering: { runId, receipt: { status: 'unknown' as const } } } : {}),
        });
        if (input.sidechatResult) await receiveSidechatResult(state, input.sidechatResult, message);
        const status = runId ? 'steering' : input.wake === 'now' ? 'queued' : 'held';
        await state.insert('conversation-deliveries', requestKey, {
          fingerprint,
          origin: structuredClone(context),
          messageId: message.messageId,
          status,
          ...(runId
            ? {
                steer: {
                  wake: input.wake,
                  clientMessageId: input.clientMessageId,
                  ...(input.trigger ? { trigger: structuredClone(input.trigger) } : {}),
                },
              }
            : {}),
        });
        const turn =
          status === 'queued'
            ? await enqueue(state, context, input, message, undefined, pause, dispatchPermission)
            : undefined;
        if (input.sidechatDispatch && turn)
          await state.insert(sidechatHandoffCollection, input.conversationId, {
            turnId: turn.turnId,
          });
        if (runId) await admitSteer(state, requestKey, context.principalId, message, runId);
        return {
          duplicate: false,
          queryMessage: message,
          ...(turn?.backgroundPause ? { pausedTurnId: turn.turnId } : {}),
          ...(runId
            ? {
                runId,
                messageId: message.messageId,
                // The added message has its own source; it does not restart the active Run.
                runTrigger: structuredClone<RunTrigger>(
                  work!.trigger ?? { kind: 'human', messageId: work!.view.messageId },
                ),
                activeRequest: (await state.message(input.conversationId, work!.view.messageId))!
                  .text,
              }
            : {}),
        };
      });
      if (admitted.legacy) return admitted.legacy;
      if ('pausedTurnId' in admitted && admitted.pausedTurnId && pause)
        logBackgroundBlock(admitted.pausedTurnId, pause);
      if ('queryMessage' in admitted && (input.wake === 'now' || admitted.runId))
        observeQuery(context, admitted.queryMessage, input.trigger);
      if ('runId' in admitted && admitted.runId)
        await orderedInput(context, input.conversationId, async () => {
          const runId = admitted.runId!;
          const attemptId = randomUUID();
          let receipt: RuntimeControlReceipt;
          let dispatched = false;
          let stage = '检查当前轮追加能力';
          try {
            const execution = deps.execution;
            if (
              !execution?.steer ||
              (!input.cardResponse && !(await execution.canSteerCurrent?.(context, runId)))
            ) {
              receipt = { status: 'not_supported', reason: 'current_run_steer_unavailable' };
            } else {
              stage = '准备追加上下文';
              const payload = await read(context, async (state) => {
                const trigger = (await state.message(input.conversationId, admitted.messageId!))!;
                const binding = await state.get('conversation-bindings', input.conversationId);
                return {
                  conversation: await withRuntimeSelection(
                    state,
                    await requireConversation(state, input.conversationId),
                  ),
                  trigger,
                  messages: [trigger],
                  runTrigger: admitted.runTrigger!,
                  inputTrigger: input.trigger ?? { kind: 'human', messageId: trigger.messageId },
                  activeRequest: admitted.activeRequest!,
                  ...(binding ? { binding } : {}),
                };
              });
              // Use the same Context compiler as a new loop, but send only its increment.
              const pack = deps.context
                ? await withModelUsageSource(
                    context,
                    modelUsageSourceForTrigger(payload.inputTrigger),
                    () => deps.context!.compile(context, payload),
                  )
                : undefined;
              if (
                pack &&
                (dataScopeKey(pack.scope) !== dataScopeKey(context.scope) ||
                  pack.owner.kind !== 'conversation' ||
                  pack.owner.conversationId !== input.conversationId)
              )
                throw new ApplicationError('conflict', 'Context owner mismatch');
              stage = 'persisting steering attempt';
              if (!(await markSending(context, requestKey, attemptId))) return;
              dispatched = true;
              stage = '调用执行控制';
              receipt = await execution.steer(
                context,
                runId,
                pack?.continuation ?? input.text,
                pack,
                { inputId: admitted.messageId!, attemptId },
              );
            }
          } catch (error) {
            // Only a failure before dispatch proves that the input was never sent.
            receipt = dispatched
              ? { status: 'unknown' }
              : { status: 'not_supported', reason: 'input_preparation_failed' };
            deps.onError?.(
              new Error(
                `会话追加消息失败；阶段：${stage}；交付回执：${receipt.status}\n` +
                  `conversationId=${input.conversationId}; runId=${runId}; messageId=${admitted.messageId}\n` +
                  `requestId=${context.requestId}; traceId=${context.traceId}; wake=${input.wake}`,
                { cause: error instanceof Error ? error : new Error(String(error)) },
              ),
              context,
              input.conversationId,
              'conversation.steer',
            );
          }
          await transaction(context, async (state) => {
            await applySteerReceiptInTx(state, {
              conversationId: input.conversationId,
              runId,
              inputId: admitted.messageId!,
              ...(dispatched ? { attemptId } : {}),
              requestKey,
              receipt,
            });
          });
        });
      wake(context);
      const receipt = await read(context, async (state) =>
        deliveryReceipt(state, input.conversationId, requestKey, admitted.duplicate),
      );
      return reconcileDuplicate(context, receipt);
    },
    send: (context, input) => enqueueMessage(context, input),
    async enqueueBackground(context, { policy, expectedTarget, ...input }) {
      if (
        !policy ||
        !['fresh', 'reuse'].includes(policy.sessionPolicy) ||
        (policy.latestStartAt !== undefined &&
          (!Number.isSafeInteger(policy.latestStartAt) || policy.latestStartAt < 0)) ||
        !input.trigger ||
        input.trigger.kind === 'human'
      )
        throw new ApplicationError('invalid_request', 'Invalid background policy or trigger');
      if (expectedTarget !== undefined) {
        if (!expectedTarget || !['main', 'goal'].includes(expectedTarget.purpose))
          throw new ApplicationError('invalid_request', 'Invalid background target');
        if (expectedTarget.purpose === 'goal') identifier(expectedTarget.goalId);
        else if ('goalId' in expectedTarget)
          throw new ApplicationError(
            'invalid_request',
            'Main background target cannot name a Goal',
          );
        expectedTarget = structuredClone(expectedTarget);
      }
      policy = structuredClone(policy);
      input = structuredClone(input);
      await deps.authorizeDispatch(context);
      return enqueueMessage(context, input, policy, expectedTarget);
    },
    outputMessages: (context, query) =>
      read(context, (state) => rowOutputMessages(state, context, query)),
    history(context, id, query) {
      if (
        !Number.isInteger(query.limit) ||
        query.limit < 1 ||
        query.limit > 200 ||
        !Number.isSafeInteger(query.afterSeq ?? 0) ||
        (query.afterSeq ?? 0) < 0
      )
        throw new ApplicationError('invalid_request', 'Invalid history pagination');
      return read(context, async (state) => {
        await requireConversation(state, id);
        const rows = await state.messages({
          conversationId: id,
          afterSeq: query.afterSeq ?? 0,
          limit: query.limit + 1,
        });
        const items = rows.slice(0, query.limit);
        return {
          items,
          ...(rows.length > items.length ? { nextCursor: String(items.at(-1)!.seq) } : {}),
        };
      });
    },
    attentionInput: (context, checkpoint) =>
      read(context, (state) => attentionInput(state, checkpoint)),
    humanInputsForRun: (context, conversationId, runId) =>
      read(context, async (state) => {
        const work = (await state.work({ conversationId, runIds: [runId], limit: 1 }))[0];
        if (!work || work.origin.principalId !== context.principalId) return [];
        const trigger = await state.message(conversationId, work.view.messageId);
        return trigger ? humanInputsForTurn(state, work, trigger, runId) : [];
      }),
    snapshot: (context, conversationId, options) =>
      read(context, async (state) => {
        const limit = conversationId ? options?.messageLimit : undefined;
        const exact = options?.messageId;
        let beforeSeq = options?.beforeSeq;
        const anchorId = options?.beforeMessageId;
        if (anchorId && conversationId) {
          let anchor = await state.message(conversationId, anchorId);
          if (!anchor && anchorId.startsWith('assistant-')) {
            const turn = (
              await state.work({
                conversationId,
                runIds: [anchorId.slice('assistant-'.length)],
                limit: 1,
              })
            )[0];
            if (turn) anchor = await state.message(conversationId, turn.view.messageId);
          }
          if (!anchor || anchor.conversationId !== conversationId)
            throw new ApplicationError('conflict', 'History anchor no longer exists');
          beforeSeq = anchor.seq + 1;
        }
        const historical = beforeSeq !== undefined;
        const one =
          exact && conversationId ? await state.message(conversationId, exact) : undefined;
        const all = exact
          ? one?.conversationId === conversationId && one
            ? [one]
            : []
          : await state.messages({
              ...(conversationId && { conversationId }),
              ...(beforeSeq !== undefined && { throughSeq: beforeSeq - 1 }),
              ...(limit && limit < Number.MAX_SAFE_INTEGER && { latest: true, limit: limit + 1 }),
            });
        const hasEarlier = !!exact || (!!limit && all.length > limit);
        const messages = !exact && hasEarlier ? all.slice(1) : all;
        const visible = messages.flatMap((m) => [
          m.messageId,
          ...(m.originRunId ? [m.originRunId] : []),
          ...(exact && m.userInputReply ? [m.userInputReply.runId] : []),
          ...(exact && m.steering ? [m.steering.runId] : []),
        ]);
        const work = await state.work({
          ...(conversationId && { conversationId }),
          ...(historical
            ? { messageIds: visible, runIds: visible }
            : hasEarlier
              ? { windowMessageIds: visible }
              : {}),
        });
        const turns = work.map((w) => w.view);
        const included =
          hasEarlier || historical ? turns.flatMap((t) => (t.runId ? [t.runId] : [])) : undefined;
        const runtimeRuns =
          options?.includeRunDetails === false
            ? []
            : (
                await getRunDetails(
                  state.tx,
                  historical
                    ? (
                        await state.tx.getMany<string>('conversation-run-index', [
                          ...new Set(included!),
                        ])
                      )
                        .filter((row) => row.value === conversationId)
                        .map((row) => row.id)
                    : await state.runIds(conversationId, included),
                )
              ).map((row) => row.value);
        let responseMessages = all;
        if (conversationId && (historical || hasEarlier) && !exact) {
          const runIds = options?.projectRunCards
            ? runtimeRuns
                .filter(({ run }) =>
                  run.messages.some((m) =>
                    m.content.some(
                      (part) =>
                        part.type === 'tool_result' &&
                        !part.isError &&
                        parseCardResult(part.name, part.result ?? part.content),
                    ),
                  ),
                )
                .map(({ run }) => run.runId)
            : historical
              ? included
              : undefined;
          responseMessages =
            runIds?.length === 0
              ? []
              : await state.messages({
                  conversationId,
                  cardResponses: true,
                  ...(runIds && { cardResponseRunIds: runIds }),
                });
        }
        return {
          cursor: cursor(state),
          conversations: await Promise.all(
            (conversationId
              ? [await state.get('conversation-views', conversationId)].filter(
                  (c): c is ConversationView => !!c,
                )
              : await state.views()
            ).map((view) => withRuntimeSelection(state, view)),
          ),
          messages,
          ...(historical && {
            recordedOutputRunIds: work.flatMap((w) =>
              w.view.runId && w.outputIds.length ? [w.view.runId] : [],
            ),
          }),
          cardResponses: responseMessages.flatMap((m) => (m.cardResponse ? [m.cardResponse] : [])),
          turns,
          runtimeRuns,
          ...(hasEarlier ? { hasEarlier: true } : {}),
        };
      }),
    getRecordedRun: (context, conversationId, runId) =>
      read(context, async (state) => {
        if ((await state.get('conversation-run-index', runId)) !== conversationId) return null;
        const row = await getRunDetail(state.tx, runId);
        if (!row) throw new ApplicationError('unavailable', 'Conversation run detail is missing');
        const run = row.value.run;
        return run.runId === runId && run.conversationId === conversationId ? run : null;
      }),
    activeTurns: (context, conversationId) =>
      read(context, async (state) => ({
        cursor: cursor(state),
        turns: (await state.work({ conversationId, nonterminal: true })).map((w) => w.view),
      })),
    runtimeState: (context, conversationId, options) =>
      read(context, async (state) => {
        const scope = conversationId ? { conversationId } : {};
        const turns = (await state.work({ ...scope, nonterminal: true })).map((w) => w.view);
        const view = conversationId
          ? await state.get('conversation-views', conversationId)
          : undefined;
        const views = conversationId ? (view ? [view] : []) : await state.views();
        return {
          conversations: await Promise.all(views.map((v) => withRuntimeSelection(state, v))),
          turns,
          messages:
            conversationId && options?.messageLimitIfIdle && !turns.length
              ? await state.messages({ ...scope, latest: true, limit: options.messageLimitIfIdle })
              : [],
        };
      }),
    decisionState: (context, mainConversationId) =>
      read(context, async (state) => {
        const pendingTurns = (await state.work({ nonterminal: true })).map(
          ({ view: { conversationId, state, updatedAt } }) => ({
            conversationId,
            state,
            updatedAt,
          }),
        );
        const goalConversations = (await state.views()).flatMap((c) =>
          c.goalId ? [{ goalId: c.goalId, conversationId: c.conversationId }] : [],
        );
        const recent = await state.messages({
          conversationId: mainConversationId,
          eventDecision: true,
          latest: true,
          limit: 20,
        });
        const turns = recent.length
          ? await state.work({
              conversationId: mainConversationId,
              messageIds: recent.map((m) => m.messageId),
            })
          : [];
        const recentMessages = recent.map(({ messageId, role, text, createdAt, sourceRef }) => {
          const turn = turns.find((w) => w.view.messageId === messageId);
          return {
            role,
            text,
            createdAt,
            ...(sourceRef !== undefined && { sourceRef }),
            ...(turn && { turnState: turn.view.state }),
          };
        });
        const lastHumanMessageAt =
          (await state.messages({ latestHumanAt: true, limit: 1 }))[0]?.createdAt ?? null;
        return { pendingTurns, goalConversations, recentMessages, lastHumanMessageAt };
      }),
    async syncCursor(context) {
      if (closed) throw new ApplicationError('unavailable', 'Conversation service is closed');
      identifier(context.principalId);
      dataScopeKey(context.scope);
      const saved = await deps.storage.transaction(context, async (tx) => {
        const control = await tx.get<Control>('conversation-control', 'main');
        return control && control.value.streamId + ':' + control.value.cursor;
      });
      return saved ?? read(context, cursor);
    },
    async changes(context, from, limit = 100) {
      if (from === (await service.syncCursor(context)))
        return { changes: [], cursor: from, hasMore: false };
      return read(context, async (state) => {
        const [stream, offset, extra] = from.split(':');
        const value = Number(offset);
        if (
          stream !== state.control.value.streamId ||
          extra !== undefined ||
          !/^\d+$/.test(offset ?? '') ||
          !Number.isSafeInteger(value) ||
          value < state.control.value.floor ||
          value > state.control.value.cursor
        )
          throw new ApplicationError(
            'cursor_expired',
            'Cursor is invalid or expired; fetch a new snapshot',
          );
        const changes = await state.changes(value, Math.max(1, Math.min(limit, 200)));
        const next = changes.at(-1)?.cursor ?? from;
        return { changes, cursor: next, hasMore: next !== cursor(state) };
      });
    },
    getRun: (context, runId) =>
      read(context, async (state) => {
        const turn = (await state.work({ runIds: [runId], limit: 1 }))[0];
        if (!turn) throw new ApplicationError('not_found', 'Run not found');
        return turn.view;
      }),
    async cancelTurn(context, conversationId, turnId) {
      const cancelledBeforeDispatch = await transaction(context, async (state) => {
        const work = await state.get('conversation-work', turnId);
        if (!work || work.view.conversationId !== conversationId)
          throw new ApplicationError('not_found', 'Turn not found');
        if (work.legacyUnresolved)
          throw new ApplicationError(
            'conflict',
            'Legacy native execution requires external reconciliation',
          );
        if (work.phase === 'settled') return false;
        work.cancelRequested = true;
        if (!work.requestRef) {
          work.phase = 'settled';
          await update(state, work, { state: 'cancelled', reason: 'Cancelled before dispatch' });
          return work.background ? ('background' as const) : true;
        }
        if (work.phase === 'blocked') work.phase = 'dispatching';
        await update(state, work, { state: 'cancelling', reason: '' });
        return false;
      });
      // Durable cancellation is committed; release the lane held by a pending authorize/compile.
      if (cancelledBeforeDispatch) preparationCancels.get(turnId)?.();
      if (cancelledBeforeDispatch === true)
        await deps.onPreparationAborted?.(context, conversationId);
      wake(context);
      return read(context, async (state) => (await state.get('conversation-work', turnId))!.view);
    },
    async reconcileTurn(context, conversationId, turnId) {
      const view = await transaction(context, async (state) => {
        let work: Work | undefined;
        if (turnId === undefined) {
          await requireConversation(state, conversationId);
          [work] = await state.work({
            conversationId,
            unresolvedOutcome: true,
            latest: true,
            limit: 1,
          });
          if (!work) throw new ApplicationError('conflict', 'No unknown execution');
        } else {
          work = await state.get('conversation-work', turnId);
        }
        if (!work || work.view.conversationId !== conversationId)
          throw new ApplicationError('not_found', 'Turn not found');
        if (!sameAuthority(work.origin, context))
          throw new ApplicationError('forbidden', 'Turn owner mismatch');
        if (work.legacyUnresolved)
          throw new ApplicationError(
            'conflict',
            'Legacy native execution requires external reconciliation',
          );
        if (work.phase === 'blocked' && !work.outcomeUnconfirmed)
          work.phase = work.requestRef ? 'dispatching' : 'queued';
        return work.view;
      });
      if (!view.outcomeUnconfirmed) {
        wake(context);
        return view;
      }
      // The queue closed this turn to allow independent inputs. Only inspect its original run.
      if (!view.runId || !deps.execution) return view;
      await deps.authorizeDispatch(context);
      const result = await deps.execution.reconcile(context, view.runId);
      if (!terminal(result.state)) return view;
      return transaction(context, async (state) => {
        const work = (await state.get('conversation-work', view.turnId))!;
        if (!work.outcomeUnconfirmed) return work.view;
        if (
          result.runId !== work.view.runId ||
          result.attemptId !== work.attemptId ||
          result.owner.conversationId !== conversationId ||
          dataScopeKey(result.scope) !== dataScopeKey(context.scope)
        )
          throw new ApplicationError('conflict', 'Result execution does not match');
        // No requeue, output delivery or binding change, even for a late receipt.
        delete work.outcomeUnconfirmed;
        delete work.view.outcomeUnconfirmed;
        await update(state, work, { state: result.state, reason: result.reason ?? '' });
        await change(state, { type: 'run.updated', conversationId, runId: result.runId });
        return work.view;
      });
    },
    async acceptRunResult(context, turnId, result) {
      await accept(context, turnId, result);
      wake(context);
    },
    async respondUserInput(context, input) {
      identifier(input.runId);
      identifier(input.requestId);
      await deps.authorizeDispatch(context);
      const admitted = await transaction(context, async (state) => {
        await requireConversation(state, input.conversationId);
        const work = (
          await state.work({
            conversationId: input.conversationId,
            runIds: [input.runId],
            limit: 1,
          })
        )[0];
        if (!work) throw new ApplicationError('conflict', 'Question run not found');
        if (!sameAuthority(work.origin, context))
          throw new ApplicationError('forbidden', 'Question owner mismatch');
        const detail = (await getRunDetail(state.tx, input.runId))?.value;
        const event = detail?.events.find(
          (e) => e.type === 'user_input_required' && e.request.id === input.requestId,
        );
        if (event?.type !== 'user_input_required')
          throw new ApplicationError('conflict', 'Question not found');
        const ids = event.request.questions.map((q) => q.id);
        if (
          !input.answers ||
          typeof input.answers !== 'object' ||
          Array.isArray(input.answers) ||
          Object.keys(input.answers).length !== ids.length ||
          ids.some(
            (id) =>
              !Object.hasOwn(input.answers, id) ||
              !Array.isArray(input.answers[id]?.answers) ||
              input.answers[id]!.answers.length > 1 ||
              input.answers[id]!.answers.some(
                (a) => typeof a !== 'string' || !a.trim() || a.length > 32000,
              ),
          )
        )
          throw new ApplicationError('invalid_request', 'Invalid question answers');
        const answers = Object.fromEntries(
          ids.map((id) => [id, { answers: input.answers[id]!.answers }]),
        );
        const previous = (
          await state.messages({ replyRunId: input.runId, requestId: input.requestId, limit: 1 })
        )[0];
        if (previous) {
          if (digest(previous.userInputReply!.answers) !== digest(answers))
            throw new ApplicationError('conflict', 'Question already answered differently');
          return { message: previous, dispatch: false };
        }
        if (
          !detail ||
          !['running', 'awaiting_approval'].includes(detail.run.status) ||
          work.phase !== 'submitted' ||
          !['running', 'awaiting_approval'].includes(work.view.state) ||
          detail.events.some(
            (e) => e.type === 'user_input_resolved' && e.requestId === input.requestId,
          )
        )
          throw new ApplicationError('conflict', 'Question expired');
        const message = await append(state, {
          conversationId: input.conversationId,
          role: 'user',
          text: event.request.questions
            .map((q) => q.question + '\n' + (answers[q.id]!.answers[0] ?? '已跳过'))
            .join('\n\n'),
          userInputReply: {
            runId: input.runId,
            requestId: input.requestId,
            answers,
            receipt: { status: 'unknown' },
          },
        });
        return { message, dispatch: true };
      });
      if (!admitted.dispatch) return admitted.message;
      return orderedInput(context, input.conversationId, async () => {
        let receipt: RuntimeControlReceipt;
        try {
          if (!deps.execution?.respondUserInput) throw new Error('User input not supported');
          await deps.execution.respondUserInput(
            context,
            input.runId,
            input.requestId,
            admitted.message.userInputReply!.answers,
          );
          receipt = { status: 'accepted' };
        } catch (error) {
          deps.onError?.(error, context, input.conversationId, 'conversation.user_input');
          // The original request may have resumed. Keep its answer and never redispatch.
          receipt = { status: 'unknown' };
        }
        return transaction(context, async (state) => {
          const message = (await state.message(input.conversationId, admitted.message.messageId))!;
          message.userInputReply!.receipt = receipt;
          await change(state, { type: 'message.updated', message: structuredClone(message) });
          return message;
        });
      });
    },
    async steer(context, input) {
      if (input.eventReference !== undefined) {
        const parsed = MessageEventReferenceSchema.safeParse(input.eventReference);
        if (!parsed.success)
          throw new ApplicationError('invalid_request', 'Invalid event reference');
        input = { ...input, eventReference: parsed.data };
      }
      identifier(input.clientMessageId);
      identifier(input.runId);
      textInput(input.text, 32_000);
      if (input.displayText !== undefined && !(input.quote && input.displayText === ''))
        textInput(input.displayText, 32_000);
      if (input.references !== undefined) {
        const parsed = MessageReferencesSchema.safeParse(input.references);
        if (!parsed.success)
          throw new ApplicationError('invalid_request', 'Invalid message references');
        input = { ...input, references: parsed.data };
      }
      await deps.authorizeDispatch(context);
      const admitted = await transaction(context, async (state) => {
        await requireConversation(state, input.conversationId);
        const requestKey = digest([input.conversationId, input.clientMessageId]);
        if (
          (await state.get('conversation-deliveries', requestKey)) ||
          (await state.get('conversation-external', requestKey))
        )
          throw new ApplicationError('conflict', 'Message key already used for delivery');
        const previous = await state.get('conversation-steering', requestKey);
        if (previous) {
          if (previous.principalId !== context.principalId)
            throw new ApplicationError('forbidden', 'Steering owner mismatch');
          const message = (await state.message(input.conversationId, previous.messageId))!;
          if (
            message.text !== input.text ||
            message.displayText !== input.displayText ||
            JSON.stringify(message.references) !== JSON.stringify(input.references) ||
            JSON.stringify(message.quote) !== JSON.stringify(input.quote) ||
            JSON.stringify(message.eventReference) !== JSON.stringify(input.eventReference) ||
            message.steering?.runId !== input.runId
          )
            throw new ApplicationError('conflict', 'Steering key reused');
          return { message, dispatch: false as const };
        }
        if (
          (
            await state.work({
              conversationId: input.conversationId,
              clientMessageId: input.clientMessageId,
              limit: 1,
            })
          )[0]
        )
          throw new ApplicationError('conflict', 'Message key already used for a Turn');
        const work = (
          await state.work({
            conversationId: input.conversationId,
            runIds: [input.runId],
            limit: 1,
          })
        )[0];
        if (
          !work ||
          work.background ||
          work.phase !== 'submitted' ||
          !['running', 'awaiting_approval'].includes(work.view.state)
        )
          throw new ApplicationError('conflict', 'Run is no longer accepting instructions');
        if (!sameAuthority(work.origin, context))
          throw new ApplicationError('forbidden', 'Run owner mismatch');
        const message = await append(state, {
          conversationId: input.conversationId,
          clientMessageId: input.clientMessageId,
          role: 'user',
          text: input.text,
          ...(input.displayText === undefined ? {} : { displayText: input.displayText }),
          ...(input.references === undefined
            ? {}
            : { references: structuredClone(input.references) }),
          ...(input.eventReference ? { eventReference: input.eventReference } : {}),
          ...(input.quote ? { quote: input.quote } : {}),
          steering: { runId: input.runId, receipt: { status: 'unknown' } },
        });
        await admitSteer(state, requestKey, context.principalId, message, input.runId);
        return { message, dispatch: true as const, requestKey };
      });
      if (!admitted.dispatch) return admitted.message;
      return orderedInput(context, input.conversationId, async () => {
        const attemptId = randomUUID();
        let receipt: RuntimeControlReceipt;
        let dispatched = false;
        try {
          observeQuery(context, admitted.message);
          if (!deps.execution?.steer) {
            receipt = { status: 'not_supported', disposition: 'next-turn' };
          } else {
            if (!(await markSending(context, admitted.requestKey, attemptId))) {
              return (await read(context, (state) =>
                state.message(input.conversationId, admitted.message.messageId),
              ))!;
            }
            dispatched = true;
            receipt = await deps.execution.steer(context, input.runId, input.text, undefined, {
              inputId: admitted.message.messageId,
              attemptId,
            });
          }
        } catch {
          // The request may already be owned by the runtime if dispatched. Persist uncertainty, never enqueue it.
          receipt = dispatched
            ? { status: 'unknown' }
            : {
                status: 'not_supported',
                disposition: 'next-turn',
                reason: 'input_preparation_failed',
              };
        }
        return transaction(context, async (state) => {
          const applied = await applySteerReceiptInTx(state, {
            conversationId: input.conversationId,
            runId: input.runId,
            inputId: admitted.message.messageId,
            ...(dispatched ? { attemptId } : {}),
            requestKey: admitted.requestKey,
            receipt,
          });
          return (
            applied.message ??
            (await state.message(input.conversationId, admitted.message.messageId))!
          );
        });
      });
    },
    async applySteerReceipt(context, input) {
      if (!input.attemptId || !['accepted', 'not_supported'].includes(input.receipt.status)) return;
      const result = await transaction(context, (state) =>
        applySteerReceiptInTx(state, { ...input, principalId: context.principalId }),
      );
      if (result.shouldWake) wake(context);
    },
    findExternalMessage(context, conversationId, messageKey) {
      return transaction(context, async (state) => {
        await requireConversation(state, conversationId);
        const entry = await state.get(
          'conversation-external',
          digest([conversationId, messageKey]),
        );
        if (!entry) return null;
        const message = await state.message(conversationId, entry.messageId);
        if (!message)
          throw new ApplicationError('unavailable', 'External message record incomplete');
        return { messageId: message.messageId, createdAt: message.createdAt };
      });
    },
    dispatchedSidechatResult: (context, conversationId) =>
      read(context, (state) => dispatchedSidechatResult(state, conversationId)),
    sidechatHandoff: (context, conversationId) =>
      read(context, async (state) => {
        const record = await state.get(sidechatHandoffCollection, conversationId);
        return record && sidechatHandoffView(record);
      }),
    appendExternalMessage(context, { evidenceRefs, ...input }) {
      identifier(input.messageKey);
      textInput(input.text, 32_000);
      textInput(input.sourceRef, 1000);
      return transaction(context, async (state) => {
        await requireConversation(state, input.conversationId);
        const externalKey = digest([input.conversationId, input.messageKey]);
        const prefix = `speak:${input.conversationId}:`;
        if (
          (await state.get('conversation-deliveries', externalKey)) ||
          (await state.get('conversation-steering', externalKey)) ||
          (
            await state.work({
              conversationId: input.conversationId,
              clientMessageId: input.messageKey,
              limit: 1,
            })
          )[0]
        )
          throw new ApplicationError('conflict', 'Message key already used for delivery');
        const previous = await state.get('conversation-external', externalKey);
        let message: MessageView;
        if (previous) {
          if (previous.digest !== digest(input))
            throw new ApplicationError('conflict', 'External message key reused');
          message = (await state.message(input.conversationId, previous.messageId))!;
        } else {
          message = await append(state, {
            conversationId: input.conversationId,
            role: 'system',
            text: input.text,
            sourceRef: input.sourceRef,
            ...(input.transcriptOnly && { transcriptOnly: true }),
          });
          await input.beforeCommit?.(state.tx);
          await state.insert('conversation-external', externalKey, {
            digest: digest(input),
            messageId: message.messageId,
          });
          if (!input.transcriptOnly && evidenceRefs?.length && input.sourceRef.startsWith(prefix))
            await reportSidechatResults(state, message, evidenceRefs);
        }
        if (input.sourceRef.startsWith(prefix)) {
          const deadline = performance.now() + 100;
          const midnight = new Date(message.createdAt);
          midnight.setHours(0, 0, 0, 0);
          const dayStart = midnight.toISOString();
          const recentMessages = await state.messages({ latest: true, limit: 257 });
          const end = recentMessages.length;
          const since = new Date(Date.parse(message.createdAt) - 2 * 60 * 60 * 1000).toISOString();
          let last2h = 0,
            sinceHuman = 0,
            sawHuman = false;
          for (let i = end - 1; i >= 0; i--) {
            // Optional receipt metadata: omit incomplete counts, including on replay.
            if (end - i > 256 || performance.now() >= deadline) return message;
            const row = recentMessages[i]!;
            if (row.createdAt < dayStart) break;
            if (row.conversationId !== message.conversationId || row.seq > message.seq) continue;
            const recent = row.createdAt >= since;
            if (!recent && sawHuman) break;
            if (row.role === 'user' && !row.origin) {
              if (sinceHuman < 5) return message;
              sawHuman = true;
            }
            if (row.sourceRef?.startsWith(prefix)) {
              if (recent) last2h++;
              if (!sawHuman) sinceHuman++;
            }
          }
          if (sinceHuman < 5 || performance.now() >= deadline) return message;
          return { ...message, speakBudget: { last2h, sinceHuman } };
        }
        return message;
      });
    },
    async resume(context) {
      if (closed) throw new ApplicationError('unavailable', 'Conversation service is closed');
      identifier(context.principalId);
      await read(context, () => undefined);
      await deliverReplyFallbacks(context);
      wake(context);
    },
    async tryPauseDispatch(isIdle) {
      if (closed || stopping || dispatchPaused || !isIdle()) return false;
      dispatchPaused = true;
      for (const cancel of retryCancels) cancel();
      await Promise.allSettled([...lanes.values()]);
      if (!stopping && isIdle()) return true;
      dispatchPaused = false;
      tick();
      return false;
    },
    close() {
      return (closing ??= (async () => {
        stopping = true;
        for (const cancel of retryCancels) cancel();
        titleShutdown.abort();
        clearInterval(timer);
        try {
          await Promise.allSettled([...lanes.values()]);
          // Usage and terminal events still read their conversation while execution drains.
          await deps.execution?.close?.();
        } finally {
          contexts.clear();
          pending.clear();
          closed = true;
        }
      })());
    },
  };
  // Serialize native input control only. Admission stays immediate so duplicate requests
  // can read their pending durable receipt without waiting on the original RPC.
  // A slow steer must reach the original run before a later question answer resumes it.
  const inputLanes = new Map<string, Promise<unknown>>();
  function orderedInput<T>(
    context: RequestContext,
    conversationId: string,
    action: () => Promise<T>,
  ): Promise<T> {
    const id = digest([key(context), conversationId]);
    const next = (inputLanes.get(id) ?? Promise.resolve()).then(action, action);
    inputLanes.set(id, next);
    void next
      .finally(() => {
        if (inputLanes.get(id) === next) inputLanes.delete(id);
      })
      .catch(() => {});
    return next;
  }
  return service;
}
