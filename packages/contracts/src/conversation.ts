import type { RunState } from './domain.js';
import type { DataScope } from './common.js';
import type { ConversationRun, ConversationSession } from './chat.js';
import type { RuntimeEvent, RuntimeControlReceipt } from './runtime.js';

export interface SteeringDelivery {
  runId: string;
  receipt: RuntimeControlReceipt;
}

/** Product DTOs. Native transcripts and storage paths are never client payloads. */
export interface ConversationView {
  accountId: string;
  agentId: string;
  conversationId: string;
  title: string;
  createdAt: string;
  purpose?: 'main' | 'goal' | 'history';
  /** Persisted creation origin, including classification of pre-catalog native bindings. */
  sidechatOrigin?: 'hh' | 'external';
  sidechatFolderId?: string;
  sidechatArchived?: boolean;
  historySession?: {
    profileId: string;
    nativeSessionId: string;
    nativeSessionVersion: string;
    cwd?: string;
    /** True when the native source lists summaries only and cannot read transcripts. */
    summaryOnly?: true;
    /** A fork has a complete local display history. Native echoes can contain compiled prompts. */
    localTranscript?: true;
  };
  goalId?: string;
  runtimeProfileId?: string;
  runtimeModel?: import('./model.js').RuntimeModelSelection;
  runtimePermission?: import('./model.js').RuntimePermission;
}
export interface MessageView {
  messageId: string;
  clientMessageId?: string;
  conversationId: string;
  seq: number;
  role: 'user' | 'assistant' | 'system';
  text: string;
  /** Optional UI label; text remains the complete model input. */
  displayText?: string;
  /** Host-handled command or receipt, visible in chat but excluded from model context. */
  transcriptOnly?: true;
  references?: import('./session-reference.js').MessageReference[];
  quote?: import('./message-quote.js').MessageQuote;
  eventReference?: import('./event.js').MessageEventReference;
  createdAt: string;
  originRunId?: string;
  /** Groups inherited questions and replies by their original run, never a live run binding. */
  forkSourceRunId?: string;
  /** Only the final inherited reply links to the immediate parent side chat. */
  forkedFromConversationId?: string;
  /** Trigger source persisted at enqueue time, before a Run exists. */
  origin?: 'event' | 'session' | 'platform';
  sourceRef?: string;
  /** Host-created reply reminder; never accepted from chat or tool input. */
  replyToRunId?: string;
  steering?: SteeringDelivery;
  userInputRequest?: { runId: string; requestId: string };
  userInputReply?: import('./runtime.js').UserInputReply;
  cardResponse?: import('./cards.js').CardResponse;
}
export interface ConversationBinding {
  bindingId: string;
  sessionEpoch: number;
  acceptedThroughSeq: number;
}
/** Queue state before submission; thereafter a projection of Execution's state. */
export interface TurnView {
  turnId: string;
  conversationId: string;
  messageId: string;
  state: RunState;
  runId?: string;
  reason?: string;
  backgroundPause?: import('./background-budget.js').BackgroundPause;
  /** The request may have taken effect even though the chat turn was closed. */
  outcomeUnconfirmed?: true;
  updatedAt: string;
}
/** Trusted queue-only work; never accepted from frontend message schemas. */
export interface BackgroundRunPolicy {
  /** Original task rules for processing an asynchronous result under the same policy. */
  originalInstruction?: string;
  sessionPolicy: 'fresh' | 'reuse';
  communicationReview?: { plannedAt: string; timezone: string };
  latestStartAt?: number;
}
/** Expected managed conversation identity, checked atomically with trusted background admission. */
export type BackgroundRunTarget = { purpose: 'main' } | { purpose: 'goal'; goalId: string };
export interface SendMessageInput {
  quote?: import('./message-quote.js').MessageQuote;
  eventReference?: import('./event.js').MessageEventReference;
  conversationId: string;
  clientMessageId: string;
  text: string;
  /** Optional UI label; text remains the complete model input. */
  displayText?: string;
  references?: import('./session-reference.js').MessageReference[];
}
export interface ConversationRunDetail {
  run: ConversationRun;
  session: ConversationSession;
  events: RuntimeEvent[];
}
export interface MessageReceipt {
  message: MessageView;
  turn: TurnView;
  duplicate: boolean;
}
export type ConversationChange = {
  cursor: string;
} & (
  | { type: 'conversation.created'; conversation: ConversationView }
  | { type: 'message.created'; message: MessageView }
  | { type: 'message.updated'; message: MessageView }
  | { type: 'turn.updated'; turn: TurnView }
  | { type: 'run.updated'; conversationId: string; runId: string }
  /** @deprecated Present only in records written before run details were stored separately. */
  | { type: 'run.updated'; detail: ConversationRunDetail }
);
export interface ConversationSnapshot {
  cursor: string;
  conversations: ConversationView[];
  messages: MessageView[];
  turns: TurnView[];
  runtimeRuns?: ConversationRunDetail[];
  /** Persisted submissions independent of the message display window. */
  cardResponses?: import('./cards.js').CardResponse[];
  /** Runs in a historical window with an already persisted output (possibly on a newer page). */
  recordedOutputRunIds?: string[];
  /** messageLimit cut off older messages. */
  hasEarlier?: boolean;
}
export interface ConversationChanges {
  changes: ConversationChange[];
  cursor: string;
  hasMore: boolean;
}
export type SyncClientMessage =
  | { type: 'auth'; token: string; agentId?: string; cursor?: string; mode?: 'invalidate' }
  | { type: 'ping' };
export type SyncServerMessage =
  | import('./theme.js').ThemeCatalogEvent
  | { type: 'ready'; protocolVersion: 1; accountId: string; agentId: string }
  | { type: 'snapshot'; snapshot: ConversationSnapshot }
  | { type: 'change'; change: ConversationChange }
  /** No conversationIds means a fresh baseline; consumers must read their projection. */
  | { type: 'invalidate'; cursor: string; conversationIds?: string[] }
  | { type: 'caught_up'; cursor: string }
  | { type: 'pong' }
  | { type: 'error'; code: string; message: string; requestId: string };
export interface GatewayStatus {
  scope?: DataScope;
  protocolVersion: 1;
  execution: 'unconfigured' | 'debug_echo' | 'external';
  persistence: 'sqlite' | 'injected';
}

/** Bounded, read-only product history. A runtime session is scoped by its business conversation. */
export interface ConversationHistoryQuery {
  conversationId?: string | undefined;
  sessionId?: string | undefined;
  runId?: string | undefined;
  from?: string | undefined;
  to?: string | undefined;
  query?: string | undefined;
  kind?: 'human' | 'tool' | 'tool_call' | 'tool_result' | undefined;
  match?: 'literal' | 'regex' | undefined;
  cursor?: string | undefined;
  afterSeq?: number | undefined;
  limit: number;
}
