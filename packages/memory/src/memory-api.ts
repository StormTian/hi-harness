import type {
  DataScope,
  JsonValue,
  MemoryDateRange,
  MemoryEntityType,
  MemoryFactStatus,
  MemoryPredicate,
  RequestContext,
} from '@hi-harness/contracts';

export type MemoryIndexKind = 'vector' | 'graph';
export type MemoryIndexState = 'pending' | 'processing' | 'ready' | 'failed' | 'disabled';
export interface StoredMemoryIndexStatus {
  state: MemoryIndexState;
  indexedRevision?: number;
  indexVersion?: string;
  reason?: string;
}
export interface StoredMemoryIndex {
  keyword: StoredMemoryIndexStatus;
  vector: StoredMemoryIndexStatus;
  graph: StoredMemoryIndexStatus;
}
export interface StoredMemoryChunk {
  chunkId: string;
  content: string;
  sourceSpan: { start: number; end: number };
  headingPath: readonly string[];
  /** Context for split structures, never inserted into content/sourceSpan. */
  contextText?: string;
  /** Already tokenized by Memory; all columns use the same versioned tokenizer. */
  searchText: string;
  /** Title and heading tokens receive their own FTS weight, without changing body text. */
  searchTitle?: string;
}
export interface StoredMemoryDocument {
  memoryId: string;
  revision: number;
  status: 'active' | 'deleted';
  /** Canonical user-facing document fields, including content/source/format/chunking. */
  document: JsonValue | null;
  contentHash: string | null;
  createdAt: string;
  updatedAt: string;
  index: StoredMemoryIndex;
}
export interface StoredMemoryReceipt {
  memoryId: string;
  operationId: string;
  revision: number;
  status: 'accepted' | 'deleted';
  index?: StoredMemoryIndex;
}
export interface StoreMemoryInput {
  memoryId: string;
  operationId: string;
  expectedRevision: number | null;
  /** Canonical hash includes requested content and metadata, not generated chunk IDs. */
  requestHash: string;
  contentHash: string;
  document: JsonValue;
  chunks: readonly StoredMemoryChunk[];
  keywordVersion: string;
  vectorProfile: string | null;
  graphProfile: string | null;
  /** Default for scopes without an explicit graph preference. */
  graphDefaultEnabled?: boolean;
  /** The writer opted this revision out of the graph; profile changes never re-enqueue it. */
  graphNotRequested: boolean;
}
export interface MemorySearchFilter {
  goalId?: string;
  sourceKinds?: readonly string[];
  excludeSourceKinds?: readonly string[];
  tags?: readonly string[];
  /** Caller-supplied document classification. Missing types includes unclassified documents. */
  types?: readonly string[];
}
export interface StoredMemoryHit {
  memoryId: string;
  revision: number;
  document: JsonValue;
  chunk: StoredMemoryChunk;
}
export interface StoredMemoryVectorHit extends StoredMemoryHit {
  segmentId: string;
  sourceSpan?: { start: number; end: number };
  vector: readonly number[];
}
/** strong 键可跨资料连接；local 键只在同一资料内有效。 */
export interface StoredMemoryEntityRef {
  key: string;
  name: string;
  type: MemoryEntityType;
  subtype: string;
  identity: 'strong' | 'local';
}
export interface StoredMemoryFact {
  factId: string;
  chunkId: string;
  statement: string;
  predicate: MemoryPredicate;
  subject: StoredMemoryEntityRef;
  object?: StoredMemoryEntityRef;
  value?: string;
  polarity: 'affirmed' | 'negated' | 'uncertain';
  status: MemoryFactStatus;
  condition?: string;
  time?: { literal: string; range?: MemoryDateRange };
  mentionedAt?: string;
  /** 同一资料版本内、被本事实明确引为原因的事实。方向：结果 → 原因。 */
  causes: readonly string[];
  /** 文档级 UTF-16 坐标。 */
  quotes: readonly { start: number; end: number; text: string }[];
  /** statement 的向量；与当前 Embedding profile 绑定，未配置时缺省。 */
  vector?: readonly number[];
}
/** Entity pairs are stored with leftKey < rightKey. */
export interface StoredMemoryLinks {
  entities: readonly { leftKey: string; rightKey: string; verdict: 'same' | 'different' }[];
  facts: readonly { effectFact: string; causeFact: string; verdict: 'causal' | 'not_causal' }[];
}
export interface StoredMemoryFactHit extends StoredMemoryHit {
  fact: StoredMemoryFact;
}
export interface MemoryIndexJob {
  jobId: string;
  kind: MemoryIndexKind;
  backgroundPauseReason?: import('@hi-harness/contracts').BackgroundPauseReason;
  profile: string;
  claimToken: string;
  context: RequestContext;
  memoryId: string;
  revision: number;
  document: JsonValue;
  chunks: readonly StoredMemoryChunk[];
}
export interface MemoryJobResult {
  vectors?: readonly {
    chunkId: string;
    segmentId?: string;
    sourceSpan?: { start: number; end: number };
    vector: readonly number[];
  }[];
  graph?: readonly StoredMemoryFact[];
}
export interface MemoryStore {
  upsert(context: RequestContext, input: StoreMemoryInput): Promise<StoredMemoryReceipt>;
  remove(
    context: RequestContext,
    input: {
      memoryId: string;
      operationId: string;
      expectedRevision: number;
      requestHash: string;
    },
  ): Promise<StoredMemoryReceipt>;
  listDocuments(
    scope: DataScope,
    filter: MemorySearchFilter,
    query: string,
    limit: number,
    cursor?: string,
  ): Promise<readonly StoredMemoryDocument[]>;
  browseGraph(
    scope: DataScope,
    profile: string,
    filter: MemorySearchFilter,
    query: string,
    limit: number,
  ): Promise<readonly StoredMemoryFactHit[]>;
  get(scope: DataScope, memoryId: string): Promise<StoredMemoryDocument | null>;
  chunks(scope: DataScope, memoryId: string): Promise<readonly StoredMemoryChunk[]>;
  keywordSearch(
    scope: DataScope,
    terms: readonly string[],
    filter: MemorySearchFilter,
    limit: number,
  ): Promise<readonly StoredMemoryHit[]>;
  /** Visit each segment or return an array. Reject overflow in either mode. */
  vectorCandidates(
    scope: DataScope,
    profile: string,
    filter: MemorySearchFilter,
    limit: number,
    visit?: (hit: StoredMemoryVectorHit) => void,
  ): Promise<readonly StoredMemoryVectorHit[]>;
  /** Refuses over-capacity reads; recall walks the bounded fact set in memory. */
  graphCandidates(
    scope: DataScope,
    profile: string,
    filter: MemorySearchFilter,
    limit: number,
  ): Promise<readonly StoredMemoryFactHit[]>;
  /** Maintenance decisions for this scope and graph profile. */
  memoryLinks(scope: DataScope, profile: string): Promise<StoredMemoryLinks>;
  /** Upserts maintenance decisions; a later decision for the same pair replaces the earlier one. */
  recordMemoryLinks(scope: DataScope, profile: string, links: StoredMemoryLinks): Promise<void>;
  /** Chunks whose fact or source local date falls in [from,to), newest first, at most limit. */
  timeCandidates(
    scope: DataScope,
    window: Pick<MemoryDateRange, 'from' | 'to'>,
    filter: MemorySearchFilter,
    limit: number,
  ): Promise<readonly StoredMemoryHit[]>;
  configureProfiles(profiles: { vector: string | null; graph: string | null }): Promise<void>;
  graphEnabled(scope: DataScope, defaultEnabled: boolean): Promise<boolean>;
  setGraphEnabled(scope: DataScope, enabled: boolean): Promise<void>;
  recoverJobs(): Promise<void>;
  claimJob(
    kind: MemoryIndexKind,
    profile: string,
    graphDefaultEnabled?: boolean,
    excludedAccounts?: readonly { tenantId: string; accountId: string }[],
  ): Promise<MemoryIndexJob | null>;
  /** Return an unexecuted claim to pending without turning a budget wait into a failure. */
  deferJob(job: MemoryIndexJob, reason: string): Promise<boolean>;
  /** Clear the previous admission pause of a still-current claim. */
  clearBackgroundPause?(job: MemoryIndexJob): Promise<boolean>;
  /** Claims up to `limit` compatible single-chunk followers of an already claimed graph job. */
  claimGraphBatch?(
    anchor: MemoryIndexJob,
    limit: number,
    maxContentBytes: number,
    graphDefaultEnabled?: boolean,
  ): Promise<readonly MemoryIndexJob[]>;
  completeJob(job: MemoryIndexJob, result: MemoryJobResult): Promise<boolean>;
  failJob(job: MemoryIndexJob, reason: string, outcome?: 'failed' | 'skipped'): Promise<boolean>;
  jobCounts(
    scope: DataScope,
    kind?: MemoryIndexKind,
    profile?: string,
  ): Promise<{ pending: number; processing: number; failed: number }>;
  graphReadyCount(scope: DataScope, profile: string): Promise<number>;
  graphFailures(
    scope: DataScope,
    profile: string,
  ): Promise<readonly import('@hi-harness/contracts').MemoryGraphFailure[]>;
  retryFailedGraph(
    scope: DataScope,
    profile: string,
    graphDefaultEnabled?: boolean,
  ): Promise<number>;
}
