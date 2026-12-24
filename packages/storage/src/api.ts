import type { EventTarget } from '@hi-harness/contracts';
import type {
  ConversationRun,
  DeviceGrantSource,
  DevicePlatform,
  DiagnosticRange,
  RequestContext,
  EventRecord,
  EventSearchQuery,
  AccountRequestContext,
  DataScope,
  JsonValue,
  Goal,
  GoalSession,
  Page,
  PageQuery,
  Task,
  GoalPatch,
  TaskOwner,
  TaskPatch,
  GoalProgress,
} from '@hi-harness/contracts';

export interface SqliteStorageOptions {
  /** 可信启动配置提供的绝对目录，库文件固定为 db/pa.sqlite。 */
  dataRoot: string;
  databasePath?: string;
  /** Explicit ownership for pre-isolation release databases. Never inferred from a request. */
  legacyScope?: DataScope;
  legacyWorkspaceId?: string;
  /** Explicit startup policy when legacy single-file `pa.sqlite` exists without `db.json`. */
  legacyV1Policy?: 'migrate' | 'ignore' | 'fail';
  /** Runtime queue ownership: only one service process may dispatch from this database. */
  exclusive?: boolean;
}

/** Goal 与事件共用同一数据库、生命周期和操作队列。 */
export interface SqliteStorageHandle extends StorageService {
  /** Scoped point read, without opening a write transaction. */
  readRecordValue(
    context: RequestContext,
    collection: string,
    id: string,
    signal?: AbortSignal,
  ): Promise<JsonValue | undefined>;
  /** Service identity records; never exposed through Agent KV or plugin hooks. */
  accounts: AccountStore;
  goals: GoalStore;
  tasks: TaskStore;
  goalProgress: GoalProgressStore;
  readHistory(
    context: RequestContext,
    query: import('@hi-harness/contracts').ConversationHistoryQuery,
    startedAt?: number,
  ): Promise<JsonValue>;
  databasePath: string;
  schemaVersion: number;
  startup: 'initialized' | 'migrated' | 'ready';
  close(): Promise<void>;
}
export interface StoredAccount {
  tenantId: string;
  accountId: string;
  username: string;
  passwordHash: string | null;
  externalProvider?: string | null;
  externalSubject?: string | null;
  createdAt: string;
}
export interface StoredDeviceGrant {
  deviceId: string;
  tenantId: string;
  accountId: string;
  platform: DevicePlatform;
  deviceName: string;
  grantSource: DeviceGrantSource;
  createdAt: string;
  lastSeenAt: string;
  revokedAt: string | null;
}
export interface StoredLoginSession {
  tokenHash: string;
  tenantId: string;
  accountId: string;
  expiresAt: string;
  deviceId?: string | null;
}
export interface StoredSessionLookup {
  account: StoredAccount;
  device: StoredDeviceGrant | null;
}
export interface AccountStore {
  currentGuestId(tenantId: string): Promise<string>;
  claimGuest(
    account: StoredAccount,
    guest: { tenantId: string; accountId: string },
    registration: boolean,
  ): Promise<StoredAccount>;
  create(account: StoredAccount): Promise<boolean>;
  find(username: string): Promise<StoredAccount | null>;
  findExternal(provider: string, subject: string): Promise<StoredAccount | null>;
  get(tenantId: string, accountId: string): Promise<StoredAccount | null>;
  list(): Promise<StoredAccount[]>;
  displayName(tenantId: string, accountId: string): Promise<string | null>;
  avatarDataUrl(tenantId: string, accountId: string): Promise<string | null>;
  setAvatar(tenantId: string, accountId: string, dataUrl: string): Promise<void>;
  /** When expected is supplied, replace only that existing value atomically. */
  setDisplayName(
    tenantId: string,
    accountId: string,
    displayName: string,
    expected?: string,
  ): Promise<void>;
  createSession(
    session: StoredLoginSession,
    now: string,
    passwordHash: string | null,
  ): Promise<boolean>;
  createDeviceSession(input: {
    grant: Omit<StoredDeviceGrant, 'deviceId' | 'revokedAt'> & { deviceId?: string };
    session: Omit<StoredLoginSession, 'deviceId'>;
    now: string;
    expectedPasswordHash?: string | null;
  }): Promise<StoredDeviceGrant | null>;
  changePassword(input: {
    expectedPasswordHash: string;
    passwordHash: string;
    session: StoredLoginSession;
    now: string;
  }): Promise<boolean>;
  session(tokenHash: string, now: string): Promise<StoredAccount | null>;
  sessionWithDevice(tokenHash: string, now: string): Promise<StoredSessionLookup | null>;
  revokeSession(tokenHash: string): Promise<void>;
  listDeviceGrants(tenantId: string, accountId: string): Promise<StoredDeviceGrant[]>;
  getDeviceGrant(
    tenantId: string,
    accountId: string,
    deviceId: string,
  ): Promise<StoredDeviceGrant | null>;
  touchDeviceGrant(
    tenantId: string,
    accountId: string,
    deviceId: string,
    lastSeenAt: string,
  ): Promise<void>;
  revokeDeviceGrant(
    tenantId: string,
    accountId: string,
    deviceId: string,
    revokedAt: string,
  ): Promise<boolean>;
}
export interface StoredRecord<T> {
  id: string;
  revision: number;
  value: T;
}
/** Scheduler startup projection; never includes instruction or the frozen delivery body. */
export interface ScheduleTiming {
  scheduleId: string;
  state: string;
  nextFireAt: string | null;
  pendingAt: number | null;
  parked: boolean;
  target: EventTarget | null;
}
export interface StoredScheduleQuery extends PageQuery {
  ownerPrincipalId: string;
  state?: string;
  goalId?: string;
  groupForDisplay?: boolean;
}
/** Historical message IDs can repeat, even within the same conversation. */
export const conversationMessageKey = (conversationId: string, seq: number): string =>
  JSON.stringify([conversationId, seq]);

/** Rows retain their insertion order. A message range within one conversation follows seq. */
export type ConversationRowQuery =
  | { kind: 'creations'; conversationIds: readonly string[] }
  | {
      kind: 'views';
      main?: boolean;
      recentSidechats?: {
        before?: { createdAt: string; id: string };
        onlyId?: string;
        archived?: boolean;
      };
      goalId?: string;
      history?: { nativeSessionId: string; profileId: string };
      limit?: number;
    }
  | {
      kind: 'messages';
      conversationId?: string;
      messageId?: string;
      afterSeq?: number;
      throughSeq?: number;
      latest?: boolean;
      limit?: number;
      sourceRef?: string;
      originRunId?: string;
      steeringRunId?: string;
      requestRunId?: string;
      replyRunId?: string;
      requestId?: string;
      human?: boolean;
      latestHumanAt?: boolean;
      eventDecision?: boolean;
      outputReview?: boolean;
      excludeTranscriptOnly?: boolean;
      cardResponses?: boolean;
      cardResponseRunIds?: readonly string[];
      from?: string;
      to?: string;
      /** Also include these message IDs when filtering by time (diagnostic evidence). */
      messageIds?: readonly string[];
    }
  | {
      kind: 'work';
      conversationId?: string;
      unfinished?: boolean;
      nonterminal?: boolean;
      /** Unknown executions, including settled turns with an unconfirmed run. */
      unresolvedOutcome?: boolean;
      /** Work that can exclude triggers or runs from the current turn's reconstructed history. */
      historyExceptionsAfter?: string;
      latest?: boolean;
      limit?: number;
      messageIds?: readonly string[];
      runIds?: readonly string[];
      clientMessageId?: string;
      schedule?: { id: string; before?: string };
      /** Include matching message/run IDs, nonterminal turns and the conversation's latest turn. */
      windowMessageIds?: readonly string[];
      from?: string;
      to?: string;
    }
  | { kind: 'deliveries'; conversationId?: string; messageIds?: readonly string[]; limit?: number }
  | {
      kind: 'runs';
      conversationId?: string;
      /** Include these runs plus indexed runs without an associated turn in this conversation. */
      includeRunIds?: readonly string[];
    }
  | { kind: 'changes'; after: number; limit: number };

export type DiagnosticCollection =
  | 'events'
  | 'event_batches'
  | 'event_deliveries'
  | 'conversation-run-details';

export type OutputIndexQuery =
  | { kind: 'duplicate'; fingerprint: string; runId?: string }
  | { kind: 'children'; parent: string; after: string }
  | { kind: 'history'; item: string }
  | { kind: 'attention' }
  | { kind: 'pendingText' }
  | { kind: 'textByRun'; runIds: readonly string[] }
  | { kind: 'resume'; after: string };

export interface StorageTransaction {
  /** Ownership-only keys for channel cleanup. Interceptors still govern each delete. */
  channelGroupIds(
    collection: 'channel_checkpoints' | 'channel_sync',
    principalId: string,
    connectionId: string,
  ): AsyncIterable<string>;
  /** Runtime queue projections: no event or frozen delivery body is loaded. */
  eventInboxTargets(query: PageQuery): Promise<Page<{ key: string; target: EventTarget }>>;
  eventInboxPage(
    query: PageQuery & { target: EventTarget; through?: string; actionOnly?: boolean },
  ): Promise<Page<StoredRecord<EventInboxMetadata>>>;
  eventDeliveryPage(
    query: PageQuery & { state?: 'queued' | 'pending'; target?: EventTarget; eventId?: string },
  ): Promise<Page<EventDeliveryMetadata>>;
  eventOutstanding(eventId: string): Promise<'queued' | 'pending' | null>;
  diagnosticRows<T>(
    collection: DiagnosticCollection,
    range: DiagnosticRange,
  ): AsyncIterable<StoredRecord<T>>;
  outputReservations(principal: string, since: string, except: string): Promise<string[]>;
  outputIds(principal: string, query: OutputIndexQuery): Promise<string[]>;
  activeFollowups<T>(principal: string, conversationId: string): Promise<StoredRecord<T>[]>;
  followupStatus(
    principal: string,
    ids: readonly string[],
    pluginId: string,
    ideaId: string,
    legacy: boolean,
  ): Promise<{ id: string; state: string; goalId?: string }[]>;
  conversationRows<T>(query: ConversationRowQuery): Promise<StoredRecord<T>[]>;
  /** Reads the last stored seq from its index. Empty conversations start at zero. */
  lastConversationMessageSeq(conversationId: string): Promise<number>;
  /** The Run portion of each detail row for cold context preparation, in input order. */
  getConversationRuns(ids: readonly string[]): Promise<StoredRecord<ConversationRun>[]>;
  /** Batch read in input order, omitting missing IDs. */
  getMany<T>(collection: string, ids: readonly string[]): Promise<StoredRecord<T>[]>;
  /** Omitted when a read interceptor can change the visible memory type or eligibility. */
  wikiPage?(query: {
    type?: string;
    offset: number;
    limit: number;
    superseded: string[];
    includeCounts?: boolean;
  }): Promise<{
    ids: string[];
    counts: { type: string; count: number }[];
  }>;
  searchEvents(query: EventSearchQuery): Promise<Page<StoredRecord<EventRecord>>>;
  listScheduleTiming(query: StoredScheduleQuery): Promise<Page<ScheduleTiming>>;
  listSchedules<T>(query: StoredScheduleQuery): Promise<Page<StoredRecord<T>>>;
  /** True only when a previously read record is still reusable at this revision. */
  canReuse(collection: string, id: string, revision: number): Promise<boolean>;
  get<T>(collection: string, id: string): Promise<StoredRecord<T> | null>;
  /**
   * Read a JSON-serializable projection as an independent value. Use a stable, synchronous,
   * pure selector depending only on the record and key; return null for a missing item.
   */
  getItem<T, R>(
    collection: string,
    id: string,
    selector: (value: T, key: string) => R,
    key: string,
  ): Promise<StoredRecord<R> | null>;
  list<T>(collection: string, query: PageQuery): Promise<Page<StoredRecord<T>>>;
  delete(collection: string, id: string): Promise<void>;
  put<T>(
    collection: string,
    input: { id: string; expectedRevision: number | null; value: T },
  ): Promise<StoredRecord<T>>;
  appendOutbox(input: { id: string; destination: string; payload: JsonValue }): Promise<void>;
}
export interface EventInboxMetadata {
  group?: { batchId: string; index: number };
  eventId: string;
  target: EventTarget;
  tag: 'do' | 'wait';
  enqueuedAt: string;
}
export interface EventDeliveryMetadata {
  id: string;
  target: EventTarget;
  state: 'queued' | 'pending';
}
export interface StorageTransactionOptions {
  /** Logical record stream for per-stream transaction serialization (`'main'` default, or `'events'`). */
  readonly stream?: 'main' | 'events';
}

export interface StorageService {
  readHistory?(
    context: RequestContext,
    query: import('@hi-harness/contracts').ConversationHistoryQuery,
    startedAt?: number,
  ): Promise<JsonValue>;
  accountTransaction<T>(
    context: AccountRequestContext,
    operation: (transaction: StorageTransaction) => Promise<T>,
  ): Promise<T>;
  transaction<T>(
    context: RequestContext,
    operation: (transaction: StorageTransaction) => Promise<T>,
    options?: StorageTransactionOptions,
  ): Promise<T>;
}

/** 保留既有导出名，结构统一由 contracts 定义。 */
export type GoalRecord = Goal;

/** All domain storage uses the same trusted tenant/account/Agent scope. */
export type GoalStorageScope = DataScope;

export interface CreateStoredGoalInput {
  /** Trusted product operation identity; repeated confirmation returns the same Goal. */
  operationId?: string;
  domain?: string | null;
  ownerPrincipalId: string;
  title: string;
  description: string;
  kind: Goal['kind'];
  homeConversationId: string;
  doneWhen?: readonly string[];
  rules?: readonly string[];
}

export type { StringListEdit } from '@hi-harness/contracts';

export interface UpdateStoredGoalInput {
  /** Set by the agent tool, never by a model argument. */
  requireCompletionEvidence?: true;
  goalId: string;
  expectedRevision: number;
  patch: Omit<GoalPatch, 'rules'> & {
    /** A revision-checked form can replace the whole list in one transaction. */
    rules?: NonNullable<GoalPatch['rules']> | { set: readonly string[] };
  };
  /** Latest report observed by the host before file verification. Null means no report. */
  checkedReport?: string | null;
}

export type GoalUpdateResult =
  | { status: 'updated'; goal: GoalRecord }
  | { status: 'not_found' }
  | { status: 'conflict' }
  /** 状态流转不允许，例如从终态改回 active。 */
  | {
      status: 'invalid_transition';
      reason?: 'unfinished_tasks' | 'update_required' | 'definition_changed';
    }
  | InvalidItemNumber;

export interface ListStoredGoalsQuery {
  /** Trusted reader; omit for internal scope-wide maintenance queries. */
  visibleToPrincipal?: string;
  limit: number;
  cursor?: string;
  filter?: { states?: readonly Goal['state'][] | 'all' };
}

export interface GoalStore {
  getByOperation(
    scope: GoalStorageScope,
    owner: string,
    operationId: string,
  ): Promise<GoalRecord | null>;
  versions(
    scope: GoalStorageScope,
    principalId: string,
  ): { goalsVersion: string; tasksVersion: string };
  create(scope: GoalStorageScope, input: CreateStoredGoalInput): Promise<GoalRecord>;
  /** Goal and the owner's post-create count in one transaction. Includes all states and domains. */
  createWithCount(
    scope: GoalStorageScope,
    input: CreateStoredGoalInput,
  ): Promise<{ goal: GoalRecord; goalCount: number }>;
  /** Return the same operation's Goal on retry, or null if another Goal already exists. */
  createFirst(
    scope: GoalStorageScope,
    input: CreateStoredGoalInput & { operationId: string },
  ): Promise<GoalRecord | null>;
  get(scope: GoalStorageScope, goalId: string): Promise<GoalRecord | null>;
  getBySession(scope: GoalStorageScope, goalSessionId: string): Promise<GoalRecord | null>;
  list(scope: GoalStorageScope, query: ListStoredGoalsQuery): Promise<Page<GoalRecord>>;
  /** 字段级修改；省略字段保留，数组使用序号操作，语义变化递增 generation，状态变化不递增。 */
  update(scope: GoalStorageScope, input: UpdateStoredGoalInput): Promise<GoalUpdateResult>;
  getSession(scope: GoalStorageScope, goalId: string): Promise<GoalSession | null>;
}

export interface CreateStoredTaskInput {
  /** Trusted tool invocation identity. Omit for independent manual creates. */
  operationId?: string;
  /** 归属二选一，由宿主按调用来源绑定；Agent 不指定。 */
  owner: TaskOwner;
  /** 省略时按 agent 处理：已有调用都是 Agent 推进的待办。 */
  worker?: Task['worker'];
  title: string;
  description: string;
  doneWhen?: readonly string[];
  dependsOn?: readonly string[];
  /** ISO 8601 带偏移；省略或 null 表示不设警戒线。 */
  checkAt?: string | null;
  /** ISO 8601 带偏移；省略或 null 表示没有硬死线。 */
  dueAt?: string | null;
}
export interface ListStoredTasksQuery extends PageQuery {
  needsMe?: boolean;
  groupTotals?: boolean;
  conversationOwnedOnly?: boolean;
  unfinished?: boolean;
  /** Trusted reader; omit for internal scope-wide maintenance queries. */
  visibleToPrincipal?: string;
  /** 只列该 Goal 下的任务。 */
  goalId?: string;
  /** 只列该会话下的任务。 */
  conversationId?: string;
  worker?: Task['worker'];
  state?: Task['state'];
}
export interface UpdateStoredTaskInput {
  taskId: string;
  expectedRevision: number;
  patch: TaskPatch;
}
/** 数组编辑的序号超出 expectedRevision 对应的列表。 */
type InvalidItemNumber = { status: 'invalid_item_number' };
/** 依赖须是同一 Goal 内的其他任务，且不能成环。 */
type InvalidDependency = { status: 'invalid_dependency' };
export type TaskCreateResult =
  | { status: 'created'; task: Task; replayed?: true }
  | { status: 'conflict' }
  | { status: 'not_found' }
  | InvalidDependency;
export type TaskEditResult =
  | { status: 'invalid_transition' }
  | { status: 'updated'; task: Task }
  | { status: 'not_found' }
  | { status: 'conflict' }
  | InvalidDependency
  | InvalidItemNumber;
export interface DeleteStoredTaskInput {
  includeDependents?: boolean;
  taskId: string;
  expectedRevision: number;
}
export type TaskDeleteResult =
  | { status: 'deleted'; dependents?: Pick<Task, 'taskId' | 'dependsOn'>[] }
  | { status: 'not_found' }
  | { status: 'conflict' };
/**
 * 只需要时间与归属的轻量投影：Goal 临期索引和到期巡检都用它，
 * 避免加载 description 与 blocked_by 子查询。
 */
export interface TaskTiming {
  taskId: string;
  goalId: string | null;
  conversationId: string | null;
  worker: Task['worker'];
  title: string;
  checkAt: string | null;
  dueAt: string | null;
}

export interface TaskStore {
  dueGoals(
    scope: GoalStorageScope,
    principalId: string,
    now: string,
    limit: number,
  ): Promise<{ goalId: string; title: string; human: number; agent: number }[]>;
  counts(
    scope: GoalStorageScope,
    principalId: string,
    goalId?: string,
  ): Promise<import('@hi-harness/contracts').TaskGroupCount[]>;
  countOpen(
    scope: GoalStorageScope,
    principalId: string,
    worker: Task['worker'],
    owner: TaskOwner,
  ): Promise<{ current: number; total: number | null }>;
  respondConfirmation(
    scope: GoalStorageScope,
    input: import('@hi-harness/contracts').TaskConfirmationReply & {
      taskId: string;
      principalId: string;
    },
  ): Promise<
    | { status: 'saved'; receipt: import('@hi-harness/contracts').TaskConfirmationReceipt }
    | { status: 'not_found' | 'conflict' | 'invalid_transition' | 'invalid_input' }
  >;
  getConfirmationReceipt(
    scope: GoalStorageScope,
    confirmationId: string,
    principalId: string,
  ): Promise<import('@hi-harness/contracts').TaskConfirmationReceipt | null>;
  pendingConfirmations(
    scope: GoalStorageScope,
    principalId: string,
  ): Promise<import('@hi-harness/contracts').TaskConfirmationReceipt[]>;
  markConfirmationDelivered(scope: GoalStorageScope, confirmationId: string): Promise<void>;

  create(
    scope: GoalStorageScope,
    input: CreateStoredTaskInput,
    callingPrincipal?: string,
  ): Promise<TaskCreateResult>;
  get(scope: GoalStorageScope, taskId: string): Promise<Task | null>;
  /** 列出指定 Goal 下的任务，含 done；游标按看板顺序续页。 */
  list(scope: GoalStorageScope, goalId: string, query: PageQuery): Promise<Page<Task>>;
  /** 按主体列出任务；可按归属、驱动者、状态过滤。按未完成、人类驱动、新建优先排序。 */
  listAll(scope: GoalStorageScope, query: ListStoredTasksQuery): Promise<Page<Task>>;
  /** Bounded lightweight pages ordered by task ID; no description or dependency reads. */
  listTiming(
    scope: GoalStorageScope,
    query: { state?: Task['state'] | Task['state'][]; limit?: number; cursor?: string },
  ): Promise<Page<TaskTiming>>;
  update(
    scope: GoalStorageScope,
    input: UpdateStoredTaskInput,
    callingPrincipal?: string,
  ): Promise<TaskEditResult>;
  /** 同时从其他任务的 dependsOn 移除该任务，被修改的任务递增 revision。 */
  delete(
    scope: GoalStorageScope,
    input: DeleteStoredTaskInput,
    callingPrincipal?: string,
  ): Promise<TaskDeleteResult>;
}

export interface AppendGoalProgressInput {
  subject: GoalProgress['subject'];
  /** 宿主稳定操作标识，用于同一调用的重投去重，不由模型生成。 */
  operationId: string;
  summary: string;
  content: string;
  actor: GoalProgress['actor'];
  runId?: string;
  evidenceRefs?: readonly string[];
  card?: GoalProgress['card'];
  /** Write metadata atomically with the progress record. */
  meta?: import('@hi-harness/contracts').ProgressMetaV1;
  /** Allow evidence retries to return an existing entry when the body differs. */
  allowChangedPayloadOnDuplicate?: boolean;
  /** Commit hidden attachments only when the progress entry is created. */
  pendingArtifacts?: readonly { id: string; record: JsonValue }[];
}
export type AppendGoalProgressResult =
  | {
      status: 'created' | 'duplicate';
      progress: GoalProgress;
      meta?: import('@hi-harness/contracts').ProgressMetaV1 | null;
      used: number;
    }
  | { status: 'conflict' }
  | { status: 'quota_exceeded'; used: number }
  | { status: 'not_found' }
  | { status: 'task_not_found' };
export interface ProgressRecordWithMeta {
  progress: GoalProgress;
  seq: number;
  meta: import('@hi-harness/contracts').ProgressMetaV1 | null;
  taskTitle?: string;
}
export interface FeedProgressV2Query {
  /** Limit history and incremental updates to this goal in the caller's scope. */
  goalId?: string;
  cursor?: string;
  /** Local IANA time zone. Invalid values fall back to UTC. */
  timezone?: string;
  /** Maximum active days per page. Defaults to two. */
  days?: number;
  /** Page size defaults to 30 and is capped at 100. */
  limit?: number;
  /** Fetch later insertions, including backdated records. */
  afterSeq?: number;
}
export interface FeedProgressV2Result {
  /** All matching reports in the first goal-scoped history snapshot, before pagination. */
  totalCount?: number;
  items: ProgressRecordWithMeta[];
  nextCursor?: string;
  latestSeq: number;
  hasMoreNewer?: boolean;
}
export type GoalTimelineScope = 'all' | 'goal_only' | 'legacy_only';
export type GoalTimelinePage = Page<GoalProgress> & {
  scopeApplied?: GoalTimelineScope;
  hasLegacy?: boolean;
};
export interface GoalProgressQuota {
  since: string;
  limit: number;
}
/** 只追加，不提供修改或删除。 */
export interface GoalProgressStore {
  append(
    scope: GoalStorageScope,
    input: AppendGoalProgressInput,
    quota?: GoalProgressQuota,
  ): Promise<AppendGoalProgressResult>;
  /** 按记录顺序倒序分页，游标基于 seq。 */
  list(
    scope: GoalStorageScope,
    subject: GoalProgress['subject'],
    query: PageQuery,
  ): Promise<Page<GoalProgress>>;
  /** Check the publication limit in the write transaction. */
  /** The default scope includes legacy history. Goal-only excludes task entries. */
  timeline(
    scope: GoalStorageScope,
    subject: GoalProgress['subject'],
    query: PageQuery & { scope?: GoalTimelineScope; ownerId?: string },
  ): Promise<GoalTimelinePage>;
  /** Read metadata in bulk to avoid per-entry lookups. */
  getMetaByIds?(
    scope: GoalStorageScope,
    progressIds: readonly string[],
  ): Promise<ReadonlyMap<string, import('@hi-harness/contracts').ProgressMetaV1>>;
  /** 当前用户的全部汇报；subjectTitle 随查询返回。 */
  feed(scope: GoalStorageScope, ownerId: string, query: PageQuery): Promise<Page<GoalProgress>>;
  /** Page by recorded time and sequence, tolerating malformed metadata. */
  feedV2(
    scope: GoalStorageScope,
    ownerId: string,
    query?: FeedProgressV2Query,
  ): Promise<FeedProgressV2Result>;
  /** Read one entry and its metadata within the current scope. */
  getById(
    scope: GoalStorageScope,
    ownerId: string,
    progressId: string,
  ): Promise<ProgressRecordWithMeta | null>;
  /** Retrieve the existing operation and metadata for deduplication. */
  getByOperation(
    scope: GoalStorageScope,
    operationId: string,
  ): Promise<ProgressRecordWithMeta | null>;
  /** Restrict task history to the current scope and optional goal. */
  listByTask(
    scope: GoalStorageScope,
    ownerId: string,
    taskId: string,
    query: PageQuery & { goalId?: string },
  ): Promise<Page<ProgressRecordWithMeta>>;
  /** 对象自 since（含）起的汇报数，用于发布配额。 */
  countSince(
    scope: GoalStorageScope,
    subject: GoalProgress['subject'],
    since: string,
  ): Promise<number>;
}
