import type {
  BackgroundBudgetUsage,
  BackgroundPauseReason,
  ConversationHistoryQuery,
  ConversationRun,
  DataScope,
  DiagnosticRange,
  EventRecord,
  EventSearchQuery,
  EventTarget,
  GoalProgress,
  GoalSession,
  JsonValue,
  MemoryDateRange,
  MemoryEntityType,
  MemoryFactStatus,
  MemoryGraphFailure,
  MemoryPredicate,
  ModelUsageOperation,
  ModelUsageOperationQuery,
  ModelUsageScenario,
  ModelUsageSource,
  ModelUsageStage,
  ModelUsageTotals,
  Page,
  PageQuery,
  PromptCaptureSource,
  PromptCaptureSummary,
  RecentConversationRef,
  RecentJsonlChunk,
  RecentJsonlFormat,
  RecentMemoryPage,
  RecentMessageHit,
  RequestContext,
  StorageInstanceType,
  Task,
  TaskConfirmationReceipt,
  TaskGroupCount,
  TaskOwner,
} from '@hi-harness/contracts';
import type {
  ConversationRowQuery,
  DiagnosticCollection,
  EventDeliveryMetadata,
  EventInboxMetadata,
  GoalRecord,
  GoalStorageScope,
  ListStoredGoalsQuery,
  ListStoredTasksQuery,
  OutputIndexQuery,
  ScheduleTiming,
  StoredAccount,
  StoredRecord,
  StoredScheduleQuery,
  TaskTiming,
} from '../api.js';
import type { MaxSeqReader } from './monotonic-id.js';
import type { LogicalMutationBatch } from './mutations.js';
import type { RecordScope, StreamKey } from './stream-key.js';

export interface StorageBackendCapabilities {
  readonly supportsBatchApply?: boolean;
}

export interface StorageBackendHealth {
  readonly ok: boolean;
  readonly detail?: string;
}

export interface BackendApplyOptions {
  /**
   * When true (Primary path), `record.put` mutations with `expectedRevision !== undefined`
   * enforce optimistic concurrency checks. Peers omit/set false for unconditional idempotent UPSERT.
   */
  readonly enforceExpectedRevision?: boolean;
}

export interface StorageBackendWriter {
  apply(batch: LogicalMutationBatch, options?: BackendApplyOptions): Promise<void>;
  applyBatch?(
    batches: readonly LogicalMutationBatch[],
    options?: BackendApplyOptions,
  ): Promise<void>;
}

/** Record-level reads routed to the current Primary backend. */
export interface RecordBackendReader {
  get<T = JsonValue>(
    scope: RecordScope,
    collection: string,
    id: string,
  ): Promise<StoredRecord<T> | null>;
  /** Optional zero-double-parse path returning raw JSON text for RecordCache population. */
  getRaw?(
    scope: RecordScope,
    collection: string,
    id: string,
  ): Promise<{ readonly revision: number; readonly json: string } | null>;
  getRevision(scope: RecordScope, collection: string, id: string): Promise<number | null>;
  getMany<T = JsonValue>(
    scope: RecordScope,
    collection: string,
    ids: readonly string[],
  ): Promise<StoredRecord<T>[]>;
  list<T = JsonValue>(
    scope: RecordScope,
    collection: string,
    query: PageQuery,
  ): Promise<Page<StoredRecord<T>>>;
  listByPrefix?<T = JsonValue>(
    scope: RecordScope,
    collection: string,
    prefix: string,
    limit: number,
  ): Promise<StoredRecord<T>[]>;
  eventInboxTargets(
    scope: RecordScope,
    query: PageQuery,
  ): Promise<Page<{ key: string; target: EventTarget }>>;
  eventInboxPage(
    scope: RecordScope,
    query: PageQuery & { target: EventTarget; through?: string; actionOnly?: boolean },
  ): Promise<Page<StoredRecord<EventInboxMetadata>>>;
  eventDeliveryPage(
    scope: RecordScope,
    query: PageQuery & { state?: 'queued' | 'pending'; target?: EventTarget; eventId?: string },
  ): Promise<Page<EventDeliveryMetadata>>;
  eventOutstanding(scope: RecordScope, eventId: string): Promise<'queued' | 'pending' | null>;
  diagnosticRows<T = JsonValue>(
    scope: RecordScope,
    collection: DiagnosticCollection,
    range: DiagnosticRange,
  ): AsyncIterable<StoredRecord<T>>;
  outputReservations(
    scope: RecordScope,
    principal: string,
    since: string,
    except: string,
  ): Promise<string[]>;
  outputIds(scope: RecordScope, principal: string, query: OutputIndexQuery): Promise<string[]>;
  activeFollowups<T = JsonValue>(
    scope: RecordScope,
    principal: string,
    conversationId: string,
  ): Promise<StoredRecord<T>[]>;
  followupStatus(
    scope: RecordScope,
    principal: string,
    ids: readonly string[],
    pluginId: string,
    ideaId: string,
    legacy: boolean,
  ): Promise<{ id: string; state: string; goalId?: string }[]>;
  conversationRows<T = JsonValue>(
    scope: RecordScope,
    query: ConversationRowQuery,
  ): Promise<StoredRecord<T>[]>;
  lastConversationMessageSeq(scope: RecordScope, conversationId: string): Promise<number>;
  getConversationRuns(
    scope: RecordScope,
    ids: readonly string[],
  ): Promise<StoredRecord<ConversationRun>[]>;
  wikiPage?(
    scope: RecordScope,
    query: {
      type?: string;
      offset: number;
      limit: number;
      superseded: string[];
      includeCounts?: boolean;
    },
  ): Promise<{ ids: string[]; counts: { type: string; count: number }[] }>;
  searchEvents(
    scope: RecordScope,
    query: EventSearchQuery,
  ): Promise<Page<StoredRecord<EventRecord>>>;
  listScheduleTiming(scope: RecordScope, query: StoredScheduleQuery): Promise<Page<ScheduleTiming>>;
  listSchedules<T = JsonValue>(
    scope: RecordScope,
    query: StoredScheduleQuery,
  ): Promise<Page<StoredRecord<T>>>;
  readHistory(
    context: RequestContext,
    query: ConversationHistoryQuery,
    startedAt?: number,
  ): Promise<JsonValue>;
}

/** Account reads + narrow pre-write checks for `accounts-planner`. */
export interface AccountBackendReader {
  currentGuestId(tenantId: string): Promise<string>;
  find(username: string): Promise<StoredAccount | null>;
  findExternal(provider: string, subject: string): Promise<StoredAccount | null>;
  get(tenantId: string, accountId: string): Promise<StoredAccount | null>;
  list(): Promise<StoredAccount[]>;
  displayName(tenantId: string, accountId: string): Promise<string | null>;
  avatarDataUrl(tenantId: string, accountId: string): Promise<string | null>;
  session(tokenHash: string, now: string): Promise<StoredAccount | null>;
  /** Narrow pre-write check for `claimGuest` to verify whether an email account owns local data. */
  hasLocalData(tenantId: string, accountId: string): Promise<boolean>;
}

/** Goal / Task / GoalProgress reads + narrow pre-write checks for `planning-planner`. */
export interface PlanningBackendReader {
  getGoal(scope: GoalStorageScope, goalId: string): Promise<GoalRecord | null>;
  getGoalBySession(scope: GoalStorageScope, goalSessionId: string): Promise<GoalRecord | null>;
  getGoalByOperation(
    scope: GoalStorageScope,
    owner: string,
    operationId: string,
  ): Promise<GoalRecord | null>;
  listGoals(scope: GoalStorageScope, query: ListStoredGoalsQuery): Promise<Page<GoalRecord>>;
  getGoalSession(scope: GoalStorageScope, goalId: string): Promise<GoalSession | null>;
  countGoalsByOwner(scope: GoalStorageScope, ownerPrincipalId: string): Promise<number>;
  hasAnyGoal(scope: GoalStorageScope): Promise<boolean>;

  getTask(scope: GoalStorageScope, taskId: string): Promise<Task | null>;
  listTasks(scope: GoalStorageScope, goalId: string, query: PageQuery): Promise<Page<Task>>;
  listAllTasks(scope: GoalStorageScope, query: ListStoredTasksQuery): Promise<Page<Task>>;
  listGoalTasksAll(scope: GoalStorageScope, goalId: string): Promise<Task[]>;
  listTaskTiming(
    scope: GoalStorageScope,
    query: { state?: Task['state'] | Task['state'][]; limit?: number; cursor?: string },
  ): Promise<Page<TaskTiming>>;
  dueGoals(
    scope: GoalStorageScope,
    principalId: string,
    now: string,
    limit: number,
  ): Promise<{ goalId: string; title: string; human: number; agent: number }[]>;
  taskCounts(
    scope: GoalStorageScope,
    principalId: string,
    goalId?: string,
  ): Promise<TaskGroupCount[]>;
  countOpenTasks(
    scope: GoalStorageScope,
    principalId: string,
    worker: Task['worker'],
    owner: TaskOwner,
  ): Promise<{ current: number; total: number | null }>;
  pendingConfirmations(
    scope: GoalStorageScope,
    principalId: string,
  ): Promise<TaskConfirmationReceipt[]>;
  getConfirmationReceipt(
    scope: GoalStorageScope,
    confirmationId: string,
    principalId: string,
  ): Promise<TaskConfirmationReceipt | null>;
  getConfirmationById(
    scope: GoalStorageScope,
    confirmationId: string,
  ): Promise<TaskConfirmationReceipt | null>;

  listProgress(
    scope: GoalStorageScope,
    subject: GoalProgress['subject'],
    query: PageQuery,
  ): Promise<Page<GoalProgress>>;
  timelineProgress(
    scope: GoalStorageScope,
    subject: GoalProgress['subject'],
    query: PageQuery & { scope?: import('../api.js').GoalTimelineScope; ownerId?: string },
  ): Promise<import('../api.js').GoalTimelinePage>;
  getProgressMetaByIds?(
    scope: GoalStorageScope,
    progressIds: readonly string[],
  ): Promise<ReadonlyMap<string, import('@hi-harness/contracts').ProgressMetaV1>>;
  feedProgress(
    scope: GoalStorageScope,
    ownerId: string,
    query: PageQuery,
  ): Promise<Page<GoalProgress>>;
  feedProgressV2?(
    scope: GoalStorageScope,
    ownerId: string,
    query?: import('../api.js').FeedProgressV2Query,
  ): Promise<import('../api.js').FeedProgressV2Result>;
  getProgressById?(
    scope: GoalStorageScope,
    ownerId: string,
    progressId: string,
  ): Promise<import('../api.js').ProgressRecordWithMeta | null>;
  getProgressWithMetaByOperation?(
    scope: GoalStorageScope,
    operationId: string,
  ): Promise<import('../api.js').ProgressRecordWithMeta | null>;
  listTaskProgress?(
    scope: GoalStorageScope,
    ownerId: string,
    taskId: string,
    query: PageQuery & { goalId?: string },
  ): Promise<Page<import('../api.js').ProgressRecordWithMeta>>;
  countProgressSince(
    scope: GoalStorageScope,
    subject: GoalProgress['subject'],
    since: string,
  ): Promise<number>;
  getProgressByOperation(
    scope: GoalStorageScope,
    operationId: string,
  ): Promise<GoalProgress | null>;
}

// Structural storage-level memory types (cycle-free; structurally identical to @hi-harness/memory).

export type BackendMemoryIndexKind = 'vector' | 'graph';
export type BackendMemoryIndexState = 'pending' | 'processing' | 'ready' | 'failed' | 'disabled';

export interface BackendMemoryIndexStatus {
  state: BackendMemoryIndexState;
  indexedRevision?: number;
  indexVersion?: string;
  reason?: string;
}

export interface BackendMemoryIndex {
  keyword: BackendMemoryIndexStatus;
  vector: BackendMemoryIndexStatus;
  graph: BackendMemoryIndexStatus;
}

export interface BackendMemoryChunk {
  chunkId: string;
  content: string;
  sourceSpan: { start: number; end: number };
  headingPath: readonly string[];
  contextText?: string;
  searchText: string;
  searchTitle?: string;
}

export interface BackendMemoryDocument {
  memoryId: string;
  revision: number;
  status: 'active' | 'deleted';
  document: JsonValue | null;
  contentHash: string | null;
  createdAt: string;
  updatedAt: string;
  index: BackendMemoryIndex;
}

export interface BackendMemoryReceipt {
  memoryId: string;
  operationId: string;
  revision: number;
  status: 'accepted' | 'deleted';
  index?: BackendMemoryIndex;
}

export interface BackendMemorySearchFilter {
  goalId?: string;
  sourceKinds?: readonly string[];
  excludeSourceKinds?: readonly string[];
  tags?: readonly string[];
  types?: readonly string[];
}

export interface BackendMemoryHit {
  memoryId: string;
  revision: number;
  document: JsonValue;
  chunk: BackendMemoryChunk;
}

export interface BackendMemoryVectorHit extends BackendMemoryHit {
  segmentId: string;
  sourceSpan?: { start: number; end: number };
  vector: readonly number[];
}

export interface BackendMemoryEntityRef {
  key: string;
  name: string;
  type: MemoryEntityType;
  subtype: string;
  identity: 'strong' | 'local';
}

export interface BackendMemoryFact {
  factId: string;
  chunkId: string;
  statement: string;
  predicate: MemoryPredicate;
  subject: BackendMemoryEntityRef;
  object?: BackendMemoryEntityRef;
  value?: string;
  polarity: 'affirmed' | 'negated' | 'uncertain';
  status: MemoryFactStatus;
  condition?: string;
  time?: { literal: string; range?: MemoryDateRange };
  mentionedAt?: string;
  causes: readonly string[];
  quotes: readonly { start: number; end: number; text: string }[];
  vector?: readonly number[];
}

export interface BackendMemoryLinks {
  entities: readonly { leftKey: string; rightKey: string; verdict: 'same' | 'different' }[];
  facts: readonly { effectFact: string; causeFact: string; verdict: 'causal' | 'not_causal' }[];
}

export interface BackendMemoryFactHit extends BackendMemoryHit {
  fact: BackendMemoryFact;
}

export interface BackendMemoryJobRow {
  jobId: string;
  scope: DataScope;
  kind: BackendMemoryIndexKind;
  profile: string;
  memoryId: string;
  revision: number;
  state: BackendMemoryIndexState | 'skipped' | 'superseded';
  claimToken: string | null;
  context: RequestContext;
  reason?: string | null;
  backgroundPauseReason?: BackgroundPauseReason;
  createdAt: string;
  updatedAt: string;
}

export interface BackendRecentMessageRow {
  id: number;
  scope: DataScope;
  sourceKind: RecentConversationRef['sourceKind'];
  connectionId: string;
  conversationId: string;
  sourceMessageId: string;
  sourceRevision: number;
  sentAt: number;
  expiresAt: number;
  threadKey: string;
  authorId: string | null;
  authorRole: string | null;
  replyToMessageId: string | null;
  windowId: string | null;
  state: 'active' | 'retracted';
  body: string;
}

export interface BackendRecentWindowRow {
  windowId: string;
  scope: DataScope;
  sourceKind: RecentConversationRef['sourceKind'];
  connectionId: string;
  conversationId: string;
  threadKey: string;
  state: 'open' | 'sealed' | 'processing' | 'processed' | 'skipped' | 'failed';
  revision: number;
  openedAt: number;
  lastReceivedAt: number;
  sealedAt: number | null;
  claimToken: string | null;
  leaseUntil: number | null;
}

export interface BackendRecentJsonlImportRow {
  id: string;
  scope: DataScope;
  importKeyHash: string;
  deleted: boolean;
  format: RecentJsonlFormat | null;
  lastStartLine: number | null;
  nextLine: number | null;
  lastHash: string | null;
  lastAddedChunks: number | null;
  lastSkippedRecords: number | null;
}

/** Memory + RecentMemory + RecentJsonl reads & narrow pre-write checks for `memory-planner`. */
export interface MemoryBackendReader {
  /** Adjacent active, unscoped original messages in the same source conversation. */
  originalNeighbors?(
    scope: DataScope,
    memoryId: string,
    revision: number,
  ): Promise<readonly { side: 'before' | 'after'; content: string; occurredAt: string }[]>;
  getDocument(scope: DataScope, memoryId: string): Promise<BackendMemoryDocument | null>;
  getDocumentContext?(scope: DataScope, memoryId: string): Promise<RequestContext | null>;
  listDocuments(
    scope: DataScope,
    filter: BackendMemorySearchFilter,
    query: string,
    limit: number,
    cursor?: string,
  ): Promise<readonly BackendMemoryDocument[]>;
  getChunks(scope: DataScope, memoryId: string): Promise<readonly BackendMemoryChunk[]>;
  keywordSearch(
    scope: DataScope,
    terms: readonly string[],
    filter: BackendMemorySearchFilter,
    limit: number,
  ): Promise<readonly BackendMemoryHit[]>;
  vectorCandidates(
    scope: DataScope,
    profile: string,
    filter: BackendMemorySearchFilter,
    limit: number,
    visit?: (hit: BackendMemoryVectorHit) => void,
    now?: number,
  ): Promise<readonly BackendMemoryVectorHit[]>;
  graphCandidates(
    scope: DataScope,
    profile: string,
    filter: BackendMemorySearchFilter,
    limit: number,
  ): Promise<readonly BackendMemoryFactHit[]>;
  browseGraph(
    scope: DataScope,
    profile: string,
    filter: BackendMemorySearchFilter,
    query: string,
    limit: number,
  ): Promise<readonly BackendMemoryFactHit[]>;
  timeCandidates(
    scope: DataScope,
    window: Pick<MemoryDateRange, 'from' | 'to'>,
    filter: BackendMemorySearchFilter,
    limit: number,
  ): Promise<readonly BackendMemoryHit[]>;
  memoryLinks(scope: DataScope, profile: string): Promise<BackendMemoryLinks>;
  graphEnabled(scope: DataScope, defaultEnabled: boolean): Promise<boolean>;
  jobCounts(
    scope: DataScope,
    kind?: BackendMemoryIndexKind,
    profile?: string,
  ): Promise<{ pending: number; processing: number; failed: number }>;
  graphReadyCount(scope: DataScope, profile: string): Promise<number>;
  graphFailures(scope: DataScope, profile: string): Promise<readonly MemoryGraphFailure[]>;

  // Narrow pre-write reads for memory-planner
  getOperation(
    scope: DataScope,
    principalId: string,
    operationId: string,
  ): Promise<{ readonly requestHash: string; readonly receipt: BackendMemoryReceipt } | null>;
  getJob(scope: DataScope, jobId: string): Promise<BackendMemoryJobRow | null>;
  findJobByTuple?(
    scope: DataScope,
    memoryId: string,
    revision: number,
    kind: BackendMemoryIndexKind,
    profile: string,
  ): Promise<BackendMemoryJobRow | null>;
  listActiveJobsForDocument(
    scope: DataScope,
    memoryId: string,
    kind?: BackendMemoryIndexKind,
  ): Promise<readonly BackendMemoryJobRow[]>;
  hasReadyVectorForProfile?(
    scope: DataScope,
    memoryId: string,
    revision: number,
    profile: string,
  ): Promise<boolean>;
  findNextClaimableJob(
    kind: BackendMemoryIndexKind,
    profile: string,
    graphDefaultEnabled?: boolean,
    excludedAccounts?: readonly { tenantId: string; accountId: string }[],
  ): Promise<BackendMemoryJobRow | null>;
  listProcessingJobs(): Promise<readonly BackendMemoryJobRow[]>;
  listFailedGraphJobs(scope: DataScope, profile: string): Promise<readonly BackendMemoryJobRow[]>;
  findClaimableGraphFollowers(
    anchor: BackendMemoryJobRow,
    anchorDocument: JsonValue,
    limit: number,
    maxContentBytes: number,
    graphDefaultEnabled?: boolean,
  ): Promise<readonly BackendMemoryJobRow[]>;
  expiredEventVectors(
    now: number,
    limit: number,
  ): Promise<
    readonly {
      scope: DataScope;
      memoryId: string;
      context: RequestContext;
      revision: number;
    }[]
  >;
  listActiveDocumentsNeedingProfile(
    kind: BackendMemoryIndexKind,
    profile: string | null,
  ): Promise<
    readonly {
      readonly scope: DataScope;
      readonly memoryId: string;
      readonly revision: number;
      readonly graphNotRequested: boolean;
      readonly context: RequestContext;
    }[]
  >;

  // Recent memory reads & narrow pre-write reads
  recallRecentMessages(
    scope: DataScope,
    input: {
      conversations: readonly RecentConversationRef[];
      terms: readonly string[];
      from: number;
      to: number;
      limit: number;
    },
    now: number,
  ): Promise<RecentMessageHit[]>;
  getRecentMessage(
    scope: DataScope,
    sourceKind: RecentConversationRef['sourceKind'],
    connectionId: string,
    conversationId: string,
    sourceMessageId: string,
  ): Promise<BackendRecentMessageRow | null>;
  findOpenRecentWindow(
    scope: DataScope,
    sourceKind: RecentConversationRef['sourceKind'],
    connectionId: string,
    conversationId: string,
    threadKey: string,
  ): Promise<BackendRecentWindowRow | null>;
  getRecentWindow(scope: DataScope, windowId: string): Promise<BackendRecentWindowRow | null>;
  getRecentWindowStats(
    scope: DataScope,
    windowId: string,
  ): Promise<{ messages: number; characters: number }>;
  listDueOpenRecentWindows(
    scope: DataScope,
    conversations: readonly RecentConversationRef[],
    idleBefore: number,
    openedBefore: number,
  ): Promise<readonly BackendRecentWindowRow[]>;
  findClaimableRecentWindow(
    scope: DataScope,
    conversations: readonly RecentConversationRef[],
    now: number,
  ): Promise<BackendRecentWindowRow | null>;
  listRecentWindowMessages(
    scope: DataScope,
    windowId: string,
  ): Promise<readonly BackendRecentMessageRow[]>;
  listExpiredRecentMessageIds(
    now: number,
    limit: number,
    scope?: DataScope,
  ): Promise<
    readonly { readonly scope: DataScope; readonly id: number; readonly windowId: string }[]
  >;

  // Recent JSONL reads & narrow pre-write reads
  recallRecentJsonl(
    scope: DataScope,
    input: { ids?: readonly string[]; terms: readonly string[]; limit: number },
  ): Promise<RecentJsonlChunk[]>;
  listRecentMemory(
    scope: DataScope,
    input: { limit: number; cursor?: string; ids?: readonly string[] },
    now: number,
  ): Promise<RecentMemoryPage>;
  getRecentJsonlImportByHash(
    scope: DataScope,
    importKeyHash: string,
  ): Promise<BackendRecentJsonlImportRow | null>;
  getRecentJsonlImportById(
    scope: DataScope,
    id: string,
  ): Promise<BackendRecentJsonlImportRow | null>;
}

// Structural storage-level stats types (cycle-free; structurally identical to @hi-harness/model-usage).

export interface BackendUsageAggregate {
  stage: ModelUsageStage;
  date: string;
  scenario: ModelUsageScenario;
  sessionId: string;
  title: string;
  model: string | null;
  provider: string | null;
  totals: ModelUsageTotals;
}

export interface BackendUsageObservationRow {
  id: string;
  occurredAt: string;
  sequence: number;
  scenario: ModelUsageScenario;
  sessionId: string;
  title: string;
  model: string | null;
  provider: string | null;
  inputTokens: number | null;
  outputTokens: number | null;
  cachedInputTokens: number | null;
  cacheWriteTokens: number | null;
  reasoningOutputTokens: number | null;
  source: ModelUsageSource;
}

export interface BackendPromptCaptureRow {
  id: string;
  observationId: string;
  source: PromptCaptureSource;
  capturedAt: string;
  sections: PromptCaptureSummary['sections'];
  body: Uint8Array;
}

/** ModelUsage + PromptCapture reads & narrow pre-write checks for `stats-planner`. */
export interface StatsBackendReader {
  accountTotals(
    context: RequestContext,
    start: string,
    end: string,
  ): Promise<Record<ModelUsageSource, BackgroundBudgetUsage>>;
  operations(
    context: RequestContext,
    start: string,
    end: string,
    filters: Pick<ModelUsageOperationQuery, 'scenario' | 'sessionId' | 'stage'>,
  ): Promise<{ items: ModelUsageOperation[]; hasMore: boolean }>;
  aggregate(
    context: RequestContext,
    start: string,
    end: string,
    utcOffsetMinutes: number,
    filter?: { source?: ModelUsageSource; allAgents?: boolean },
  ): Promise<BackendUsageAggregate[]>;
  getUsageObservation(scope: DataScope, id: string): Promise<BackendUsageObservationRow | null>;
  getPromptCapture(
    context: RequestContext,
    id: string,
    expiryCutoff: string,
  ): Promise<BackendPromptCaptureRow | null>;
  getPromptCaptureEnabledAt(context: RequestContext): Promise<string | null>;
  listPromptCaptureEvictionIds(
    scope: DataScope,
    maxTotalBytes: number,
    maxEntries: number,
  ): Promise<readonly string[]>;
  listPromptCaptureMetadata?(
    scope: DataScope,
    expiryCutoff: string,
  ): Promise<
    readonly { readonly id: string; readonly capturedAt: string; readonly bytes: number }[]
  >;
}

export interface StorageBackendReader extends MaxSeqReader {
  readonly records: RecordBackendReader;
  readonly accounts: AccountBackendReader;
  readonly planning: PlanningBackendReader;
  readonly memory: MemoryBackendReader;
  readonly stats: StatsBackendReader;
  /**
   * Optional per-stream change counter (e.g. SQLite `PRAGMA data_version`) used by
   * `PrimaryReadGateway` in non-exclusive mode to detect out-of-process writes.
   */
  dataVersion?(streamKey: StreamKey): Promise<number>;
}

/**
 * Engine-agnostic backend contract.
 * Intentionally excludes 2PC (`prepare`/`commit`/`rollback`) and cross-engine migration ports.
 */
export interface StorageBackend {
  readonly id: string;
  readonly format: string;
  readonly formatVersion: number;
  readonly capabilities: StorageBackendCapabilities;
  readonly reader: StorageBackendReader;
  readonly writer: StorageBackendWriter;
  health(): Promise<StorageBackendHealth>;
  close(): Promise<void>;
}

export interface StorageBackendOpenContext {
  readonly instanceId: string;
  readonly rootDir: string;
  readonly format: string;
  readonly formatVersion: number;
  readonly exclusive?: boolean;
  /** When true, fail closed if the target database does not already exist on disk instead of creating an empty one. */
  readonly existingOnly?: boolean;
  readonly options?: Readonly<Record<string, unknown>>;
}

export interface StorageBackendFactory {
  open(context: StorageBackendOpenContext): Promise<StorageBackend>;
}

export interface StorageFormatRegistration {
  readonly format: string;
  readonly formatVersion: number;
  readonly type?: StorageInstanceType;
  readonly displayName?: string;
  /** When false, the format may mount existing instances (e.g. legacy sqlite@1) but cannot be newly created via the control plane. Defaults to true. */
  readonly creatable?: boolean;
  readonly factory: StorageBackendFactory;
}
