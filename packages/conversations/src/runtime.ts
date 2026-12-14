import { sidechatTitleGenerator } from './sidechat-title.js';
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
  type ContextPack,
  type RuntimeControlReceipt,
  type RequestContext,
  type RuntimeAdapter,
  type RuntimeSession,
  type RunTrigger,
} from '@hi-harness/contracts';
import type { StorageTransaction } from '@hi-harness/storage';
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
  createConversationService,
  unconfirmedExecution,
  backgroundExpired,
} from './service.js';
import { messageReferenceMetadata } from './message-references.js';
import { applyEvent, summarize } from './record.js';
import { initialSidechatPermission } from './runtime-selection.js';
import { getRunDetail, putRunDetail } from './run-details.js';

/** Native ledger: idempotency and binding. The Run body has one copy in `conversation-run-details`. */
interface NativeRecord {
  principalId: string;
  requestHash: string;
  binding: ConversationRunUpdate['binding'];
  /** Native text item → recorded message id, so replace/append updates one message. */
  items: Record<string, string>;
  followupDraftIds?: readonly string[];
  backgroundBudgetStage?: ContextPack['backgroundBudgetStage'];
}

/** Last known-sent input within an active Run, not proof that its work has completed. */
interface PendingContext {
  runId: string;
  goal?: GoalContextSnapshot;
  context?: ContextPack['contextSnapshot'];
  memory?: readonly string[];
  steeringNoticeSent?: boolean;
  backgroundBudgetStage?: ContextPack['backgroundBudgetStage'];
}
interface LiveSession {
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
  hasSuccessfulRun?: true;
  promptUpdateUnconfirmed?: true;
  unconfirmedRunId?: string;
  /** Session context last sent in full to this native session. */
  continuationKey?: string;
  /** Successful input, scoped to this exact native session; lost sessions start from full state. */
  goalContextSnapshot?: GoalContextSnapshot;
  /** null means the live native session compacted and needs the current hi harness state again. */
  contextSnapshot?: ContextPack['contextSnapshot'] | null;
  memoryContext?: readonly string[];
  pendingContext?: PendingContext;
}
const records = 'conversation-runs';
const budgetFeedback = 'conversation-budget-feedback';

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
  function normalizePermission(
    kind: ChatSnapshot['kind'] | undefined,
    permission: ConversationView['runtimePermission'],
  ) {
    return kind === 'antigravity' && permission === 'auto' ? 'ask' : permission;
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
      const previousMemoryContext =
        current?.principalId === context.principalId &&
        (steering || input.binding?.bindingId === current.view.sessionId)
          ? [
              ...new Set([
                ...(current.memoryContext ?? []),
                ...(steering ? (current.pendingContext?.memory ?? []) : []),
              ]),
            ]
          : undefined;
      const previousBudgetStage =
        input.background?.sessionPolicy === 'fresh'
          ? undefined
          : await options.storage.transaction(
              context,
              async (tx) =>
                (
                  await tx.get<{ stage: NonNullable<ContextPack['backgroundBudgetStage']> }>(
                    budgetFeedback,
                    input.conversation.conversationId,
                  )
                )?.value.stage,
            );
      const pack = await sourceCompiler.compile(context, {
        ...input,
        ...(previousGoalContextSnapshot ? { previousGoalContextSnapshot } : {}),
        ...(previousContextSnapshot ? { previousContextSnapshot } : {}),
        ...(previousMemoryContext ? { previousMemoryContext } : {}),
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
      const profileId =
        input.conversation.runtimeProfileId ?? options.runtimeProfileId ?? 'default';
      const selectedProfile = options.runtimes.list(context).find((p) => p.profileId === profileId);
      const userPermission =
        selectedProfile &&
        ['codex', 'pi', 'claude-code', 'antigravity'].includes(selectedProfile.kind)
          ? input.conversation.runtimePermission
          : undefined;
      if (input.conversation.purpose === 'history') {
        const runtimePermission = normalizePermission(
          selectedProfile?.kind,
          userPermission ??
            (selectedProfile?.kind === 'codex' ? undefined : selectedProfile?.defaultPermission),
        );
        pack.instruction = pack.nativeInstruction ?? input.trigger.text;
        pack.continuation = pack.instruction;
        pack.runtime = {
          ...(pack.systemContext ? { systemPrompt: pack.systemContext } : {}),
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
      const availableTools =
        typeof options.runtimes.definition === 'function'
          ? (
              await options.runtimes.definition(
                context,
                input.conversation.runtimeProfileId ?? options.runtimeProfileId ?? 'default',
              )
            ).tools
          : undefined;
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
      const requestedPermission =
        pack.runtime?.permission === 'ask'
          ? 'ask'
          : (userPermission ?? pack.runtime?.permission ?? selectedProfile?.defaultPermission);
      const runtimePermission = normalizePermission(selectedProfile?.kind, requestedPermission);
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
  async function sessionHistory(
    context: RequestContext,
    id: string,
  ): Promise<ConversationSession[]> {
    return options.storage.transaction(
      context,
      async (tx) => (await tx.get<ConversationSession[]>(sessionsCollection, id))?.value ?? [],
    );
  }
  function continuationSession(
    context: RequestContext,
    id: string,
    profileId: string,
    bindingId?: string,
  ) {
    const key = identity(context, id);
    const entry = live.get(key);
    if (
      entry &&
      entry.adapter.isCurrent?.() !== false &&
      entry.contextSnapshot !== undefined &&
      entry.continuationKey &&
      !openings.has(key) &&
      entry.view.sessionId === bindingId &&
      entry.view.profileId === profileId &&
      entry.principalId === context.principalId &&
      !entry.unconfirmedRunId &&
      !entry.promptUpdateUnconfirmed
    )
      return entry;
    return undefined;
  }
  async function open(
    context: RequestContext,
    id: string,
    profileId: string,
    pack: ConversationRunRequest['context'],
    freshRunId?: string,
  ): Promise<ConversationSession> {
    const key = freshRunId ? backgroundKey(context, freshRunId) : identity(context, id);
    const opening = openings.get(key);
    if (opening) {
      await opening;
      return open(context, id, profileId, pack, freshRunId);
    }
    const current = live.get(key);
    const configuration = runtimeSessionConfigurationKey(pack.runtime);
    if (
      current?.view.profileId === profileId &&
      current.adapter.isCurrent?.() !== false &&
      !current.unconfirmedRunId &&
      !current.promptUpdateUnconfirmed &&
      current.principalId === context.principalId &&
      current.configuration === configuration
    )
      return current.view;
    const pending = (async () => {
      const conversation = await conversations.get(context, id);
      if (
        conversation.purpose === 'history' &&
        current?.unconfirmedRunId &&
        current.principalId === context.principalId
      ) {
        const result = await execution.reconcile(
          context,
          current.unconfirmedRunId,
          current.view.profileId,
        );
        if (result.state === 'unknown_outcome') throw new Error(unconfirmedExecution);
        delete current.unconfirmedRunId;
        if (
          current.view.profileId === profileId &&
          current.adapter.isCurrent?.() !== false &&
          current.principalId === context.principalId &&
          current.configuration === configuration
        )
          return current.view;
      }
      const canReuse =
        current?.view.profileId === profileId &&
        current.adapter.isCurrent?.() !== false &&
        !current.unconfirmedRunId &&
        !current.promptUpdateUnconfirmed &&
        current.principalId === context.principalId;
      if (
        canReuse &&
        current.configurationWithoutModel === runtimeSessionConfigurationKey(pack.runtime, false) &&
        current.view.model?.provider === pack.runtime?.model?.provider &&
        current.adapter.updateSessionModel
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
      const selectedProfile = profile(context, profileId);
      const historyRoot =
        selectedProfile.kind === 'codex' ? conversation.historySession : undefined;
      const lastHistoryBinding =
        !freshRunId &&
        conversation.purpose === 'history' &&
        (historyRoot || !conversation.historySession)
          ? (await sessionHistory(context, id)).at(-1)
          : undefined;
      const binding = freshRunId ? undefined : (lastHistoryBinding ?? conversation.historySession);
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
        binding?.nativeSessionId &&
        current.session.nativeSessionId === binding.nativeSessionId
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
      try {
        if (!freshRunId)
          await options.storage.transaction(context, async (tx) => {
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
          });
      } catch (error) {
        await adapter.closeSession(session);
        throw error;
      }
      live.set(key, {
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
        return { runtime: detail.session.kind, sessionId: detail.session.sessionId, error };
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
            steeringNoticeSent: current.pendingContext.steeringNoticeSent ?? false,
          };
        }
      }
      if (event.type === 'terminal' && owner.kind === 'conversation') {
        const current = live.get(runSessionKey(context, owner.conversationId, runId));
        if (
          current?.principalId === context.principalId &&
          current.view.sessionId === recorded.sessionId
        ) {
          if (event.state === 'unknown_outcome') current.unconfirmedRunId = runId;
          else if (current.unconfirmedRunId === runId) delete current.unconfirmedRunId;
          // Codex cannot resume a newly allocated thread before a turn has persisted its rollout.
          if (event.state === 'succeeded') current.hasSuccessfulRun = true;
        }
        if (
          current?.principalId === context.principalId &&
          current.pendingContext?.runId === runId
        ) {
          if (event.state === 'succeeded') {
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
      if (run.state === 'unknown_outcome') current.unconfirmedRunId = runId;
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
      const retained =
        request.historyMode === 'continuation'
          ? continuationSession(
              context,
              request.owner.conversationId,
              request.runtimeProfileId,
              request.binding?.bindingId,
            )
          : undefined;
      // No prior ledger entry: a stale continuation can still be rebuilt without resubmission.
      if (
        request.historyMode === 'continuation' &&
        (!retained ||
          retained.configuration !== runtimeSessionConfigurationKey(request.context.runtime) ||
          !request.context.continuation ||
          !request.context.continuationKey ||
          retained.continuationKey !== request.context.continuationKey)
      )
        throw new ContinuationUnavailable();
      const session =
        retained?.view ??
        (await open(
          context,
          request.owner.conversationId,
          request.runtimeProfileId,
          request.context,
          fresh ? id : undefined,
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
      const ledger: NativeRecord = {
        principalId: context.principalId,
        requestHash: hash(request),
        ...(!fresh && request.context.backgroundBudgetStage
          ? { backgroundBudgetStage: request.context.backgroundBudgetStage }
          : {}),
        binding,
        items: {},
        ...(followupDrafts.length
          ? { followupDraftIds: followupDrafts.map((draft) => draft.draftId) }
          : {}),
      };
      const runTrigger = structuredClone<RunTrigger>(
        request.trigger ?? { kind: 'human', messageId: request.triggerMessageId },
      );
      const entry = retained ?? live.get(sessionKey);
      const continued =
        request.historyMode === 'continuation' ||
        (request.historyMode !== 'restore' &&
          !fresh &&
          request.binding?.bindingId === session.sessionId &&
          (Boolean(request.background) ||
            (request.context.continuationKey !== undefined &&
              entry?.continuationKey === request.context.continuationKey)));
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
        ...compiled
      } = request.context;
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
      if (entry && continuationKey !== undefined && !request.background)
        entry.continuationKey = continuationKey;
      const memoryContext = continued
        ? request.context.memoryContext
        : (request.context.initialMemoryContext ?? request.context.memoryContext);
      if (entry)
        entry.pendingContext = {
          runId: id,
          ...(request.context.backgroundBudgetStage
            ? { backgroundBudgetStage: request.context.backgroundBudgetStage }
            : {}),
          ...(memoryContext ? { memory: memoryContext } : {}),
          ...(request.context.goalContextSnapshot
            ? { goal: request.context.goalContextSnapshot }
            : {}),
          ...(request.context.contextSnapshot ? { context: request.context.contextSnapshot } : {}),
        };
      const instruction = [
        continued && continuation !== undefined ? continuation : pack.instruction,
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
        },
      });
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
    async steer(context, runId, instruction, pack) {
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
      const invalidate = () => {
        if (entry && baseline && entry.pendingContext === baseline) {
          delete entry.goalContextSnapshot;
          delete entry.contextSnapshot;
          if (baseline.memory) entry.memoryContext = baseline.memory;
          entry.pendingContext = {
            runId,
            steeringNoticeSent: baseline.steeringNoticeSent ?? false,
          };
        }
      };
      let receipt: RuntimeControlReceipt;
      const submittedAt = new Date().toISOString();
      try {
        receipt = await execution.steer(context, runId, instruction);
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
      if (receipt.status === 'unknown' || (receipt.status === 'accepted' && receipt.disposition))
        invalidate();
      else if (
        receipt.status === 'accepted' &&
        pack &&
        entry &&
        baseline &&
        entry.pendingContext === baseline
      )
        entry.pendingContext = {
          runId,
          ...(pack.backgroundBudgetStage
            ? { backgroundBudgetStage: pack.backgroundBudgetStage }
            : {}),
          ...(pack.goalContextSnapshot ? { goal: pack.goalContextSnapshot } : {}),
          ...(pack.contextSnapshot ? { context: pack.contextSnapshot } : {}),
          ...((pack.memoryContext ?? baseline.memory)
            ? { memory: pack.memoryContext ?? baseline.memory }
            : {}),
          steeringNoticeSent: true,
        };
      if (
        receipt.status === 'accepted' &&
        !receipt.disposition &&
        pack?.backgroundBudgetStage &&
        pack.owner.kind === 'conversation'
      ) {
        const conversationId = pack.owner.conversationId;
        await options.storage.transaction(context, async (tx) => {
          const previous = await tx.get(budgetFeedback, conversationId);
          await tx.put(budgetFeedback, {
            id: conversationId,
            expectedRevision: previous?.revision ?? null,
            value: { stage: pack.backgroundBudgetStage },
          });
          const record = await tx.get<NativeRecord>(records, runId);
          if (record)
            await tx.put(records, {
              id: runId,
              expectedRevision: record.revision,
              value: { ...record.value, backgroundBudgetStage: pack.backgroundBudgetStage },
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
  const conversations = createConversationService({
    generateSidechatTitle: sidechatTitleGenerator(options),
    ...(options.canStartBackground ? { canStartBackground: options.canStartBackground } : {}),
    ...(options.deliverReplyFallback ? { deliverReplyFallback: options.deliverReplyFallback } : {}),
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
                options.runtimes.list(context).find((item) => item.profileId === profileId)?.kind ??
                '',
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
  });

  async function historyRoute(
    context: RequestContext,
    conversation: ConversationView,
    profileId: string,
    nativeSessionId: string | undefined,
  ) {
    if (conversation.purpose !== 'history') return undefined;
    if (conversation.historySession) return 'native';
    return (await options.runtimes.historyRoute?.(context, profileId, nativeSessionId)) ?? 'native';
  }
  async function snapshot(
    context: RequestContext,
    id: string,
    messageWindow: number | { messageId: string } = 200,
    historyPage?: import('@hi-harness/contracts').RuntimeHistoryPage,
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
    const selectedPermission = ['codex', 'pi', 'claude-code', 'antigravity'].includes(kind)
      ? (conversation.runtimePermission ??
        (codexSidechat ? undefined : configuredProfile?.defaultPermission))
      : undefined;
    const permission = normalizePermission(kind, selectedPermission);
    const nativeSessionId =
      conversation.historySession?.nativeSessionId ?? session?.nativeSessionId ?? '';
    const fileRoots = conversation.historySession?.cwd
      ? [conversation.historySession.cwd]
      : undefined;
    const rejectedMessages = new Set<string>();
    if (codexSidechat) {
      for (const turn of turns) {
        if (turn.state === 'failed' && !turn.runId && turn.reason === 'runtime_session_busy')
          rejectedMessages.add(turn.messageId);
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
        return {
          id: m.messageId,
          ...(m.clientMessageId ? { clientMessageId: m.clientMessageId } : {}),
          role: m.role === 'user' ? 'user' : 'assistant',
          text,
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
    let remoteHasEarlier = false;
    let nativeWindow: ChatSnapshot['nativeWindow'];
    let localHistoryWindow =
      (!conversation.historySession && conversation.purpose !== 'history') || nativePage?.localOnly;
    let title = conversation.title;
    if (
      conversation.historySession &&
      !conversation.historySession.summaryOnly &&
      !nativePage?.localOnly
    ) {
      const remote =
        historyPage ??
        (await options.runtimes.readHistorySession(
          context,
          conversation.historySession.profileId,
          conversation.historySession.nativeSessionId,
          nativePage?.cursor,
          nativePage?.limit,
        ));
      if (conversation.sidechatOrigin !== 'hh') title = remote.session.title;
      if (remote.session.nativeSessionVersion !== conversation.historySession.nativeSessionVersion)
        throw new ApplicationError('conflict', 'Native session identity changed');
      let cursor = remote.nextCursor;
      if (nativePage?.cursor && nativePage.cursor === cursor)
        throw new Error('Invalid native history pagination');
      while (!nativePage?.limit && cursor && remote.messages.length < limit) {
        const previous = await options.runtimes.readHistorySession(
          context,
          conversation.historySession.profileId,
          conversation.historySession.nativeSessionId,
          cursor,
        );
        if (
          previous.session.nativeSessionVersion !== conversation.historySession.nativeSessionVersion
        )
          throw new ApplicationError('conflict', 'Native session identity changed');
        if (previous.nextCursor === cursor) throw new Error('Invalid native history pagination');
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
        (!state.messages.length ||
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
      ...(conversation.historySession?.summaryOnly ? { historySummaryOnly: true as const } : {}),
      ...(fileRoots ? { fileRoots } : {}),
      messages,
      artifacts: await conversations.listArtifacts(context, id),
      ...(extensions && { extensions }),
      ...(runAttachments && { runAttachments }),
      status,
      ...(latest ? { turnMessageId: latest.messageId } : {}),
      ...(latest?.runId ? { runId: latest.runId } : {}),
      ...(failureReason ? { failureReason } : {}),
      userInputRequests: [...questions.values()].map((request) => ({
        ...request,
        runId: latestRun!.run.runId,
      })),
      events: details
        .flatMap((d) => d.events.map((event) => ({ runId: d.run.runId, event })))
        .slice(-100),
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
    let original = last?.model;
    if (conversation.historySession && !conversation.historySession.summaryOnly) {
      const { nativeSessionId, nativeSessionVersion } = last ?? conversation.historySession;
      const page = await options.runtimes.readHistorySession(context, profileId, nativeSessionId);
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
    const selectedProfile = profile(context, profileId);
    if (
      permission != null &&
      !['codex', 'pi', 'claude-code', 'antigravity'].includes(selectedProfile.kind)
    )
      throw new ApplicationError(
        'invalid_request',
        'Session permissions require a Codex, Pi, Claude Code, or Antigravity profile',
      );
    if (
      (selectedProfile.kind === 'pi' || selectedProfile.kind === 'antigravity') &&
      permission === 'auto'
    )
      throw new ApplicationError('invalid_request', 'This profile supports ask or full permission');
    const previous = await conversations.get(context, id);
    // OpenClaw has no in-place model update, and its native session label embeds a configuration
    // fingerprint that includes the model, so resuming a bound side chat with a different model
    // fails the label check before the model can be patched. Reject the switch here instead of
    // failing on the next turn. A side chat is bound once it has a native session: either an
    // imported history binding or the runtime session persisted after the first turn, which is
    // the same record the resume path reads.
    const openclawModelSwitch =
      selectedProfile.kind === 'openclaw' &&
      previous.purpose === 'history' &&
      model !== undefined &&
      !sameModelSelection(model, previous.runtimeModel);
    if (openclawModelSwitch) {
      const bound =
        previous.historySession?.nativeSessionId ??
        (await sessionHistory(context, id)).at(-1)?.nativeSessionId;
      if (bound)
        throw new ApplicationError(
          'invalid_request',
          'OpenClaw side chats cannot switch models after the first turn',
        );
    }
    let resolvedModel = model;
    const sidechatDefault =
      previous.purpose === 'history' &&
      !previous.runtimeModel &&
      model === undefined &&
      permission === undefined
        ? await initialHistoryModel(context, previous)
        : undefined;
    if (
      previous.purpose !== 'history' &&
      model === undefined &&
      (previous.runtimeProfileId !== profileId ||
        (!previous.runtimeModel && permission === undefined))
    ) {
      try {
        resolvedModel = await options.defaultModel?.(context, profileId);
      } catch (error) {
        if (
          selectedProfile.kind !== 'pi' ||
          !(error instanceof ApplicationError || error instanceof ChannelError) ||
          error.code !== 'unavailable'
        )
          throw error;
        // Pi can be selected without a model while its catalog is temporarily unavailable.
        reportError(context, selectedProfile.kind, 'conversation.default_model', error);
      }
    }
    const effectiveModel =
      resolvedModel === undefined && previous.runtimeProfileId === profileId
        ? previous.runtimeModel
        : (resolvedModel ?? undefined);
    if (
      model &&
      !(await chat.models(context, profileId)).some(
        (m) =>
          m.id === model.id &&
          m.provider === model.provider &&
          m.configurationId === model.configurationId &&
          m.accountProviderId === model.accountProviderId &&
          (!model.reasoningEffort || m.reasoningEfforts?.includes(model.reasoningEffort)) &&
          m.available !== false,
      )
    )
      throw new ApplicationError('invalid_request', 'Model is unavailable for this Runtime');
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
      selectedProfile.kind === 'dsh' &&
      existingLive &&
      existingLive.view.profileId === profileId &&
      existingLive.adapter.isCurrent?.() !== false &&
      existingLive.principalId === context.principalId &&
      !existingLive.unconfirmedRunId &&
      !existingLive.promptUpdateUnconfirmed &&
      existingLive.adapter.updateSessionModel
    ) {
      const candidateModel =
        effectiveModel && options.modelSelection
          ? await options.modelSelection(context, effectiveModel)
          : effectiveModel;
      const modelChanged =
        existingLive.view.model?.id !== candidateModel?.id ||
        existingLive.view.model?.provider !== candidateModel?.provider ||
        existingLive.view.model?.reasoningEffort !== candidateModel?.reasoningEffort;
      if (modelChanged && existingLive.view.model?.provider === candidateModel?.provider) {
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
        try {
          await existingLive.adapter.updateSessionModel(existingLive.session, nextPack);
        } catch (error) {
          reportError(context, selectedProfile.kind, 'conversation.model_update', error);
          throw new ApplicationError(
            'unavailable',
            error instanceof Error ? error.message : 'Runtime rejected model update',
          );
        }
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
    }
    try {
      await conversations.selectProfile(
        context,
        id,
        profileId,
        resolvedModel,
        ['codex', 'pi', 'claude-code', 'antigravity'].includes(selectedProfile.kind)
          ? permission
          : null,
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
    reportRuntimeSelection(context, profileId);
    if (
      (selectedProfile.kind === 'pi' && !effectiveModel) ||
      (selectedProfile.kind === 'codex' && model === null)
    )
      return (await snapshot(context, id))!;
    await conversations.resume(context);
    const selected = await conversations.get(context, id);
    const current = live.get(identity(context, id));
    const sameSelection =
      current?.view.profileId === profileId &&
      current.adapter.isCurrent?.() !== false &&
      current.principalId === context.principalId &&
      current.view.model?.id === selected.runtimeModel?.id &&
      current.view.model?.provider === selected.runtimeModel?.provider &&
      current.view.model?.reasoningEffort === selected.runtimeModel?.reasoningEffort &&
      current.view.permission === (selected.runtimePermission ?? selectedProfile.defaultPermission);
    // ACP session creation can require CLI credentials. Open the session on the first turn.
    if (sameSelection || selectedProfile.kind === 'dsh') return (await snapshot(context, id))!;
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
  const chat: ChatService = traceServiceObject<ChatService>('conversation.chat', {
    async sidechats(context, page) {
      const sources = await chat.historySources(context);
      const [views, folders] = await Promise.all([
        conversations.sidechatConversations(context, page && { ...page, limit: page.limit + 1 }),
        page ? [] : conversations.sidechatFolders(context),
      ]);
      const sessions: import('@hi-harness/contracts').SidechatSummary[] = [];
      let pendingOrigins = 0;
      const nextCursor =
        page && views.length > page.limit ? views[page.limit - 1]!.conversationId : undefined;
      for (const view of page ? views.slice(0, page.limit) : views) {
        const profileId = view.historySession?.profileId ?? view.runtimeProfileId;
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
        sessions.push({
          conversationId: view.conversationId,
          title: view.title,
          profileId,
          folderId: view.sidechatFolderId ?? null,
          archived: view.sidechatArchived ?? false,
          createdAt: view.createdAt,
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
    async createHistoryDraft(context, profileId, clientConversationId) {
      const source = sidechatSources(context).find((item) => item.profileId === profileId);
      if (!source)
        throw new ApplicationError('invalid_request', 'Runtime does not support native sidechats');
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
      if (source.kind === 'pi' && !draft.runtimeModel) {
        // Older drafts may have been saved before model selection succeeded.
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
      const state = await conversations.runtimeState(context, conversation.conversationId);
      if (state.turns.length) {
        const current = (await snapshot(context, conversation.conversationId))!;
        if (
          current.profileId === input.profileId &&
          ['queued', 'starting', 'running', 'awaiting_approval', 'unknown_outcome'].includes(
            current.status,
          )
        )
          return current;
      }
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
          undefined,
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
          undefined,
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
          undefined,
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
          undefined,
          { beforeSeq: window.beforeSeq },
          { localOnly: true },
        );
      if (view.purpose !== 'history') {
        const bound =
          window.beforeSeq !== undefined
            ? { beforeSeq: window.beforeSeq }
            : { beforeMessageId: anchor! };
        const result = await snapshot(context, id, pageSize, undefined, bound);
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
          undefined,
          { beforeMessageId: anchor },
          { localOnly: true },
        );
        if (!local) return null;
        const index = local.messages.findIndex((m) => m.id === anchor);
        if (index >= 0) return { ...local, messages: local.messages.slice(0, index) };
      } else {
        const recent = await snapshot(context, id, pageSize, undefined, undefined, {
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
      const state = await conversations.runtimeState(context, id);
      if (!state.conversations.length)
        throw new ApplicationError('not_found', 'Conversation not found');
      const turn = state.turns.find((item) => item.state === 'unknown_outcome');
      if (!turn) throw new ApplicationError('conflict', 'No unknown execution');
      await conversations.reconcileTurn(context, id, turn.turnId);
      return (await snapshot(context, id))!;
    },
    async respondApproval(context, id, approvalId, decision) {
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
      if (!turn?.runId) throw new ApplicationError('conflict', 'No pending approval');
      await port.respondApproval!(context, turn.runId, approvalId, decision);
    },
    async close() {
      await conversations.close();
      await execution.close();
    },
  });
  return {
    conversations,
    chat,
    execution: port,
    tryPauseForRestart: (isIdle: () => boolean) =>
      conversations.tryPauseDispatch(() => execution.isIdle() && isIdle()),
    close: () => chat.close(),
  };
}
