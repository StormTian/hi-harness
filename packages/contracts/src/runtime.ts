import type { ContextPack, ToolDefinition } from './domain.js';
import type { JsonValue } from './common.js';

export const runtimeKinds = [
  'codex',
  'pi',
  'openclaw',
  'opencode',
  'claude-code',
  'antigravity',
  'dsh',
] as const;
export const installableHarnessKinds = [
  'codex',
  'pi',
  'openclaw',
  'opencode',
  'claude-code',
  'antigravity',
  'dsh',
] as const;
export type InstallableHarnessKind = (typeof installableHarnessKinds)[number];
export type HarnessInstallationStatus = Partial<Record<InstallableHarnessKind, boolean>>;
export interface NativeCliSetupStatus {
  kind: 'dsh';
  installed: boolean;
  /** For DSH: whether provider/credentials are configured in the Runtime environment. */
  providerConfigured?: boolean;
  /** True while a local interactive sign-in or configuration flow is running. */
  actionPending?: boolean;
  modelReady: boolean;
  host: string;
  user: string;
  /** Environment home directory (e.g. DSH_HOME) used by the Runtime Service, for administrators. */
  configHome?: string;
  /** Safe setup or sign-in command hint for the Runtime host. */
  commandHint?: string;
  canManage: boolean;
  localRuntime: boolean;
}
export interface NativeCliActionResult {
  status: 'completed' | 'cancelled' | 'started' | 'failed';
  setup: NativeCliSetupStatus;
}
export function isInstallableHarnessKind(
  value: string | undefined,
): value is InstallableHarnessKind {
  return installableHarnessKinds.some((kind) => kind === value);
}
/** Built-in kinds are listed for product settings. Registered drivers own their identifiers. */
export type RuntimeKind = string;
export function isRuntimeKind(value: string): boolean {
  return /^[a-z][a-z0-9]*(?:-[a-z0-9]+)*$/.test(value);
}

/** 由锁定版本的 Adapter 探测/验证后提供，不能由名称推断能力。 */
export interface RuntimeCapabilities {
  kind: RuntimeKind;
  version: string;
  supportsResume: boolean;
  /** The native runtime can start a turn (e.g. OpenClaw `chat.send` with observable `chat` events). Missing means unsupported. */
  supportsTurnStart?: boolean;
  supportsSteer: boolean;
  /** Safe to append without creating an unobserved native follow-up. Missing means unsupported. */
  supportsCurrentRunSteer?: boolean;
  supportsInterrupt: boolean;
  supportsToolBridge: boolean;
  promptModes: readonly ('append' | 'replace')[];
  enforcement: 'cooperative' | 'restricted' | 'enforced';
  /** Adapter dependency reasons, preserved before product restrictions are added. */
  actions?: Record<
    string,
    {
      available: boolean;
      reasons: readonly {
        capability: string;
        kind: 'unsupported' | 'unavailable' | 'semantic' | 'policy';
        message: string;
      }[];
    }
  >;
}

export interface RuntimeSession {
  runtimeSessionId: string;
  nativeSessionId: string;
  nativeSessionVersion?: string;
  kind: RuntimeKind;
  state: 'ready' | 'busy' | 'unavailable' | 'retired';
}

export interface CreateRuntimeSessionInput {
  sessionBindingId: string;
  purpose: 'conversation' | 'sidechat' | 'goal_run' | 'schedule_run';
  /** Origin of the sidechat, as recorded by the product conversation service. */
  sidechatOrigin?: 'hh' | 'external';
  context: ContextPack;
  tools: readonly ToolDefinition[];
  /** Host-authorized native session; the Runtime rechecks access before attaching. */
  nativeSessionId?: string;
  nativeSessionVersion?: string;
  /** The user-facing Codex history thread, when execution has forked to a different provider. */
  nativeHistoryRootId?: string;
}

export interface RuntimeHistorySession {
  nativeSessionId: string;
  nativeSessionVersion: string;
  title: string;
  /** Native session working directory, used as the authorized local file root. */
  cwd?: string;
  updatedAt?: number;
}

export interface RuntimeHistoryQuery {
  query?: string;
  limit?: number;
  cursor?: string;
}
export type RuntimeHistorySessionPage = import('./common.js').Page<RuntimeHistorySession>;

export interface RuntimeHistoryPage {
  /** Model reported by the native history source, when recorded. */
  model?: import('./model.js').RuntimeModelSelection;
  session: RuntimeHistorySession;
  messages: {
    id: string;
    role: 'user' | 'assistant';
    text: string;
    createdAt?: string;
    nativeRunId?: string;
  }[];
  nextCursor?: string;
}

export interface RuntimeRunInput {
  runId: string;
  attemptId: string;
  runtimeSessionId: string;
  context: ContextPack;
}

export interface RuntimeRunHandle {
  runId: string;
  attemptId: string;
  nativeRunId: string | null;
  nativeSessionId: string;
}

export type RuntimeFailureReason =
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
  | 'background_start_expired'
  | 'runtime_session_busy'
  | 'runtime_session_validation_unavailable'
  | 'runtime_rejected'
  | 'runtime_failed'
  | 'runtime_timeout'
  | 'runtime_wake_interrupted'
  | 'runtime_connection_lost'
  | 'image_input_unsupported';

/** Observed model usage; cache/reasoning counts are subsets, not extra tokens. */
export interface RuntimeTokenUsage {
  inputTokens: number;
  cachedInputTokens: number;
  outputTokens: number;
  reasoningOutputTokens: number;
  totalTokens: number;
}

export type RuntimeEvent = {
  nativeRunId: string | null;
  sequence: number;
} & (
  | { type: 'accepted' }
  | { type: 'started' }
  /** Cumulative observed usage for this Run; replaces the previous snapshot. */
  | { type: 'token_usage'; usage: RuntimeTokenUsage }
  | { type: 'context_compacted' }
  | { type: 'retrying'; active: boolean }
  | { type: 'text'; text: string; mode: 'append' | 'replace'; itemId: string }
  /** input/output are bounded traces when the Runtime reports them; never authority. */
  | { type: 'tool_started'; callId: string; name: string; input?: string }
  | {
      type: 'tool_completed';
      callId: string;
      name: string;
      failed: boolean;
      /** 执行器提供的结构化失败码，不从输出文本推断。 */
      errorCode?: string;
      output?: string;
      result?: import('./common.js').JsonValue;
    }
  | { type: 'user_input_required'; request: RuntimeUserInputRequest }
  | { type: 'user_input_resolved'; requestId: string; reason: 'answered' | 'expired' }
  | { type: 'approval_required'; approvalRef: string; request: RuntimeApproval }
  | { type: 'approval_resolved'; approvalRef: string; decision: 'allow' | 'deny' | 'expired' }
  | {
      type: 'terminal';
      state: 'succeeded' | 'failed' | 'cancelled' | 'unknown_outcome';
      failureReason?: RuntimeFailureReason;
      /** 已脱敏的失败诊断摘要，不用作聊天错误提示。 */
      failureDetails?: string;
      outputRef?: string;
    }
);

/** 控制请求被接受不等于动作已停止，也不等于工具副作用已经撤销。 */
export type RuntimeControlReceipt = {
  status: 'accepted' | 'not_supported' | 'unknown';
  disposition?: 'next-turn' | 'current-or-next-turn';
  nativeInputId?: string;
  reason?: string;
};

export type RuntimeApprovalDecision = 'allow' | 'deny' | 'allow-always';
export interface ComputerUseAppGrant {
  id: string;
  profileId: string;
  server: string;
  appId: string;
  appName: string;
  createdAt: string;
}

export interface ComputerUseApprovalDetails {
  operation: 'computer-use';
  server: string;
  appId: string;
  appName: string;
  persistable: boolean;
}
export function computerUseApprovalDetails(
  value: JsonValue,
): ComputerUseApprovalDetails | undefined {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return undefined;
  const details = value as Record<string, JsonValue>;
  if (
    details.operation !== 'computer-use' ||
    typeof details.server !== 'string' ||
    typeof details.appId !== 'string' ||
    typeof details.appName !== 'string' ||
    typeof details.persistable !== 'boolean'
  )
    return undefined;
  return {
    operation: 'computer-use',
    server: details.server,
    appId: details.appId,
    appName: details.appName,
    persistable: details.persistable,
  };
}

export interface RuntimeUserInputQuestion {
  id: string;
  header: string;
  question: string;
  options?: { label: string; description: string }[] | null;
}
export interface RuntimeUserInputRequest {
  id: string;
  callId: string;
  questions: RuntimeUserInputQuestion[];
}
export type RuntimeUserInputAnswers = Record<string, { answers: string[] }>;
export interface UserInputReply {
  runId: string;
  requestId: string;
  answers: RuntimeUserInputAnswers;
  receipt: RuntimeControlReceipt;
}
export interface RuntimeApproval {
  id: string;
  source: 'native' | 'tool';
  scope: 'run' | 'session';
  continuation: 'same-run' | 'native-followup';
  kind: 'command' | 'file-change' | 'tool' | 'resource';
  details: JsonValue;
}

export interface RuntimeAdapter {
  /** A retired connection can finish its bound Run but cannot start a new session. */
  isCurrent?(): boolean;
  /** With a run handle, query the connection executing that run. */
  capabilities(handle?: RuntimeRunHandle): Promise<RuntimeCapabilities>;
  createSession(input: CreateRuntimeSessionInput): Promise<RuntimeSession>;
  /** Change only the model of an idle native session; preserve its history and identity. */
  updateSessionModel?(session: RuntimeSession, context: ContextPack): Promise<void>;
  /** Change only system instructions of an idle native session and preserve history. */
  updateSessionSystemPrompt?(session: RuntimeSession, context: ContextPack): Promise<void>;
  send(input: RuntimeRunInput): Promise<RuntimeRunHandle>;
  observe(handle: RuntimeRunHandle, afterSequence?: number): AsyncIterable<RuntimeEvent>;
  steer(handle: RuntimeRunHandle, instruction: string): Promise<RuntimeControlReceipt>;
  interrupt(handle: RuntimeRunHandle): Promise<RuntimeControlReceipt>;
  respondUserInput?(
    handle: RuntimeRunHandle,
    requestId: string,
    answers: RuntimeUserInputAnswers,
  ): Promise<void>;
  respondApproval(
    handle: RuntimeRunHandle,
    approvalId: string,
    decision: RuntimeApprovalDecision,
  ): void | Promise<void>;
  reconcile(handle: RuntimeRunHandle): Promise<{
    state: 'running' | 'succeeded' | 'failed' | 'cancelled' | 'unknown_outcome';
    /** Complete final answer recovered from this exact native Run, when available. */
    text?: string;
    failureReason?: RuntimeFailureReason;
    /** 已脱敏的失败诊断摘要。 */
    failureDetails?: string;
  }>;
  /** Query an exact native Run after process restart. The receipt must come from
   * the caller's scoped execution ledger, never from client-supplied identifiers. */
  reconcilePersisted?(handle: RuntimeRunHandle): ReturnType<RuntimeAdapter['reconcile']>;
  closeSession(session: RuntimeSession): Promise<void>;
}

/** Only settings that require a fresh native session; message/history changes do not. */
export function runtimeSessionConfigurationKey(
  value?: import('./domain.js').RuntimeSessionConfiguration,
  includeModel = true,
  includeSystemPrompt = true,
): string {
  return JSON.stringify([
    ...(includeSystemPrompt ? [value?.systemPrompt ?? ''] : []),
    value?.cwd ?? null,
    value?.toolNames === undefined ? null : [...value.toolNames].sort(),
    ...(includeModel && value?.model ? [value.model.provider ?? null, value.model.id] : []),
    ...(includeModel && value?.model?.reasoningEffort
      ? [{ effort: value.model.reasoningEffort }]
      : []),
    ...(value?.permission ? [value.permission] : []),
  ]);
}

export interface CodexInstallationStatus {
  requiresLocalLogin: boolean;
  installOnFirstLogin: boolean;
  pendingPath?: string;
  canApplyCodex: boolean;
  runningPath: string;
  candidates: string[];
  currentVersion: string | null;
  cliAvailability: CodexCliAvailability;
  loginStatus: CodexLoginStatus;
  accountManageable: boolean;
  preferLocalAccount: boolean;
  localAccountKey?: string;
  recommendedVersion: string | null;
  latestVersionIsCached: boolean;
  canUpdate: boolean;
  canRepair: boolean;
  helperFailures: string[];
  restartRequired: boolean;
}
export type CodexCliAvailability = 'available' | 'unavailable' | 'unknown';
export type CodexLoginStatus =
  | 'chatgpt'
  | 'accessToken'
  | 'personalAccessToken'
  | 'workloadIdentity'
  | 'bedrockApiKey'
  | 'bedrockAwsKeys'
  | 'localChatgpt'
  | 'apiKey'
  | 'signedOut'
  | 'unknown';
