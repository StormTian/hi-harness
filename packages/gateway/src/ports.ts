import type {
  RequestContext,
  AuthorizationFlow,
  AuthorizationStatus,
  JsonValue,
} from '@hi-harness/contracts';
import type { EventService } from '@hi-harness/events';
import type { ChannelHost } from '@hi-harness/channel-host';

type GoalReply = Promise<{ isError: boolean; output: JsonValue }>;
export interface DesktopGoals {
  taskCounts?(goalId?: string): Promise<import('@hi-harness/contracts').TaskGroupCount[]>;
  versions?(): { goalsVersion: string; tasksVersion: string };
  createGoal(input: Record<string, JsonValue>): GoalReply;
  getGoal(input: { goalId: string }): GoalReply;
  updateGoal(input: Record<string, JsonValue>): GoalReply;
  listGoals(input: Record<string, JsonValue>): GoalReply;
  listProgress(input: Record<string, JsonValue>): GoalReply;
  listTasks(
    input: Record<string, JsonValue>,
    owner: import('@hi-harness/contracts').TaskOwner | null,
    view?: { needsMe: boolean; unfinished: boolean; groupTotals: boolean },
  ): GoalReply;
  getTask(input: { taskId: string }): GoalReply;
  editTask(
    action: 'create' | 'update' | 'delete',
    owner: import('@hi-harness/contracts').TaskOwner,
    input: Record<string, JsonValue>,
  ): GoalReply;
}

interface BrowserPairingState {
  waiting: boolean;
  connected: boolean;
  authorized?: boolean;
  ready: boolean;
  corrupt?: boolean;
  extensionPath?: string;
}

export interface GatewayServices {
  browserPairing?: {
    state(context: RequestContext): Promise<BrowserPairingState> | BrowserPairingState;
    issue(
      context: RequestContext,
      bearer: string,
      language: 'en' | 'zh-CN',
    ): Promise<{ state: 'ready' | 'connected' }>;
    revoke(context: RequestContext, repair?: boolean): Promise<void>;
  };
  harnessInstallations?: {
    canManage(context: RequestContext, bearer: string): Promise<boolean>;
    cancelInstall?(
      kind: import('@hi-harness/contracts').InstallableHarnessKind,
      attemptId: string,
    ): Promise<boolean>;
    progress?(): import('@hi-harness/contracts').HarnessInstallProgress[];
    codexStatus(
      context: RequestContext,
      selectedOnly?: boolean,
    ): Promise<import('@hi-harness/contracts').CodexInstallationStatus>;
    configureCodex(action: 'select' | 'update', value: string): Promise<void>;
    status(
      kind?: import('@hi-harness/contracts').InstallableHarnessKind,
      canManage?: boolean,
    ): Promise<import('@hi-harness/contracts').HarnessInstallationStatus>;
    install(kind: import('@hi-harness/contracts').InstallableHarnessKind): Promise<{
      version: string;
    }>;
    connect(context: RequestContext, kind: 'openclaw' | 'opencode'): Promise<{ profileId: string }>;
    openCodeSetup?(
      context: RequestContext,
    ): Promise<import('@hi-harness/contracts').OpenCodeSetupStatus>;
    setupStatus?(
      kind: 'dsh' | 'gemini' | 'antigravity',
      canManage: boolean,
    ): Promise<import('@hi-harness/contracts').NativeCliSetupStatus>;
    startConfigure?(kind: 'dsh'): Promise<import('@hi-harness/contracts').NativeCliActionResult>;
    cancelConfigure?(kind: 'dsh'): Promise<import('@hi-harness/contracts').NativeCliActionResult>;
    configureGemini?(
      input: {
        apiKey?: string;
        clear?: boolean;
      },
      kind: 'gemini' | 'antigravity',
    ): Promise<import('@hi-harness/contracts').NativeCliActionResult>;
  };
  goalDraft?(context: RequestContext, goalId: string): Promise<{ text: string }>;
  goalAttentionDraft?(
    context: RequestContext,
    goalId: string,
    input: {
      note: string;
      eventReference: import('@hi-harness/contracts').MessageEventReference;
    },
  ): Promise<{ text: string; displayText: string }>;
  desktopGoals?(context: RequestContext): DesktopGoals;
  modelUsage?: import('@hi-harness/contracts').ModelUsageReader;
  backgroundBudget?: import('@hi-harness/contracts').BackgroundBudgetService;
  modelObservation?: import('@hi-harness/contracts').ModelObservationReader;
  debugTraces?: { list(context: RequestContext): Promise<unknown> };
  onHttpError?: import('./api.js').GatewayDependencies['onHttpError'];
  taskConfirmations?: import('@hi-harness/contracts').TaskConfirmationService;
  sessionReferences?: import('@hi-harness/contracts').SessionReferenceService;
  chatAttachments?: GatewayChatAttachments;
  previewMessageFile?(
    context: RequestContext,
    conversationId: string,
    messageId: string,
    offset: number,
  ): Promise<import('@hi-harness/contracts').ArtifactPreview>;
  chatInlineImages?: {
    read(
      context: RequestContext,
      conversationId: string,
      messageId: string,
      index: number,
    ): Promise<{ mimeType: string; bytes: Uint8Array }>;
  };
  diagnosticReports?: {
    accept(context: RequestContext, input: JsonValue): Promise<{ reportId: string }>;
  };
  diagnostics?: import('@hi-harness/diagnostics').DiagnosticService;
  decisions?: import('@hi-harness/contracts').DecisionModelSettings;
  models?: import('@hi-harness/contracts').RuntimeModelSettings;
  outputReviewModels?: import('@hi-harness/contracts').OutputService['reviewModels'];
  sidechatTitleSettings?(
    context: RequestContext,
    update?: import('@hi-harness/contracts').SidechatTitleSettings,
  ): Promise<import('@hi-harness/contracts').SidechatTitleSettings>;
  token?: string;
  context?: RequestContext;
  authenticate?(token: string, agentId?: string): Promise<RequestContext>;
  /** Optional host workspace lookup used to redact absolute host paths for remote device sessions. */
  workspaceRoot?(context: RequestContext): Promise<string | undefined>;
  /** Scoped native credentials are accepted only by Runtime extension/tool/hook endpoints. */
  authenticateNative?(token: string, agentId?: string): Promise<RequestContext>;
  events?: EventService;
  channels?: ChannelHost;
  authorization?: GatewayAuthorization;
  conversations?: import('@hi-harness/conversations').ChatService;
  tools?: import('@hi-harness/tools').ToolService;
  updates?: import('@hi-harness/notifications').GoalUpdateService;
  /** Authenticated desktop edits, including source-labelled conversation updates. */
  goalEdits?: Pick<import('@hi-harness/tools').ToolService, 'invoke'>;
  editGoalSchedule?(
    context: RequestContext,
    id: string,
    body: unknown,
  ): Promise<import('@hi-harness/contracts').Schedule | { upcoming: string[] }>;
  scheduler?: Pick<import('@hi-harness/scheduler').SchedulerService, 'list'>;
  scheduleRuns?(
    context: RequestContext,
    scheduleId: string,
    cursor?: string,
  ): Promise<import('@hi-harness/contracts').Page<import('@hi-harness/contracts').GoalScheduleRun>>;
  runtimes?: import('@hi-harness/runtime').ConfiguredRuntimeHost;
  memory?: GatewayMemory;
  /** Searchable local resource memory, separate from AGENT.md / USER.md. */
  embeddingSettings?: {
    status(
      context: RequestContext,
    ): Promise<import('@hi-harness/contracts').DesktopEmbeddingStatus>;
    update(
      context: RequestContext,
      input: JsonValue,
    ): Promise<import('@hi-harness/contracts').DesktopEmbeddingStatus>;
  };
  memoryStore?: import('@hi-harness/memory').MemoryService;
  recentMemory?: Pick<
    import('@hi-harness/memory').RecentMemoryService,
    | 'ingest'
    | 'recall'
    | 'claimWindow'
    | 'finishWindow'
    | 'importJsonl'
    | 'deleteJsonl'
    | 'recallJsonl'
    | 'list'
  >;
  memoryWiki?: GatewayMemoryWiki;
  skills?: GatewaySkills;
  hostStorage?: import('./host-storage.js').HostStorageControl;
}

/** Skill management for the current Agent's workspace. */
export interface GatewaySkills {
  list(context: RequestContext): Promise<JsonValue>;
  read(context: RequestContext, name: string, source?: string): Promise<string>;
  setEnabled(context: RequestContext, name: string, enabled: boolean): Promise<void>;
  install(context: RequestContext, files: { path: string; text: string }[]): Promise<JsonValue>;
  delete(context: RequestContext, name: string, source?: string): Promise<void>;
  syncedSource?: { id: string; sync(context: RequestContext): Promise<JsonValue> };
}

/** Main-chat memory files (AGENT.md / USER.md) of the current Agent. */
export interface GatewayMemory {
  read(
    context: RequestContext,
    file: 'agent' | 'user',
  ): Promise<{
    text: string;
    updatedAt?: string;
    configuredSoul?: string;
    profileEntries?: Array<{ memoryId: string; title: string; summary: string }>;
  }>;
  write(
    context: RequestContext,
    file: 'agent' | 'user',
    text: string,
    expectedText?: string,
  ): Promise<void>;
}

/** Structured memory wiki documents of the current Agent, editable from the client. */
export interface GatewayMemoryWiki {
  get(
    context: RequestContext,
    memoryId: string,
  ): Promise<import('@hi-harness/memory/generation').MemoryRecord>;
  list(
    context: RequestContext,
    query: {
      cursor?: string;
      limit?: number;
      text?: string;
      type?: import('@hi-harness/memory/generation').MemoryType;
    },
  ): Promise<import('@hi-harness/memory/generation').MemorySearchResult>;
  create(
    context: RequestContext,
    input: import('@hi-harness/memory/generation').MemoryManualInput,
  ): Promise<import('@hi-harness/memory/generation').MemoryRecord>;
  update(
    context: RequestContext,
    memoryId: string,
    expectedRevision: number | null,
    patch: import('@hi-harness/memory/generation').MemoryPatch,
  ): Promise<import('@hi-harness/memory/generation').MemoryRecord>;
  remove(context: RequestContext, memoryId: string, expectedRevision: number | null): Promise<void>;
  similar(
    context: RequestContext,
    text: string,
    limit: number,
    type?: import('@hi-harness/memory/generation').MemoryType,
  ): Promise<import('@hi-harness/memory/generation').MemoryRecord[]>;
  generationConfig(
    context: RequestContext,
  ): Promise<import('@hi-harness/contracts').MemoryGenerationSettings>;
  setGenerationConfig(
    context: RequestContext,
    input: unknown,
  ): Promise<import('@hi-harness/contracts').MemoryGenerationSettings>;
}

export interface GatewayAuthorization {
  begin(context: RequestContext, connectionId: string): Promise<AuthorizationFlow>;
  status(context: RequestContext, flowId: string): Promise<AuthorizationStatus>;
  revoke(context: RequestContext, connectionId: string): Promise<void>;
}

export interface PreparedChatAttachments {
  lines: string[];
  bind: NonNullable<import('@hi-harness/conversations').AppendMessageInput['bindAttachments']>;
}

export interface GatewayChatAttachments {
  upload(
    context: RequestContext,
    input: { name: string; bytes: Uint8Array },
  ): Promise<import('@hi-harness/contracts').ChatAttachmentView>;
  prepareForConversation(
    context: RequestContext,
    conversationId: string,
    attachmentIds: readonly string[],
  ): Promise<PreparedChatAttachments>;
  read(
    context: RequestContext,
    attachmentId: string,
  ): Promise<
    import('@hi-harness/contracts').ChatAttachmentView & {
      mimeType: string;
      sizeBytes: number;
      bytes: Uint8Array;
    }
  >;
}
