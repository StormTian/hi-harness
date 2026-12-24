import type { RuntimeCapabilities, RuntimeEvent, RuntimeKind } from './runtime.js';
import type { SteeringDelivery } from './conversation.js';
export interface ChatProfile {
  profileId: string;
  hostId: string;
  modelProtocols?: readonly import('./model.js').RuntimeModelProtocol[];
  kind: RuntimeKind;
  availability: 'ready' | 'unavailable';
  /** This desktop directory entry supports a targeted connection retry. */
  desktopDefaultConnection?: true;
  connectionFailure?:
    | 'tool_catalog_failed'
    | 'startup_deadline'
    | 'driver_unavailable'
    | 'transport_closed'
    | 'startup_failed'
    | 'cleanup_failed';
  unavailableReason?: string;
  /** 执行器正在自动恢复，客户端可以重新读取状态。 */
  recovering?: true;
  capabilities?: RuntimeCapabilities;
}
export type ChatExtensionLabel = { text: string; translations?: Record<string, string> };
export interface ChatRunAttachment {
  runId: string;
  label: ChatExtensionLabel;
  tone?: 'red' | 'blue' | 'grey';
  children: { id: string; title: string; status: ChatExtensionLabel }[];
}
export interface ChatExtensionProjection {
  runs: ChatRunAttachment[];
  hints: { messageId: string; runId: string }[];
  hideSourceRuns: string[];
}
/** Summary of a memory injected into a Run's prompt, shown below Main replies. */
export interface RecalledMemorySummary {
  source: string;
  /** Inspectable local wiki memory ID (without storage projection prefix) when available. */
  memoryId?: string;
  path?: string;
  title?: string;
  /** Local date (YYYY-MM-DD) when the remembered matter happened or was mentioned. */
  occurredAt?: string;
  excerpt: string;
}
/** 聊天页可展示的消息；由 Run 记录按 trigger 与 origin 规则派生。 */
export interface ChatMessage {
  extension?: { pluginId: string; data: import('./common.js').JsonValue };
  id: string;
  /** Identifies the submitting client's message while it is reconciled with the chat history. */
  clientMessageId?: string;
  /** The sidechat saved this input but timed out before submitting it for execution. */
  preparationTimedOut?: true;
  role: 'user' | 'assistant';
  canFork?: true;
  /** Only the final inherited reply links to the immediate parent side chat. */
  forkedFromConversationId?: string;
  text: string;
  /** On Desktop, map local Markdown targets to the original reply's local image indices without changing the text. */
  inlineFileImages?: readonly { url: string; index: number }[];
  attachments?: import('./chat-attachment.js').ChatAttachmentView[];
  references?: import('./session-reference.js').MessageReference[];
  quote?: import('./message-quote.js').MessageQuote;
  eventReference?: import('./event.js').MessageEventReference;
  recalledMemories?: RecalledMemorySummary[];
  runId?: string;
  createdAt: string;
  steering?: SteeringDelivery;
  userInputRequest?: { runId: string; requestId: string };
  userInputReply?: import('./runtime.js').UserInputReply;
  card?: import('./cards.js').ChatCard;
  cardResponse?: import('./cards.js').CardResponse;
  /** 缺省为 human（user）或 agent（assistant）。event / session 是触发标记，不是用户气泡。 */
  origin?: MessageOrigin['kind'];
  /** Agent 主动发来的消息：speak 来自本会话的 Run，goal 来自某个 Goal 会话的 Run。 */
  source?: {
    /** event：判为 wait / record 的事件；session：主聊同步给目标会话的已处理事实。两者都只供下一轮参考，不单独展示为气泡。 */
    kind: 'speak' | 'goal' | 'event' | 'session';
    conversationId: string;
    runId: string;
    goalId?: string;
    batchId?: string;
  };
}
export interface ChatHistoryWindow {
  beforeSeq?: number;
  beforeMessageId?: string;
  /** Opt in to bounded native reads and locally verified user text in HH side chats. */
  paged?: boolean;
  nativeCursor?: string;
  /** Read one history source when the native and durable timelines cannot be aligned. */
  source?: 'conversation' | 'native';
}
export interface ChatSendReceipt {
  messageId: string;
  steering?: import('./conversation.js').SteeringDelivery;
}
export interface ChatSnapshot {
  /** Data attached by installed conversation integrations, keyed by integration ID. */
  extensions?: Record<string, import('./common.js').JsonValue>;
  runAttachments?: Record<string, ChatExtensionProjection>;
  artifacts?: import('./conversation-artifact.js').ConversationArtifact[];
  conversationId: string;
  /** Committed Agent sync position represented by this projection. */
  cursor?: string;
  /** 每个用户一个主聊；每个 Goal 一个 Goal 会话。旧记录缺省为 main。 */
  purpose?: 'main' | 'goal' | 'history';
  goalId?: string;
  title?: string;
  profileId: string;
  kind: RuntimeKind;
  nativeSessionId: string;
  /** True when the resumed native session only provides summaries and does not import earlier transcript messages. */
  historySummaryOnly?: true;
  /** Authorized destinations for in-place sidechat switches. Absent for locked histories. */
  sidechatRuntimeIds?: string[];
  /** Server-authorized local roots for files referenced by this native history session. */
  fileRoots?: readonly string[];
  model?: import('./model.js').RuntimeModelSelection;
  permission?: import('./model.js').RuntimePermission;
  messages: ChatMessage[];
  status:
    | 'idle'
    | 'queued'
    | 'starting'
    | 'running'
    | 'awaiting_approval'
    | 'succeeded'
    | 'failed'
    | 'cancelled'
    | 'unknown_outcome';
  runId?: string;
  /** Bounded live events for `runId` (latest 100 plus older unresolved prompts); tool traces are previews without structured `result`. Use the run detail API for full history. */
  events: { runId: string; event: RuntimeEvent }[];
  userInputRequests?: (import('./runtime.js').RuntimeUserInputRequest & { runId: string })[];
  failureReason?: import('./runtime.js').RuntimeFailureReason;
  canSend: boolean;
  /** The original Codex thread is currently held by an external writer. */
  writerBlocked?: true;
  /** Trigger of the turn represented by status, including queued turns without a Run ID. */
  turnMessageId?: string;
  /** The original sidechat input is still queued while preparation retries. */
  retryingPreparationTurnId?: string;
  /** Queued automatic work is waiting for admission; user input remains available. */
  backgroundPause?: import('./background-budget.js').BackgroundPause;
  /** Compatibility with clients that only display a budget-exhausted banner. */
  backgroundPauseReason?: 'background_budget_exhausted';
  sessions?: ConversationSession[];
  /** 按开始时间排列；完整消息通过 Run 详情读取。 */
  runs?: ConversationRunSummary[];
  /** Physical bounds of a local chat page, including hidden rows. Independent of the live sync cursor. */
  messageWindow?: { firstSeq: number; lastSeq: number };
  /** Provider page cursor once all local rows in the window are accounted for. */
  nativeWindow?: { start?: string; next?: string };
  /** A previous message window exists. */
  hasEarlier?: boolean;
}

/** 本次 Run 最初由谁触发；Steer、工具返回和重试不改变它。 */
export type RunTrigger =
  | { kind: 'human'; messageId: string }
  | { kind: 'event'; sourceId: string; summary: string }
  | { kind: 'platform'; sourceId: string; summary: string }
  | { kind: 'session'; conversationId: string; summary: string; runId?: string };
/** 消息真实来源；role 记录对话职责，origin 记录来自谁，由平台赋值。 */
export interface MessageOrigin {
  kind: 'human' | 'event' | 'session' | 'agent' | 'tool' | 'platform';
  id: string;
  sourceId?: string;
}
export type MessageContent =
  | { type: 'text'; text: string }
  /** arguments 保留原文；Runtime 未提供时省略。 */
  | { type: 'tool_call'; callId: string; name: string; arguments?: string }
  | {
      type: 'tool_result';
      callId: string;
      name: string;
      isError: boolean;
      content?: string;
      result?: import('./common.js').JsonValue;
    };
export interface RecordedMessage {
  id: string;
  /** Conversation 内落库顺序。 */
  seq: number;
  createdAt: string;
  role: 'user' | 'assistant' | 'tool';
  origin: MessageOrigin;
  /** Run 正常结束后最后一段 assistant 文字记为 final_answer。 */
  phase?: 'commentary' | 'final_answer';
  content: MessageContent[];
}
export type ConversationRunStatus =
  | 'starting'
  | 'running'
  | 'awaiting_approval'
  | 'succeeded'
  | 'failed'
  | 'cancelled'
  | 'unknown_outcome';
/** 一次触发启动的 Agent Loop 的完整记录，供过程面板与 handoff 归档读取。 */
export interface ConversationRun {
  runId: string;
  conversationId: string;
  sessionId: string;
  trigger: RunTrigger;
  status: ConversationRunStatus;
  failureReason?: import('./runtime.js').RuntimeFailureReason;
  /** Absent when the Runtime did not report usage. */
  tokenUsage?: import('./runtime.js').RuntimeTokenUsage;
  startedAt: string;
  endedAt?: string;
  /** Memories injected into this Run's prompt. */
  recalledMemories?: RecalledMemorySummary[];
  messages: RecordedMessage[];
}
export interface ConversationRunSummary {
  runId: string;
  sessionId: string;
  trigger: RunTrigger;
  status: ConversationRunStatus;
  startedAt: string;
  endedAt?: string;
  toolCalls: number;
  failedToolCalls: number;
  tokenUsage?: import('./runtime.js').RuntimeTokenUsage;
}
/** 一段 Runtime 上下文；切换 Runtime 时新建 Session，旧 Session 保留只读。 */
export interface ConversationSession {
  /** The host delivers the native final text for direct requests on sessions without request_output. */
  nativeFinalReply?: true;
  model?: import('./model.js').RuntimeModelSelection;
  permission?: import('./model.js').RuntimePermission;
  sessionId: string;
  profileId: string;
  kind: RuntimeKind;
  nativeSessionId: string;
  nativeSessionVersion?: string;
  createdAt: string;
  endedAt?: string;
  /** Draft IDs already delivered by successful Runs in this native session. */
  followupDraftIds?: readonly string[];
}
