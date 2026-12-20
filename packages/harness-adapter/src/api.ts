import type { HistoryMetadata, HistoryReferenceContent, WorkspacePort } from './workspace.js';
export type {
  HistoryMetadata,
  HistoryReference,
  HistoryReferenceContent,
  Workspace,
  WorkspacePort,
  WorkspaceProject,
  WorkspaceThread,
  WorkspaceDesktopProjects,
  WorkspaceThreadInput,
} from './workspace.js';

import type { Tracer } from '@opentelemetry/api';

/** SDK-managed hooks; native internal events require a separate capability. */
export type HookName =
  | 'session.before'
  | 'session.after'
  | 'run.before'
  | 'run.after'
  | 'tool.before'
  | 'tool.after';
export type Json = null | boolean | number | string | Json[] | { [key: string]: Json };
/** Host-owned command environment. Each driver owns and releases its provider. */
export interface ShellEnvironment {
  prepare(
    signal?: AbortSignal,
    sessionEnv?: Readonly<Record<string, string>>,
    cwd?: string,
  ): Promise<Record<string, string>>;
  dispose(): Promise<void>;
}
export interface Tool {
  name: string;
  description: string;
  inputSchema: Record<string, Json>;
  /** Host validates and authorizes before executing business side effects. */
  execute(input: Json, context: ToolContext): Promise<Json>;
}
export interface ToolContext {
  sessionId: string;
  callId: string;
}
export interface HookEvent {
  origin: 'control' | 'native-plugin';
  name: HookName;
  sessionId: string;
  tool?: string;
}
export interface Extension {
  id: string;
  /** Change when executable tool or hook behavior changes. */
  version: string;
  tools?: readonly Tool[];
  systemPrompt?: string;
  hooks?: Partial<Record<HookName, (event: Readonly<HookEvent>) => Promise<void>>>;
}
/** ask: every risky action asks the user; auto: a reviewer agent decides; full: no approval, unrestricted access. */
export type PermissionMode = 'ask' | 'auto' | 'full';
export interface SessionOptions {
  /** Trusted, non-secret command context. Frozen per session; never changes the host process. */
  env?: Readonly<Record<string, string>>;
  /** Expected identity of a native session when attaching. */
  expectedNativeSessionVersion?: string;
  /** Host session role; drivers map it to their native session namespace. */
  purpose?: 'sidechat' | 'goal';
  /** Native approval and access level. Omission preserves the driver's configured default. */
  permission?: PermissionMode;
  /** Native model identity. Omission preserves the driver's configured default. */
  model?: ModelSelection;
  /** Additional instructions, appended to mounted extension instructions. */
  systemPrompt?: string;
  /** Mounted tool names to expose; omitted selects all, [] selects none. */
  toolNames?: readonly string[];
  /** Absolute native working directory. Unsupported drivers reject it. */
  cwd?: string;
}
export interface Snapshot {
  env?: Readonly<Record<string, string>>;
  purpose?: 'sidechat' | 'goal';
  permission?: PermissionMode;
  model?: ModelSelection;
  cwd?: string;
  fingerprint: string;
  systemPrompt: string;
  tools: readonly Omit<Tool, 'execute'>[];
}
export interface ModelSelection {
  id: string;
  provider?: string;
  reasoningEffort?: string;
}
/** A subscription window reported by the provider. Missing limits have no inferred balance. */
export interface HarnessRateLimit {
  name?: string;
  remainingPercent: number;
  windowMinutes?: number;
  /** Unix time in seconds. */
  resetsAt?: number;
}
/** A native catalog entry is not proof of account entitlement or successful inference. */
export interface HarnessModel extends ModelSelection {
  name: string;
  reasoningEfforts?: readonly string[];
  defaultReasoningEffort?: string;
  description?: string;
  isDefault?: boolean;
  source: 'native' | 'custom';
}
/**
 * OpenAI-compatible reasoning compatibility hints for custom models.
 * Consumed by `OpenClawDriver` and `Pi`; unsupported drivers (such as `CodexDriver`) ignore these fields.
 */
export interface CustomModelCompat {
  supportsReasoningEffort?: boolean;
  thinkingFormat?:
    | 'openai'
    | 'openrouter'
    | 'deepseek'
    | 'together'
    | 'zai'
    | 'qwen'
    | 'qwen-chat-template';
}
/** Trusted backend configuration. Credentials never belong in a session snapshot or model catalog. */
export interface CustomModel extends ModelSelection {
  provider: string;
  name?: string;
  protocol: 'responses' | 'chat-completions';
  baseUrl: string;
  apiKey?: string;
  contextWindow?: number;
  maxOutputTokens?: number;
  /** Whether the model supports reasoning output. Consumed by `OpenClawDriver` and `Pi`; ignored by unsupported drivers. */
  reasoning?: boolean;
  /** Provider-specific reasoning compatibility hints. Consumed by `OpenClawDriver` and `Pi`; ignored by unsupported drivers. */
  compat?: CustomModelCompat;
}
// 126 起可能表示命令无法启动或被信号终止，执行器应保留这些故障。
export function isOrdinaryCommandExit(exitCode: unknown): boolean {
  return (
    typeof exitCode === 'number' && Number.isInteger(exitCode) && exitCode > 0 && exitCode < 126
  );
}

export interface Session {
  id: string;
  nativeId: string;
  harness: string;
  config: string;
  closed: boolean;
  outcomeUnknown: boolean;
  /** Exact uncertain native run identity, when the transport acknowledged it. */
  pendingRunId?: string;
}
/** 可供界面展示的错误分类；原生诊断正文通过独立字段传递，由宿主脱敏。 */
export type RunFailureReason =
  | 'model_quota_exhausted'
  | 'model_authorization_failed'
  | 'model_rate_limited'
  | 'model_tools_require_responses'
  | 'model_tool_regex_unsupported'
  | 'model_tool_schema_invalid'
  | 'model_request_rejected'
  | 'model_context_exceeded'
  | 'model_service_unavailable'
  | 'runtime_preparation_failed'
  | 'runtime_session_validation_unavailable'
  | 'runtime_rejected'
  | 'runtime_failed'
  | 'runtime_timeout'
  | 'runtime_wake_interrupted'
  | 'runtime_connection_lost'
  | 'image_input_unsupported';
/** Structured prompt content forwarded to drivers that support rich input blocks. */
export type PromptInputBlock =
  | { type: 'text'; text: string }
  | {
      type: 'resource_link';
      uri: string;
      name: string;
      mimeType?: string;
      title?: string;
    }
  | {
      type: 'image';
      data: string;
      mimeType: string;
      uri?: string;
    };
/** Observed model usage; cache/reasoning counts are subsets, not extra tokens. */
export interface TokenUsage {
  inputTokens: number;
  cachedInputTokens?: number;
  cacheWriteTokens?: number;
  outputTokens: number;
  reasoningOutputTokens?: number;
  totalTokens: number;
}
export interface RunResult {
  nativeId: string;
  status: 'completed' | 'failed' | 'cancelled' | 'unknown';
  text: string;
  failureReason?: RunFailureReason;
  /** 原生失败摘要，仅供诊断；宿主持久化或上报前必须脱敏。 */
  failureDetails?: string;
}
export interface Diagnostic {
  operation: string;
  outcome: 'started' | RunResult['status'];
  sessionId?: string;
}
/** Host owns the provider, processors, sampling, export and shutdown. */
export interface ObservationOptions {
  observe?: (event: Readonly<Diagnostic>) => void;
  /** Default: the host's global OpenTelemetry tracer. false disables spans. */
  tracer?: Tracer | false;
}
export type Observation = ObservationOptions | ((event: Readonly<Diagnostic>) => void);
/** Only configuration identity; never a business history or tool side-effect ledger. */
export interface NativeSessionBinding {
  harness: string;
  extensionId: string;
  sessionId: string;
  fingerprint: string;
}
export interface NativeSessionBindings {
  /** Synchronous because native tool factories are synchronous. Mismatch must throw. */
  claim(binding: Readonly<NativeSessionBinding>, create: boolean): void;
}
/** Native descendant activity belongs to a parent thread, independent of a host Run. */
export interface SubagentActivity {
  parentThreadId: string;
  childThreadId: string;
  activityId: string;
  kind: 'started' | 'interacted' | 'interrupted' | 'completed';
}

/** Ports contain native protocol mapping only; SDK owns extensions and shared rules. */
export type AtomicCapability =
  | 'workspace.manage'
  | 'history.search'
  | 'history.read'
  | 'session.create'
  | 'session.resume'
  | 'session.fork'
  | 'session.instructions'
  | 'session.updateInstructions'
  | 'session.updateModel'
  | 'turn.start'
  | 'turn.reconcile'
  | 'turn.reconcilePersisted';

export interface CapabilityContext {
  /** An existing native identity, when evaluating a conversation action. */
  nativeSessionId?: string;
}
/** Static opt-in for sidechat forks. Native availability is checked again on dispatch. */
export interface SidechatForkCapabilities {
  readonly whole: boolean;
  readonly throughTurn: boolean;
}
export interface CapabilityDescriptor {
  status: 'supported' | 'unsupported' | 'unavailable';
  reason?: string;
  constraints?: readonly string[];
  /** A new conversation and a separate execution environment are different guarantees. */
  semantics?: {
    independentConversation?: boolean;
    forkThroughTurn?: boolean;
    isolatedEnvironment?: boolean;
    acceptsTools?: boolean;
    modelProvider?: 'fixed';
    tools?: 'inherited';
  };
}
export interface ConfigDescriptor {
  name: string;
  scope: 'connection' | 'session';
  schema: Record<string, Json>;
}
export interface DriverCapabilities {
  protocolVersion: 1;
  capabilities: Readonly<
    Record<Exclude<AtomicCapability, 'workspace.manage'>, CapabilityDescriptor> & {
      'workspace.manage'?: CapabilityDescriptor;
    }
  >;
  configuration: readonly ConfigDescriptor[];
}
export type ConversationAction =
  | 'searchHistory'
  | 'readConversation'
  | 'createConversation'
  | 'continueConversation'
  | 'forkConversation'
  | 'transferConversation';
export interface ActionUnavailableReason {
  capability: AtomicCapability;
  kind: 'unsupported' | 'unavailable' | 'semantic';
  message: string;
  target?: true;
}
export interface ActionAvailability {
  available: boolean;
  reasons: readonly ActionUnavailableReason[];
}
export interface ConversationActionContext extends CapabilityContext {
  options?: SessionOptions & { lastTurnId?: string };
}
export interface ConversationActions {
  driver: DriverCapabilities;
  actions: Readonly<Record<ConversationAction, ActionAvailability>>;
  /** Actual source declarations for inherited tools; undefined means unknown, not empty. */
  inheritedTools?: Snapshot['tools'];
}
export interface ContinuationPlan {
  action: 'continue' | 'fork';
  nativeSessionId: string;
  model?: ModelSelection;
  reason?: 'model_provider_change';
}

export interface ConversationTransfer {
  session: Session;
  /** Persist with session; required to restore the imported context using resumeSession. */
  resumeOptions: SessionOptions;
  source: { harness: string; nativeSessionId: string };
  copied: { messages: number; pages: number };
  losses: readonly string[];
}

/** Native operations and declarations. Product routing, authorization and ledgers belong to Runtime. */
export interface DriverPort {
  workspace?(): WorkspacePort;
  describeCapabilities(context?: CapabilityContext): Promise<DriverCapabilities>;
  isHistoryWriteLocked?(nativeId: string): Promise<boolean | undefined>;
  listHistorySessions?(input?: {
    query?: string;
    limit?: number;
    cursor?: string;
    allProjects?: boolean;
  }): Promise<{
    items: readonly {
      nativeSessionId: string;
      nativeSessionVersion: string;
      title: string;
      metadata?: HistoryMetadata;
      cwd?: string;
      updatedAt?: number;
    }[];
    nextCursor?: string;
  }>;
  /** Read the visible text of a listed thread without acquiring a native session writer. */
  readHistoryReference?(nativeId: string): Promise<Omit<HistoryReferenceContent, 'content'>>;
  /** Messages are chronological within a page. nextCursor leads to older messages. */
  readHistorySession?(
    nativeId: string,
    cursor?: string,
    limit?: number,
  ): Promise<{
    model?: ModelSelection;
    session: {
      nativeSessionId: string;
      nativeSessionVersion: string;
      title: string;
      metadata?: HistoryMetadata;
      cwd?: string;
      updatedAt?: number;
    };
    messages: {
      id: string;
      role: 'user' | 'assistant';
      text: string;
      createdAt?: string;
      nativeRunId?: string;
    }[];
    nextCursor?: string;
  }>;
  /** Undefined means the source declarations cannot be inspected; it never means an empty catalog. */
  readSessionTools?(nativeId: string): Promise<readonly Omit<Tool, 'execute'>[] | undefined>;
  /** Read native model facts without preparing, forking or executing a session. */
  readSessionModel?(nativeId: string): Promise<{
    current: Partial<ModelSelection>;
    connectionDefault: Partial<ModelSelection>;
  }>;
  sessionVersion?(nativeId: string): string | undefined;
  expectSessionVersion?(nativeId: string, version: string): void;
  readonly name: string;
  readonly capabilities: {
    tools: boolean;
    systemPrompt: boolean;
    resume: boolean;
    sessionCwd?: boolean;
    sessionEnvironment?: boolean;
    events?: boolean;
    models?: boolean;
    modelSelection?: boolean;
    permission?: boolean;
  };
  listModels?(): Promise<readonly HarnessModel[]>;
  readRateLimits?(): Promise<readonly HarnessRateLimit[]>;
  subscribeSubagents?(listener: (activity: SubagentActivity) => void): () => void;
  readSubagentResult?(nativeThreadId: string): Promise<RunResult | null>;
  describe?(): Promise<HarnessInfo>;
  /** 重新建立此驱动的连接，返回本次尝试的就绪状态。 */
  reconnect?(): Promise<HarnessInfo>;
  interrupt?(nativeSessionId: string, nativeRunId: string): Promise<void>;
  steer?(
    nativeSessionId: string,
    nativeRunId: string,
    input: string,
    options?: SteerOptions,
  ): Promise<ControlReceipt | void>;
  validateExtension?(extension: Extension): void;
  create(snapshot: Snapshot): Promise<string>;
  resume(
    nativeId: string,
    snapshot: Snapshot,
    /** Recompute this binding's fingerprint with the model recorded at native session creation. */
    fingerprintForModel?: (model?: ModelSelection) => string,
  ): Promise<void>;
  /** Create a distinct native conversation preserving the source history. Never start a turn. */
  fork?(nativeId: string, snapshot: Snapshot, lastTurnId?: string): Promise<string>;
  /** Finish fallible setup without forking. Only the returned function may send the fork request. */
  prepareFork?(
    nativeId: string,
    snapshot: Snapshot,
    lastTurnId?: string,
    /** Verify the ordered native history and return the last visible turn before dispatch. */
    verifyHistory?: (nativeTurnIds: readonly string[]) => Promise<string>,
  ): Promise<() => Promise<string>>;
  /** Replace the system instructions of an idle native session in place. */
  setSystemPrompt?(nativeId: string, systemPrompt: string): Promise<void>;
  /**
   * Return false when a new session is needed. Throw ModelSwitchBusyError for a running turn.
   * Omit for next-turn-only updates.
   */
  canSetModel?(nativeId: string, model?: ModelSelection): boolean;
  /** Select a model for subsequent turns without replacing native history. */
  setModel?(nativeId: string, model?: ModelSelection): void | Promise<void>;
  close(nativeId: string): Promise<void>;
  run(
    nativeId: string,
    input: string,
    callTool: (
      name: string,
      input: Json,
      callId: string,
      /** Optional driver check, synchronous after Policy/hooks and immediately before execute. */
      beforeExecute?: () => void,
    ) => Promise<Json>,
    signal?: AbortSignal,
    execution?: DriverExecution,
    inputBlocks?: readonly PromptInputBlock[],
  ): Promise<RunResult>;
  /** Read only. Missing/expired evidence remains unknown; never resubmit input. */
  reconcile?(nativeId: string, runId: string): Promise<RunResult>;
  /** Prepare a bound native session before the dispatch can have side effects. */
  prepareRun?(nativeSessionId: string): Promise<void>;
  /** Read a durable native receipt without attaching a session or dispatching a run. */
  reconcilePersisted?(nativeId: string, runId: string): Promise<RunResult>;
  dispose(): Promise<void>;
}

/** Availability is a connection fact, not a model/account entitlement guarantee. */
export interface HarnessInfo {
  name: string;
  version: string | null;
  availability: 'ready' | 'unavailable';
  /** Public, sanitized explanation suitable for display; never include credentials. */
  unavailableReason?: string;
  /** 执行器已开始自动恢复时返回。 */
  recovering?: true;
  capabilities: {
    events: boolean;
    interrupt: boolean;
    steer: boolean;
    /** Input stays in the observed native run; no untracked follow-up. */
    currentRunSteer?: boolean;
    nativeApprovals: 'run' | 'session-followup' | false;
    tools: boolean;
    systemPrompt: boolean;
    resume: boolean;
    models?: boolean;
    modelSelection?: boolean;
    resourceLinks?: boolean;
    imageInput?: boolean;
    /** Driver can inspect image attachments delivered as resource_link URIs (e.g. via read_image). */
    imageResourceLinks?: boolean;
  };
}
export interface RunReceipt {
  runId: string;
  sessionId: string;
  nativeSessionId: string;
  nativeRunId: string | null;
  /** A lost acknowledgement is not a rejected dispatch or permission to retry. */
  status: 'accepted' | 'unknown';
}
export interface SteerOptions {
  inputId?: string;
  attemptId?: string;
}
export type ControlReceipt =
  | {
      status: 'accepted';
      /** Omitted means exact-run admission. Some native queues can fall back to another turn. */
      disposition?: 'current-or-next-turn';
      nativeInputId?: string;
    }
  | { status: 'unknown'; nativeInputId?: string }
  | { status: 'not_supported'; disposition: 'next-turn'; reason?: string };
export interface UserInputQuestion {
  id: string;
  header: string;
  question: string;
  options?: { label: string; description: string }[] | null;
}
export interface UserInputRequest {
  id: string;
  callId: string;
  questions: UserInputQuestion[];
}
export type UserInputAnswers = Record<string, { answers: string[] }>;
export interface ApprovalRequest {
  id: string;
  source: 'native' | 'tool';
  /** Session-scoped approvals omit the native run identifier. */
  scope: 'run' | 'session';
  /** Whether approval resumes this run or delegates native asynchronous follow-up. */
  continuation: 'same-run' | 'native-followup';
  kind: 'command' | 'file-change' | 'tool' | 'resource';
  callId: string;
  details: Json;
  expiresAt?: number;
}
/** allow-session: allow, and let the Runtime skip the same kind of approval for the rest of its session. */
export type ApprovalDecision = 'allow' | 'allow-session' | 'deny';
export type ExecutionUpdate =
  | { type: 'usage.updated'; usage: TokenUsage }
  | { type: 'context.compacted' }
  | { type: 'run.retrying'; active: boolean }
  | { type: 'text.delta'; itemId: string; text: string }
  | { type: 'text.replace'; itemId: string; text: string }
  | {
      type: 'steer.updated';
      inputId: string;
      attemptId?: string;
      receipt: ControlReceipt;
    }
  | {
      type: 'tool.started';
      callId: string;
      name: string;
      source: 'native' | 'sdk';
      /** Call arguments or command as reported by the Runtime, bounded by `traceText`. */
      input?: string;
    }
  | {
      type: 'tool.completed';
      callId: string;
      name: string;
      source: 'native' | 'sdk';
      failed: boolean;
      /** 执行器明确识别的失败码；未分类的异常保持缺省，不从错误文本猜测。 */
      errorCode?: string;
      /** Result, output or error as reported by the Runtime, bounded by `traceText`. */
      output?: string;
      /** Complete JSON result for consumers such as interactive cards. */
      result?: Json;
    };
export type RunEvent = Readonly<
  {
    runId: string;
    sessionId: string;
    sequence: number;
  } & (
    | ExecutionUpdate
    | { type: 'run.accepted'; receipt: RunReceipt }
    | { type: 'run.started'; nativeRunId: string }
    | { type: 'user-input.requested'; request: UserInputRequest }
    | { type: 'user-input.resolved'; requestId: string; reason: 'answered' | 'expired' }
    | { type: 'approval.requested'; request: ApprovalRequest }
    | { type: 'approval.resolved'; approvalId: string; decision: ApprovalDecision | 'expired' }
    | { type: 'run.finished'; result: RunResult }
    | { type: 'run.unknown'; result: RunResult }
    | { type: 'run.rejected'; outcomeUnknown: boolean }
  )
>;
export interface RunHandle {
  readonly id: string;
  readonly sessionId: string;
  readonly accepted: Promise<RunReceipt>;
  readonly result: Promise<RunResult>;
  /** Live, bounded memory only. A missed range throws; the host owns durable replay. */
  events(options?: { afterSequence?: number; signal?: AbortSignal }): AsyncIterable<RunEvent>;
}
/** Native adapters report facts here; no product ledger, queue or Policy lives here. */
export interface DriverExecution {
  /** Visible user text within the prompt. Empty for a host-only turn. */
  readonly historyUserText?: string | undefined;
  /** Optional host-provided activity category for local diagnostics. */
  readonly diagnosticActivity?: string | undefined;
  readonly diagnosticConversation?: DiagnosticConversation | undefined;
  /** Queue admission only; not proof that native execution has begun. */
  admitted(nativeRunId: string): void;
  started(nativeRunId: string): void;
  emit(event: ExecutionUpdate): void;
  approve(
    request: ApprovalRequest,
    submit?: (decision: ApprovalDecision) => Promise<void>,
  ): Promise<ApprovalDecision>;
  expireApproval(id: string): void;
  requestUserInput(request: UserInputRequest): Promise<UserInputAnswers>;
  expireUserInput(id: string): void;
}
/** Host-provided local attribution. Drivers do not forward it over native RPC. */
export interface DiagnosticConversation {
  scope: string;
  id: string;
  title: string;
  goalId?: string;
  goalTitle?: string;
}
export interface RunOptions {
  /** Visible user text within a compiled input. A plain caller's input is already user text. */
  historyUserText?: string;
  diagnosticActivity?: string;
  diagnosticConversation?: DiagnosticConversation;
  /** Reject native user-input requests before exposing or waiting on them. */
  userInputDeniedReason?: string;
  signal?: AbortSignal;
  /** Structured input blocks (text, resource links, images) when supported by the driver. */
  inputBlocks?: readonly PromptInputBlock[];
  /** Host Policy authorizes SDK-owned tools. Absent means these tools are preauthorized. */
  authorizeTool?: (
    request: Readonly<{ name: string; input: Json; sessionId: string; callId: string }>,
  ) => Promise<'allow' | 'deny' | 'ask'>;
}
