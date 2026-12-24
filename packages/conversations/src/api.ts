import type {
  BackgroundRunPolicy,
  BackgroundRunTarget,
  ConversationChanges,
  ConversationRunDetail,
  ConversationRun,
  ConversationSnapshot,
  ConversationView,
  MessageReceipt,
  MessageView,
  Page,
  RequestContext,
  SendMessageInput,
  TurnView,
  RuntimeModelSelection,
  RunTrigger,
  SaveConversationArtifactsInput,
  SavedConversationArtifact,
} from '@hi-harness/contracts';
import type { ConversationRunUpdate } from './ports.js';

export interface ExternalMessageInput {
  /** Host-only reservation check. Runs atomically with a new external message, never on replay. */
  beforeCommit?: (tx: import('@hi-harness/storage').StorageTransaction) => Promise<void>;
  conversationId: string;
  messageKey: string;
  text: string;
  sourceRef: string;
  transcriptOnly?: true;
  /** Evidence cited by a Main Chat output. Results named here are marked as reported. */
  evidenceRefs?: readonly string[];
}
export interface DeliverMessageInput {
  /** Trusted host operations that neither wake nor steer the model. */
  transcriptOnly?: true;
  /** Host-only. Identify the external receipt of a command stored before transcriptOnly. */
  legacyTranscriptReceipt?: (
    messageId: string,
  ) => Pick<ExternalMessageInput, 'messageKey' | 'sourceRef'>;
  /** Host-only. Commit attachment ownership in the message transaction, before dispatch. */
  bindAttachments?: (tx: import('@hi-harness/storage').StorageTransaction) => Promise<void>;
  /** Host-only. Track this new worker turn together with its queue admission. */
  sidechatDispatch?: true;
  /**
   * Host-only. The finished sidechat turn whose result this message carries. Its receipt is saved
   * with the message, and clientMessageId must be `sidechatResultRef(turnId)`.
   */
  sidechatResult?: { conversationId: string; turnId: string };
  /** Trusted Event receiver's admission token, revalidated atomically before enqueuing. */
  eventAdmission?: { runId: string | null };
  /** 仅控制聊天展示：省略显示 text，非空替换文案，空串隐藏无引用消息；模型仍使用 text。 */
  displayText?: string;
  eventReference?: import('@hi-harness/contracts').MessageEventReference;
  references?: import('@hi-harness/contracts').MessageReference[];
  quote?: import('@hi-harness/contracts').MessageQuote;
  conversationId: string;
  clientMessageId: string;
  text: string;
  /** Only decides whether an idle conversation starts a loop. */
  wake: 'now' | 'next';
  /** Queue this delivery after the active turn when it needs its own trigger and reply. */
  steer?: false;
  trigger?: RunTrigger;
  sourceRef?: string;
  cardResponse?: import('@hi-harness/contracts').CardResponse;
}
export type DeliveryReceipt = {
  message: MessageView;
  duplicate: boolean;
} & ({ status: 'queued'; turn: TurnView } | { status: 'held' | 'steering' });
export interface AttentionInput
  extends Pick<ConversationSnapshot, 'cursor' | 'conversations' | 'messages' | 'turns'> {
  runtimeRuns?: Pick<ConversationRunDetail, 'run' | 'events'>[];
}
export interface AttentionTurnReference {
  turnId: string;
  state: TurnView['state'];
  runId?: string;
  /** Last visible assistant output at the caller's cursor, identified by its physical message seq. */
  replySeq?: number;
}
export interface ConversationModelUpgrade {
  id: string;
  matches(model: RuntimeModelSelection): boolean;
}

export interface ConversationService {
  sidechatConversations(
    context: RequestContext,
    page?: { limit: number; before?: string; onlyId?: string; archived?: boolean },
  ): Promise<ConversationView[]>;
  setSidechatOrigin(
    context: RequestContext,
    conversationId: string,
    origin: 'hh' | 'external',
  ): Promise<void>;
  sidechatFolders(
    context: RequestContext,
  ): Promise<import('@hi-harness/contracts').SidechatFolder[]>;
  saveSidechatFork(
    context: RequestContext,
    input: import('@hi-harness/contracts').ForkSidechatInput & { messageId: string },
    creationKey: string,
    nativeSessionId: string,
  ): Promise<string>;
  manageSidechats(
    context: RequestContext,
    command: import('@hi-harness/contracts').SidechatCommand,
  ): Promise<void>;
  outputMessages(
    context: RequestContext,
    query: import('@hi-harness/contracts').OutputMessageQuery,
  ): Promise<import('@hi-harness/contracts').OutputMessage[]>;
  /** Persist the product association without resuming or executing native context. */
  bindConversation(
    context: RequestContext,
    input: {
      profileId: string;
      nativeSessionId: string;
      nativeSessionVersion: string;
      title: string;
      conversationId?: string;
      cwd?: string;
      summaryOnly?: true;
      sidechatOrigin?: 'hh' | 'external';
    },
  ): Promise<ConversationView>;
  submitCard(
    context: RequestContext,
    input: import('@hi-harness/contracts').CardResponse & { conversationId: string },
  ): Promise<DeliveryReceipt>;
  deliver(
    context: RequestContext,
    input: DeliverMessageInput,
    dispatchPermission?: import('@hi-harness/contracts').RuntimePermission | null,
  ): Promise<DeliveryReceipt>;
  /** Read the dispatched turn and its own final answer in one snapshot. */
  dispatchedSidechatResult(
    context: RequestContext,
    conversationId: string,
  ): Promise<{
    turnId: string;
    status: string;
    replyText: string;
  } | null>;
  /** Undefined when the sidechat was not dispatched from Main Chat. */
  sidechatHandoff(
    context: RequestContext,
    conversationId: string,
  ): Promise<import('@hi-harness/contracts').SidechatHandoff | undefined>;
  /** Atomically returns/creates the unique main conversation of the selected Agent. */
  main(context: RequestContext): Promise<ConversationView>;
  goal(
    context: RequestContext,
    input: { goalId: string; title: string },
  ): Promise<ConversationView>;
  selectProfile(
    context: RequestContext,
    conversationId: string,
    profileId: string,
    model?: import('@hi-harness/contracts').RuntimeModelSelection | null,
    permission?: import('@hi-harness/contracts').RuntimePermission | null,
    sidechatDefault?: import('@hi-harness/contracts').RuntimeModelSelection,
  ): Promise<void>;
  /** Create a conversation once per client key. A draft can resolve its initial model before writing. */
  create(
    context: RequestContext,
    input: {
      clientConversationId: string;
      title: string;
      historyProfileId?: string;
      dispatchPermission?: import('@hi-harness/contracts').RuntimePermission | null;
      prepareHistoryModel?: () => Promise<import('@hi-harness/contracts').RuntimeModelSelection>;
    },
  ): Promise<ConversationView>;
  /** One-time, trusted upgrade of saved model preferences under the existing Runtime profiles. */
  upgradeModels(
    context: RequestContext,
    upgrade: ConversationModelUpgrade,
    resolve: (profileId: string) => Promise<RuntimeModelSelection | undefined>,
  ): Promise<void>;
  list(context: RequestContext): Promise<ConversationView[]>;
  get(context: RequestContext, conversationId: string): Promise<ConversationView>;
  /** Append one atomic batch; every call creates new IDs, in input order. */
  saveArtifacts(
    context: RequestContext,
    conversationId: string,
    input: SaveConversationArtifactsInput,
  ): Promise<SavedConversationArtifact[]>;
  /** Internal trusted tool entry, deduplicated by Run/callId. */
  presentArtifacts(
    context: RequestContext,
    input: SaveConversationArtifactsInput,
    call: { origin: import('@hi-harness/contracts').ToolOrigin; callId: string },
  ): Promise<SavedConversationArtifact[]>;
  listArtifacts(
    context: RequestContext,
    conversationId: string,
  ): Promise<import('@hi-harness/contracts').ConversationArtifact[]>;
  /** Authorized internal lookup for progress media/attachment validation without exposing private tables. */
  getArtifactSource(
    context: RequestContext,
    conversationId: string,
    artifactId: string,
  ): Promise<{
    id: string;
    conversationId: string;
    title?: string;
    path?: string;
    subtype?: string;
    fileRoot?: string;
  } | null>;
  previewArtifact(
    context: RequestContext,
    conversationId: string,
    artifactId: string,
    purpose?: 'progress',
  ): Promise<import('@hi-harness/contracts').ArtifactPreview>;
  send(
    context: RequestContext,
    input: SendMessageInput & { trigger?: RunTrigger },
  ): Promise<MessageReceipt>;
  eventDeliveryAdmission(
    context: RequestContext,
    conversationId: string,
    deliveryId?: string,
  ): Promise<{ status: 'accepted' | 'deferred' } | { status: 'ready'; runId: string | null }>;
  /** Trusted internal admission: persist in the business queue, never steer an active Run. */
  enqueueBackground(
    context: RequestContext,
    input: SendMessageInput & {
      policy: BackgroundRunPolicy;
      trigger: RunTrigger;
      /** Require this managed target atomically with admission; mismatch rejects without queuing. */
      expectedTarget?: BackgroundRunTarget;
    },
  ): Promise<MessageReceipt>;
  /** Persist an in-flight instruction and its native receipt without creating a queued Turn. */
  respondUserInput(
    context: RequestContext,
    input: {
      conversationId: string;
      runId: string;
      requestId: string;
      answers: import('@hi-harness/contracts').RuntimeUserInputAnswers;
    },
  ): Promise<MessageView>;
  steer(context: RequestContext, input: SendMessageInput & { runId: string }): Promise<MessageView>;
  applySteerReceipt?(
    context: RequestContext,
    input: {
      conversationId: string;
      runId: string;
      inputId: string;
      attemptId?: string;
      receipt: import('@hi-harness/contracts').RuntimeControlReceipt;
    },
  ): Promise<void>;
  /** Consistent notification facts: all on a cold read, affected turns on an available cursor. */
  attentionInput(
    context: RequestContext,
    checkpoint?: { cursor: string; turns: readonly AttentionTurnReference[] },
  ): Promise<{ input: AttentionInput; reset: boolean }>;
  history(
    context: RequestContext,
    conversationId: string,
    query: { afterSeq?: number; limit: number },
  ): Promise<Page<MessageView>>;
  /** Original human input and human additions accepted into this managed run. */
  humanInputsForRun(
    context: RequestContext,
    conversationId: string,
    runId: string,
  ): Promise<MessageView[]>;
  /** A message window or a selected local message includes its related turns and recorded runs. */
  snapshot(
    context: RequestContext,
    conversationId?: string,
    options?: {
      messageLimit?: number;
      messageId?: string;
      beforeSeq?: number;
      beforeMessageId?: string;
      includeRunDetails?: boolean;
      /** Limit out-of-window responses to cards in the returned run details. */
      projectRunCards?: true;
    },
  ): Promise<ConversationSnapshot>;
  /** Cursor and unfinished turns of one conversation, read without messages or cards. */
  activeTurns(
    context: RequestContext,
    conversationId: string,
  ): Promise<Pick<ConversationSnapshot, 'cursor' | 'turns'>>;
  /** Session controls need metadata and unfinished turns. Preparing an idle session also needs its messages. */
  runtimeState(
    context: RequestContext,
    conversationId?: string,
    options?: { messageLimitIfIdle?: number },
  ): Promise<Pick<ConversationSnapshot, 'conversations' | 'turns' | 'messages'>>;
  decisionState(
    context: RequestContext,
    mainConversationId: string,
  ): Promise<{
    goalConversations: { goalId: string; conversationId: string }[];
    pendingTurns: Pick<TurnView, 'conversationId' | 'state' | 'updatedAt'>[];
    recentMessages: (Pick<MessageView, 'role' | 'text' | 'createdAt' | 'sourceRef'> & {
      turnState?: TurnView['state'];
    })[];
    lastHumanMessageAt: string | null;
  }>;
  getRecordedRun(
    context: RequestContext,
    conversationId: string,
    runId: string,
  ): Promise<ConversationRun | null>;
  /** A trusted child execution changed the presentation of its originating Run. */
  notifyRunUpdated(context: RequestContext, conversationId: string, runId: string): Promise<void>;
  /** Lightweight persisted watermark; does not load the Agent's history. */
  syncCursor(context: RequestContext): Promise<string>;
  changes(context: RequestContext, cursor: string, limit?: number): Promise<ConversationChanges>;
  getRun(context: RequestContext, runId: string): Promise<TurnView>;
  cancelTurn(context: RequestContext, conversationId: string, turnId: string): Promise<TurnView>;
  /** Without a turn ID, reconcile the latest unresolved outcome in this conversation. */
  reconcileTurn(
    context: RequestContext,
    conversationId: string,
    turnId?: string,
  ): Promise<TurnView>;
  acceptRunResult(
    context: RequestContext,
    turnId: string,
    result: ConversationRunUpdate,
  ): Promise<void>;
  findExternalMessage(
    context: RequestContext,
    conversationId: string,
    messageKey: string,
  ): Promise<Pick<MessageView, 'messageId' | 'createdAt'> | null>;
  appendExternalMessage(
    context: RequestContext,
    input: ExternalMessageInput,
  ): Promise<MessageView & { speakBudget?: { last2h: number; sinceHuman: number } }>;
  resume(context: RequestContext): Promise<void>;
  /** Pause queue dispatch only if the service is still idle after pending dispatches settle. */
  tryPauseDispatch(isIdle: () => boolean): Promise<boolean>;
  close(): Promise<void>;
}
