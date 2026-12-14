import type { DataScope, JsonValue } from './common.js';
import type { AgentDefinition } from './identity.js';
import type { GoalContextSnapshot } from './goal.js';
import type { RunTrigger } from './chat.js';
import type { BackgroundBudgetReminderStage } from './background-budget.js';

export interface Conversation {
  scope: DataScope;
  conversationId: string;
  state: 'active' | 'archived';
  activeSessionBindingId?: string;
}

export interface ConversationMessage {
  conversationId: string;
  recordId: string;
  seq: number;
  role: 'user' | 'assistant' | 'system';
  visibility: 'user' | 'internal';
  bodyRef: string;
  originRunId?: string;
  createdAt: string;
}

export type {
  Goal,
  GoalContext,
  GoalContextSnapshot,
  GoalSummary,
  GoalSession,
  GoalProgress,
  GoalPatch,
  FollowGoalInput,
  StringListEdit,
} from './goal.js';

export type { Task, TaskOwner, TaskPatch } from './task.js';

/** Task 与 Run 均直接属于 Goal；不使用 taskId 作为 Run 的父容器。 */
export type RunOwner =
  | { kind: 'conversation'; conversationId: string }
  | { kind: 'goal'; goalId: string; goalSessionId: string; roundId: string; generation: number }
  | { kind: 'schedule'; scheduleId: string; occurrenceId: string; scheduleVersion: number };

export type RunState =
  | 'queued'
  | 'starting'
  | 'running'
  | 'awaiting_approval'
  | 'cancelling'
  | 'succeeded'
  | 'failed'
  | 'cancelled'
  | 'unknown_outcome';

export interface Run {
  scope: DataScope;
  runId: string;
  owner: RunOwner;
  state: RunState;
  attemptId?: string;
  sessionBindingId?: string;
  runtimeSessionId?: string;
}

export interface TaskProgressProposal {
  taskId: string;
  expectedRevision: number;
  summary: string;
  evidenceRefs: readonly string[];
}

/** owner 由执行层按原始绑定恢复；不能相信模型/运行时自行填写的 owner。 */
export interface RunResult {
  runId: string;
  attemptId: string;
  owner: RunOwner;
  state: 'succeeded' | 'failed' | 'cancelled' | 'unknown_outcome';
  outputRef?: string;
  taskUpdates: readonly TaskProgressProposal[];
  artifactRefs: readonly string[];
}

export interface RuntimeSessionConfiguration {
  model?: import('./model.js').RuntimeModelSelection;
  /** Omitted keeps the Runtime profile's default approval and access level. */
  permission?: import('./model.js').RuntimePermission;
  /** Appended to the trusted host's common system instructions. */
  systemPrompt?: string;
  /** Omitted = all authorized host tools; [] = no host tools. Native built-ins are independent. */
  toolNames?: readonly string[];
  /** Native directory; not the PA workspace and not a filesystem sandbox. */
  cwd?: string;
}

export interface ContextPack {
  /** Name for local diagnostics, never sent to the model. */
  conversationTitle?: string;
  /** Host-selected skill source frozen with the managed Run; never model input. */
  additionalSkillWorkspace?: string;
  /** Host-selected local materials directory, never sent as a native cwd override. */
  artifactRoot?: string;
  /** Trusted per-conversation native settings, frozen with this compiled request. */
  runtime?: RuntimeSessionConfiguration;
  /** Fixed host context added once to the native system prompt, including native sidechats. */
  systemContext?: string;
  /** Original Run trigger, frozen by the dispatch owner rather than inferred from prompt text. */
  runTrigger?: RunTrigger;
  /** Trusted latest native-dispatch time (exclusive), not a running-job deadline. */
  latestStartAt?: number;
  /** Host-owned link to the user Run whose missing reply this platform turn repairs. */
  replyToRunId?: string;
  /** Set by the conversation queue for isolated scheduled work. */
  freshBackground?: true;
  /** Original instructions and isolation for tools returning work to a scheduled run. */
  backgroundTask?: { sessionPolicy: 'fresh' | 'reuse'; instruction: string };
  scope: DataScope;
  /** Frozen PA configuration, not native Runtime settings; legacy requests may omit it. */
  agentDefinition?: AgentDefinition;
  contextId: string;
  owner: RunOwner;
  checkpointVersion: number;
  baseCheckpointVersion?: number;
  promptRef: { id: string; version: string };
  /** Full input for a fresh native session: session context, memory and stored history. */
  instruction: string;
  /** Host-transformed input for a native sidechat; excludes hi harness persona and managed history. */
  nativeInstruction?: string;
  /** Updated scoped USER.md body, also consumable by managed native sidechats. */
  userProfileUpdate?: string;
  /**
   * Shorter input when the bound native session is still live and already holds the
   * session context and history. Omitted means always send `instruction`.
   */
  continuation?: string;
  /** Fingerprint of the session context in `instruction`; a change requires the full input. */
  continuationKey?: string;
  /** Frozen Goal values; successful Runs establish the session baseline, confirmed steers advance the active Run's sent baseline. */
  goalContextSnapshot?: GoalContextSnapshot;
  /** Dynamic context sections last delivered; compared only within one live session. */
  contextSnapshot?: Readonly<Record<string, string>>;
  /** Full-text hashes of recalled memories sent within this native context; never model input. */
  memoryContext?: readonly string[];
  /** Hashes accompanying instruction when acquire replaces the native session after compilation. */
  initialMemoryContext?: readonly string[];
  /** Display summaries for memories injected into continuation input. */
  recalledMemories?: readonly import('./chat.js').RecalledMemorySummary[];
  /** Display summaries for memories injected into initial input when starting a fresh session. */
  initialRecalledMemories?: readonly import('./chat.js').RecalledMemorySummary[];
  /** Budget feedback state for this frozen input; only a confirmed handoff advances the active Run baseline. */
  backgroundBudgetStage?: BackgroundBudgetReminderStage;
  /** UTF-16 lengths of the memory prefix in the two hi harness instruction variants, for local inspection. */
  promptMemoryPrefix?: { initial: number; continuation: number };
  /** Frozen followup introductions; the host appends unseen drafts after selecting the native session. */
  followupDrafts?: readonly { draftId: string; text: string }[];
  /** Frozen with the dispatch request; retries reuse the same transformed prompt. */
  promptTransforms?: readonly { pluginId: string; version: string }[];
  sourceRefs: readonly string[];
  inputVersions: Readonly<Record<string, number>>;
  tokenBudget: number;
}

export interface NotificationProposal {
  notificationKey: string;
  goalId: string;
  roundId: string;
  conversationId: string;
  summary: string;
  evidenceRefs: readonly string[];
}

export interface NotificationReceipt {
  notificationKey: string;
  conversationDelivery: 'held' | 'queued' | 'delivered';
  systemNotification: 'suppressed' | 'queued' | 'delivered';
}

export interface ToolDefinition {
  /** Only offer in hi harness conversations with a user-facing session. */
  interactiveOnly?: true;
  name: string;
  description: string;
  inputSchema: JsonValue;
}
