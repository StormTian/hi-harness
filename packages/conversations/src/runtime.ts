import { forkOnce, requireSidechatOwner, verifyForkHistory } from './sidechat-fork.js';
import { sidechatHandoff } from './sidechat-handoff.js';
import { sidechatTitleGenerator } from './sidechat-title.js';
import { extractAttachmentViews } from '@hi-harness/contracts/chat-attachment';
import { observePreparation } from '@hi-harness/observability';
import { traceServiceObject } from './spans.js';
import { parseCardResult } from '@hi-harness/contracts';
import { createPromptService } from '@hi-harness/prompts';
import { createHash, randomUUID } from 'node:crypto';
import {
  ApplicationError,
  ChannelError,
  isBackgroundPauseReason,
  modelUsageSourceForTrigger,
  allowsFreshBackgroundTool,
  RuntimeRecoveringError,
  canQuoteMessage,
  MessageQuoteInputSchema,
  dataScopeKey,
  runtimeSessionConfigurationKey,
  type ChatMessage,
  type ChatSnapshot,
  type ConversationRunDetail,
  type ConversationRun,
  type ConversationSession,
  type ConversationView,
  type GoalContextSnapshot,
  type MessageView,
  type ContextPack,
  type MemoryContextWindow,
  type RuntimeControlReceipt,
  type RequestContext,
  type RuntimeAdapter,
  type RuntimeApproval,
  type RuntimeSession,
  type RunTrigger,
  type SidechatSummary,
} from '@hi-harness/contracts';
import { conversationMessageKey, type StorageTransaction } from '@hi-harness/storage';
import { createExecutionService, executionRunId } from '@hi-harness/execution';
import { compileConversationContext } from '@hi-harness/context';
import type { RuntimeConversationOptions, ChatService } from './chat-api.js';
import type {
  ConversationContextPort,
  ConversationExecutionPort,
  ConversationRunRequest,
  ConversationRunUpdate,
} from './ports.js';
import {
  ContinuationUnavailable,
  ConversationPreparationError,
  createManagedConversationService,
  unconfirmedExecution,
  preparationTimeout,
  retryingPreparation,
  backgroundExpired,
} from './service.js';
import { messageReferenceMetadata } from './message-references.js';
import { applyEvent, summarize } from './record.js';
import { initialSidechatPermission } from './runtime-selection.js';
import { readSidechatHandoffs } from './sidechat-handoffs.js';
import { snapshotEvents } from './snapshot-events.js';
import { getRunDetail, putRunDetail } from './run-details.js';
import {
  bindTranscript,
  hasTranscriptPrefix,
  indexTranscriptMessage,
  readTranscript,
  type TranscriptBinding,
} from './session-transcript.js';
import { createNativeImagePages } from './native-image-pages.js';
import type { Work } from './conversation-rows.js';

/** Native ledger: idempotency and binding. The Run body has one copy in `conversation-run-details`. */
interface NativeRecord {
  transcript?: TranscriptBinding;
  principalId: string;
  /** The host-selected workspace for this run. Never serialized into a chat snapshot. */
  artifactRoot?: string;
  requestHash: string;
  binding: ConversationRunUpdate['binding'];
  /** Native text item → recorded message id, so replace/append updates one message. */
  items: Record<string, string>;
  followupDraftIds?: readonly string[];
  backgroundBudgetStage?: ContextPack['backgroundBudgetStage'];
  memoryContext?: MemoryContextWindow;
  compactionCount?: number;
}

/** Last known-sent input within an active Run, not proof that its work has completed. */
interface PendingContext {
  runId: string;
  continuationKey?: string;
  compactionGeneration?: number;
  goal?: GoalContextSnapshot;
  context?: ContextPack['contextSnapshot'];
  memory?: MemoryContextWindow;
  steeringNoticeSent?: boolean;
  backgroundBudgetStage?: ContextPack['backgroundBudgetStage'];
}
interface LiveSession {
  transcript?: TranscriptBinding;
  adapter: RuntimeAdapter;
  session: RuntimeSession;
  view: ConversationSession;
  principalId: string;
  scope: ContextPack['scope'];
  owner: ContextPack['owner'];
  runtimeConfig: ContextPack['runtime'];
  releaseAfterRun: boolean;
  configuration: string;
  configurationWithoutModel: string;
  configurationWithoutSystemPrompt: string;
  pendingHandoff?: true;
  hasSuccessfulRun?: true;
  promptUpdateUnconfirmed?: true;
  unconfirmedRunId?: string;
  /** Session context last sent in full to this native session. */
  continuationKey?: string;
  /** Successful input, scoped to this exact native session; lost sessions start from full state. */
  goalContextSnapshot?: GoalContextSnapshot;
  /** null means the live native session compacted and needs the current hi harness state again. */
  contextSnapshot?: ContextPack['contextSnapshot'] | null;
  memoryContext?: MemoryContextWindow;
  pendingContext?: PendingContext;
}
const records = 'conversation-runs';
const budgetFeedback = 'conversation-budget-feedback';
const memoryContextCollection = 'conversation-memory-context';

function liftMemoryWindow(hashes?: readonly string[]): MemoryContextWindow | undefined {
  if (!hashes) return undefined;
  const unique = [...new Set(hashes)];
  return {
    turn: unique.length ? 1 : 0,
    entries: unique.map((hash) => ({ hash, turn: 1, injectedAt: '' })),
  };
}

function extractMemoryWindow(
  pack: ContextPack,
  continued: boolean,
): MemoryContextWindow | undefined {
  if (pack.memoryContextWindow) return pack.memoryContextWindow;
  return liftMemoryWindow(
    continued ? pack.memoryContext : (pack.initialMemoryContext ?? pack.memoryContext),
  );
}

async function readRun(tx: StorageTransaction, context: RequestContext, runId: string) {
  const stored = await tx.get<NativeRecord>(records, runId);
  if (!stored || stored.value.principalId !== context.principalId) return null;
  const detail = await getRunDetail(tx, runId);
  // Ledger and body are created in one transaction; a gap means storage was edited.
  if (!detail) throw new ApplicationError('unavailable', 'Conversation run detail is missing');
  return { revision: stored.revision, ledger: stored.value, detail: detail.value };
}

const sessionsCollection = 'conversation-runtime-sessions';
const hash = (value: unknown) => createHash('sha256').update(JSON.stringify(value)).digest('hex');
const now = () => new Date().toISOString();
const sidechatReviewWindowMs = 24 * 60 * 60_000;

async function sidechatActivity(
  tx: StorageTransaction,
  session: SidechatSummary,
): Promise<Pick<SidechatSummary, 'status' | 'updatedAt'> & { turnId?: string }> {
  const { conversationId } = session;
  // The empty message window selects just nonterminal turns and the latest turn by index.
  // A native session may stay open between turns, or not exist yet for an accepted message.
  const work = await tx.conversationRows<Work>({
    kind: 'work',
    conversationId,
    windowMessageIds: [],
  });
  const turns = work.map(({ value }) => value.view);
  const current = turns.find((turn) =>
    ['starting', 'running', 'awaiting_approval', 'cancelling', 'unknown_outcome'].includes(
      turn.state,
    ),
  );
  const queued = turns.find((turn) => turn.state === 'queued');
  const turn = current ?? queued ?? turns.at(-1);
  if (!turn) return { status: 'done' };

  let { state, updatedAt } = turn;
  if (current?.runId && state !== 'unknown_outcome' && state !== 'cancelling') {
    // Approval and terminal events are saved before the queue reconciles its turn.
    const [record] = await tx.getConversationRuns([current.runId]);
    const run = record?.value;
    if (run?.conversationId === conversationId) {
      state = run.status;
      updatedAt = run.endedAt ?? updatedAt;
    }
  }
  // A stopped turn may leave a question without a reply. An earlier
  // completed reply can still be forked, but cannot stand in for a full copy.
  if (
    session.canCopy &&
    (state === 'failed' || state === 'cancelled' || state === 'unknown_outcome')
  ) {
    const [last] = await tx.conversationRows<MessageView>({
      kind: 'messages',
      conversationId,
      latest: true,
      limit: 1,
    });
    if (last?.value.role !== 'assistant' || last.value.userInputRequest) delete session.canCopy;
  }
  switch (state) {
    case 'awaiting_approval':
    case 'failed':
    case 'unknown_outcome':
      return { status: 'attention', updatedAt };
    case 'succeeded':
    case 'cancelled':
      if (queued) return { status: 'running', updatedAt: queued.updatedAt };
      return {
        turnId: turn.turnId,
        status:
          state === 'succeeded' && Date.now() - Date.parse(updatedAt) < sidechatReviewWindowMs
            ? 'review'
            : 'done',
        updatedAt,
      };
    default:
      return { status: 'running', updatedAt };
  }
}

// Main and Goal background work publishes through output tools. A sidechat can use native final text.
function showFinalText(purpose: ConversationView['purpose'], trigger: RunTrigger) {
  return (
    trigger.kind === 'human' ||
    (trigger.kind === 'platform' && trigger.sourceId === 'hh.wake-continue') ||
    (purpose === 'history' && trigger.kind === 'session')
  );
}
const finalText = (run: ConversationRun) =>
  run.status === 'succeeded'
    ? run.messages
        .filter((m) => m.role === 'assistant' && m.phase !== 'commentary')
        .flatMap((m) => m.content.filter((c) => c.type === 'text').map((c) => c.text))
        .join('\n')
    : '';

/** speak:<conversation>:<run> or goal:<goal>:<conversation>:<run>; older refs carry no link. */
const messageSource = (ref: string | undefined): Pick<ChatMessage, 'source'> => {
  const parts = ref?.split(':') ?? [];
  if (parts[0] === 'event' && parts.length === 2)
    return { source: { kind: 'event', conversationId: '', runId: '', batchId: parts[1]! } };
  if (parts[0] === 'session' && parts.length === 3)
    return { source: { kind: 'session', conversationId: parts[1]!, runId: parts[2]! } };
  if (parts[0] === 'speak' && parts.length === 3)
    return { source: { kind: 'speak', conversationId: parts[1]!, runId: parts[2]! } };
  if (parts[0] === 'goal' && parts.length === 4)
    return {
      source: { kind: 'goal', goalId: parts[1]!, conversationId: parts[2]!, runId: parts[3]! },
    };
  return {};
};

/** Two model selections address the same native configuration. */
function sameModelSelection(
  left: import('@hi-harness/contracts').RuntimeModelSelection | null | undefined,
  right: import('@hi-harness/contracts').RuntimeModelSelection | null | undefined,
): boolean {
  if (!left || !right) return !left && !right;
  return (
    left.id === right.id &&
    left.provider === right.provider &&
    left.configurationId === right.configurationId &&
    left.accountProviderId === right.accountProviderId &&
    left.reasoningEffort === right.reasoningEffort
  );
}

/** One queue and one execution ledger. Desktop snapshots are projections of that queue. */
export function createRuntimeConversationService(options: RuntimeConversationOptions) {
  function permissionModes(
    profile:
      | Pick<import('@hi-harness/runtime').RuntimeProfile, 'kind' | 'permissionModes'>
      | undefined,
  ): readonly import('@hi-harness/contracts').RuntimePermission[] {
    if (profile?.permissionModes) return profile.permissionModes;
    if (profile?.kind === 'pi') return ['ask', 'full'];
    if (
      profile?.kind === 'codex' ||
      profile?.kind === 'claude-code' ||
      profile?.kind === 'gemini' ||
      profile?.kind === 'antigravity'
    )
      return ['ask', 'auto', 'full'];
    return [];
  }
  function replyDelivery(
    purpose: ConversationView['purpose'],
    toolNames: readonly string[] | undefined,
    hostTools: boolean | undefined,
  ) {
    if (toolNames?.includes('request_output')) return 'request_output';
    const canDeliverMainReply = (purpose ?? 'main') === 'main' && options.deliverReplyFallback;
    return canDeliverMainReply || hostTools === false ? 'native_final' : 'internal';
  }
  const sourceCompiler: ConversationContextPort = options.context ?? {
    supportsIncrementalHistory: true,
    compile: compileConversationContext,
  };
  // Object identity guards against compaction/session replacement while compilation or steer awaits.
  const steeringBaselines = new WeakMap<
    ContextPack,
    { entry: LiveSession; baseline: PendingContext }
  >();
  const compiler: typeof sourceCompiler = {
    prepareRecentMainMessages: sourceCompiler.prepareRecentMainMessages === true,
    async compile(context, input) {
      const current =
        input.background?.sessionPolicy === 'fresh'
          ? undefined
          : live.get(identity(context, input.conversation.conversationId));
      const steering =
        current?.principalId === context.principalId &&
        input.trigger.steering?.runId === current.pendingContext?.runId &&
        input.trigger.steering;
      const steeringBaseline = steering ? current.pendingContext : undefined;
      const previousGoalContextSnapshot = steering
        ? current.pendingContext?.goal
        : current?.principalId === context.principalId &&
            !input.trigger.steering &&
            input.binding?.bindingId === current.view.sessionId
          ? current.goalContextSnapshot
          : undefined;
      const previousContextSnapshot = steering
        ? current.pendingContext?.context
        : current?.principalId === context.principalId &&
            !input.trigger.steering &&
            input.binding?.bindingId === current.view.sessionId
          ? current.contextSnapshot
          : undefined;
      const persisted = await options.storage.transaction(context, async (tx) => {
        const [budget, memory] = await Promise.all([
          input.background?.sessionPolicy === 'fresh'
            ? undefined
            : tx.get<{ stage: NonNullable<ContextPack['backgroundBudgetStage']> }>(
                budgetFeedback,
                input.conversation.conversationId,
              ),
          tx.get<MemoryContextWindow>(memoryContextCollection, input.conversation.conversationId),
        ]);
        return { budgetStage: budget?.value.stage, memoryWindow: memory?.value };
      });
      const previousMemoryContextWindow = steering
        ? (current.pendingContext?.memory ?? persisted.memoryWindow)
        : (persisted.memoryWindow ??
          (current?.principalId === context.principalId &&
          input.binding?.bindingId === current.view.sessionId
            ? current.memoryContext
            : undefined));
      const previousMemoryContext = previousMemoryContextWindow?.entries.map((entry) => entry.hash);
      const previousBudgetStage = persisted.budgetStage;
      const profileId =
        input.conversation.runtimeProfileId ?? options.runtimeProfileId ?? 'default';
      const selectedProfile = options.runtimes.list(context).find((p) => p.profileId === profileId);
      const availableTools =
        input.conversation.purpose !== 'history' &&
        typeof options.runtimes.definition === 'function'
          ? (await options.runtimes.definition(context, profileId)).tools
          : undefined;
      const eventReader = availableTools?.find((tool) => tool.name === 'events_search');
      const schema = eventReader?.inputSchema;
      const properties =
        schema && typeof schema === 'object' && 'properties' in schema
          ? schema.properties
          : undefined;
      const eventPaging =
        selectedProfile?.hostTools !== false &&
        !(input.background?.sessionPolicy === 'fresh' && eventReader?.interactiveOnly) &&
        properties &&
        typeof properties === 'object' &&
        'page' in properties;
      const pack = await sourceCompiler.compile(context, {
        ...input,
        ...(eventPaging ? { eventPaging: true } : {}),
        ...(previousGoalContextSnapshot ? { previousGoalContextSnapshot } : {}),
        ...(previousContextSnapshot ? { previousContextSnapshot } : {}),
        ...(previousMemoryContext ? { previousMemoryContext } : {}),
        ...(previousMemoryContextWindow ? { previousMemoryContextWindow } : {}),
        ...(steeringBaseline ? { steeringNoticeSent: !!steeringBaseline.steeringNoticeSent } : {}),
        ...((steeringBaseline?.backgroundBudgetStage ?? previousBudgetStage)
          ? {
              previousBackgroundBudgetStage:
                steeringBaseline?.backgroundBudgetStage ?? previousBudgetStage!,
            }
          : {}),
      });
      if (steeringBaseline && current)
        steeringBaselines.set(pack, { entry: current, baseline: steeringBaseline });
      const userPermission = permissionModes(selectedProfile).length
        ? input.conversation.runtimePermission
        : undefined;
      if (input.conversation.purpose === 'history') {
        const runtimePermission =
          userPermission ??
          (selectedProfile?.kind === 'codex' ? undefined : selectedProfile?.defaultPermission);
        pack.instruction = pack.nativeInstruction ?? input.trigger.text;
        pack.continuation = pack.instruction;
        // Sidechat acts as a clean execution worker without Main Chat persona/system prompt.
        pack.runtime = {
          ...(input.conversation.runtimeModel
            ? {
                model: options.modelSelection
                  ? await observePreparation('model.resolve_configuration', () =>
                      options.modelSelection!(context, input.conversation.runtimeModel!),
                    )
                  : input.conversation.runtimeModel,
              }
            : {}),
          ...(runtimePermission ? { permission: runtimePermission } : {}),
        };
        return pack;
      }
      const available = availableTools?.map((tool) => tool.name);
      const configured = pack.runtime?.toolNames;
      let toolNames = configured ?? available;
      if (configured && available && configured.some((name) => !available.includes(name))) {
        const registered = (
          await options.runtimes.definition(
            context,
            input.conversation.runtimeProfileId ?? options.runtimeProfileId ?? 'default',
            'registered',
          )
        ).tools;
        // Leave validation of other configured tools to the selected runtime.
        toolNames = configured.filter(
          (name) => available.includes(name) || !registered.some((tool) => tool.name === name),
        );
      }
      const fresh = input.background?.sessionPolicy === 'fresh';
      const interactive = fresh
        ? new Set(availableTools?.filter((tool) => tool.interactiveOnly).map((tool) => tool.name))
        : undefined;
      if (fresh) {
        const guidance = await createPromptService().render({
          id: 'conversation.fresh-background',
          version: '1.1.0',
          variables: {},
        });
        pack.instruction = [pack.instruction, guidance.text.trim()].join('\n\n');
      }
      if (toolNames || fresh) {
        pack.runtime = {
          ...pack.runtime,
          toolNames: (toolNames ?? []).filter(
            (name) =>
              (!fresh || (allowsFreshBackgroundTool(name) && !interactive?.has(name))) &&
              (input.conversation.purpose !== 'goal' ||
                !['goals_create', 'goals_advance', 'memory_modify'].includes(name)),
          ),
        };
      }
      await options.prepareSessionInstructions?.(
        context,
        input,
        pack,
        replyDelivery(
          input.conversation.purpose,
          pack.runtime?.toolNames,
          selectedProfile?.hostTools,
        ),
      );
      if (pack.systemContext)
        pack.runtime = {
          ...pack.runtime,
          systemPrompt: [pack.runtime?.systemPrompt, pack.systemContext]
            .filter(Boolean)
            .join('\n\n'),
        };
      const runtimeModel =
        input.conversation.runtimeModel ??
        pack.runtime?.model ??
        (await options.defaultModel?.(
          context,
          input.conversation.runtimeProfileId ?? options.runtimeProfileId ?? 'default',
        ));

      // 后台任务显式要求审批时，即使用户选了完全访问，也须保留该约束。
      const runtimePermission =
        pack.runtime?.permission === 'ask'
          ? 'ask'
          : (userPermission ?? pack.runtime?.permission ?? selectedProfile?.defaultPermission);
      if (runtimeModel || runtimePermission) {
        pack.runtime = {
          ...pack.runtime,
          ...(runtimeModel
            ? {
                model: options.modelSelection
                  ? await observePreparation('model.resolve_configuration', () =>
                      options.modelSelection!(context, runtimeModel),
                    )
                  : runtimeModel,
              }
            : {}),
          ...(runtimePermission ? { permission: runtimePermission } : {}),
        };
      }
      return pack;
    },
  };
  // Only explicit conversation cancellation may suppress the matching native abort receipt.
  const cancelledByCaller = new Set<string>();
  const isAbortReceipt = (output: string | undefined): boolean => {
    if (!output) return false;
    try {
      const result = JSON.parse(output);
      return (
        result !== null &&
        typeof result === 'object' &&
        Object.keys(result).every((key) => key === 'content' || key === 'details') &&
        Array.isArray(result.content) &&
        result.content.length === 1 &&
        result.content[0]?.type === 'text' &&
        result.content[0]?.text === 'This operation was aborted' &&
        result.details !== null &&
        typeof result.details === 'object' &&
        !Array.isArray(result.details) &&
        Object.keys(result.details).length === 0
      );
    } catch {
      return false;
    }
  };
  const live = new Map<string, LiveSession>();
  const openings = new Map<string, Promise<ConversationSession>>();
  const identity = (context: RequestContext, id: string) =>
    JSON.stringify([dataScopeKey(context.scope), id]);
  const backgroundKey = (context: RequestContext, runId: string) =>
    identity(context, `background:${runId}`);
  const runSessionKey = (context: RequestContext, conversationId: string, runId: string) => {
    const isolated = backgroundKey(context, runId);
    return live.has(isolated) ? isolated : identity(context, conversationId);
  };
  const profile = (context: RequestContext, id: string) => {
    const found = options.runtimes.list(context).find((p) => p.profileId === id);
    if (!found) throw new ApplicationError('forbidden', 'Runtime profile is unavailable');
    return found;
  };
  async function load(context: RequestContext, id: string) {
    const found = await options.storage.transaction(context, (tx) => readRun(tx, context, id));
    if (!found) throw new ApplicationError('not_found', 'Run not found');
    return found;
  }
  async function loadSidechatRun(context: RequestContext, runId: string) {
    return options.storage.transaction(context, async (tx) => {
      await requireSidechatOwner(tx, context, { runId });
      const run = await readRun(tx, context, runId);
      if (!run) throw new ApplicationError('not_found', 'Run not found');
      return run;
    });
  }
  async function saveSession(tx: StorageTransaction, id: string, view: ConversationSession) {
    const previous = await tx.get<ConversationSession[]>(sessionsCollection, id);
    const history = previous?.value ?? [];
    const last = history.at(-1);
    if (last && !last.endedAt) last.endedAt = view.createdAt;
    history.push(view);
    await tx.put(sessionsCollection, {
      id,
      expectedRevision: previous?.revision ?? null,
      value: history,
    });
  }
  async function sessionHistory(
    context: RequestContext,
    id: string,
  ): Promise<ConversationSession[]> {
    return options.storage.transaction(
      context,
      async (tx) => (await tx.get<ConversationSession[]>(sessionsCollection, id))?.value ?? [],
    );
  }
  function liveContinuationSession(
    context: RequestContext,
    id: string,
    profileId: string,
    bindingId: string | undefined,
    requireSnapshot: boolean,
  ) {
    const key = identity(context, id);
    const entry = live.get(key);
    if (
      entry &&
      entry.adapter.isCurrent?.() !== false &&
      entry.hasSuccessfulRun &&
      !entry.pendingContext &&
      (!requireSnapshot || entry.contextSnapshot !== undefined) &&
      !openings.has(key) &&
      entry.view.sessionId === bindingId &&
      entry.view.profileId === profileId &&
      entry.view.kind === profile(context, profileId).kind &&
      entry.principalId === context.principalId &&
      !entry.unconfirmedRunId &&
      !entry.promptUpdateUnconfirmed
    )
      return entry;
    return undefined;
  }
  function continuationSession(
    context: RequestContext,
    id: string,
    profileId: string,
    bindingId?: string,
  ) {
    const entry = liveContinuationSession(context, id, profileId, bindingId, true);
    return entry?.continuationKey ? entry : undefined;
  }
  async function open(
    context: RequestContext,
    id: string,
    profileId: string,
    pack: ConversationRunRequest['context'],
    freshRunId?: string,
    triggerId?: string,
  ): Promise<ConversationSession> {
    const key = freshRunId ? backgroundKey(context, freshRunId) : identity(context, id);
    const opening = openings.get(key);
    if (opening) {
      await opening;
      return open(context, id, profileId, pack, freshRunId, triggerId);
    }
    const selectedProfile = profile(context, profileId);
    const initial = live.get(key);
    if (
      initial?.transcript &&
      initial.principalId === context.principalId &&
      initial.transcript.delegationRef !== context.delegationRef
    )
      throw new ApplicationError('forbidden', 'Session delegation changed');
    const configuration = runtimeSessionConfigurationKey(pack.runtime);
    if (
      initial?.view.profileId === profileId &&
      initial.view.kind === selectedProfile.kind &&
      initial.adapter.isCurrent?.() !== false &&
      !initial.pendingHandoff &&
      !initial.unconfirmedRunId &&
      !initial.promptUpdateUnconfirmed &&
      initial.principalId === context.principalId &&
      initial.configuration === configuration
    )
      return initial.view;
    const pending = (async () => {
      const conversation = await conversations.get(context, id);
      if (initial?.unconfirmedRunId && initial.principalId === context.principalId) {
        // Only imported histories require that exact session. Independent managed inputs can
        // still start from confirmed history when the original provider is unreachable.
        const turn = await conversations.getRun(context, initial.unconfirmedRunId);
        try {
          await conversations.reconcileTurn(context, id, turn.turnId);
        } catch (error) {
          if (
            conversation.purpose === 'history' ||
            (error instanceof ApplicationError && error.message !== 'Turn owner mismatch')
          )
            throw error;
          reportError(context, initial.view.kind, 'conversation.reconcile', error);
        }
        if (initial.unconfirmedRunId && conversation.purpose === 'history')
          throw new Error(unconfirmedExecution);
      }
      // Reconciliation may have released the old adapter.
      const current = live.get(key);
      const canReuse =
        current?.view.profileId === profileId &&
        current.view.kind === selectedProfile.kind &&
        current.adapter.isCurrent?.() !== false &&
        !current.pendingHandoff &&
        !current.unconfirmedRunId &&
        !current.promptUpdateUnconfirmed &&
        current.principalId === context.principalId;
      if (canReuse && current.configuration === configuration) return current.view;
      if (
        canReuse &&
        current.configurationWithoutModel === runtimeSessionConfigurationKey(pack.runtime, false) &&
        current.adapter.updateSessionModel &&
        (current.adapter.canUpdateSessionModel?.(current.session, pack.runtime?.model) ??
          current.view.model?.provider === pack.runtime?.model?.provider)
      ) {
        await current.adapter.updateSessionModel(current.session, pack);
        const view = { ...current.view };
        if (pack.runtime?.model) view.model = pack.runtime.model;
        else delete view.model;
        try {
          await options.storage.transaction(context, async (tx) => {
            const stored = await tx.get<ConversationSession[]>(sessionsCollection, id);
            if (!stored) throw new Error('conversation_session_missing');
            await tx.put(sessionsCollection, {
              id,
              expectedRevision: stored.revision,
              value: stored.value.map((item) => (item.sessionId === view.sessionId ? view : item)),
            });
          });
        } catch (error) {
          // Model selection is local next-turn configuration, so undo it if its receipt was not saved.
          const previousRuntime = { ...pack.runtime };
          if (current.view.model) previousRuntime.model = current.view.model;
          else delete previousRuntime.model;
          try {
            await current.adapter.updateSessionModel(current.session, {
              ...pack,
              runtime: previousRuntime,
            });
          } catch (rollbackError) {
            throw new AggregateError(
              [error, rollbackError],
              'Model selection persistence and rollback failed',
            );
          }
          throw error;
        }
        current.view = view;
        current.runtimeConfig = pack.runtime;
        current.configuration = configuration;
        current.configurationWithoutSystemPrompt = runtimeSessionConfigurationKey(
          pack.runtime,
          true,
          false,
        );
        return view;
      }
      if (
        canReuse &&
        conversation.purpose !== 'history' &&
        current.hasSuccessfulRun &&
        current.configurationWithoutSystemPrompt ===
          runtimeSessionConfigurationKey(pack.runtime, true, false) &&
        current.adapter.updateSessionSystemPrompt
      ) {
        try {
          await current.adapter.updateSessionSystemPrompt(current.session, pack);
        } catch (error) {
          // Resume may have changed the native prompt even though it did not confirm the update.
          current.promptUpdateUnconfirmed = true;
          throw error;
        }
        current.runtimeConfig = pack.runtime;
        current.configuration = configuration;
        current.configurationWithoutModel = runtimeSessionConfigurationKey(pack.runtime, false);
        return current.view;
      }
      const history =
        !freshRunId && conversation.purpose === 'history' ? await sessionHistory(context, id) : [];
      const last = history.at(-1);
      const root = freshRunId ? undefined : conversation.historySession;
      const latest = last ?? root;
      const switched =
        latest && (latest.profileId !== profileId || (last && last.kind !== selectedProfile.kind));
      const binding = switched ? undefined : latest;
      const historyRoot =
        selectedProfile.kind === 'codex' &&
        !switched &&
        root?.profileId === profileId &&
        history.every((item) => item.profileId === profileId && item.kind === selectedProfile.kind)
          ? root
          : undefined;
      if (switched && triggerId) {
        const source = last ?? {
          profileId: latest.profileId,
          kind: options.runtimes.list(context).find((p) => p.profileId === latest.profileId)?.kind,
        };
        const handoff = await sidechatHandoff(
          options.storage,
          context,
          conversation,
          triggerId,
          source,
          options.handoffDirectory,
        );
        const prefix = pack.promptMemoryPrefix?.initial ?? 0;
        const rest = pack.instruction.slice(prefix);
        pack.instruction =
          (prefix ? pack.instruction.slice(0, prefix) + '\n\n' : '') +
          handoff +
          (prefix && rest.startsWith('\n\n') ? rest : '\n\n' + rest);
      }
      const route = await historyRoute(context, conversation, profileId, binding?.nativeSessionId);
      const adapter = await options.runtimes.acquire(context, selectedProfile, {
        conversationId: id,
        ...(route === 'native'
          ? {
              nativeSession: true,
              ...(binding ? { nativeSessionId: binding.nativeSessionId } : {}),
            }
          : {}),
        ...(pack.runtime?.model ? { model: pack.runtime.model } : {}),
      });
      let closedCurrent = false;
      if (
        current &&
        !current.unconfirmedRunId &&
        (switched ||
          (binding?.nativeSessionId && current.session.nativeSessionId === binding.nativeSessionId))
      ) {
        await current.adapter.closeSession(current.session);
        live.delete(key);
        closedCurrent = true;
      }
      const session = await adapter.createSession({
        sessionBindingId: freshRunId ?? id,
        ...(conversation.sidechatOrigin ? { sidechatOrigin: conversation.sidechatOrigin } : {}),
        purpose:
          conversation.purpose === 'goal'
            ? 'goal_run'
            : conversation.purpose === 'history'
              ? 'sidechat'
              : 'conversation',
        context: pack,
        tools: [],
        ...(historyRoot ? { nativeHistoryRootId: historyRoot.nativeSessionId } : {}),
        ...(binding
          ? {
              nativeSessionId: binding.nativeSessionId,
              ...(binding.nativeSessionVersion && !('summaryOnly' in binding && binding.summaryOnly)
                ? { nativeSessionVersion: binding.nativeSessionVersion }
                : {}),
            }
          : {}),
      });
      const view: ConversationSession = {
        ...(conversation.purpose !== 'history' &&
        replyDelivery(conversation.purpose, pack.runtime?.toolNames, selectedProfile.hostTools) ===
          'native_final'
          ? { nativeFinalReply: true }
          : {}),
        sessionId: session.runtimeSessionId,
        nativeSessionId: session.nativeSessionId,
        ...(session.nativeSessionVersion
          ? { nativeSessionVersion: session.nativeSessionVersion }
          : {}),
        kind: session.kind,
        profileId,
        ...(pack.runtime?.model ? { model: pack.runtime.model } : {}),
        ...(pack.runtime?.permission ? { permission: pack.runtime.permission } : {}),
        createdAt: now(),
      };
      let transcript: TranscriptBinding | undefined;
      try {
        if (!freshRunId || selectedProfile.useConversationTranscript)
          await options.storage.transaction(context, async (tx) => {
            if (selectedProfile.useConversationTranscript)
              transcript = await bindTranscript(tx, context, view, id, Boolean(binding));
            if (freshRunId) return;
            if (!switched) await saveSession(tx, id, view);
          });
      } catch (error) {
        await adapter.closeSession(session);
        throw error;
      }
      live.set(key, {
        ...(switched && { pendingHandoff: true as const }),
        ...(transcript && { transcript }),
        adapter,
        session,
        view,
        principalId: context.principalId,
        scope: pack.scope,
        owner: pack.owner,
        runtimeConfig: pack.runtime,
        releaseAfterRun:
          Boolean(freshRunId) ||
          (conversation.purpose === 'history' &&
            (session.kind === 'codex' || session.kind === 'pi')),
        configuration,
        configurationWithoutModel: runtimeSessionConfigurationKey(pack.runtime, false),
        configurationWithoutSystemPrompt: runtimeSessionConfigurationKey(pack.runtime, true, false),
      });
      if (current && !current.unconfirmedRunId && !closedCurrent)
        await current.adapter.closeSession(current.session);
      return view;
    })();
    openings.set(key, pending);
    try {
      return await pending;
    } finally {
      openings.delete(key);
    }
  }
  function reportError(context: RequestContext, runtime: string, scene: string, error: unknown) {
    try {
      options.onRuntimeError?.(context, { runtime, scene, error });
    } catch {
      // 异常观察器失败不能改变已经处理的业务结果。
    }
  }
  const execution = createExecutionService({
    storage: options.storage,
    runtimes: options.runtimes,
    async onEvent(context, owner, runId, event) {
      if (event.type === 'steer_updated' && owner.kind === 'conversation') {
        // Persist delivery before recording the event's sequence. A replay can safely apply
        // the same receipt again if the transcript write was interrupted.
        await conversations.applySteerReceipt?.(context, {
          conversationId: owner.conversationId,
          runId,
          inputId: event.inputId,
          ...(event.attemptId !== undefined ? { attemptId: event.attemptId } : {}),
          receipt: event.receipt,
        });
      }
      const recorded = await options.storage.transaction(context, async (tx) => {
        const found = await readRun(tx, context, runId);
        if (!found) throw new Error('run_record_missing');
        const { ledger, detail } = found;
        // Real sequences are monotonic. Synthetic reconciliation events use sequence 0.
        if (event.sequence > 0 && detail.events.some((e) => e.sequence >= event.sequence)) return;
        if (
          event.sequence === 0 &&
          detail.events.some(
            (e) =>
              e.sequence === 0 &&
              ((event.type === 'text' && e.type === 'text' && e.itemId === event.itemId) ||
                (event.type === 'terminal' && e.type === 'terminal' && e.state === event.state)),
          )
        )
          return;
        let error: Error | undefined;
        if (
          event.type === 'tool_completed' &&
          event.failed &&
          !(cancelledByCaller.has(runId) && isAbortReceipt(event.output)) &&
          !detail.events.some(
            (item) => item.type === 'tool_completed' && item.failed && item.callId === event.callId,
          )
        ) {
          const started = detail.events.find(
            (item) => item.type === 'tool_started' && item.callId === event.callId,
          );
          const input = started?.type === 'tool_started' ? started.input : undefined;
          // 只关联本次调用的输入和失败输出，由上报适配器统一脱敏、截断。
          error = new Error(
            `工具调用失败：${event.name}\nconversationId=${detail.run.conversationId}; runId=${runId}; callId=${event.callId}\n实际命令/输入：${input || '执行器未提供'}`,
            event.output || event.errorCode
              ? {
                  cause: Object.assign(new Error(event.output ?? ''), {
                    ...(event.errorCode === undefined ? {} : { code: event.errorCode }),
                  }),
                }
              : undefined,
          );
        } else if (
          event.type === 'terminal' &&
          (event.state === 'failed' || event.state === 'unknown_outcome') &&
          !detail.events.some(
            (item) =>
              item.type === 'terminal' &&
              item.state === event.state &&
              item.failureReason === event.failureReason,
          )
        ) {
          let lastFailedCallId: string | undefined;
          for (const item of detail.events)
            if (item.type === 'tool_completed' && item.failed) lastFailedCallId = item.callId;
          error = Object.assign(
            new Error(
              `${event.failureReason ?? event.state}\nconversationId=${detail.run.conversationId}; runId=${runId}; nativeSessionId=${detail.session.nativeSessionId}; nativeRunId=${event.nativeRunId ?? '执行器未提供'}${lastFailedCallId ? `; lastFailedCallId=${lastFailedCallId}` : ''}`,
              event.failureDetails ? { cause: new Error(event.failureDetails) } : undefined,
            ),
            { code: event.state === 'unknown_outcome' ? event.state : event.failureReason },
          );
        }
        if (
          ledger.backgroundBudgetStage &&
          (event.type === 'started' ||
            (event.type === 'terminal' &&
              event.state === 'succeeded' &&
              !detail.events.some((e) => e.type === 'started')))
        ) {
          const previous = await tx.get(budgetFeedback, detail.run.conversationId);
          await tx.put(budgetFeedback, {
            id: detail.run.conversationId,
            expectedRevision: previous?.revision ?? null,
            value: { stage: ledger.backgroundBudgetStage },
          });
        }
        detail.events.push(event);
        if (event.type === 'context_compacted') {
          ledger.compactionCount = (ledger.compactionCount ?? 0) + 1;
          delete ledger.memoryContext;
          const storedMemory = await tx.get(memoryContextCollection, detail.run.conversationId);
          if (storedMemory) await tx.delete(memoryContextCollection, detail.run.conversationId);
        }
        if (event.type === 'terminal' && event.state === 'succeeded' && ledger.memoryContext) {
          const storedMemory = await tx.get<MemoryContextWindow>(
            memoryContextCollection,
            detail.run.conversationId,
          );
          await tx.put(memoryContextCollection, {
            id: detail.run.conversationId,
            expectedRevision: storedMemory?.revision ?? null,
            value: ledger.memoryContext,
          });
        }
        if (
          event.type === 'terminal' &&
          event.state === 'succeeded' &&
          ledger.followupDraftIds?.length
        ) {
          const stored = await tx.get<ConversationSession[]>(
            sessionsCollection,
            detail.run.conversationId,
          );
          const session = stored?.value.find((item) => item.sessionId === detail.session.sessionId);
          if (!stored || !session) throw new Error('conversation_session_missing');
          session.followupDraftIds = [
            ...new Set([...(session.followupDraftIds ?? []), ...ledger.followupDraftIds]),
          ];
          await tx.put(sessionsCollection, {
            id: detail.run.conversationId,
            expectedRevision: stored.revision,
            value: stored.value,
          });
        }
        const counter = await tx.get<number>(
          'conversation-record-sequence',
          detail.run.conversationId,
        );
        let seq = counter?.value ?? 0;
        applyEvent(
          { messages: [], runs: [] } as unknown as ChatSnapshot,
          { principalId: ledger.principalId, run: detail.run, items: ledger.items },
          event,
          () => ++seq,
          now(),
        );
        await tx.put('conversation-record-sequence', {
          id: detail.run.conversationId,
          expectedRevision: counter?.revision ?? null,
          value: seq,
        });
        await putRunDetail(tx, detail);
        // Also strips the inline body from an old ledger row, atomically with the detail write.
        await tx.put(records, { id: runId, expectedRevision: found.revision, value: ledger });
        return {
          runtime: detail.session.kind,
          sessionId: detail.session.sessionId,
          compactionCount: ledger.compactionCount ?? 0,
          error,
        };
      });
      if (!recorded) return;
      if (event.type === 'terminal') cancelledByCaller.delete(runId);
      if (recorded.error)
        reportError(
          context,
          recorded.runtime,
          event.type === 'tool_completed' ? 'tool.execute' : 'runtime.execute',
          recorded.error,
        );
      try {
        options.onRunEvent?.(context, runId, event);
      } catch {
        // A monitoring sink cannot change a committed business result.
      }
      if (
        options.modelUsage &&
        owner.kind === 'conversation' &&
        (event.type === 'started' || event.type === 'token_usage' || event.type === 'terminal')
      ) {
        const found = await options.storage.transaction(context, (tx) =>
          readRun(tx, context, runId),
        );
        const conversation = await conversations.get(context, owner.conversationId);
        const detail = found!.detail;
        await options.modelUsage.record(context, {
          id: 'run:' + runId,
          source: modelUsageSourceForTrigger(detail.run.trigger),
          scenario:
            conversation.purpose === 'goal'
              ? 'goal_chat'
              : conversation.purpose === 'history'
                ? 'side_chat'
                : 'main_chat',
          sessionId: conversation.conversationId,
          title: conversation.title,
          ...(detail.session.model
            ? { model: detail.session.model.id, provider: detail.session.model.provider }
            : {}),
          occurredAt: detail.run.startedAt,
          sequence: event.sequence,
          ...(event.type === 'token_usage' ? { usage: event.usage } : {}),
        });
      }
      if (event.type === 'context_compacted' && owner.kind === 'conversation') {
        const current = live.get(runSessionKey(context, owner.conversationId, runId));
        if (
          current?.principalId === context.principalId &&
          current.pendingContext?.runId === runId
        ) {
          delete current.goalContextSnapshot;
          current.contextSnapshot = null;
          delete current.memoryContext;
          current.pendingContext = {
            runId,
            ...(current.pendingContext.continuationKey && {
              continuationKey: current.pendingContext.continuationKey,
            }),
            compactionGeneration: recorded.compactionCount,
            steeringNoticeSent: current.pendingContext.steeringNoticeSent ?? false,
          };
        }
      }
      if (event.type === 'terminal' && owner.kind === 'conversation') {
        const current = live.get(runSessionKey(context, owner.conversationId, runId));
        if (
          current?.principalId === context.principalId &&
          current.view.sessionId === recorded.sessionId &&
          current.pendingContext?.runId === runId
        ) {
          if (event.state === 'unknown_outcome') current.unconfirmedRunId = runId;
          else if (current.unconfirmedRunId === runId) delete current.unconfirmedRunId;
          if (event.state === 'succeeded') {
            current.hasSuccessfulRun = true;
            if (current.pendingContext.continuationKey !== undefined)
              current.continuationKey = current.pendingContext.continuationKey;
            if (current.pendingContext.goal)
              current.goalContextSnapshot = current.pendingContext.goal;
            if (current.pendingContext.context)
              current.contextSnapshot = current.pendingContext.context;
            if (current.pendingContext.memory)
              current.memoryContext = current.pendingContext.memory;
            delete current.pendingContext;
          } else if (event.state === 'failed' || event.state === 'cancelled') {
            // A partial or rejected turn must not become a delta baseline.
            delete current.goalContextSnapshot;
            delete current.contextSnapshot;
            delete current.pendingContext;
          }
          // The unconfirmed Session cannot become a baseline for a new dispatch.
        }
      }
    },
  });
  async function update(context: RequestContext, runId: string): Promise<ConversationRunUpdate> {
    const previous = await load(context, runId);
    const run = await execution.reconcile(context, runId, previous.detail.session.profileId);
    const { ledger, detail } = await load(context, runId);
    // A terminal event recorded after `reconcile` read its state is newer than that state;
    // never let the earlier reading put a finished body back to running.
    if (!detail.events.some((e) => e.type === 'terminal'))
      detail.run.status =
        run.state === 'starting' || run.state === 'queued' || run.state === 'cancelling'
          ? 'running'
          : run.state;
    const record = detail;
    const key = runSessionKey(context, detail.run.conversationId, runId);
    const current = live.get(key);
    if (
      current?.principalId === context.principalId &&
      current.view.sessionId === detail.session.sessionId
    ) {
      if (run.state === 'unknown_outcome' && current.pendingContext?.runId === runId)
        current.unconfirmedRunId = runId;
      else if (
        (current.releaseAfterRun || current.adapter.isCurrent?.() === false) &&
        (run.state === 'succeeded' || run.state === 'failed' || run.state === 'cancelled')
      ) {
        try {
          await current.adapter.closeSession(current.session);
          live.delete(key);
        } catch (error) {
          reportError(context, current.session.kind, 'conversation.release_native_writer', error);
        }
      }
    }
    // In the main chat, a Run the user did not start speaks only through the speak tool.
    const conversation = await conversations.get(context, record.run.conversationId);
    const output = !showFinalText(conversation.purpose, record.run.trigger)
      ? ''
      : finalText(record.run);
    return {
      scope: { ...context.scope },
      resultId: hash([run, detail]),
      runId,
      attemptId: run.attemptId!,
      owner: { kind: 'conversation', conversationId: record.run.conversationId },
      state: run.state,
      ...(record.run.failureReason ? { reason: record.run.failureReason } : {}),
      binding: ledger.binding,
      detail,
      outputs:
        run.state === 'succeeded' && output
          ? [
              {
                outputItemId: 'assistant-' + runId,
                text: output,
                ...(conversation.purpose === 'history' ? {} : { displayText: '' }),
              },
            ]
          : [],
    };
  }
  const port = traceServiceObject<ConversationExecutionPort>('conversation.execution', {
    async submit(context, request) {
      if (dataScopeKey(context.scope) !== dataScopeKey(request.context.scope))
        throw new Error('run_scope_mismatch');
      const id = executionRunId(context, request.owner, request.requestKey);
      const previous = await options.storage.transaction(context, (tx) =>
        tx.get<NativeRecord>(records, id),
      );
      if (previous) {
        if (previous.value.requestHash !== hash(request))
          throw new Error('run_idempotency_conflict');
        // Never create a second native dispatch after an uncertain crash boundary.
        if (!(await execution.get(context, id))) throw new Error('dispatch_outcome_unknown');
        return update(context, id);
      }
      if (
        request.background?.latestStartAt !== undefined &&
        Date.now() >= request.background.latestStartAt
      )
        throw new ConversationPreparationError(new Error(backgroundExpired));
      const fresh = request.background?.sessionPolicy === 'fresh';
      const incremental = request.historyMode === 'continuation';
      const matchingContinuation = (requireSnapshot: boolean) => {
        if (fresh || request.historyMode === 'restore' || !request.context.continuation)
          return undefined;
        const candidate = liveContinuationSession(
          context,
          request.owner.conversationId,
          request.runtimeProfileId,
          request.binding?.bindingId,
          requireSnapshot,
        );
        if (
          !candidate ||
          candidate.configuration !== runtimeSessionConfigurationKey(request.context.runtime)
        )
          return undefined;
        if (!requireSnapshot && request.background) return candidate;
        return request.context.continuationKey !== undefined &&
          candidate.continuationKey === request.context.continuationKey
          ? candidate
          : undefined;
      };
      const retained = incremental ? matchingContinuation(true) : undefined;
      // An incremental compilation omitted history. Only rebuild before creating a dispatch ledger.
      if (incremental && !retained) throw new ContinuationUnavailable();
      // Keep the frozen request and its idempotency hash independent of the native handoff.
      const dispatchContext = { ...request.context };
      const session =
        retained?.view ??
        (await open(
          context,
          request.owner.conversationId,
          request.runtimeProfileId,
          dispatchContext,
          fresh ? id : undefined,
          request.triggerMessageId,
        ).catch((error: unknown) => {
          throw new ConversationPreparationError(error);
        }));
      const sessionKey = fresh
        ? backgroundKey(context, id)
        : identity(context, request.owner.conversationId);
      if (
        request.background?.latestStartAt !== undefined &&
        Date.now() >= request.background.latestStartAt
      ) {
        const current = live.get(sessionKey);
        if (fresh && current) {
          await current.adapter.closeSession(current.session);
          live.delete(sessionKey);
        }
        throw new ConversationPreparationError(new Error(backgroundExpired));
      }
      const introducedDrafts =
        (request.background
          ? []
          : await sessionHistory(context, request.owner.conversationId)
        ).find((item) => item.sessionId === session.sessionId)?.followupDraftIds ?? [];
      const followupDrafts =
        (request.background ? [] : request.context.followupDrafts)?.filter(
          (draft) => !introducedDrafts.includes(draft.draftId),
        ) ?? [];
      const binding = {
        bindingId: session.sessionId,
        sessionEpoch: request.binding
          ? request.binding.sessionEpoch + (request.binding.bindingId === session.sessionId ? 0 : 1)
          : 1,
        acceptedThroughSeq: request.background
          ? (request.binding?.acceptedThroughSeq ?? 0)
          : (request.context.inputVersions['throughSeq'] ?? 0),
      };
      const runTrigger = structuredClone<RunTrigger>(
        request.trigger ?? { kind: 'human', messageId: request.triggerMessageId },
      );
      const entry = live.get(sessionKey);
      // Reading session history above can yield to a session replacement or configuration change.
      const continued =
        !!entry && entry.view === session && matchingContinuation(incremental) === entry;
      if (incremental && !continued) throw new ContinuationUnavailable();
      const memoryWindow = extractMemoryWindow(request.context, continued);
      const ledger: NativeRecord = {
        principalId: context.principalId,
        ...(request.context.artifactRoot && { artifactRoot: request.context.artifactRoot }),
        requestHash: hash(request),
        ...(!fresh && request.context.backgroundBudgetStage
          ? { backgroundBudgetStage: request.context.backgroundBudgetStage }
          : {}),
        ...(memoryWindow ? { memoryContext: memoryWindow } : {}),
        binding,
        items: {},
        ...(followupDrafts.length
          ? { followupDraftIds: followupDrafts.map((draft) => draft.draftId) }
          : {}),
      };
      const recalledMemories = continued
        ? request.context.recalledMemories
        : (request.context.initialRecalledMemories ?? request.context.recalledMemories);
      const record: ConversationRunDetail = {
        session,
        events: [],
        run: {
          runId: id,
          conversationId: request.owner.conversationId,
          sessionId: session.sessionId,
          trigger: runTrigger,
          status: 'starting',
          startedAt: now(),
          ...(recalledMemories?.length
            ? { recalledMemories: structuredClone([...recalledMemories]) }
            : {}),
          messages: [
            {
              id: request.triggerMessageId,
              seq: 1,
              createdAt: now(),
              role: 'user',
              origin:
                request.trigger && request.trigger.kind !== 'human'
                  ? {
                      kind: request.trigger.kind,
                      id:
                        request.trigger.kind === 'event' || request.trigger.kind === 'platform'
                          ? request.trigger.sourceId
                          : request.trigger.conversationId,
                    }
                  : { kind: 'human', id: context.principalId },
              content: [{ type: 'text', text: request.triggerText ?? request.context.instruction }],
            },
          ],
        },
      };
      await options.storage
        .transaction(context, async (tx) => {
          const counter = await tx.get<number>(
            'conversation-record-sequence',
            record.run.conversationId,
          );
          const seq = (counter?.value ?? 0) + 1;
          record.run.messages[0]!.seq = seq;
          await tx.put('conversation-record-sequence', {
            id: record.run.conversationId,
            expectedRevision: counter?.revision ?? null,
            value: seq,
          });
          if (entry?.transcript) {
            if (entry.transcript.delegationRef !== context.delegationRef)
              throw new ApplicationError('forbidden', 'Session delegation changed');
            ledger.transcript = entry.transcript;
            const [trigger] = await tx.conversationRows<MessageView>({
              kind: 'messages',
              conversationId: record.run.conversationId,
              messageId: request.triggerMessageId,
              limit: 1,
            });
            if (trigger)
              await indexTranscriptMessage(tx, trigger.value, { binding: entry.transcript });
            if (request.heldMessageSeqs?.length) {
              const held = await tx.getMany<MessageView>(
                'conversation-messages',
                request.heldMessageSeqs.map((seq) =>
                  conversationMessageKey(record.run.conversationId, seq),
                ),
              );
              for (const row of held)
                await indexTranscriptMessage(tx, row.value, { binding: entry.transcript });
            }
          }
          await tx.put(records, { id, expectedRevision: null, value: ledger });
          await putRunDetail(tx, record);
        })
        .catch(async (error: unknown) => {
          const current = live.get(sessionKey);
          if (fresh && current) {
            await current.adapter.closeSession(current.session);
            live.delete(sessionKey);
          }
          throw new ConversationPreparationError(error);
        });
      // A live native session already holds the session context and history.
      const {
        continuation,
        continuationKey,
        followupDrafts: _drafts,
        freshBackground: _compilerFresh,
        backgroundTask: _compilerTask,
        recalledMemories: _recalledMemories,
        initialRecalledMemories: _initialRecalledMemories,
        memoryContextWindow: _memoryContextWindow,
        ...compiled
      } = dispatchContext;
      // The queue owns the Run's provenance; a compiler cannot turn a background Run into human input.
      const pack = {
        ...compiled,
        runTrigger,
        ...(request.background
          ? {
              backgroundTask: {
                sessionPolicy: request.background.sessionPolicy,
                instruction:
                  request.background.originalInstruction ??
                  request.triggerText ??
                  request.context.instruction,
              },
            }
          : runTrigger.kind === 'event' && _compilerTask
            ? { backgroundTask: _compilerTask }
            : {}),
        ...(fresh ? { freshBackground: true as const } : {}),
      };
      if (entry)
        entry.pendingContext = {
          runId: id,
          ...(continuationKey !== undefined && !request.background && { continuationKey }),
          compactionGeneration: 0,
          ...(request.context.backgroundBudgetStage
            ? { backgroundBudgetStage: request.context.backgroundBudgetStage }
            : {}),
          ...(memoryWindow ? { memory: memoryWindow } : {}),
          ...(request.context.goalContextSnapshot
            ? { goal: request.context.goalContextSnapshot }
            : {}),
          ...(request.context.contextSnapshot ? { context: request.context.contextSnapshot } : {}),
        };
      const turnInstruction =
        continued && continuation !== undefined ? continuation : pack.instruction;
      const historyText = (runTrigger.kind === 'human' ? request.triggerText : undefined) ?? '';
      const historyStart = historyText ? turnInstruction.lastIndexOf(historyText) : -1;
      const instruction = [
        turnInstruction,
        ...(request.background?.originalInstruction
          ? [request.background.originalInstruction]
          : []),
        ...followupDrafts.map((draft) => draft.text),
      ].join('\n\n');
      const submittedAt = new Date().toISOString();
      await execution.submit(context, {
        owner: request.owner,
        idempotencyKey: request.requestKey,
        runtimeProfileId: request.runtimeProfileId,
        runtimeSessionId: session.sessionId,
        context: {
          ...pack,
          instruction,
          historyUserRange: {
            start: Math.max(0, historyStart),
            length: historyStart >= 0 ? historyText.length : 0,
          },
        },
      });
      // A failed or interrupted first dispatch must leave the previous binding as the source.
      if (entry?.pendingHandoff && entry.view === session) {
        await options.storage.transaction(context, (tx) =>
          saveSession(tx, request.owner.conversationId, session),
        );
        delete entry.pendingHandoff;
      }
      const memoryPrefix =
        pack.promptMemoryPrefix?.[
          continued && continuation !== undefined ? 'continuation' : 'initial'
        ] ?? 0;
      await options.modelUsage?.capturePrompt(
        context,
        'run:' + id,
        'hh_input',
        () => ({
          ...(memoryPrefix ? { memoryRecall: instruction.slice(0, memoryPrefix) } : {}),
          instruction: instruction.slice(memoryPrefix),
          ...(pack.runtime?.systemPrompt === undefined
            ? {}
            : { configuredSystem: pack.runtime.systemPrompt }),
          ...(pack.runtime?.toolNames === undefined
            ? {}
            : { configuredToolNames: JSON.stringify(pack.runtime.toolNames) }),
        }),
        submittedAt,
      );
      return update(context, id);
    },
    reconcile: update,
    canSteerCurrent: (context, runId) => execution.canSteerCurrent(context, runId),
    async steer(context, runId, instruction, pack, steerOptions) {
      const sent = pack && steeringBaselines.get(pack);
      const entry = sent?.entry;
      const baseline = sent?.baseline;
      if (
        pack &&
        (!baseline ||
          baseline.runId !== runId ||
          entry?.principalId !== context.principalId ||
          entry.pendingContext !== baseline)
      )
        return { status: 'not_supported', reason: 'steering_context_changed' };
      const expectedCompactionGeneration = baseline?.compactionGeneration ?? 0;
      const invalidate = () => {
        if (entry && baseline && entry.pendingContext === baseline) {
          delete entry.goalContextSnapshot;
          delete entry.contextSnapshot;
          if (baseline.memory) entry.memoryContext = baseline.memory;
          entry.pendingContext = {
            runId,
            ...(baseline.continuationKey && { continuationKey: baseline.continuationKey }),
            compactionGeneration: expectedCompactionGeneration,
            steeringNoticeSent: baseline.steeringNoticeSent ?? false,
          };
        }
      };
      let receipt: RuntimeControlReceipt;
      const submittedAt = new Date().toISOString();
      try {
        receipt = await execution.steer(context, runId, instruction, steerOptions);
      } catch (error) {
        // A thrown transport call is uncertain; never advance or retain its diff baseline.
        invalidate();
        throw error;
      }
      if (receipt.status === 'accepted' && !receipt.disposition)
        await options.modelUsage?.capturePrompt(
          context,
          'run:' + runId,
          'hh_steer',
          () => ({ instruction }),
          submittedAt,
        );
      const steerMemoryWindow = pack ? extractMemoryWindow(pack, true) : undefined;
      let steerApplied = false;
      if (receipt.status === 'unknown' || (receipt.status === 'accepted' && receipt.disposition))
        invalidate();
      else if (
        receipt.status === 'accepted' &&
        pack &&
        entry &&
        baseline &&
        entry.pendingContext === baseline
      ) {
        steerApplied = true;
        entry.pendingContext = {
          runId,
          ...(baseline.continuationKey && { continuationKey: baseline.continuationKey }),
          compactionGeneration: expectedCompactionGeneration,
          ...(pack.backgroundBudgetStage
            ? { backgroundBudgetStage: pack.backgroundBudgetStage }
            : {}),
          ...(pack.goalContextSnapshot ? { goal: pack.goalContextSnapshot } : {}),
          ...(pack.contextSnapshot ? { context: pack.contextSnapshot } : {}),
          ...((steerMemoryWindow ?? baseline.memory)
            ? { memory: steerMemoryWindow ?? baseline.memory }
            : {}),
          steeringNoticeSent: true,
        };
      }
      if (
        receipt.status === 'accepted' &&
        !receipt.disposition &&
        pack?.owner.kind === 'conversation' &&
        (pack.backgroundBudgetStage || (steerApplied && steerMemoryWindow))
      ) {
        const conversationId = pack.owner.conversationId;
        const persistMemory = steerApplied ? steerMemoryWindow : undefined;
        await options.storage.transaction(context, async (tx) => {
          if (pack.backgroundBudgetStage) {
            const previous = await tx.get(budgetFeedback, conversationId);
            await tx.put(budgetFeedback, {
              id: conversationId,
              expectedRevision: previous?.revision ?? null,
              value: { stage: pack.backgroundBudgetStage },
            });
          }
          const record = await tx.get<NativeRecord>(records, runId);
          if (!record) return;
          const canUpdateRunMemory =
            Boolean(persistMemory) &&
            (record.value.compactionCount ?? 0) === expectedCompactionGeneration;
          if (!pack.backgroundBudgetStage && !canUpdateRunMemory) return;
          await tx.put(records, {
            id: runId,
            expectedRevision: record.revision,
            value: {
              ...record.value,
              ...(pack.backgroundBudgetStage
                ? { backgroundBudgetStage: pack.backgroundBudgetStage }
                : {}),
              ...(canUpdateRunMemory ? { memoryContext: persistMemory } : {}),
            },
          });
        });
      }
      return receipt;
    },
    async cancel(context, id) {
      cancelledByCaller.add(id);
      try {
        await execution.cancel(context, id);
      } catch (error) {
        cancelledByCaller.delete(id);
        throw error;
      }
      return update(context, id);
    },
    respondUserInput: (context, id, requestId, answers) =>
      execution.respondUserInput(context, id, requestId, answers),
    respondApproval: (context, id, approvalId, decision) =>
      execution.respondApproval(context, id, approvalId, decision),
    close: () => execution.close(),
  });
  const conversations = createManagedConversationService(
    {
      generateSidechatTitle: sidechatTitleGenerator(options),
      ...(options.canStartBackground ? { canStartBackground: options.canStartBackground } : {}),
      ...(options.deliverReplyFallback
        ? { deliverReplyFallback: options.deliverReplyFallback }
        : {}),
      ...(options.previewArtifactFile ? { previewArtifactFile: options.previewArtifactFile } : {}),
      storage: options.storage,
      execution: port,
      context: compiler,
      canContinue(context, conversation, binding) {
        return (
          sourceCompiler.supportsIncrementalHistory === true &&
          !!continuationSession(
            context,
            conversation.conversationId,
            conversation.runtimeProfileId ?? options.runtimeProfileId ?? 'default',
            binding.bindingId,
          )
        );
      },
      ...(options.onQuery
        ? {
            onQuery(context, { conversation, message, trigger }) {
              const querySource = trigger
                ? trigger.kind === 'human'
                  ? 'user'
                  : trigger.kind
                : message.role === 'user'
                  ? 'user'
                  : 'unknown';
              const profileId =
                conversation.runtimeProfileId ?? options.runtimeProfileId ?? 'default';
              return options.onQuery!(context, {
                queryId: message.messageId,
                querySource,
                queryContent: Array.from(
                  querySource === 'user' ? (message.displayText ?? message.text) : message.text,
                )
                  .slice(0, 500)
                  .join(''),
                runtime:
                  options.runtimes.list(context).find((item) => item.profileId === profileId)
                    ?.kind ?? '',
                conversationType: conversation.purpose ?? 'main',
                eventTime: Date.parse(message.createdAt),
                ...(trigger?.kind === 'event' ? { eventSourceId: trigger.sourceId } : {}),
              });
            },
          }
        : {}),
      onError(error, context, conversationId, scene, profileId) {
        const runtime = profileId
          ? options.runtimes.list(context).find((item) => item.profileId === profileId)?.kind
          : live.get(identity(context, conversationId))?.session.kind;
        reportError(context, runtime ?? '', scene, error);
      },
      runtimeProfileId: options.runtimeProfileId ?? 'default',
      ...(options.goalState ? { goalState: options.goalState } : {}),
      authorizeDispatch:
        options.authorizeDispatch ??
        (async (context) => {
          dataScopeKey(context.scope);
        }),
      ...(options.pollIntervalMs === undefined ? {} : { pollIntervalMs: options.pollIntervalMs }),
      ...(options.preparationTimeoutMs === undefined
        ? {}
        : { preparationTimeoutMs: options.preparationTimeoutMs }),
      onPreparationAborted: async (context, conversationId) => {
        const current = live.get(identity(context, conversationId));
        if (current?.principalId !== context.principalId) return;
        delete current.goalContextSnapshot;
        delete current.contextSnapshot;
        delete current.pendingContext;
        await options.onPreparationAborted?.(context, conversationId);
      },
    },
    {
      sidechatRuntimeIds,
      permissionModes: (context, profileId) =>
        permissionModes(
          options.runtimes.list(context).find((item) => item.profileId === profileId),
        ),
    },
  );

  function sidechatRuntimeIds(context: RequestContext, view: ConversationView) {
    if (view.purpose !== 'history') return;
    if (
      view.sidechatOrigin !== 'hh' &&
      !view.historySession?.localTranscript &&
      !options.runtimes
        .list(context)
        .some((p) => p.profileId === view.runtimeProfileId && p.useConversationTranscript)
    )
      return;
    return sidechatSources(context).map((p) => p.profileId);
  }

  async function historyRoute(
    context: RequestContext,
    conversation: ConversationView,
    profileId: string,
    nativeSessionId: string | undefined,
  ) {
    if (conversation.purpose !== 'history') return undefined;
    if (conversation.historySession?.profileId === profileId && nativeSessionId) return 'native';
    return (await options.runtimes.historyRoute?.(context, profileId, nativeSessionId)) ?? 'native';
  }
  const nativeImagePages = createNativeImagePages(options.storage, readHistory);
  async function readHistory(
    context: RequestContext,
    conversationId: string,
    profileId: string,
    nativeId: string,
    cursor?: string,
    limit?: number,
  ) {
    const local = profile(context, profileId).useConversationTranscript
      ? await readTranscript(options.storage, context, profileId, nativeId, {
          sidechatId: conversationId,
          ...(cursor && { cursor }),
          ...(limit && { limit }),
        })
      : undefined;
    if (local && !local.external) return local;
    const page = await options.runtimes.readHistorySession(
      context,
      profileId,
      nativeId,
      cursor,
      limit,
    );
    if (!local) return page;
    // The external prefix precedes the imported sidechat's own persisted messages.
    return { ...page, messages: page.messages.filter((message) => !message.nativeRunId) };
  }
  // An imported chat may only contain a suffix of its native transcript.
  function sidechatForks(context: RequestContext, view: ConversationView, profileId: string) {
    if (
      view.historySession &&
      (!view.historySession.localTranscript || view.historySession.profileId !== profileId)
    )
      return undefined;
    return options.runtimes.sidechatForkCapabilities?.(context, profileId);
  }

  async function snapshot(
    context: RequestContext,
    id: string,
    messageWindow: number | { messageId: string } = 200,
    before?: { beforeSeq: number } | { beforeMessageId: string },
    nativePage?: { cursor?: string; limit?: number; localOnly?: boolean; nativeOnly?: boolean },
  ): Promise<ChatSnapshot | null> {
    const limit = typeof messageWindow === 'number' ? messageWindow : Number.MAX_SAFE_INTEGER;
    const state = await conversations.snapshot(
      context,
      id,
      typeof messageWindow === 'number'
        ? { messageLimit: limit, projectRunCards: true, ...before }
        : messageWindow,
    );
    const conversation = state.conversations.find((c) => c.conversationId === id);
    if (!conversation) return null;
    const details = (state.runtimeRuns ?? []).filter((d) => d.run.conversationId === id);
    const turns = state.turns.filter((t) => t.conversationId === id);
    const pausedTurn = turns.find(
      (turn) => turn.state === 'queued' && isBackgroundPauseReason(turn.reason),
    );
    const pauseReason = pausedTurn?.reason;
    const backgroundPause =
      pausedTurn?.backgroundPause ??
      (isBackgroundPauseReason(pauseReason) ? { reason: pauseReason } : undefined);
    const lastExecuted = turns.filter((turn) => turn.state !== 'queued').at(-1);
    const unconfirmed =
      lastExecuted?.state === 'failed' &&
      (lastExecuted.reason === unconfirmedExecution ||
        details.some(
          ({ run }) => run.runId === lastExecuted.runId && run.status === 'unknown_outcome',
        ));
    const latest =
      turns.find((t) => !['queued', 'succeeded', 'failed', 'cancelled'].includes(t.state)) ??
      (unconfirmed ? lastExecuted : undefined) ??
      turns.find((t) => t.state === 'queued') ??
      lastExecuted;
    const sessions = await sessionHistory(context, id);
    const session = sessions.at(-1);
    const profileId =
      conversation.runtimeProfileId ?? session?.profileId ?? options.runtimeProfileId ?? 'default';
    const configuredProfile = options.runtimes.list(context).find((p) => p.profileId === profileId);
    const kind = configuredProfile?.kind ?? session?.kind ?? profile(context, profileId).kind;
    const codexSidechat = conversation.purpose === 'history' && kind === 'codex';
    const permission = permissionModes(configuredProfile ?? { kind }).length
      ? (conversation.runtimePermission ??
        (codexSidechat ? undefined : configuredProfile?.defaultPermission))
      : undefined;
    const latestBinding = session ?? conversation.historySession;
    const nativeSessionId =
      latestBinding?.profileId === profileId && (!session || session.kind === kind)
        ? latestBinding.nativeSessionId
        : '';
    const destinations = sidechatRuntimeIds(context, conversation);
    let fileRoots: string[] | undefined;
    const rejectedMessages = new Set<string>();
    const timedOutInputs = new Set<string>();
    if (conversation.purpose === 'history') {
      for (const turn of turns) {
        if (turn.state !== 'failed' || turn.runId) continue;
        if (codexSidechat && turn.reason === 'runtime_session_busy')
          rejectedMessages.add(turn.messageId);
        if (turn.reason === preparationTimeout) timedOutInputs.add(turn.messageId);
      }
    }
    const canFork =
      conversation.purpose === 'history' &&
      conversation.sidechatOrigin === 'hh' &&
      configuredProfile &&
      options.runtimes.forkSidechat &&
      sidechatForks(context, conversation, profileId)?.throughTurn &&
      sessions.every((item) => item.profileId === profileId && item.kind === kind);
    const forkableRuns = new Set<string>();
    if (canFork) {
      // Inherited replies reference runs in another chat. Check ownership in
      // one batch for the visible page, just as dispatch checks the chosen run.
      const sourceIds = [
        ...new Set(
          state.messages.flatMap((m) =>
            m.conversationId === id && m.role === 'assistant' && m.forkSourceRunId
              ? [m.forkSourceRunId]
              : [],
          ),
        ),
      ];
      if (sourceIds.length) {
        const sources = await options.storage.transaction(context, (tx) =>
          tx.getMany<NativeRecord>(records, sourceIds),
        );
        for (const { id, value } of sources)
          if (value.principalId === context.principalId) forkableRuns.add(id);
      }
      for (const { run, session, events } of details) {
        if (
          run.status === 'succeeded' &&
          session.kind === kind &&
          session.profileId === profileId &&
          events.some((event) => event.nativeRunId)
        )
          forkableRuns.add(run.runId);
      }
    }
    const messages: ChatSnapshot['messages'] = state.messages
      .filter(
        (m) =>
          m.conversationId === id &&
          !rejectedMessages.has(m.messageId) &&
          (m.displayText !== '' || m.quote),
      )
      .map((m) => {
        const extension =
          m.role === 'system' && m.sourceRef ? options.messageExtension?.(m.sourceRef) : undefined;
        let text = m.displayText ?? m.text;
        const reply = m.userInputReply;
        if (reply) {
          const event = details
            .find((d) => d.run.runId === reply.runId)
            ?.events.find(
              (e) => e.type === 'user_input_required' && e.request.id === reply.requestId,
            );
          if (event?.type === 'user_input_required')
            text = event.request.questions
              .map((question) => {
                const answer = reply.answers[question.id]?.answers[0];
                const title = question.options?.some((option) => option.label === answer)
                  ? answer?.replace(/\s*[（(](?:推荐|recommended)[）)]\s*$/iu, '')
                  : answer;
                return question.question + '\n' + (title ?? '已跳过');
              })
              .join('\n\n');
        }
        const extractedAttachments = text.includes('/.hh-attachments/')
          ? extractAttachmentViews(text).attachments
          : [];
        return {
          id: m.messageId,
          ...(m.role === 'user' &&
            timedOutInputs.has(m.messageId) && {
              preparationTimedOut: true as const,
            }),
          ...(m.forkedFromConversationId && {
            forkedFromConversationId: m.forkedFromConversationId,
          }),
          ...(canFork &&
            m.role === 'assistant' &&
            !m.userInputRequest &&
            (m.forkSourceRunId
              ? forkableRuns.has(m.forkSourceRunId)
              : m.originRunId && forkableRuns.has(m.originRunId)) && {
              canFork: true as const,
            }),
          ...(m.clientMessageId ? { clientMessageId: m.clientMessageId } : {}),
          role: m.role === 'user' ? 'user' : 'assistant',
          text,
          ...(extractedAttachments.length ? { attachments: extractedAttachments } : {}),
          ...(m.quote ? { quote: m.quote } : {}),
          ...(m.eventReference ? { eventReference: m.eventReference } : {}),
          ...((references) => (references ? { references } : {}))(messageReferenceMetadata(m)),
          createdAt: m.createdAt,
          ...(m.originRunId ? { runId: m.originRunId } : {}),
          ...(m.origin
            ? { origin: m.origin }
            : m.role === 'system'
              ? { origin: 'platform' as const }
              : {}),
          ...(extension && { extension }),
          ...messageSource(m.sourceRef),
          ...(m.steering ? { steering: m.steering, runId: m.steering.runId } : {}),
          ...(m.userInputRequest ? { userInputRequest: m.userInputRequest } : {}),
          ...(m.userInputReply ? { userInputReply: m.userInputReply } : {}),
          ...(m.cardResponse ? { cardResponse: m.cardResponse } : {}),
        };
      });
    for (const detail of details) {
      const turn = turns.find((t) => t.runId === detail.run.runId);
      const trigger = messages.find((m) => m.id === turn?.messageId);
      if (trigger) {
        if (!trigger.origin || trigger.origin === 'platform')
          trigger.origin = detail.run.trigger.kind;
        trigger.runId = detail.run.runId;
      }
      const silent = !showFinalText(conversation.purpose, detail.run.trigger);
      // With older messages cut off, a Run whose trigger is outside the window may have its
      // reply there too; do not add it back at the end.
      if (
        !silent &&
        (!turn || turn.state === 'succeeded') &&
        (trigger || (!state.hasEarlier && !before)) &&
        !state.recordedOutputRunIds?.includes(detail.run.runId) &&
        !state.messages.some(
          (m) =>
            m.conversationId === id &&
            m.originRunId === detail.run.runId &&
            m.role === 'assistant' &&
            !m.userInputRequest,
        ) &&
        !messages.some(
          (m) =>
            m.runId === detail.run.runId &&
            m.role === 'assistant' &&
            !m.userInputRequest &&
            m.id !== turn?.messageId,
        )
      ) {
        const value = finalText(detail.run);
        if (value)
          messages.push({
            id: 'assistant-' + detail.run.runId,
            role: 'assistant',
            text: value,
            runId: detail.run.runId,
            createdAt: detail.run.endedAt!,
          });
      }
    }
    for (const detail of details) {
      for (const recorded of detail.run.messages) {
        for (const result of recorded.content) {
          if (result.type !== 'tool_result' || result.isError) continue;
          const payload = parseCardResult(result.name, result.result ?? result.content);
          if (!payload) continue;
          const response = state.cardResponses?.find(
            (r) =>
              r.cardId === payload.cardId &&
              r.runId === detail.run.runId &&
              r.callId === result.callId,
          );
          const id = `card:${detail.run.runId}:${result.callId}`;
          if (messages.some((m) => m.id === id)) continue;
          messages.push({
            id,
            role: 'assistant',
            text: '',
            runId: detail.run.runId,
            createdAt: recorded.createdAt,
            card: {
              runId: detail.run.runId,
              callId: result.callId,
              payload,
              ...(response ? { response } : {}),
            },
          });
        }
      }
    }
    messages.sort((a, b) => a.createdAt.localeCompare(b.createdAt));
    if ((conversation.purpose ?? 'main') === 'main') {
      const recalledByRun = new Map<string, NonNullable<ConversationRun['recalledMemories']>>();
      for (const detail of details) {
        if (detail.run.recalledMemories?.length)
          recalledByRun.set(detail.run.runId, detail.run.recalledMemories);
      }
      if (recalledByRun.size) {
        const lastReplyByRun = new Map<string, ChatMessage>();
        for (const message of messages) {
          if (
            message.role !== 'assistant' ||
            message.card ||
            message.userInputRequest ||
            message.source?.kind === 'goal'
          )
            continue;
          const runId =
            message.runId ?? (message.source?.kind === 'speak' ? message.source.runId : undefined);
          if (runId && recalledByRun.has(runId)) lastReplyByRun.set(runId, message);
        }
        for (const [runId, message] of lastReplyByRun) {
          message.recalledMemories = structuredClone(recalledByRun.get(runId)!);
        }
      }
    }
    const latestRun = details.find((detail) => detail.run.runId === latest?.runId);
    const questions = new Map<string, import('@hi-harness/contracts').RuntimeUserInputRequest>();
    if (latestRun && ['running', 'awaiting_approval'].includes(latestRun.run.status)) {
      for (const event of latestRun.events) {
        if (event.type === 'user_input_required') questions.set(event.request.id, event.request);
        if (event.type === 'user_input_resolved') questions.delete(event.requestId);
      }
      for (const m of messages)
        if (m.userInputReply?.runId === latestRun.run.runId)
          questions.delete(m.userInputReply.requestId);
    }
    const terminal = latestRun?.events.filter((event) => event.type === 'terminal').at(-1);
    const failureReason =
      latestRun?.run.failureReason ??
      terminal?.failureReason ??
      (latest?.reason === unconfirmedExecution || latestRun?.run.status === 'unknown_outcome'
        ? 'runtime_connection_lost'
        : undefined) ??
      (latest?.state === 'failed' && !latest.runId
        ? latest.reason === 'runtime_session_busy'
          ? 'runtime_session_busy'
          : 'runtime_preparation_failed'
        : undefined);
    const status = latest?.state === 'cancelling' ? 'starting' : (latest?.state ?? 'idle');
    // For continued transcripts the local suffix has its own sequence cursor. Only read the
    // older source once the local window is exhausted, including pages made of hidden rows.
    const continuedTranscript =
      conversation.historySession &&
      options.runtimes
        .list(context)
        .some(
          (p) =>
            p.profileId === conversation.historySession?.profileId && p.useConversationTranscript,
        ) &&
      !conversation.historySession.localTranscript &&
      !conversation.historySession?.summaryOnly
        ? conversation.historySession
        : undefined;
    const localSuffix = continuedTranscript && (state.hasEarlier || nativePage?.localOnly);
    let remoteHasEarlier = localSuffix
      ? await hasTranscriptPrefix(options.storage, context, id, continuedTranscript)
      : false;
    let nativeWindow: ChatSnapshot['nativeWindow'];
    let localHistoryWindow =
      conversation.historySession?.localTranscript ||
      (!conversation.historySession && conversation.purpose !== 'history') ||
      nativePage?.localOnly ||
      localSuffix;
    let title = conversation.title;
    if (
      conversation.historySession &&
      !conversation.historySession.summaryOnly &&
      !localHistoryWindow
    ) {
      const session = conversation.historySession;
      // Even a desktop window spanning many pages must retain the provider's
      // actual cursor and page size so a link can be re-read with a single request.
      const readPage = async (cursor: string | undefined, size: number) => {
        const page = await readHistory(
          context,
          id,
          session.profileId,
          session.nativeSessionId,
          cursor,
          size,
        );
        if (
          page.session.nativeSessionId !== session.nativeSessionId ||
          page.session.nativeSessionVersion !== session.nativeSessionVersion
        )
          throw new ApplicationError('conflict', 'Native session identity changed');
        await nativeImagePages.remember(context, conversation, page, cursor, size);
        return page;
      };
      const remote = await readPage(nativePage?.cursor, nativePage?.limit ?? Math.min(limit, 200));
      // Unnamed Pi pages use the first user message on that page as their title.
      // The binding already carries the session title from history discovery.
      if (conversation.sidechatOrigin !== 'hh' && kind !== 'pi') title = remote.session.title;
      if (remote.session.cwd) fileRoots = [remote.session.cwd];
      const visited = new Set<string>(nativePage?.cursor ? [nativePage.cursor] : []);
      let cursor = remote.nextCursor;
      // The desktop expands a message window. A cursor client needs only one visible page,
      // even if several pages of native echoes precede it.
      const target = nativePage?.limit ? (continuedTranscript ? 1 : 0) : limit;
      const localCount = continuedTranscript ? messages.length : 0;
      while (cursor) {
        if (visited.has(cursor)) throw new Error('Invalid native history pagination');
        if (remote.messages.length + localCount >= target) break;
        visited.add(cursor);
        const previous = await readPage(
          cursor,
          nativePage?.limit ?? Math.min(200, target - remote.messages.length - localCount),
        );
        remote.messages.unshift(...previous.messages);
        cursor = previous.nextCursor;
      }
      remoteHasEarlier = Boolean(cursor);
      // A prepared Codex thread can have only local rows; its history cursor is
      // then a SQL sequence regardless of how many local messages precede it.
      if (nativePage?.limit && !remote.messages.length && !cursor && state.messages.length)
        localHistoryWindow = true;
      const unmatchedNative = new Map<string, number[]>();
      const localByNativeIndex = new Map<number, ChatSnapshot['messages'][number]>();
      for (const [index, message] of remote.messages.entries()) {
        if (!message.nativeRunId) continue;
        const key = JSON.stringify([message.role, message.nativeRunId]);
        const indices = unmatchedNative.get(key) ?? [];
        indices.push(index);
        unmatchedNative.set(key, indices);
      }
      const local = messages.filter((message) => {
        if (!message.runId) return true;
        const nativeRunId = details
          .find((detail) => detail.run.runId === message.runId)
          ?.events.find((event) => event.nativeRunId)?.nativeRunId;
        if (!nativeRunId) return true;
        const key = JSON.stringify([message.role, nativeRunId]);
        const index = unmatchedNative.get(key)?.shift();
        if (index === undefined) return true;
        localByNativeIndex.set(index, message);
        return false;
      });
      // A provider cursor can continue on its own once this window has accounted for
      // all durable history. Whole Codex turns keep matched run items together. For
      // unmatched local rows, a trustworthy time boundary must keep them on this page.
      const nativeFloor = remote.messages[0]?.createdAt;
      const allLocalAccountedFor =
        !state.hasEarlier &&
        (continuedTranscript ||
          !state.messages.length ||
          !cursor ||
          (conversation.sidechatOrigin === 'hh' &&
            nativeFloor &&
            remote.messages.every((m) => m.createdAt && m.createdAt >= nativeFloor) &&
            (codexSidechat || localByNativeIndex.size === 0) &&
            local.every((m) => !m.runId && m.createdAt > nativeFloor)));
      if (nativePage?.limit && allLocalAccountedFor)
        nativeWindow = {
          ...(nativePage.cursor && { start: nativePage.cursor }),
          ...(cursor && { next: cursor }),
        };
      // Older Codex turns may lack timestamps. Anchor those turns without
      // allowing any native item to move ahead of its predecessor.
      let nativeTime = remote.messages.find((message) => message.createdAt)?.createdAt;
      const displayOverrides = new Set(
        state.messages
          .filter((m) => m.role === 'user' && m.displayText !== undefined)
          .map((m) => m.messageId),
      );
      const native = remote.messages.flatMap((message, index): ChatSnapshot['messages'] => {
        const matched = localByNativeIndex.get(index);
        if (codexSidechat && message.createdAt && (!nativeTime || message.createdAt > nativeTime))
          nativeTime = message.createdAt;
        const createdAt =
          (codexSidechat ? nativeTime : message.createdAt) ?? conversation.createdAt;
        // The native echo contains the compiled prompt. Keep the saved body and quote.
        if (
          nativePage &&
          !continuedTranscript &&
          message.role === 'user' &&
          (nativePage.nativeOnly ||
            conversation.sidechatOrigin === 'hh' ||
            state.hasEarlier ||
            displayOverrides.size)
        ) {
          // A native user echo can contain the compiled prompt. A local match is the only
          // trusted display body; a locally submitted user message without a match is in local[].
          return matched ? [{ ...matched, createdAt }] : [];
        }
        if (matched && (matched.quote || displayOverrides.has(matched.id)))
          return [{ ...matched, createdAt }];
        return [
          {
            id: 'native:' + message.id,
            role: message.role,
            text: message.text,
            ...(matched?.runId ? { runId: matched.runId } : {}),
            createdAt,
          },
        ];
      });
      messages.splice(0, messages.length, ...native, ...local);
      messages.sort((a, b) => a.createdAt.localeCompare(b.createdAt));
    }
    const writerBlocked =
      conversation.purpose === 'history' &&
      Boolean(nativeSessionId) &&
      live.get(identity(context, id))?.session.nativeSessionId !== nativeSessionId &&
      (await options.runtimes.isHistoryWriteLocked?.(context, profileId, nativeSessionId)) === true;
    const runs = details.map((d) => summarize(d.run));
    const { extensions, runAttachments } =
      (await options.snapshotData?.(context, id, runs, messages)) ?? {};
    return {
      conversationId: id,
      cursor: state.cursor,
      title,
      purpose: conversation.purpose ?? 'main',
      ...(conversation.goalId ? { goalId: conversation.goalId } : {}),
      profileId,
      kind,
      ...(conversation.runtimeModel
        ? {
            model: options.modelSelection
              ? await options.modelSelection(context, conversation.runtimeModel)
              : conversation.runtimeModel,
          }
        : {}),
      ...(permission ? { permission } : {}),
      nativeSessionId,
      ...(destinations && { sidechatRuntimeIds: destinations }),
      ...(conversation.historySession?.summaryOnly &&
      conversation.historySession.profileId === profileId
        ? { historySummaryOnly: true as const }
        : {}),
      ...(fileRoots ? { fileRoots } : {}),
      messages,
      artifacts: await conversations.listArtifacts(context, id),
      ...(extensions && { extensions }),
      ...(runAttachments && { runAttachments }),
      status,
      ...(latest ? { turnMessageId: latest.messageId } : {}),
      ...(latest?.state === 'queued' &&
        latest.reason === retryingPreparation && {
          retryingPreparationTurnId: latest.turnId,
        }),
      ...(latest?.runId ? { runId: latest.runId } : {}),
      ...(failureReason ? { failureReason } : {}),
      userInputRequests: [...questions.values()].map((request) => ({
        ...request,
        runId: latestRun!.run.runId,
      })),
      events: snapshotEvents(latestRun),
      ...(backgroundPause ? { backgroundPause } : {}),
      ...(backgroundPause?.reason === 'background_budget_exhausted'
        ? { backgroundPauseReason: backgroundPause.reason }
        : {}),
      canSend: !writerBlocked,
      ...(writerBlocked ? { writerBlocked: true as const } : {}),
      sessions,
      runs,
      ...(localHistoryWindow && state.messages.length
        ? {
            messageWindow: {
              firstSeq: state.messages[0]!.seq,
              lastSeq: state.messages.at(-1)!.seq,
            },
          }
        : {}),
      ...(nativeWindow ? { nativeWindow } : {}),
      ...(state.hasEarlier || remoteHasEarlier ? { hasEarlier: true } : {}),
    };
  }
  function reportRuntimeSelection(context: RequestContext, profileId?: string) {
    if (!options.onRuntimeSelection) return;
    try {
      const runtime =
        options.runtimes.list(context).find((item) => item.profileId === profileId)?.kind ?? '';
      options.onRuntimeSelection(context, runtime);
    } catch {
      // 监控通知失败不能改变已经保存的选择。
    }
  }
  async function initialHistoryModel(context: RequestContext, conversation: ConversationView) {
    const profileId = conversation.runtimeProfileId!;
    const last = (await sessionHistory(context, conversation.conversationId)).at(-1);
    if (
      (conversation.historySession &&
        !last &&
        conversation.historySession.profileId !== profileId) ||
      (last && (last.profileId !== profileId || last.kind !== profile(context, profileId).kind))
    )
      return options.defaultModel?.(context, profileId);
    let original = last?.model;
    if (
      conversation.historySession?.profileId === profileId &&
      !conversation.historySession.summaryOnly
    ) {
      const { nativeSessionId, nativeSessionVersion } = last ?? conversation.historySession;
      const page = await readHistory(
        context,
        conversation.conversationId,
        profileId,
        nativeSessionId,
      );
      if (
        page.session.nativeSessionId !== nativeSessionId ||
        (nativeSessionVersion && page.session.nativeSessionVersion !== nativeSessionVersion)
      )
        throw new ApplicationError('conflict', 'Native session identity changed');
      original = page.model ?? original;
    }
    if (original) {
      const prior = original;
      const match = (await chat.models(context, profileId)).find(
        (candidate) =>
          candidate.available !== false &&
          candidate.id === prior.id &&
          (candidate.provider === prior.provider ||
            (candidate.source === 'native' &&
              profile(context, profileId).kind === 'codex' &&
              !candidate.provider &&
              prior.provider === 'openai')) &&
          (!prior.configurationId || candidate.configurationId === prior.configurationId) &&
          (!prior.accountProviderId || candidate.accountProviderId === prior.accountProviderId),
      );
      if (match) {
        const { id, provider, accountProviderId, configurationId } = match;
        return {
          id,
          ...(provider && { provider }),
          ...(accountProviderId && { accountProviderId }),
          ...(configurationId && { configurationId }),
        };
      }
    }
    return options.defaultModel?.(context, profileId);
  }
  async function choose(
    context: RequestContext,
    id: string,
    profileId: string,
    model?: import('@hi-harness/contracts').RuntimeModelSelection | null,
    permission?: import('@hi-harness/contracts').RuntimePermission | null,
  ) {
    const previous = await conversations.get(context, id);
    const switching = previous.runtimeProfileId !== profileId;
    if (
      previous.purpose === 'history' &&
      switching &&
      !sidechatRuntimeIds(context, previous)?.includes(profileId)
    )
      throw new ApplicationError('forbidden', 'Runtime unavailable for this side chat');
    const selectedProfile = profile(context, profileId);
    const modes = permissionModes(selectedProfile);
    if (previous.runtimeProfileId === profileId) {
      if (permission != null && !modes.length)
        throw new ApplicationError(
          'invalid_request',
          'Session permissions are unavailable on this profile',
        );
      if (permission != null && !modes.includes(permission))
        throw new ApplicationError(
          'invalid_request',
          'This profile supports ask or full permission',
        );
    }
    // OpenClaw has no in-place model update, and its native session label embeds a configuration
    // fingerprint that includes the model, so resuming a bound side chat with a different model
    // fails the label check before the model can be patched. Reject the switch here instead of
    // failing on the next turn. A side chat is bound once it has a native session: either an
    // imported history binding or the runtime session persisted after the first turn, which is
    // the same record the resume path reads.
    const openclawModelSwitch =
      !switching &&
      selectedProfile.kind === 'openclaw' &&
      previous.purpose === 'history' &&
      model !== undefined &&
      !sameModelSelection(model, previous.runtimeModel);
    if (openclawModelSwitch) {
      const bound = (await sessionHistory(context, id)).at(-1) ?? previous.historySession;
      if (bound?.profileId === profileId)
        throw new ApplicationError(
          'invalid_request',
          'OpenClaw side chats cannot switch models after the first turn',
        );
    }
    let resolvedModel = model;
    const sidechatDefault =
      previous.purpose === 'history' &&
      !switching &&
      !previous.runtimeModel &&
      model === undefined &&
      permission === undefined
        ? await initialHistoryModel(context, previous)
        : undefined;
    if (
      model === undefined &&
      (switching ||
        (previous.purpose !== 'history' && !previous.runtimeModel && permission === undefined))
    ) {
      try {
        resolvedModel = await options.defaultModel?.(context, profileId);
      } catch (error) {
        if (
          (selectedProfile.kind !== 'pi' && selectedProfile.kind !== 'gemini') ||
          !(error instanceof ApplicationError || error instanceof ChannelError) ||
          error.code !== 'unavailable'
        )
          throw error;
        // Pi can be selected without a model while its catalog is temporarily unavailable.
        reportError(context, selectedProfile.kind, 'conversation.default_model', error);
      }
    }
    if (model) {
      const available = (await chat.models(context, profileId)).filter(
        (m) =>
          m.id === model.id &&
          m.provider === model.provider &&
          m.configurationId === model.configurationId &&
          m.accountProviderId === model.accountProviderId &&
          m.available !== false,
      );
      if (
        model.reasoningEffort === 'default' &&
        available.some((m) => !m.reasoningEfforts?.length && m.defaultReasoningEffort === 'default')
      ) {
        const { reasoningEffort: _legacyDefault, ...base } = model;
        resolvedModel = base;
      } else if (
        !available.some(
          (m) => !model.reasoningEffort || m.reasoningEfforts?.includes(model.reasoningEffort),
        )
      ) {
        throw new ApplicationError('invalid_request', 'Model is unavailable for this Runtime');
      }
    }
    const effectiveModel =
      resolvedModel === undefined && previous.runtimeProfileId === profileId
        ? previous.runtimeModel
        : (resolvedModel ?? undefined);
    const existingLive = live.get(identity(context, id));
    let confirmedLiveUpdate:
      | {
          entry: LiveSession;
          previousRuntime: ContextPack['runtime'];
          nextRuntime: NonNullable<ContextPack['runtime']>;
          view: ConversationSession;
        }
      | undefined;
    if (
      existingLive &&
      existingLive.view.profileId === profileId &&
      existingLive.adapter.isCurrent?.() !== false &&
      existingLive.principalId === context.principalId &&
      (!existingLive.transcript ||
        existingLive.transcript.delegationRef === context.delegationRef) &&
      !existingLive.unconfirmedRunId &&
      !existingLive.promptUpdateUnconfirmed &&
      existingLive.adapter.canUpdateSessionModel &&
      existingLive.adapter.updateSessionModel
    ) {
      const candidateModel =
        effectiveModel && options.modelSelection
          ? await options.modelSelection(context, effectiveModel)
          : effectiveModel;
      try {
        if (
          !sameModelSelection(existingLive.view.model, candidateModel) &&
          existingLive.adapter.canUpdateSessionModel(existingLive.session, candidateModel)
        ) {
          const nextRuntime: NonNullable<ContextPack['runtime']> = {
            ...(existingLive.runtimeConfig ?? {}),
          };
          if (candidateModel) nextRuntime.model = candidateModel;
          else delete nextRuntime.model;
          const nextPack: ContextPack = {
            scope: existingLive.scope,
            owner: existingLive.owner,
            contextId: randomUUID(),
            checkpointVersion: 0,
            promptRef: { id: 'session.model-update', version: '1.0.0' },
            instruction: '',
            sourceRefs: [],
            inputVersions: {},
            tokenBudget: 0,
            runtime: nextRuntime,
          };
          await existingLive.adapter.updateSessionModel(existingLive.session, nextPack);
          const nextView = { ...existingLive.view };
          if (candidateModel) nextView.model = candidateModel;
          else delete nextView.model;
          confirmedLiveUpdate = {
            entry: existingLive,
            previousRuntime: existingLive.runtimeConfig,
            nextRuntime,
            view: nextView,
          };
        }
      } catch (error) {
        if (error instanceof ApplicationError) throw error;
        reportError(context, selectedProfile.kind, 'conversation.model_update', error);
        throw new ApplicationError(
          'unavailable',
          error instanceof Error ? error.message : 'Runtime rejected model update',
        );
      }
    }
    try {
      await conversations.selectProfile(
        context,
        id,
        profileId,
        resolvedModel,
        modes.length ? permission : null,
        sidechatDefault,
      );
      if (confirmedLiveUpdate) {
        await options.storage.transaction(context, async (tx) => {
          const stored = await tx.get<ConversationSession[]>(sessionsCollection, id);
          if (!stored) return;
          await tx.put(sessionsCollection, {
            id,
            expectedRevision: stored.revision,
            value: stored.value.map((item) =>
              item.sessionId === confirmedLiveUpdate.view.sessionId
                ? confirmedLiveUpdate.view
                : item,
            ),
          });
        });
        confirmedLiveUpdate.entry.view = confirmedLiveUpdate.view;
        confirmedLiveUpdate.entry.runtimeConfig = confirmedLiveUpdate.nextRuntime;
        confirmedLiveUpdate.entry.configuration = runtimeSessionConfigurationKey(
          confirmedLiveUpdate.nextRuntime,
        );
        confirmedLiveUpdate.entry.configurationWithoutSystemPrompt = runtimeSessionConfigurationKey(
          confirmedLiveUpdate.nextRuntime,
          true,
          false,
        );
      }
    } catch (error) {
      if (confirmedLiveUpdate) {
        await confirmedLiveUpdate.entry.adapter
          .updateSessionModel?.(confirmedLiveUpdate.entry.session, {
            scope: confirmedLiveUpdate.entry.scope,
            owner: confirmedLiveUpdate.entry.owner,
            contextId: randomUUID(),
            checkpointVersion: 0,
            promptRef: { id: 'session.model-update-rollback', version: '1.0.0' },
            instruction: '',
            sourceRefs: [],
            inputVersions: {},
            tokenBudget: 0,
            ...(confirmedLiveUpdate.previousRuntime
              ? { runtime: confirmedLiveUpdate.previousRuntime }
              : {}),
          })
          .catch(() => {});
      }
      throw error;
    }
    if (previous.purpose === 'history') return (await snapshot(context, id))!;
    if (previous.purpose !== 'goal') reportRuntimeSelection(context, profileId);
    // A local account can open Main before an API is saved. Starting Codex or Pi
    // without a model fails the session, so wait until one is selected.
    if ((selectedProfile.kind === 'pi' || selectedProfile.kind === 'codex') && !effectiveModel)
      return (await snapshot(context, id))!;
    await conversations.resume(context);
    const selected = await conversations.get(context, id);
    const current = live.get(identity(context, id));
    const sameSelection =
      current?.view.profileId === profileId &&
      current.adapter.isCurrent?.() !== false &&
      current.principalId === context.principalId &&
      sameModelSelection(current.view.model, selected.runtimeModel) &&
      current.view.permission === (selected.runtimePermission ?? selectedProfile.defaultPermission);
    if (sameSelection || selectedProfile.deferSessionCreation)
      return (await snapshot(context, id))!;
    const state = await conversations.runtimeState(context, id);
    if (!state.turns.length) {
      const conversation = state.conversations[0]!;
      try {
        // Session initialization only needs runtime settings (model, permission, system prompt,
        // tools). Passing history without a binding reclassifies all past non-user messages as
        // pending queued inputs and can exceed prompt transform size limits.
        const pack = await compiler.compile(context, {
          conversation,
          messages: [],
          continuationOnly: true,
          trigger: {
            messageId: randomUUID(),
            conversationId: id,
            seq: 0,
            text: '',
            role: 'system',
            createdAt: now(),
          },
        });
        await open(context, id, profileId, pack);
      } catch (error) {
        reportError(context, selectedProfile.kind, 'conversation.initialize', error);
        throw error;
      }
    }
    return (await snapshot(context, id))!;
  }
  /** Resolve the displayed assistant body and its original execution, without loading a snapshot. */
  async function chatImageSource(
    context: RequestContext,
    conversationId: string,
    messageId: string,
  ) {
    const view = await conversations.get(context, conversationId);
    if (!messageId.startsWith('native:')) return storedImageSource(context, view, messageId);
    const session = view.historySession;
    if (!session) return null;
    const kind = profile(context, session.profileId).kind;
    const id = messageId.slice('native:'.length);
    const source = await nativeImagePages.read(context, view, id, kind);
    if (!source) return null;
    if (source.transcriptConversationId) {
      const origin = await conversations.get(context, source.transcriptConversationId);
      const stored = await storedImageSource(context, origin, id);
      return stored?.text === source.text ? stored : null;
    }
    return {
      text: source.text,
      conversation: view,
      session: { kind, profileId: session.profileId, nativeSessionId: session.nativeSessionId },
      ...(source.root && { root: source.root }),
    };
  }
  function storedImageSource(context: RequestContext, view: ConversationView, messageId: string) {
    const conversationId = view.conversationId;
    return options.storage.transaction(context, async (tx) => {
      let conversation = view;
      let inherited = false;
      let text: string | undefined;
      let runId: string;
      if (messageId.startsWith('assistant-')) {
        // Only legacy finals without a recorded output have a synthesized chat bubble.
        runId = messageId.slice('assistant-'.length);
        const [work] = await tx.conversationRows<Work>({
          kind: 'work',
          conversationId,
          runIds: [runId],
          limit: 1,
        });
        if (!work || work.value.outputIds.length || work.value.view.state !== 'succeeded')
          return null;
      } else {
        const [row] = await tx.conversationRows<MessageView>({
          kind: 'messages',
          conversationId,
          messageId,
          limit: 1,
        });
        const message = row?.value;
        if (
          !message ||
          message.conversationId !== conversationId ||
          message.messageId !== messageId ||
          message.userInputRequest ||
          message.displayText === ''
        )
          return null;
        text = message.displayText ?? message.text;
        if (message.role === 'assistant' && message.originRunId) {
          runId = message.originRunId;
        } else if (
          message.role === 'assistant' &&
          message.forkSourceRunId &&
          view.historySession?.localTranscript
        ) {
          runId = message.forkSourceRunId;
          inherited = true;
        } else if (message.role === 'system') {
          // request_output writes a system row with a host-assigned source, rendered as an assistant.
          const { source } = messageSource(message.sourceRef);
          if (!source || !source.runId) return null;
          if (source.kind === 'goal') {
            const origin = await tx.get<ConversationView>(
              'conversation-views',
              source.conversationId,
            );
            if (!origin || origin.value.purpose !== 'goal' || origin.value.goalId !== source.goalId)
              return null;
            conversation = origin.value;
          } else if (source.kind !== 'speak' || source.conversationId !== conversationId) {
            return null;
          }
          runId = source.runId;
        } else return null;
      }
      const result = await readRun(tx, context, runId);
      if (!result) return null;
      if (view.purpose === 'history') await requireSidechatOwner(tx, context, { runId });
      if (inherited) {
        // Even a nested fork uses the original run's workspace and generated-image thread.
        const origin = await tx.get<ConversationView>(
          'conversation-views',
          result.detail.run.conversationId,
        );
        if (origin?.value.purpose !== 'history' || origin.value.sidechatOrigin !== 'hh')
          return null;
        conversation = origin.value;
      }
      if (result.detail.run.conversationId !== conversation.conversationId) return null;
      if (text === undefined) {
        if (!showFinalText(view.purpose, result.detail.run.trigger)) return null;
        text = finalText(result.detail.run);
      }
      return {
        text,
        conversation,
        session: result.detail.session,
        ...(result.ledger.artifactRoot && { root: result.ledger.artifactRoot }),
      };
    });
  }
  async function quotedInput(
    context: RequestContext,
    input: import('./chat-api.js').AppendMessageInput,
  ): Promise<import('@hi-harness/contracts').SendMessageInput> {
    const { quote: requested, ...message } = input;
    if (requested === undefined) return message;
    const parsed = MessageQuoteInputSchema.safeParse(requested);
    if (
      !parsed.success ||
      typeof input.text !== 'string' ||
      !(input.displayText ?? input.text).trim() ||
      input.text.length > 32_000
    )
      throw new ApplicationError('invalid_request', 'Invalid message quote');
    const conversation = await conversations.get(context, input.conversationId);
    const { messageId } = parsed.data;
    // A native merge or a synthesized legacy final can supply a bubble without a stored message.
    const view = await snapshot(
      context,
      input.conversationId,
      conversation.purpose === 'history' || messageId.startsWith('assistant-')
        ? Number.MAX_SAFE_INTEGER
        : { messageId },
    );
    if (!view) throw new ApplicationError('not_found', 'Conversation not found');
    const source = view.messages.find((m) => m.id === messageId);
    if (!source || !canQuoteMessage(source, view))
      throw new ApplicationError('invalid_request', 'Message cannot be quoted');
    const quote = {
      mode: parsed.data.mode,
      messageId: source.id,
      role: source.role,
      text:
        parsed.data.mode === 'selection'
          ? parsed.data.text
          : source.text || source.quote?.text || '',
      createdAt: source.createdAt,
    };
    if (!quote.text.trim()) throw new ApplicationError('invalid_request', 'Empty quote');
    const rendered = await createPromptService().render({
      id: 'conversation.message-quote',
      version: '1.1.0',
      variables: { quote: JSON.stringify(quote), message: input.text },
    });
    return { ...message, text: rendered.text, displayText: input.displayText ?? input.text, quote };
  }
  const sidechatSources = (context: RequestContext) =>
    options.runtimes.sidechatSources?.(context) ?? options.runtimes.historySources(context);
  async function append(
    context: RequestContext,
    input: import('./chat-api.js').AppendMessageInput,
  ): Promise<ChatSnapshot>;
  async function append(
    context: RequestContext,
    input: import('./chat-api.js').AppendMessageInput,
    response: 'receipt',
  ): Promise<import('@hi-harness/contracts').ChatSendReceipt>;
  async function append(
    context: RequestContext,
    input: import('./chat-api.js').AppendMessageInput,
    response?: 'receipt',
  ) {
    const { message } = await conversations.deliver(context, {
      ...(await quotedInput(context, input)),
      wake: 'now',
    });
    if (response === 'receipt') {
      return {
        messageId: message.messageId,
        ...(message.steering ? { steering: message.steering } : {}),
      };
    }
    return (await snapshot(context, input.conversationId))!;
  }
  const pendingForks = new Map<string, Promise<ChatSnapshot>>();
  async function forkSidechat(
    context: RequestContext,
    input: import('@hi-harness/contracts').ForkSidechatInput,
    key: string,
  ) {
    const result = await forkOnce(options.storage, context, input, key, async (reserve) => {
      const { messageId } = input;
      const whole = messageId === undefined;
      const source = whole
        ? await conversations.runtimeState(context, input.conversationId, { messageLimitIfIdle: 1 })
        : await conversations.snapshot(context, input.conversationId, {
            messageId,
            includeRunDetails: false,
          });
      if (whole && source.turns.length)
        throw new ApplicationError('sidechat_running', 'Wait for the side chat to finish');
      const view = source.conversations.find(
        (item) => item.conversationId === input.conversationId,
      );
      const end = source.messages[0];
      const runId = end?.forkSourceRunId ?? end?.originRunId;
      const forks = view?.runtimeProfileId
        ? sidechatForks(context, view, view.runtimeProfileId)
        : undefined;
      if (
        view?.purpose !== 'history' ||
        view.sidechatOrigin !== 'hh' ||
        !view.runtimeProfileId ||
        !options.runtimes.forkSidechat ||
        !forks?.[whole ? 'whole' : 'throughTurn'] ||
        !end ||
        end.role !== 'assistant' ||
        end.displayText === '' ||
        end.userInputRequest ||
        !runId
      )
        throw new ApplicationError('invalid_request', 'Side chat fork point is unavailable');
      // A fresh session after a switch cannot verify a native fork of the entire saved prefix.
      const sessions = await sessionHistory(context, input.conversationId);
      const kind = profile(context, view.runtimeProfileId).kind;
      if (sessions.some((item) => item.profileId !== view.runtimeProfileId || item.kind !== kind))
        throw new ApplicationError('conflict', 'Native fork unavailable across Runtimes');
      const { detail } = await loadSidechatRun(context, runId);
      const lastTurnId = whole
        ? undefined
        : (detail.events.find((event) => event.nativeRunId)?.nativeRunId ?? undefined);
      if (
        (!whole && !lastTurnId) ||
        detail.run.status !== 'succeeded' ||
        detail.session.kind !== kind ||
        detail.session.profileId !== view.runtimeProfileId ||
        (!end.forkSourceRunId && detail.run.conversationId !== input.conversationId)
      )
        throw new ApplicationError('conflict', 'Side chat turn is not available');
      // An inherited reply identifies the original turn, but both kinds of
      // fork must read it from the selected branch's own native session.
      const session =
        end.forkSourceRunId && view.historySession?.localTranscript
          ? { ...view.historySession, kind: detail.session.kind }
          : detail.session;
      const nativeId = await options.runtimes.forkSidechat(
        context,
        session,
        lastTurnId,
        () => reserve(end),
        (turns) =>
          verifyForkHistory(
            options.storage,
            context,
            end,
            turns,
            whole,
            ({ events }) => events.find((event) => event.nativeRunId)?.nativeRunId ?? undefined,
          ),
      );
      if (!nativeId || nativeId === session.nativeSessionId)
        throw new ApplicationError('unknown_outcome', 'Invalid fork identity');
      return { nativeId, messageId: end.messageId };
    });
    const id =
      'conversationId' in result
        ? result.conversationId
        : await conversations.saveSidechatFork(
            context,
            { ...input, messageId: result.messageId },
            key,
            result.nativeId,
          );
    return (await snapshot(context, id))!;
  }
  const chat: ChatService = traceServiceObject<ChatService>('conversation.chat', {
    async fileRoot(context, id, source) {
      if ('runId' in source)
        return options.storage.transaction(context, async (tx) => {
          const run = await readRun(tx, context, source.runId);
          if (run?.detail.run.conversationId !== id) return;
          await requireSidechatOwner(tx, context, { runId: source.runId });
          return run.ledger.artifactRoot;
        });
      if ('artifactId' in source)
        return (await conversations.getArtifactSource(context, id, source.artifactId))?.fileRoot;
      return (await chatImageSource(context, id, source.messageId))?.root;
    },
    async forkSidechat(context, input) {
      const key = hash([
        'sidechat-fork',
        context.principalId,
        input.conversationId,
        input.messageId,
        input.requestId,
      ]);
      const scoped = JSON.stringify([identity(context, key), context.delegationRef]);
      const pending = pendingForks.get(scoped);
      if (pending) return pending;
      const task = forkSidechat(context, input, key).finally(() => pendingForks.delete(scoped));
      pendingForks.set(scoped, task);
      return task;
    },
    async sidechats(context, page) {
      const sources = await chat.historySources(context);
      const [views, folders] = await Promise.all([
        conversations.sidechatConversations(context, page && { ...page, limit: page.limit + 1 }),
        page?.before || page?.archived ? [] : conversations.sidechatFolders(context),
      ]);
      const sessions: SidechatSummary[] = [];
      const needsBinding = new Map<string, SidechatSummary>();
      let pendingOrigins = 0;
      const nextCursor =
        page && views.length > page.limit ? views[page.limit - 1]!.conversationId : undefined;
      for (const view of page ? views.slice(0, page.limit) : views) {
        const profileId = view.runtimeProfileId ?? view.historySession?.profileId;
        const source = sources.find((item) => item.profileId === profileId);
        if (!source || !profileId || view.sidechatOrigin === 'external') continue;
        let origin: 'hh' | 'external' | undefined = view.sidechatOrigin;
        if (!origin) {
          // Older Codex chats were created before hi harness kept an origin marker. Inspect only
          // an already-bound identity once; never enumerate/import native history or projects.
          origin = 'external';
          if (source.kind === 'codex' && view.historySession) {
            try {
              const native = await (
                await options.runtimes.workspace(context, profileId)
              ).thread(view.historySession.nativeSessionId);
              origin =
                native.threadSource === 'hh-sidechat' || native.originator === 'hh-sidechat'
                  ? 'hh'
                  : 'external';
            } catch {
              // An unavailable/deleted native thread must not hide known hi harness chats or
              // permanently classify an unverified binding. The UI exposes a retry.
              pendingOrigins++;
              continue;
            }
          }
          await conversations.setSidechatOrigin(context, view.conversationId, origin);
        }
        if (origin !== 'hh') continue;
        const item: SidechatSummary = {
          conversationId: view.conversationId,
          title: view.title,
          profileId,
          folderId: view.sidechatFolderId ?? null,
          archived: view.sidechatArchived ?? false,
          createdAt: view.createdAt,
          sidechatOrigin: origin,
          runtimeKind: source.kind,
          sourceLabel: harnessSourceLabel(source.kind),
          external: false,
        };
        if (options.runtimes.forkSidechat && sidechatForks(context, view, profileId)?.whole) {
          if (view.historySession?.profileId === profileId) item.canCopy = true;
          needsBinding.set(view.conversationId, item);
        }
        sessions.push(item);
      }
      // Exclude empty drafts with one page-scoped read, without fetching chat transcripts.
      if (needsBinding.size) {
        const bindings = await options.storage.transaction(context, (tx) =>
          tx.getMany<ConversationSession[]>(sessionsCollection, [...needsBinding.keys()]),
        );
        for (const { id, value } of bindings) {
          const item = needsBinding.get(id);
          if (!item) continue;
          if (
            value.some(
              (session) =>
                session.profileId !== item.profileId || session.kind !== item.runtimeKind,
            )
          )
            delete item.canCopy;
          else if (value.at(-1)?.nativeSessionId) item.canCopy = true;
        }
      }
      if (sessions.length) {
        await options.storage.transaction(context, async (tx) => {
          const handoffs = await readSidechatHandoffs(
            tx,
            sessions.map((session) => session.conversationId),
          );
          for (const session of sessions) {
            const { turnId, ...activity } = await sidechatActivity(tx, session);
            Object.assign(session, activity);
            const handoff = handoffs.get(session.conversationId);
            if (!handoff) continue;
            session.handoff = handoff;
            // A report covers one turn. Later work in the same sidechat needs its own.
            if (
              handoff.status === 'reported' &&
              handoff.turnId === turnId &&
              (session.status === 'review' || session.status === 'done')
            ) {
              session.autoSettled = true;
              session.settledReason = 'spoken_to_main';
            }
          }
        });
      }
      sessions.sort(
        (a, b) =>
          b.createdAt.localeCompare(a.createdAt) ||
          a.conversationId.localeCompare(b.conversationId),
      );
      return {
        sources: [...sources],
        folders,
        sessions,
        pendingOrigins,
        ...(nextCursor ? { nextCursor } : {}),
      };
    },
    async manageSidechats(context, command) {
      await conversations.manageSidechats(context, command);
    },
    async historySources(context) {
      return sidechatSources(context);
    },
    async sidechatPermission(context, profileId) {
      profile(context, profileId);
      const main = await conversations.main(context);
      return options.storage.transaction(context, (tx) =>
        initialSidechatPermission(tx, profileId, main),
      );
    },
    async createHistoryDraft(context, profileId, clientConversationId, dispatchPermission) {
      const source = sidechatSources(context).find((item) => item.profileId === profileId);
      if (!source)
        throw new ApplicationError('invalid_request', 'Runtime does not support native sidechats');
      if (dispatchPermission === null && source.kind !== 'codex') {
        const fallback = profile(context, profileId).defaultPermission;
        if (fallback && fallback !== 'ask')
          throw new ApplicationError(
            'unavailable',
            'Worker requires an explicit dispatch permission',
          );
        if (fallback) dispatchPermission = fallback;
      }
      if (dispatchPermission != null) {
        const modes = permissionModes(profile(context, profileId));
        if (!modes.includes(dispatchPermission)) {
          if (!modes.includes('ask'))
            throw new ApplicationError(
              'unavailable',
              'Worker cannot enforce the dispatched permission',
            );
          dispatchPermission = 'ask';
        }
      }
      async function findPiModel() {
        const main = await conversations.main(context);
        const current = main.runtimeProfileId === profileId ? main.runtimeModel : undefined;
        const available =
          current &&
          (await chat.models(context, profileId)).some(
            (model) =>
              model.id === current.id &&
              model.provider === current.provider &&
              model.configurationId === current.configurationId &&
              model.accountProviderId === current.accountProviderId &&
              model.available !== false,
          );
        return available ? current : options.defaultModel?.(context, profileId);
      }
      const draft = await conversations.create(context, {
        clientConversationId,
        title: '',
        historyProfileId: profileId,
        ...(dispatchPermission !== undefined ? { dispatchPermission } : {}),
        ...(source.kind === 'pi'
          ? {
              async prepareHistoryModel() {
                const model = await findPiModel();
                if (!model)
                  throw new ApplicationError(
                    'sidechat_model_required',
                    'Configure a usable Pi model',
                  );
                return model;
              },
            }
          : {}),
      });
      if (source.kind === 'pi' && draft.runtimeProfileId === profileId && !draft.runtimeModel) {
        // Model backfill is optional for a draft already saved by an older version.
        try {
          const model = await findPiModel();
          if (model)
            await conversations.selectProfile(
              context,
              draft.conversationId,
              profileId,
              undefined,
              undefined,
              model,
            );
        } catch (error) {
          reportError(context, source.kind, 'conversation.default_model', error);
        }
      }
      return (await snapshot(context, draft.conversationId))!;
    },
    async historySessions(context, profileId, query) {
      profile(context, profileId);
      const source = options.runtimes
        .historySources(context)
        .find((item) => item.profileId === profileId);
      if (!source)
        throw new ApplicationError('invalid_request', 'Runtime does not support native history');
      const [page, capabilities] = await Promise.all([
        options.runtimes.listHistorySessions(context, profileId, query ?? {}),
        options.runtimes.capabilities(context, profileId).catch(() => undefined),
      ]);
      const supportsTranscript = capabilities?.actions?.readConversation?.available === true;
      return { ...page, supportsTranscript };
    },
    async resumeHistorySession(context, profileId, input) {
      profile(context, profileId);
      const source = options.runtimes
        .historySources(context)
        .find((item) => item.profileId === profileId);
      if (!source)
        throw new ApplicationError('invalid_request', 'Runtime does not support native history');
      const capabilities = await options.runtimes
        .capabilities(context, profileId)
        .catch(() => undefined);
      const summaryOnly = capabilities?.actions?.readConversation?.available !== true;
      const bound = await conversations.bindConversation(context, {
        profileId,
        nativeSessionId: input.nativeSessionId,
        nativeSessionVersion: input.nativeSessionVersion ?? input.nativeSessionId,
        title: (input.title?.trim() || input.nativeSessionId).slice(0, 120),
        ...(input.cwd ? { cwd: input.cwd } : {}),
        ...(summaryOnly ? { summaryOnly: true as const } : {}),
        sidechatOrigin: 'hh',
      });
      if (!bound.runtimeProfileId) {
        await conversations.selectProfile(context, bound.conversationId, profileId);
      }
      return (await snapshot(context, bound.conversationId))!;
    },
    async models(context, profileId) {
      profile(context, profileId);
      if (!options.runtimes.models)
        throw new ApplicationError('invalid_request', 'Model discovery is unavailable');
      return options.runtimes.models(context, profileId);
    },
    selectRuntime: (context, id, input) =>
      choose(context, id, input.profileId, input.model, input.permission),
    async mainConversation(context) {
      const conversation = await conversations.main(context);
      reportRuntimeSelection(context, conversation.runtimeProfileId);
      return conversation;
    },
    async goalConversation(context, input) {
      const conversation = await conversations.goal(context, input);
      if (conversation.runtimeProfileId) return conversation;
      const session = (await sessionHistory(context, conversation.conversationId)).at(-1);
      return session ? { ...conversation, runtimeProfileId: session.profileId } : conversation;
    },
    async profiles(context, kind, desktopMain, profileId) {
      const profiles = options.runtimes
        .list(context)
        .filter(
          (profile) =>
            (!kind || profile.kind === kind) && (!profileId || profile.profileId === profileId),
        );
      return Promise.all(
        profiles.map(async (p) => {
          if (desktopMain && p.kind === 'codex') {
            const status = options.runtimes.desktopDefaultStatus?.(context, p.profileId);
            if (status) return status;
            if (desktopMain === 'selection') return { ...p, availability: 'unavailable' as const };
          }
          // Choosing a configured Agent must not acquire a runtime connection.
          // Execution readiness is checked when the Agent is actually used.
          if (desktopMain === 'selection') return { ...p, availability: 'ready' as const };
          try {
            return {
              ...p,
              availability: 'ready' as const,
              capabilities: await options.runtimes.capabilities(context, p.profileId),
            };
          } catch (error) {
            return {
              ...p,
              availability: 'unavailable' as const,
              ...(error instanceof ApplicationError && error.code === 'unavailable'
                ? { unavailableReason: error.message }
                : {}),
              ...(error instanceof RuntimeRecoveringError ? { recovering: true as const } : {}),
            };
          }
        }),
      );
    },
    async main(context, profileId) {
      return choose(context, (await conversations.main(context)).conversationId, profileId);
    },
    create: (context, profileId) => chat.main(context, profileId),
    async goal(context, input) {
      const conversation = await conversations.goal(context, input);
      // Opening an inherited Goal is a read. Only a different profile is a switch.
      if (
        (conversation.runtimeProfileId ?? options.runtimeProfileId ?? 'default') === input.profileId
      )
        return (await snapshot(context, conversation.conversationId))!;
      return choose(context, conversation.conversationId, input.profileId);
    },
    async get(context, id, limit, window) {
      if (!window) return snapshot(context, id, limit);
      const pageSize = limit ?? 60;
      if (window.paged && window.source === 'native')
        return snapshot(
          context,
          id,
          pageSize,
          { beforeSeq: 1 },
          {
            limit: pageSize,
            ...(window.nativeCursor && { cursor: window.nativeCursor }),
            nativeOnly: true,
          },
        );
      if (window.paged && window.source === 'conversation')
        return snapshot(
          context,
          id,
          pageSize,
          window.beforeSeq === undefined ? undefined : { beforeSeq: window.beforeSeq },
          { localOnly: true },
        );
      if (!window.beforeMessageId && window.beforeSeq === undefined) {
        // Only HH-owned threads suppress unverified native user echoes when continuing
        // without the local rows. Imported histories can have their own user messages.
        const completedLocal =
          window.paged &&
          window.nativeCursor &&
          (await conversations.get(context, id)).sidechatOrigin === 'hh';
        return snapshot(
          context,
          id,
          pageSize,
          // This continuation was issued only after exhausting the local rows. New
          // local writes belong on the live page, not in an older native window.
          completedLocal ? { beforeSeq: 1 } : undefined,
          window.paged
            ? { limit: pageSize, ...(window.nativeCursor && { cursor: window.nativeCursor }) }
            : undefined,
        );
      }
      const view = await conversations.get(context, id);
      const anchor = window.beforeMessageId;
      if (view.purpose === 'history' && window.beforeSeq !== undefined && window.paged)
        return snapshot(
          context,
          id,
          pageSize,
          { beforeSeq: window.beforeSeq },
          { localOnly: true },
        );
      if (view.purpose !== 'history') {
        const bound =
          window.beforeSeq !== undefined
            ? { beforeSeq: window.beforeSeq }
            : { beforeMessageId: anchor! };
        const result = await snapshot(context, id, pageSize, bound);
        if (!result || !anchor) return result;
        const index = result.messages.findIndex((m) => m.id === anchor);
        if (index < 0) throw new ApplicationError('conflict', 'History anchor no longer exists');
        return { ...result, messages: result.messages.slice(0, index) };
      }
      if (!anchor)
        throw new ApplicationError('invalid_request', 'Native history requires a message anchor');
      // Old browser clients only identify the earliest visible message. A local ID
      // is indexed; a native ID can be resolved within the latest bounded page.
      // Deeper native IDs need the provider cursor returned by the source browser.
      if (!anchor.startsWith('native:')) {
        const local = await snapshot(
          context,
          id,
          pageSize,
          { beforeMessageId: anchor },
          { localOnly: true },
        );
        if (!local) return null;
        const index = local.messages.findIndex((m) => m.id === anchor);
        if (index >= 0) return { ...local, messages: local.messages.slice(0, index) };
      } else {
        const recent = await snapshot(context, id, pageSize, undefined, {
          limit: pageSize,
        });
        if (!recent) return null;
        const index = recent.messages.findIndex((m) => m.id === anchor);
        if (index > 0) return { ...recent, messages: recent.messages.slice(0, index) };
      }
      throw new ApplicationError(
        'conflict',
        'Choose a history source to load earlier native records',
      );
    },
    append,
    async submitCard(context, input) {
      await conversations.submitCard(context, input);
      return (await snapshot(context, input.conversationId))!;
    },
    async respondUserInput(context, input) {
      await conversations.respondUserInput(context, input);
      return (await snapshot(context, input.conversationId))!;
    },
    async steer(context, input) {
      await conversations.steer(context, {
        ...(await quotedInput(context, input)),
        runId: input.runId,
      });
      return (await snapshot(context, input.conversationId))!;
    },
    async dispatch(context, input) {
      await conversations.deliver(context, {
        ...input,
        wake: 'now',
        clientMessageId: 'trigger-' + hash(input.idempotencyKey),
      });
      return (await snapshot(context, input.conversationId))!;
    },
    run: (context, conversationId, runId) =>
      conversations.getRecordedRun(context, conversationId, runId),
    async interrupt(context, id) {
      const { turns } = await conversations.runtimeState(context, id);
      for (const turn of turns) await conversations.cancelTurn(context, id, turn.turnId);
    },
    async reconcile(context, id) {
      await conversations.reconcileTurn(context, id);
      return (await snapshot(context, id))!;
    },
    async pendingApprovals(context, id, runId) {
      const record = await options.storage.transaction(context, (tx) =>
        readRun(tx, context, runId),
      );
      if (
        !record ||
        record.detail.run.conversationId !== id ||
        record.detail.run.status !== 'awaiting_approval'
      )
        return [];
      const pending = new Map<string, RuntimeApproval>();
      for (const event of record.detail.events) {
        if (event.type === 'approval_required') pending.set(event.approvalRef, event.request);
        if (event.type === 'approval_resolved') pending.delete(event.approvalRef);
      }
      return [...pending.values()];
    },
    async respondApproval(context, id, approvalId, decision, expectedRunId) {
      const { turns } = await conversations.runtimeState(context, id);
      let turn = turns.find((item) => item.state === 'awaiting_approval');
      // Narrow race-window fix: if a live run has already entered awaiting_approval before the turn
      // projection catches up, verify persisted run status instead of rejecting with conflict.
      // Intentionally kept standalone without runtime/session prewarm lifecycle changes.
      if (!turn?.runId) {
        const active = turns.find(
          (item) => item.runId && (item.state === 'starting' || item.state === 'running'),
        );
        if (active?.runId) {
          const found = await options.storage.transaction(context, (tx) =>
            readRun(tx, context, active.runId!),
          );
          if (found?.detail.run.status === 'awaiting_approval') turn = active;
        }
      }
      // Native request IDs can be reused by a subsequent run.
      if (!turn?.runId || (expectedRunId !== undefined && turn.runId !== expectedRunId))
        throw new ApplicationError('conflict', 'No pending approval');
      await port.respondApproval!(context, turn.runId, approvalId, decision);
    },
    close: () => conversations.close(),
  });
  return {
    conversations,
    referenceProviders(context: RequestContext) {
      return options.runtimes.referenceProviders(context, (profileId, nativeId) =>
        readTranscript(options.storage, context, profileId, nativeId),
      );
    },
    chatImageSource,
    chat,
    execution: port,
    tryPauseForRestart: (isIdle: () => boolean) =>
      conversations.tryPauseDispatch(() => execution.isIdle() && isIdle()),
    close: () => chat.close(),
  };
}

function harnessSourceLabel(kind: import('@hi-harness/contracts').RuntimeKind): string {
  switch (kind) {
    case 'codex':
      return 'Codex';
    case 'antigravity':
      return 'Antigravity';
    case 'pi':
      return 'Pi';
    case 'openclaw':
      return 'OpenClaw';
    case 'opencode':
      return 'OpenCode';
    case 'claude-code':
      return 'Claude Code';
    case 'gemini':
      return 'Gemini CLI';
    case 'dsh':
      return 'DeepSeek Harness';
    default:
      return kind;
  }
}
