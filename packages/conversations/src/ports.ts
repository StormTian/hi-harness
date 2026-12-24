import type {
  BackgroundRunPolicy,
  ConversationRun,
  AgentDefinition,
  GoalContext,
  GoalContextSnapshot,
  Goal,
  Task,
  DecidedEventsBatch,
  ContextPack,
  MemoryContextWindow,
  DataScope,
  ConversationBinding,
  ConversationView,
  MessageView,
  RequestContext,
  RunState,
  RunTrigger,
  ConversationRunDetail,
  ConversationSession,
  RuntimeControlReceipt,
  RuntimeSteerOptions,
  RuntimeModelSelection,
} from '@hi-harness/contracts';
import type { StorageService } from '@hi-harness/storage';

export interface ConversationRunRequest {
  requestKey: string;
  owner: { kind: 'conversation'; conversationId: string };
  triggerMessageId: string;
  /** Visible user inputs held for this dispatch, frozen with its history snapshot. */
  heldMessageSeqs?: readonly number[];
  triggerText?: string;
  context: ContextPack;
  runtimeProfileId: string;
  sessionPolicy: 'reuse_main';
  historyMode?: 'continuation' | 'restore';
  background?: BackgroundRunPolicy;
  binding?: ConversationBinding;
  trigger?: RunTrigger;
}
/** The execution adapter restores owner/binding from its ledger, not model output. */
export interface ConversationRunUpdate {
  scope: DataScope;
  resultId: string;
  runId: string;
  attemptId: string;
  owner: { kind: 'conversation'; conversationId: string };
  state: RunState;
  binding: ConversationBinding;
  outputs: readonly { outputItemId: string; text: string; displayText?: string }[];
  reason?: string;
  detail?: ConversationRunDetail;
}
export interface ConversationExecutionPort {
  /** Durable idempotency: same key and payload returns the original execution. */
  submit(context: RequestContext, request: ConversationRunRequest): Promise<ConversationRunUpdate>;
  reconcile(context: RequestContext, runId: string): Promise<ConversationRunUpdate>;
  cancel(context: RequestContext, runId: string): Promise<ConversationRunUpdate>;
  canSteerCurrent?(context: RequestContext, runId: string): Promise<boolean>;
  steer?(
    context: RequestContext,
    runId: string,
    instruction: string,
    /** Compiled input whose sent-state baseline may advance only after a current-turn receipt. */
    pack?: ContextPack,
    options?: RuntimeSteerOptions,
  ): Promise<RuntimeControlReceipt>;
  respondUserInput?(
    context: RequestContext,
    runId: string,
    requestId: string,
    answers: import('@hi-harness/contracts').RuntimeUserInputAnswers,
  ): Promise<void>;
  respondApproval?(
    context: RequestContext,
    runId: string,
    approvalId: string,
    decision: 'allow' | 'deny' | 'allow-always',
  ): Promise<void>;
  close?(): Promise<void>;
}
export interface ConversationContextPort {
  supportsIncrementalHistory?: boolean;
  /** Request a bounded, same-authority history snapshot for direct Main turns. */
  prepareRecentMainMessages?: boolean;
  compile(
    context: RequestContext,
    input: {
      background?: BackgroundRunPolicy;
      /** Runtime Service resolves this before compilation; Context owns Soul content loading. */
      agentDefinition?: AgentDefinition;
      replyStyleText?: string;
      /** Trusted runtime-selected skill source. */
      additionalSkillWorkspace?: string;
      goalContext?: GoalContext;
      /** Brief owned active Goals for the first Main input, not ongoing state injection. */
      activeGoals?: readonly Pick<Goal, 'goalId' | 'title' | 'description'>[];
      /**
       * Main only. own: this conversation's open Tasks. human: open human Tasks owned by
       * conversations (Goal-owned ones stay in their Goal). goalDue: Goals with Tasks at or
       * past their check/deadline, for deciding whether to advance them.
       */
      taskBoard?: {
        own: readonly Task[];
        human: readonly Task[];
        goalDue?: readonly { goalId: string; title: string; human: number; agent: number }[];
      };
      /** Host-resolved names of Goal sources referenced by these messages. */
      sourceGoals?: readonly Pick<Goal, 'goalId' | 'title'>[];
      /** Host-supplied sent-state baseline for the same native session or its active Run. */
      previousGoalContextSnapshot?: GoalContextSnapshot;
      previousContextSnapshot?: ContextPack['contextSnapshot'];
      previousMemoryContext?: readonly string[];
      /** Persisted conversation-level sliding window of recently injected memories. */
      previousMemoryContextWindow?: MemoryContextWindow;
      /** A brief steering notice was already accepted into this Run's current native context. */
      steeringNoticeSent?: boolean;
      /** Last confirmed budget feedback state within the active Run; absent after context loss. */
      previousBackgroundBudgetStage?: ContextPack['backgroundBudgetStage'];
      /** Who the user is, resolved by the host; left out of the prompt when empty. */
      userIdentity?: string;
      /** Local generated-memory recall, prepared by the Runtime Service for this turn. */
      memoryRecall?: string;
      /** Trusted rules selected for the current user request only. */
      scopedPreferences?: readonly string[];
      eventBatch?: DecidedEventsBatch;
      /** True only when this profile exposes the paged events_search schema. */
      eventPaging?: boolean;
      /** Rendered together with held deliveries; the original batch remains available to host services. */
      eventBatchText?: string;
      runTrigger?: RunTrigger;
      /** Trusted source of the newly arriving input, independent of the active Run. */
      inputTrigger?: RunTrigger;
      /** Original active request for custom compilers; the default steering prompt refers to existing history without reprinting it. */
      activeRequest?: string;
      conversation: ConversationView;
      continuationOnly?: true;
      truncatedHistory?: true;
      messages: readonly MessageView[];
      /** Earlier Main chat messages eligible for optional memory recall. */
      recentMainMessages?: readonly MessageView[];
      trigger: MessageView;
      binding?: ConversationBinding;
      /** Recorded Agent loops of this conversation, for rebuilding a lost native session. */
      runs?: readonly ConversationRun[];
      /** Storage revisions in the same order as runs, used to reuse the archived prefix. */
      runRevisions?: readonly number[];
    },
  ): Promise<ContextPack>;
}
export interface SidechatTitleInput {
  conversationId: string;
  profileId: string;
  model: RuntimeModelSelection | undefined;
  user: string;
}
export interface ConversationDependencies {
  generateSidechatTitle?(
    context: RequestContext,
    input: SidechatTitleInput,
    signal: AbortSignal,
  ): Promise<string | undefined>;
  /** Host routes the final reply-repair fallback through the registered output channel. */
  deliverReplyFallback?(
    context: RequestContext,
    text: string,
    origin: import('@hi-harness/contracts').ToolOrigin,
  ): Promise<void>;
  previewArtifactFile?(
    root: string,
    filename: string,
    session?: ConversationSession,
  ): Promise<import('@hi-harness/contracts').ArtifactPreview>;
  /** 首次接纳输入后的只读通知；失败不影响消息或执行。 */
  onQuery?(
    context: RequestContext,
    input: { conversation: ConversationView; message: MessageView; trigger?: RunTrigger },
  ): void | Promise<void>;
  /** Soft admission for new automatic work only; already submitted Runs continue. */
  canStartBackground?: import('@hi-harness/contracts').BackgroundAdmissionCheck;
  storage: StorageService;
  execution?: ConversationExecutionPort;
  context?: ConversationContextPort;
  canContinue?(
    context: RequestContext,
    conversation: ConversationView,
    binding: ConversationBinding,
  ): boolean;
  runtimeProfileId: string;
  pollIntervalMs?: number;
  preparationTimeoutMs?: number;
  changeRetention?: number;
  /** Revalidates the persisted command principal/delegation before dispatch. */
  authorizeDispatch(context: RequestContext): Promise<void>;
  /** Paused Goals defer automatic event turns while allowing human conversation. */
  goalState?(context: RequestContext, goalId: string): Promise<Goal['state']>;
  onError?(
    error: unknown,
    context: RequestContext,
    conversationId: string,
    scene: string,
    runtimeProfileId?: string,
  ): void;
  onPreparationAborted?(context: RequestContext, conversationId: string): void | Promise<void>;
}
