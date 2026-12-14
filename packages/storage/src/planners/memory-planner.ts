import { createHash, randomUUID } from 'node:crypto';
import {
  ApplicationError,
  assertDataScope,
  isBackgroundPauseReason,
  type BackgroundPauseReason,
  type ClaimRecentWindowInput,
  type DataScope,
  type FinishRecentWindowInput,
  type ImportRecentJsonlReceipt,
  type IngestRecentMessagesInput,
  type JsonValue,
  type MemoryDateRange,
  type MemoryGraphFailure,
  type RecentConversationRef,
  type RecentJsonlChunk,
  type RecentJsonlFormat,
  type RecentMemoryPage,
  type RecentMessageChange,
  type RecentMessageHit,
  type RecentMessageReceipt,
  type RecentWindowClaim,
  type RequestContext,
} from '@hi-harness/contracts';
import type {
  MemoryBackendReader,
  BackendMemoryChunk,
  BackendMemoryDocument,
  BackendMemoryFact,
  BackendMemoryFactHit,
  BackendMemoryHit,
  BackendMemoryIndex,
  BackendMemoryIndexKind,
  BackendMemoryIndexState,
  BackendMemoryJobRow,
  BackendMemoryLinks,
  BackendMemoryReceipt,
  BackendMemorySearchFilter,
  BackendMemoryVectorHit,
  BackendRecentMessageRow,
  BackendRecentWindowRow,
} from '../core/backend.js';
import type { MonotonicIdAllocator } from '../core/monotonic-id.js';
import type { LogicalMutation, LogicalMutationBatch } from '../core/mutations.js';
import type { MultiWriteExecutor } from '../core/multi-write-executor.js';
import type { PrimaryReadGateway } from '../core/read-gateway.js';
import { agentStreamKey, type StreamKey } from '../core/stream-key.js';
import type { StreamLockManager } from '../core/stream-lock.js';

const MINUTE = 60_000;
const EVENT_VECTOR_TTL = 7 * 24 * 60 * MINUTE;

// A generated memory may cite an event. Only the original event embedding expires.
export function eventVectorExpired(document: JsonValue, createdAt: string, now: number): boolean {
  if (!document || typeof document !== 'object' || !('source' in document)) return false;
  const source = document['source'];
  if (!source || typeof source !== 'object' || !('kind' in source)) return false;
  if (
    source['kind'] !== 'event' &&
    !(
      source['kind'] === 'original' &&
      typeof source['id'] === 'string' &&
      source['id'].startsWith('event:')
    )
  )
    return false;
  const occurred =
    typeof source['occurredAt'] === 'string' ? Date.parse(source['occurredAt']) : NaN;
  return (Number.isFinite(occurred) ? occurred : Date.parse(createdAt)) <= now - EVENT_VECTOR_TTL;
}

const RETENTION_MS = 48 * 60 * MINUTE;
const IDLE_MS = 5 * MINUTE;
const MAX_AGE_MS = 30 * MINUTE;
const LEASE_MS = 5 * MINUTE;
const WINDOW_MAX_MESSAGES = 60;
const WINDOW_MAX_CHARACTERS = 3_000;
const MAX_CLAIM_RETRIES = 16;

export interface PlannedStoreMemoryInput {
  memoryId: string;
  operationId: string;
  expectedRevision: number | null;
  requestHash: string;
  contentHash: string;
  document: JsonValue;
  chunks: readonly BackendMemoryChunk[];
  keywordVersion: string;
  vectorProfile: string | null;
  graphProfile: string | null;
  graphDefaultEnabled?: boolean;
  graphNotRequested: boolean;
}

export interface PlannedMemoryIndexJob {
  jobId: string;
  kind: BackendMemoryIndexKind;
  backgroundPauseReason?: BackgroundPauseReason;
  profile: string;
  claimToken: string;
  context: RequestContext;
  memoryId: string;
  revision: number;
  document: JsonValue;
  chunks: readonly BackendMemoryChunk[];
}

export interface PlannedMemoryJobResult {
  vectors?: readonly {
    chunkId: string;
    segmentId?: string;
    sourceSpan?: { start: number; end: number };
    vector: readonly number[];
  }[];
  graph?: readonly BackendMemoryFact[];
}

/** Structurally identical to `@hi-harness/memory` `MemoryStore` (cycle-free). */
export interface PlannedMemoryStore {
  originalNeighbors: NonNullable<MemoryBackendReader['originalNeighbors']>;
  upsert(context: RequestContext, input: PlannedStoreMemoryInput): Promise<BackendMemoryReceipt>;
  remove(
    context: RequestContext,
    input: {
      memoryId: string;
      operationId: string;
      expectedRevision: number;
      requestHash: string;
    },
  ): Promise<BackendMemoryReceipt>;
  listDocuments(
    scope: DataScope,
    filter: BackendMemorySearchFilter,
    query: string,
    limit: number,
    cursor?: string,
  ): Promise<readonly BackendMemoryDocument[]>;
  browseGraph(
    scope: DataScope,
    profile: string,
    filter: BackendMemorySearchFilter,
    query: string,
    limit: number,
  ): Promise<readonly BackendMemoryFactHit[]>;
  get(scope: DataScope, memoryId: string): Promise<BackendMemoryDocument | null>;
  chunks(scope: DataScope, memoryId: string): Promise<readonly BackendMemoryChunk[]>;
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
  ): Promise<readonly BackendMemoryVectorHit[]>;
  graphCandidates(
    scope: DataScope,
    profile: string,
    filter: BackendMemorySearchFilter,
    limit: number,
  ): Promise<readonly BackendMemoryFactHit[]>;
  memoryLinks(scope: DataScope, profile: string): Promise<BackendMemoryLinks>;
  recordMemoryLinks(scope: DataScope, profile: string, links: BackendMemoryLinks): Promise<void>;
  timeCandidates(
    scope: DataScope,
    window: Pick<MemoryDateRange, 'from' | 'to'>,
    filter: BackendMemorySearchFilter,
    limit: number,
  ): Promise<readonly BackendMemoryHit[]>;
  pruneEventVectors(limit: number): Promise<number>;
  configureProfiles(profiles: { vector: string | null; graph: string | null }): Promise<void>;
  graphEnabled(scope: DataScope, defaultEnabled: boolean): Promise<boolean>;
  setGraphEnabled(scope: DataScope, enabled: boolean): Promise<void>;
  recoverJobs(): Promise<void>;
  claimJob(
    kind: BackendMemoryIndexKind,
    profile: string,
    graphDefaultEnabled?: boolean,
    excludedAccounts?: readonly { tenantId: string; accountId: string }[],
  ): Promise<PlannedMemoryIndexJob | null>;
  deferJob(job: PlannedMemoryIndexJob, reason: string): Promise<boolean>;
  clearBackgroundPause(job: PlannedMemoryIndexJob): Promise<boolean>;
  claimGraphBatch(
    anchor: PlannedMemoryIndexJob,
    limit: number,
    maxContentBytes: number,
    graphDefaultEnabled?: boolean,
  ): Promise<readonly PlannedMemoryIndexJob[]>;
  completeJob(job: PlannedMemoryIndexJob, result: PlannedMemoryJobResult): Promise<boolean>;
  failJob(
    job: PlannedMemoryIndexJob,
    reason: string,
    outcome?: 'failed' | 'skipped',
  ): Promise<boolean>;
  jobCounts(
    scope: DataScope,
    kind?: BackendMemoryIndexKind,
    profile?: string,
  ): Promise<{ pending: number; processing: number; failed: number }>;
  graphReadyCount(scope: DataScope, profile: string): Promise<number>;
  graphFailures(scope: DataScope, profile: string): Promise<readonly MemoryGraphFailure[]>;
  retryFailedGraph(
    scope: DataScope,
    profile: string,
    graphDefaultEnabled?: boolean,
  ): Promise<number>;
}

export type PlannedIndexedRecentMessageChange =
  | (Extract<RecentMessageChange, { op: 'upsert' }> & { searchText: string })
  | Extract<RecentMessageChange, { op: 'retract' }>;

/** Structurally identical to `@hi-harness/memory` `RecentMemoryStore` (cycle-free). */
export interface PlannedRecentMemoryStore {
  ingest(
    scope: DataScope,
    input: Omit<IngestRecentMessagesInput, 'messages'> & {
      messages: readonly PlannedIndexedRecentMessageChange[];
    },
    now: number,
  ): Promise<RecentMessageReceipt[]>;
  recall(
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
  claim(
    scope: DataScope,
    input: ClaimRecentWindowInput,
    now: number,
  ): Promise<RecentWindowClaim | null>;
  finish(scope: DataScope, input: FinishRecentWindowInput, now: number): Promise<void>;
  prune(now: number, limit: number): Promise<number>;
}

/** Structurally identical to `@hi-harness/memory` `RecentJsonlStore` (cycle-free). */
export interface PlannedRecentJsonlStore {
  importBatch(
    scope: DataScope,
    input: {
      importKey: string;
      format: RecentJsonlFormat;
      startLine: number;
      nextLine: number;
      hash: string;
      skippedRecords: number;
      chunks: readonly (Omit<RecentJsonlChunk, 'id' | 'chunkId'> & { searchText: string })[];
    },
    now: number,
  ): Promise<ImportRecentJsonlReceipt>;
  remove(scope: DataScope, id: string, chunkIds?: readonly string[]): Promise<boolean>;
  recall(
    scope: DataScope,
    input: { ids?: readonly string[]; terms: readonly string[]; limit: number },
  ): Promise<RecentJsonlChunk[]>;
  list(
    scope: DataScope,
    input: { limit: number; cursor?: string; ids?: readonly string[] },
    now: number,
  ): Promise<RecentMemoryPage>;
}

export interface PlannedMemoryStores {
  readonly documents: PlannedMemoryStore;
  readonly recent: PlannedRecentMemoryStore;
  readonly recentJsonl: PlannedRecentJsonlStore;
}

export interface MemoryPlannerDeps {
  readonly readGateway: PrimaryReadGateway;
  readonly locks: StreamLockManager;
  readonly multiWrite: MultiWriteExecutor;
  readonly monotonicIds: MonotonicIdAllocator;
  readonly now?: () => string;
}

function toDocumentState(
  doc: BackendMemoryDocument,
  context: RequestContext,
  overrides: {
    readonly vectorProfile?: string | null;
    readonly graphProfile?: string | null;
    readonly vectorState?: BackendMemoryIndexState;
    readonly graphState?: BackendMemoryIndexState;
    readonly vectorReason?: string | null;
    readonly graphReason?: string | null;
    readonly updatedAt?: string;
  } = {},
): Readonly<Record<string, unknown>> {
  return {
    memoryId: doc.memoryId,
    revision: doc.revision,
    status: doc.status,
    document: doc.document,
    contentHash: doc.contentHash,
    context,
    keywordVersion: doc.index.keyword.indexVersion ?? null,
    vectorProfile:
      overrides.vectorProfile !== undefined
        ? overrides.vectorProfile
        : (doc.index.vector.indexVersion ?? null),
    graphProfile:
      overrides.graphProfile !== undefined
        ? overrides.graphProfile
        : (doc.index.graph.indexVersion ?? null),
    vectorState: overrides.vectorState ?? doc.index.vector.state,
    graphState: overrides.graphState ?? doc.index.graph.state,
    vectorReason:
      overrides.vectorReason !== undefined
        ? overrides.vectorReason
        : (doc.index.vector.reason ?? null),
    graphReason:
      overrides.graphReason !== undefined
        ? overrides.graphReason
        : (doc.index.graph.reason ?? null),
    createdAt: doc.createdAt,
    updatedAt: overrides.updatedAt ?? doc.updatedAt,
  };
}

function toJobState(
  job: BackendMemoryJobRow,
  overrides: {
    readonly state?: BackendMemoryJobRow['state'];
    readonly claimToken?: string | null;
    readonly reason?: string | null;
    readonly updatedAt?: string;
  } = {},
): Readonly<Record<string, unknown>> {
  return {
    jobId: job.jobId,
    memoryId: job.memoryId,
    revision: job.revision,
    kind: job.kind,
    profile: job.profile,
    state: overrides.state ?? job.state,
    claimToken: overrides.claimToken !== undefined ? overrides.claimToken : job.claimToken,
    reason: overrides.reason !== undefined ? overrides.reason : (job.reason ?? null),
    context: job.context,
    createdAt: job.createdAt,
    updatedAt: overrides.updatedAt ?? job.updatedAt,
  };
}

function toRecentWindowState(win: BackendRecentWindowRow): Readonly<Record<string, unknown>> {
  return {
    windowId: win.windowId,
    sourceKind: win.sourceKind,
    connectionId: win.connectionId,
    conversationId: win.conversationId,
    threadKey: win.threadKey,
    state: win.state,
    revision: win.revision,
    openedAt: win.openedAt,
    lastReceivedAt: win.lastReceivedAt,
    sealedAt: win.sealedAt,
    claimToken: win.claimToken,
    leaseUntil: win.leaseUntil,
  };
}

function toRecentMessageHit(row: BackendRecentMessageRow): RecentMessageHit {
  return {
    conversation: {
      sourceKind: row.sourceKind,
      connectionId: row.connectionId,
      conversationId: row.conversationId,
    },
    messageId: row.sourceMessageId,
    sourceRevision: row.sourceRevision,
    sentAt: new Date(row.sentAt).toISOString(),
    ...(row.threadKey ? { threadId: row.threadKey } : {}),
    ...(row.authorId === null ? {} : { authorId: row.authorId }),
    ...(row.authorRole === null ? {} : { authorRole: row.authorRole }),
    ...(row.replyToMessageId === null ? {} : { replyToMessageId: row.replyToMessageId }),
    text: row.body,
    windowId: row.windowId ?? '',
  };
}

function isSameRecentMessage(
  row: BackendRecentMessageRow,
  change: PlannedIndexedRecentMessageChange,
  sentAt: number,
): boolean {
  if (row.sentAt !== sentAt) return false;
  if (change.op === 'retract') return row.state === 'retracted';
  return (
    row.state === 'active' &&
    row.body === change.text &&
    row.threadKey === (change.threadId ?? '') &&
    row.authorId === (change.authorId ?? null) &&
    row.authorRole === (change.authorRole ?? null) &&
    row.replyToMessageId === (change.replyToMessageId ?? null)
  );
}

function isWindowDue(
  win: Pick<BackendRecentWindowRow, 'openedAt' | 'lastReceivedAt'>,
  now: number,
): boolean {
  return win.lastReceivedAt <= now - IDLE_MS || win.openedAt <= now - MAX_AGE_MS;
}

/**
 * Pure-TS deterministic command planners for `MemoryStore`, `RecentMemoryStore`,
 * and `RecentJsonlStore` on `streamKey = agentStreamKey(scope, 'memory')` (`pa-memory.sqlite`).
 */
export function createMemoryPlanners(deps: MemoryPlannerDeps): PlannedMemoryStores {
  const { readGateway, locks, multiWrite, monotonicIds } = deps;
  const nowIso = deps.now ?? (() => new Date().toISOString());

  async function commitMemory(
    scope: DataScope,
    mutations: readonly LogicalMutation[],
    committedAt = nowIso(),
  ): Promise<void> {
    if (mutations.length === 0) return;
    const batch: LogicalMutationBatch = {
      batchId: randomUUID(),
      streamKey: agentStreamKey(scope, 'memory'),
      committedAt,
      mutations,
    };
    await multiWrite.commit(batch, { lockHeld: true });
  }

  async function resolveJobIdentity(
    scope: DataScope,
    memoryId: string,
    revision: number,
    kind: BackendMemoryIndexKind,
    profile: string,
    now: string,
    activeJobs?: readonly BackendMemoryJobRow[],
  ): Promise<{ readonly jobId: string; readonly createdAt: string }> {
    const reader = readGateway.reader.memory;
    const existing = reader.findJobByTuple
      ? await reader.findJobByTuple(scope, memoryId, revision, kind, profile)
      : (activeJobs?.find(
          (job) =>
            job.memoryId === memoryId &&
            job.revision === revision &&
            job.kind === kind &&
            job.profile === profile,
        ) ?? null);
    return {
      jobId: existing?.jobId ?? randomUUID(),
      createdAt: existing?.createdAt ?? now,
    };
  }

  async function verifyActiveJob(
    job: PlannedMemoryIndexJob,
  ): Promise<{ readonly jobRow: BackendMemoryJobRow; readonly doc: BackendMemoryDocument } | null> {
    const reader = readGateway.reader.memory;
    const jobRow = await reader.getJob(job.context.scope, job.jobId);
    if (
      !jobRow ||
      jobRow.state !== 'processing' ||
      jobRow.claimToken !== job.claimToken ||
      jobRow.memoryId !== job.memoryId ||
      jobRow.revision !== job.revision ||
      jobRow.kind !== job.kind ||
      jobRow.profile !== job.profile
    ) {
      return null;
    }
    const doc = await reader.getDocument(job.context.scope, job.memoryId);
    if (
      !doc ||
      doc.status !== 'active' ||
      doc.revision !== job.revision ||
      doc.index[job.kind].indexVersion !== job.profile
    ) {
      return null;
    }
    return { jobRow, doc };
  }

  // Called under the memory stream lock. A late embedding completion cannot resurrect the vector.
  async function expireVectors(
    scope: DataScope,
    doc: BackendMemoryDocument,
    context: RequestContext,
    now: string,
  ) {
    const mutations: LogicalMutation[] = [
      {
        op: 'entity.delete',
        entityType: 'memory_vector',
        scope,
        target: { kind: 'parent', parentKey: doc.memoryId },
      },
      {
        op: 'entity.put',
        entityType: 'memory_document',
        scope,
        key: doc.memoryId,
        state: toDocumentState(doc, context, {
          vectorProfile: null,
          vectorState: 'disabled',
          vectorReason: 'event_vector_expired',
        }),
      },
    ];
    for (const job of await readGateway.reader.memory.listActiveJobsForDocument(
      scope,
      doc.memoryId,
      'vector',
    )) {
      mutations.push({
        op: 'entity.put',
        entityType: 'memory_job',
        scope,
        key: job.jobId,
        state: toJobState(job, { state: 'superseded', claimToken: null, updatedAt: now }),
      });
    }
    await commitMemory(scope, mutations, now);
  }

  const documents: PlannedMemoryStore = {
    async pruneEventVectors(limit) {
      if (!Number.isSafeInteger(limit) || limit < 1)
        throw new ApplicationError('invalid_request', 'invalid_prune_limit');
      const reader = readGateway.reader.memory;
      const expired = await reader.expiredEventVectors(Date.parse(nowIso()), limit);
      let removed = 0;
      for (const row of expired) {
        await locks.runExclusive(agentStreamKey(row.scope, 'memory'), async () => {
          const doc = await reader.getDocument(row.scope, row.memoryId);
          const now = nowIso();
          if (
            !doc ||
            doc.status !== 'active' ||
            doc.revision !== row.revision ||
            !doc.index.vector.indexVersion ||
            !eventVectorExpired(doc.document, doc.createdAt, Date.parse(now))
          )
            return;
          await expireVectors(row.scope, doc, row.context, now);
          removed++;
        });
      }
      return removed;
    },

    listDocuments(scope, filter, query, limit, cursor) {
      assertDataScope(scope);
      return readGateway.reader.memory.listDocuments(scope, filter, query, limit, cursor);
    },

    browseGraph(scope, profile, filter, query, limit) {
      assertDataScope(scope);
      return readGateway.reader.memory.browseGraph(scope, profile, filter, query, limit);
    },

    async originalNeighbors(scope, memoryId, revision) {
      assertDataScope(scope);
      return readGateway.reader.memory.originalNeighbors?.(scope, memoryId, revision) ?? [];
    },

    get(scope, memoryId) {
      assertDataScope(scope);
      return readGateway.reader.memory.getDocument(scope, memoryId);
    },

    chunks(scope, memoryId) {
      assertDataScope(scope);
      return readGateway.reader.memory.getChunks(scope, memoryId);
    },

    keywordSearch(scope, terms, filter, limit) {
      assertDataScope(scope);
      return readGateway.reader.memory.keywordSearch(scope, terms, filter, limit);
    },

    vectorCandidates(scope, profile, filter, limit, visit) {
      assertDataScope(scope);
      return readGateway.reader.memory.vectorCandidates(
        scope,
        profile,
        filter,
        limit,
        visit,
        Date.parse(nowIso()),
      );
    },

    graphCandidates(scope, profile, filter, limit) {
      assertDataScope(scope);
      return readGateway.reader.memory.graphCandidates(scope, profile, filter, limit);
    },

    memoryLinks(scope, profile) {
      assertDataScope(scope);
      return readGateway.reader.memory.memoryLinks(scope, profile);
    },

    timeCandidates(scope, window, filter, limit) {
      assertDataScope(scope);
      return readGateway.reader.memory.timeCandidates(scope, window, filter, limit);
    },

    graphEnabled(scope, defaultEnabled) {
      assertDataScope(scope);
      return readGateway.reader.memory.graphEnabled(scope, defaultEnabled);
    },

    jobCounts(scope, kind, profile) {
      assertDataScope(scope);
      return readGateway.reader.memory.jobCounts(scope, kind, profile);
    },

    graphReadyCount(scope, profile) {
      assertDataScope(scope);
      return readGateway.reader.memory.graphReadyCount(scope, profile);
    },

    graphFailures(scope, profile) {
      assertDataScope(scope);
      return readGateway.reader.memory.graphFailures(scope, profile);
    },

    async setGraphEnabled(scope, enabled) {
      assertDataScope(scope);
      const streamKey = agentStreamKey(scope, 'memory');
      await locks.runExclusive(streamKey, async () => {
        await commitMemory(scope, [
          {
            op: 'entity.put',
            entityType: 'memory_graph_setting',
            scope,
            key: 'graph_enabled',
            state: { enabled },
          },
        ]);
      });
    },

    async recordMemoryLinks(scope, profile, links) {
      assertDataScope(scope);
      if (links.entities.some((link) => !(link.leftKey < link.rightKey))) {
        throw new ApplicationError('invalid_request', 'invalid_memory_link');
      }
      const streamKey = agentStreamKey(scope, 'memory');
      await locks.runExclusive(streamKey, async () => {
        const now = nowIso();
        const mutations: LogicalMutation[] = [];
        for (const link of links.entities) {
          mutations.push({
            op: 'entity.put',
            entityType: 'memory_link',
            scope,
            key: ['entity', profile, link.leftKey, link.rightKey],
            state: {
              linkType: 'entity',
              profile,
              leftKey: link.leftKey,
              rightKey: link.rightKey,
              verdict: link.verdict,
              decidedAt: now,
            },
          });
        }
        for (const link of links.facts) {
          mutations.push({
            op: 'entity.put',
            entityType: 'memory_link',
            scope,
            key: ['fact', profile, link.effectFact, link.causeFact],
            state: {
              linkType: 'fact',
              profile,
              effectFact: link.effectFact,
              causeFact: link.causeFact,
              verdict: link.verdict,
              decidedAt: now,
            },
          });
        }
        await commitMemory(scope, mutations, now);
      });
    },

    async upsert(context, input) {
      assertDataScope(context.scope);
      const scope = context.scope;
      const hash = `upsert:${input.memoryId}:${input.requestHash}`;
      const streamKey = agentStreamKey(scope, 'memory');

      return locks.runExclusive(streamKey, async () => {
        const reader = readGateway.reader.memory;
        const prior = await reader.getOperation(scope, context.principalId, input.operationId);
        if (prior) {
          if (prior.requestHash !== hash) {
            throw new ApplicationError('conflict', 'operation_conflict');
          }
          return prior.receipt;
        }

        const current = await reader.getDocument(scope, input.memoryId);
        if ((current ? current.revision : null) !== input.expectedRevision) {
          throw new ApplicationError('conflict', 'revision_conflict');
        }

        const now = nowIso();
        const revision = (current?.revision ?? 0) + 1;
        const enabled = await reader.graphEnabled(scope, input.graphDefaultEnabled ?? true);
        const graphProfile = enabled && !input.graphNotRequested ? input.graphProfile : null;
        const graphReason = input.graphNotRequested
          ? 'not_requested'
          : enabled
            ? null
            : 'configured_off';
        const expired = eventVectorExpired(
          input.document,
          current?.createdAt ?? now,
          Date.parse(now),
        );
        const vectorProfile = expired ? null : input.vectorProfile;
        const vectorState: BackendMemoryIndexState = vectorProfile ? 'pending' : 'disabled';
        const graphState: BackendMemoryIndexState = graphProfile ? 'pending' : 'disabled';

        const mutations: LogicalMutation[] = [];

        // Supersede any active pending/processing jobs for the previous revision.
        const activeJobs = await reader.listActiveJobsForDocument(scope, input.memoryId);
        for (const activeJob of activeJobs) {
          mutations.push({
            op: 'entity.put',
            entityType: 'memory_job',
            scope,
            key: activeJob.jobId,
            state: toJobState(activeJob, {
              state: 'superseded',
              claimToken: null,
              updatedAt: now,
            }),
          });
        }

        // Clear prior chunks, vectors, and graph facts deterministically by parent key.
        mutations.push(
          {
            op: 'entity.delete',
            entityType: 'memory_chunk',
            scope,
            target: { kind: 'parent', parentKey: input.memoryId },
          },
          {
            op: 'entity.delete',
            entityType: 'memory_vector',
            scope,
            target: { kind: 'parent', parentKey: input.memoryId },
          },
          {
            op: 'entity.delete',
            entityType: 'memory_graph',
            scope,
            target: { kind: 'parent', parentKey: input.memoryId },
          },
        );

        mutations.push({
          op: 'entity.put',
          entityType: 'memory_document',
          scope,
          key: input.memoryId,
          state: {
            memoryId: input.memoryId,
            revision,
            status: 'active',
            document: input.document,
            contentHash: input.contentHash,
            context,
            keywordVersion: input.keywordVersion,
            vectorProfile,
            graphProfile,
            vectorState,
            graphState,
            vectorReason: expired ? 'event_vector_expired' : null,
            graphReason,
            createdAt: current ? current.createdAt : now,
            updatedAt: now,
          },
        });

        for (let i = 0; i < input.chunks.length; i++) {
          const chunk = input.chunks[i]!;
          mutations.push({
            op: 'entity.put',
            entityType: 'memory_chunk',
            scope,
            key: [input.memoryId, chunk.chunkId],
            state: {
              memoryId: input.memoryId,
              revision,
              chunkId: chunk.chunkId,
              orderIndex: i,
              chunk,
              searchTitle: chunk.searchTitle ?? '',
              searchText: chunk.searchText,
            },
          });
        }

        if (vectorProfile) {
          const { jobId, createdAt } = await resolveJobIdentity(
            scope,
            input.memoryId,
            revision,
            'vector',
            vectorProfile,
            now,
            activeJobs,
          );
          mutations.push({
            op: 'entity.put',
            entityType: 'memory_job',
            scope,
            key: jobId,
            state: {
              jobId,
              memoryId: input.memoryId,
              revision,
              kind: 'vector',
              profile: vectorProfile,
              state: 'pending',
              claimToken: null,
              reason: null,
              context,
              createdAt,
              updatedAt: now,
            },
          });
        }
        if (graphProfile) {
          const { jobId, createdAt } = await resolveJobIdentity(
            scope,
            input.memoryId,
            revision,
            'graph',
            graphProfile,
            now,
            activeJobs,
          );
          mutations.push({
            op: 'entity.put',
            entityType: 'memory_job',
            scope,
            key: jobId,
            state: {
              jobId,
              memoryId: input.memoryId,
              revision,
              kind: 'graph',
              profile: graphProfile,
              state: 'pending',
              claimToken: null,
              reason: null,
              context,
              createdAt,
              updatedAt: now,
            },
          });
        }

        const index: BackendMemoryIndex = {
          keyword: {
            state: 'ready',
            indexedRevision: revision,
            indexVersion: input.keywordVersion,
          },
          vector: {
            state: vectorState,
            ...(expired ? { reason: 'event_vector_expired' } : {}),
            ...(vectorProfile ? { indexVersion: vectorProfile } : {}),
          },
          graph: {
            state: graphState,
            ...(graphProfile ? { indexVersion: graphProfile } : {}),
            ...(graphReason ? { reason: graphReason } : {}),
          },
        };
        const receipt: BackendMemoryReceipt = {
          memoryId: input.memoryId,
          operationId: input.operationId,
          revision,
          status: 'accepted',
          index,
        };

        mutations.push({
          op: 'entity.put',
          entityType: 'memory_operation',
          scope,
          key: [context.principalId, input.operationId],
          state: {
            principalId: context.principalId,
            operationId: input.operationId,
            requestHash: hash,
            receipt,
          },
        });

        await commitMemory(scope, mutations, now);
        return receipt;
      });
    },

    async remove(context, input) {
      assertDataScope(context.scope);
      const scope = context.scope;
      const hash = `delete:${input.memoryId}:${input.requestHash}`;
      const streamKey = agentStreamKey(scope, 'memory');

      return locks.runExclusive(streamKey, async () => {
        const reader = readGateway.reader.memory;
        const prior = await reader.getOperation(scope, context.principalId, input.operationId);
        if (prior) {
          if (prior.requestHash !== hash) {
            throw new ApplicationError('conflict', 'operation_conflict');
          }
          return prior.receipt;
        }

        const current = await reader.getDocument(scope, input.memoryId);
        if (!current) {
          throw new ApplicationError('not_found', 'memory_not_found');
        }
        if (current.revision !== input.expectedRevision) {
          throw new ApplicationError('conflict', 'revision_conflict');
        }

        const now = nowIso();
        const revision = current.revision + (current.status === 'deleted' ? 0 : 1);
        const mutations: LogicalMutation[] = [];

        const activeJobs = await reader.listActiveJobsForDocument(scope, input.memoryId);
        for (const activeJob of activeJobs) {
          mutations.push({
            op: 'entity.put',
            entityType: 'memory_job',
            scope,
            key: activeJob.jobId,
            state: toJobState(activeJob, {
              state: 'superseded',
              claimToken: null,
              updatedAt: now,
            }),
          });
        }

        mutations.push(
          {
            op: 'entity.delete',
            entityType: 'memory_chunk',
            scope,
            target: { kind: 'parent', parentKey: input.memoryId },
          },
          {
            op: 'entity.delete',
            entityType: 'memory_vector',
            scope,
            target: { kind: 'parent', parentKey: input.memoryId },
          },
          {
            op: 'entity.delete',
            entityType: 'memory_graph',
            scope,
            target: { kind: 'parent', parentKey: input.memoryId },
          },
          {
            op: 'entity.put',
            entityType: 'memory_document',
            scope,
            key: input.memoryId,
            state: {
              memoryId: input.memoryId,
              revision,
              status: 'deleted',
              document: null,
              contentHash: null,
              context,
              keywordVersion: current.index.keyword.indexVersion ?? null,
              vectorProfile: null,
              graphProfile: null,
              vectorState: 'disabled',
              graphState: 'disabled',
              vectorReason: 'deleted',
              graphReason: 'deleted',
              createdAt: current.createdAt,
              updatedAt: now,
            },
          },
        );

        const receipt: BackendMemoryReceipt = {
          memoryId: input.memoryId,
          operationId: input.operationId,
          revision,
          status: 'deleted',
        };
        mutations.push({
          op: 'entity.put',
          entityType: 'memory_operation',
          scope,
          key: [context.principalId, input.operationId],
          state: {
            principalId: context.principalId,
            operationId: input.operationId,
            requestHash: hash,
            receipt,
          },
        });

        await commitMemory(scope, mutations, now);
        return receipt;
      });
    },

    async configureProfiles(profiles) {
      // Deadlock-free cross-scope pattern: lock-free candidate discovery -> group by streamKey -> lock & re-check -> commit single-stream batch.
      const candidatesByStream = new Map<
        StreamKey,
        {
          readonly scope: DataScope;
          readonly items: {
            readonly kind: BackendMemoryIndexKind;
            readonly profile: string | null;
            readonly memoryId: string;
            readonly context: RequestContext;
          }[];
        }
      >();

      for (const kind of ['vector', 'graph'] as const) {
        const profile = profiles[kind];
        if (kind === 'vector' && !profile) continue;
        const rows = await readGateway.reader.memory.listActiveDocumentsNeedingProfile(
          kind,
          profile,
        );
        for (const row of rows) {
          if (kind === 'graph' && row.graphNotRequested) continue;
          const streamKey = agentStreamKey(row.scope, 'memory');
          let bucket = candidatesByStream.get(streamKey);
          if (!bucket) {
            bucket = { scope: row.scope, items: [] };
            candidatesByStream.set(streamKey, bucket);
          }
          bucket.items.push({
            kind,
            profile,
            memoryId: row.memoryId,
            context: row.context,
          });
        }
      }

      for (const [streamKey, group] of candidatesByStream) {
        await locks.runExclusive(streamKey, async () => {
          const reader = readGateway.reader.memory;
          const now = nowIso();
          const mutations: LogicalMutation[] = [];

          // Track evolving document state and latest context within this batch when both vector & graph change.
          const docCache = new Map<string, BackendMemoryDocument>();
          const contextCache = new Map<string, RequestContext>();

          for (const item of group.items) {
            let doc = docCache.get(item.memoryId);
            if (!doc) {
              const fetched = await reader.getDocument(group.scope, item.memoryId);
              if (!fetched || fetched.status !== 'active') continue;
              doc = fetched;
              docCache.set(item.memoryId, doc);
            }
            let latestContext = contextCache.get(item.memoryId);
            if (!latestContext) {
              latestContext =
                (reader.getDocumentContext
                  ? await reader.getDocumentContext(group.scope, item.memoryId)
                  : null) ?? item.context;
              contextCache.set(item.memoryId, latestContext);
            }

            if (
              item.kind === 'vector' &&
              eventVectorExpired(doc.document, doc.createdAt, Date.parse(now))
            )
              continue;
            const currentProfile = doc.index[item.kind].indexVersion ?? null;
            if (currentProfile === item.profile) continue;
            if (
              item.kind === 'graph' &&
              (doc.index.graph.reason === 'not_requested' ||
                doc.index.graph.reason === 'configured_off')
            ) {
              continue;
            }

            const activeJobs = await reader.listActiveJobsForDocument(
              group.scope,
              item.memoryId,
              item.kind,
            );
            for (const activeJob of activeJobs) {
              mutations.push({
                op: 'entity.put',
                entityType: 'memory_job',
                scope: group.scope,
                key: activeJob.jobId,
                state: toJobState(activeJob, {
                  state: 'superseded',
                  claimToken: null,
                  updatedAt: now,
                }),
              });
            }

            const vectorAlreadyReady =
              item.kind === 'vector' &&
              item.profile !== null &&
              reader.hasReadyVectorForProfile !== undefined
                ? await reader.hasReadyVectorForProfile(
                    group.scope,
                    item.memoryId,
                    doc.revision,
                    item.profile,
                  )
                : false;

            if (item.kind === 'graph') {
              mutations.push({
                op: 'entity.delete',
                entityType: 'memory_graph',
                scope: group.scope,
                target: { kind: 'parent', parentKey: item.memoryId },
              });
            }

            const nextState: BackendMemoryIndexState = vectorAlreadyReady
              ? 'ready'
              : item.profile
                ? 'pending'
                : 'disabled';
            const updatedDoc: BackendMemoryDocument = {
              ...doc,
              index: {
                ...doc.index,
                [item.kind]: {
                  state: nextState,
                  ...(nextState === 'ready' ? { indexedRevision: doc.revision } : {}),
                  ...(item.profile ? { indexVersion: item.profile } : {}),
                },
              },
            };
            docCache.set(item.memoryId, updatedDoc);

            mutations.push({
              op: 'entity.put',
              entityType: 'memory_document',
              scope: group.scope,
              key: item.memoryId,
              state: toDocumentState(updatedDoc, latestContext, {
                ...(item.kind === 'vector'
                  ? {
                      vectorProfile: item.profile,
                      vectorState: nextState,
                      vectorReason: null,
                    }
                  : {
                      graphProfile: item.profile,
                      graphState: nextState,
                      graphReason: null,
                    }),
              }),
            });

            if (item.profile && !vectorAlreadyReady) {
              const { jobId, createdAt } = await resolveJobIdentity(
                group.scope,
                item.memoryId,
                doc.revision,
                item.kind,
                item.profile,
                now,
                activeJobs,
              );
              mutations.push({
                op: 'entity.put',
                entityType: 'memory_job',
                scope: group.scope,
                key: jobId,
                state: {
                  jobId,
                  memoryId: item.memoryId,
                  revision: doc.revision,
                  kind: item.kind,
                  profile: item.profile,
                  state: 'pending',
                  claimToken: null,
                  reason: null,
                  context: latestContext,
                  createdAt,
                  updatedAt: now,
                },
              });
            }
          }

          await commitMemory(group.scope, mutations, now);
        });
      }
    },

    async recoverJobs() {
      // Deadlock-free cross-scope recovery: lock-free read -> group by scope -> per-stream lock -> re-check & commit.
      const processingJobs = await readGateway.reader.memory.listProcessingJobs();
      if (processingJobs.length === 0) return;

      const byStream = new Map<
        StreamKey,
        { readonly scope: DataScope; readonly jobs: BackendMemoryJobRow[] }
      >();
      for (const job of processingJobs) {
        const streamKey = agentStreamKey(job.scope, 'memory');
        let group = byStream.get(streamKey);
        if (!group) {
          group = { scope: job.scope, jobs: [] };
          byStream.set(streamKey, group);
        }
        group.jobs.push(job);
      }

      for (const [streamKey, group] of byStream) {
        await locks.runExclusive(streamKey, async () => {
          const reader = readGateway.reader.memory;
          const now = nowIso();
          const mutations: LogicalMutation[] = [];
          const docUpdates = new Map<
            string,
            {
              readonly doc: BackendMemoryDocument;
              readonly context: RequestContext;
              vectorState: BackendMemoryIndexState;
              graphState: BackendMemoryIndexState;
              changed: boolean;
            }
          >();

          for (const candidate of group.jobs) {
            const currentJob = await reader.getJob(group.scope, candidate.jobId);
            if (!currentJob || currentJob.state !== 'processing') continue;
            mutations.push({
              op: 'entity.put',
              entityType: 'memory_job',
              scope: group.scope,
              key: currentJob.jobId,
              state: toJobState(currentJob, {
                state: 'pending',
                claimToken: null,
                updatedAt: now,
              }),
            });

            let entry = docUpdates.get(currentJob.memoryId);
            if (!entry) {
              const doc = await reader.getDocument(group.scope, currentJob.memoryId);
              if (doc && doc.status === 'active') {
                const latestContext =
                  (reader.getDocumentContext
                    ? await reader.getDocumentContext(group.scope, currentJob.memoryId)
                    : null) ?? currentJob.context;
                entry = {
                  doc,
                  context: latestContext,
                  vectorState: doc.index.vector.state,
                  graphState: doc.index.graph.state,
                  changed: false,
                };
                docUpdates.set(currentJob.memoryId, entry);
              }
            }
            if (entry) {
              if (currentJob.kind === 'vector' && entry.vectorState === 'processing') {
                entry.vectorState = 'pending';
                entry.changed = true;
              } else if (currentJob.kind === 'graph' && entry.graphState === 'processing') {
                entry.graphState = 'pending';
                entry.changed = true;
              }
            }
          }

          for (const entry of docUpdates.values()) {
            if (!entry.changed) continue;
            mutations.push({
              op: 'entity.put',
              entityType: 'memory_document',
              scope: group.scope,
              key: entry.doc.memoryId,
              state: toDocumentState(entry.doc, entry.context, {
                vectorState: entry.vectorState,
                graphState: entry.graphState,
              }),
            });
          }

          await commitMemory(group.scope, mutations, now);
        });
      }
    },

    async claimJob(kind, profile, graphDefaultEnabled = true, excludedAccounts = []) {
      for (let attempt = 0; attempt < MAX_CLAIM_RETRIES; attempt++) {
        const candidate = await readGateway.reader.memory.findNextClaimableJob(
          kind,
          profile,
          graphDefaultEnabled,
          excludedAccounts,
        );
        if (!candidate) return null;

        const streamKey = agentStreamKey(candidate.scope, 'memory');
        const claimed = await locks.runExclusive(streamKey, async () => {
          const reader = readGateway.reader.memory;
          const job = await reader.getJob(candidate.scope, candidate.jobId);
          if (!job || job.state !== 'pending' || job.kind !== kind || job.profile !== profile) {
            return null;
          }
          if (
            kind === 'graph' &&
            !(await reader.graphEnabled(candidate.scope, graphDefaultEnabled))
          ) {
            return null;
          }
          const doc = await reader.getDocument(candidate.scope, job.memoryId);
          if (
            !doc ||
            doc.status !== 'active' ||
            doc.revision !== job.revision ||
            doc.index[kind].indexVersion !== profile ||
            doc.document === null
          ) {
            return null;
          }

          const claimToken = randomUUID();
          const now = nowIso();
          if (
            kind === 'vector' &&
            eventVectorExpired(doc.document, doc.createdAt, Date.parse(now))
          ) {
            await expireVectors(candidate.scope, doc, job.context, now);
            return 'expired' as const;
          }
          const chunks = await reader.getChunks(candidate.scope, job.memoryId);

          await commitMemory(
            candidate.scope,
            [
              {
                op: 'entity.put',
                entityType: 'memory_job',
                scope: candidate.scope,
                key: job.jobId,
                state: toJobState(job, {
                  state: 'processing',
                  claimToken,
                  updatedAt: now,
                }),
              },
              {
                op: 'entity.put',
                entityType: 'memory_document',
                scope: candidate.scope,
                key: doc.memoryId,
                state: toDocumentState(doc, job.context, {
                  ...(kind === 'vector'
                    ? { vectorState: 'processing' }
                    : { graphState: 'processing' }),
                }),
              },
            ],
            now,
          );

          const pauseReason = job.backgroundPauseReason ?? job.reason;
          return {
            jobId: job.jobId,
            kind,
            ...(isBackgroundPauseReason(pauseReason) ? { backgroundPauseReason: pauseReason } : {}),
            profile,
            claimToken,
            context: job.context,
            memoryId: job.memoryId,
            revision: job.revision,
            document: doc.document,
            chunks,
          } satisfies PlannedMemoryIndexJob;
        });

        if (claimed === 'expired') {
          // Removing an expired job is progress, not a lost claim race.
          attempt--;
          continue;
        }
        if (claimed) return claimed;
      }
      return null;
    },

    async claimGraphBatch(anchor, limit, maxContentBytes, graphDefaultEnabled = true) {
      assertDataScope(anchor.context.scope);
      if (
        anchor.kind !== 'graph' ||
        limit < 1 ||
        anchor.chunks.length !== 1 ||
        Buffer.byteLength(anchor.chunks[0]!.content, 'utf8') > maxContentBytes
      ) {
        return [];
      }

      const scope = anchor.context.scope;
      const streamKey = agentStreamKey(scope, 'memory');
      return locks.runExclusive(streamKey, async () => {
        const reader = readGateway.reader.memory;
        const verified = await verifyActiveJob(anchor);
        if (!verified || !(await reader.graphEnabled(scope, graphDefaultEnabled))) {
          return [];
        }

        const followers = await reader.findClaimableGraphFollowers(
          verified.jobRow,
          anchor.document,
          limit,
          maxContentBytes,
          graphDefaultEnabled,
        );
        if (followers.length === 0) return [];

        const now = nowIso();
        const mutations: LogicalMutation[] = [];
        const claimedJobs: PlannedMemoryIndexJob[] = [];

        for (const follower of followers) {
          const currentJob = await reader.getJob(scope, follower.jobId);
          if (!currentJob || currentJob.state !== 'pending') continue;
          const doc = await reader.getDocument(scope, currentJob.memoryId);
          if (
            !doc ||
            doc.status !== 'active' ||
            doc.revision !== currentJob.revision ||
            doc.index.graph.indexVersion !== anchor.profile ||
            doc.document === null
          ) {
            continue;
          }
          const chunks = await reader.getChunks(scope, currentJob.memoryId);
          const claimToken = randomUUID();

          mutations.push(
            {
              op: 'entity.put',
              entityType: 'memory_job',
              scope,
              key: currentJob.jobId,
              state: toJobState(currentJob, {
                state: 'processing',
                claimToken,
                updatedAt: now,
              }),
            },
            {
              op: 'entity.put',
              entityType: 'memory_document',
              scope,
              key: doc.memoryId,
              state: toDocumentState(doc, currentJob.context, { graphState: 'processing' }),
            },
          );

          const pauseReason = currentJob.backgroundPauseReason ?? currentJob.reason;
          claimedJobs.push({
            jobId: currentJob.jobId,
            kind: 'graph',
            ...(isBackgroundPauseReason(pauseReason) ? { backgroundPauseReason: pauseReason } : {}),
            profile: anchor.profile,
            claimToken,
            context: currentJob.context,
            memoryId: currentJob.memoryId,
            revision: currentJob.revision,
            document: doc.document,
            chunks,
          });
        }

        await commitMemory(scope, mutations, now);
        return claimedJobs;
      });
    },

    async completeJob(job, result) {
      assertDataScope(job.context.scope);
      const scope = job.context.scope;
      const streamKey = agentStreamKey(scope, 'memory');

      return locks.runExclusive(streamKey, async () => {
        const verified = await verifyActiveJob(job);
        if (!verified) return false;

        const reader = readGateway.reader.memory;
        const chunks = await reader.getChunks(scope, job.memoryId);
        const chunkIds = new Set(chunks.map((chunk) => chunk.chunkId));
        const now = nowIso();
        const mutations: LogicalMutation[] = [];

        if (job.kind === 'vector') {
          if (eventVectorExpired(verified.doc.document, verified.doc.createdAt, Date.parse(now))) {
            await expireVectors(scope, verified.doc, job.context, now);
            return false;
          }
          if (!result.vectors || (chunkIds.size > 0 && result.vectors.length === 0)) {
            throw new ApplicationError('invalid_request', 'invalid_memory_vectors');
          }
          mutations.push({
            op: 'entity.delete',
            entityType: 'memory_vector',
            scope,
            target: { kind: 'parent', parentKey: [job.memoryId, job.profile] },
          });
          for (let i = 0; i < result.vectors.length; i++) {
            const item = result.vectors[i]!;
            if (
              !chunkIds.has(item.chunkId) ||
              !item.vector.length ||
              !item.vector.every(Number.isFinite)
            ) {
              throw new ApplicationError('invalid_request', 'invalid_memory_vectors');
            }
            const segmentId = item.segmentId ?? String(i);
            mutations.push({
              op: 'entity.put',
              entityType: 'memory_vector',
              scope,
              key: [job.memoryId, job.profile, item.chunkId, segmentId],
              state: {
                memoryId: job.memoryId,
                revision: job.revision,
                profile: job.profile,
                chunkId: item.chunkId,
                segmentId,
                sourceSpan: item.sourceSpan ?? null,
                vector: [...item.vector],
              },
            });
          }
        } else {
          if (!result.graph) {
            throw new ApplicationError('invalid_request', 'invalid_memory_graph');
          }
          const factIds = new Set(result.graph.map((fact) => fact.factId));
          if (
            factIds.size !== result.graph.length ||
            result.graph.some(
              (fact) =>
                !chunkIds.has(fact.chunkId) ||
                fact.causes.some((cause) => cause === fact.factId || !factIds.has(cause)) ||
                (fact.vector !== undefined &&
                  (!fact.vector.length || !fact.vector.every(Number.isFinite))),
            )
          ) {
            throw new ApplicationError('invalid_request', 'invalid_memory_graph');
          }
          mutations.push({
            op: 'entity.delete',
            entityType: 'memory_graph',
            scope,
            target: { kind: 'parent', parentKey: job.memoryId },
          });
          for (const { vector, ...fact } of result.graph) {
            const vectorBlob = vector ? new Uint8Array(new Float32Array(vector).buffer) : undefined;
            mutations.push({
              op: 'entity.put',
              entityType: 'memory_graph',
              scope,
              key: [job.memoryId, job.profile, fact.factId],
              state: {
                memoryId: job.memoryId,
                revision: job.revision,
                profile: job.profile,
                factId: fact.factId,
                chunkId: fact.chunkId,
                fact,
              },
              ...(vectorBlob ? { blobs: { vector: vectorBlob } } : {}),
            });
          }
        }

        mutations.push(
          {
            op: 'entity.put',
            entityType: 'memory_job',
            scope,
            key: verified.jobRow.jobId,
            state: toJobState(verified.jobRow, {
              state: 'ready',
              claimToken: null,
              updatedAt: now,
            }),
          },
          {
            op: 'entity.put',
            entityType: 'memory_document',
            scope,
            key: verified.doc.memoryId,
            state: toDocumentState(verified.doc, job.context, {
              ...(job.kind === 'vector'
                ? { vectorState: 'ready', vectorReason: null }
                : { graphState: 'ready', graphReason: null }),
            }),
          },
        );

        await commitMemory(scope, mutations, now);
        return true;
      });
    },

    async deferJob(job, reason) {
      assertDataScope(job.context.scope);
      const scope = job.context.scope;
      const streamKey = agentStreamKey(scope, 'memory');

      return locks.runExclusive(streamKey, async () => {
        const verified = await verifyActiveJob(job);
        if (!verified) return false;
        const now = nowIso();
        await commitMemory(
          scope,
          [
            {
              op: 'entity.put',
              entityType: 'memory_job',
              scope,
              key: verified.jobRow.jobId,
              state: toJobState(verified.jobRow, {
                state: 'pending',
                claimToken: null,
                reason,
                updatedAt: now,
              }),
            },
            {
              op: 'entity.put',
              entityType: 'memory_document',
              scope,
              key: verified.doc.memoryId,
              state: toDocumentState(verified.doc, job.context, {
                ...(job.kind === 'vector'
                  ? { vectorState: 'pending', vectorReason: reason }
                  : { graphState: 'pending', graphReason: reason }),
              }),
            },
          ],
          now,
        );
        return true;
      });
    },

    async clearBackgroundPause(job) {
      assertDataScope(job.context.scope);
      if (!job.backgroundPauseReason) return false;
      const scope = job.context.scope;
      const streamKey = agentStreamKey(scope, 'memory');

      return locks.runExclusive(streamKey, async () => {
        const verified = await verifyActiveJob(job);
        if (!verified || verified.jobRow.reason !== job.backgroundPauseReason) return false;
        await commitMemory(scope, [
          {
            op: 'entity.put',
            entityType: 'memory_job',
            scope,
            key: verified.jobRow.jobId,
            state: toJobState(verified.jobRow, { reason: null }),
          },
          {
            op: 'entity.put',
            entityType: 'memory_document',
            scope,
            key: verified.doc.memoryId,
            state: toDocumentState(verified.doc, job.context, {
              ...(job.kind === 'vector' ? { vectorReason: null } : { graphReason: null }),
            }),
          },
        ]);
        return true;
      });
    },

    async failJob(job, reason, outcome = 'failed') {
      assertDataScope(job.context.scope);
      const scope = job.context.scope;
      const streamKey = agentStreamKey(scope, 'memory');

      return locks.runExclusive(streamKey, async () => {
        const verified = await verifyActiveJob(job);
        if (!verified) return false;
        const now = nowIso();
        const docState: BackendMemoryIndexState = outcome === 'skipped' ? 'disabled' : 'failed';
        await commitMemory(
          scope,
          [
            {
              op: 'entity.put',
              entityType: 'memory_job',
              scope,
              key: verified.jobRow.jobId,
              state: toJobState(verified.jobRow, {
                state: outcome,
                claimToken: null,
                reason,
                updatedAt: now,
              }),
            },
            {
              op: 'entity.put',
              entityType: 'memory_document',
              scope,
              key: verified.doc.memoryId,
              state: toDocumentState(verified.doc, job.context, {
                ...(job.kind === 'vector'
                  ? { vectorState: docState, vectorReason: reason }
                  : { graphState: docState, graphReason: reason }),
              }),
            },
          ],
          now,
        );
        return true;
      });
    },

    async retryFailedGraph(scope, profile, graphDefaultEnabled = true) {
      assertDataScope(scope);
      const streamKey = agentStreamKey(scope, 'memory');
      return locks.runExclusive(streamKey, async () => {
        const reader = readGateway.reader.memory;
        if (!(await reader.graphEnabled(scope, graphDefaultEnabled))) return 0;
        const failedJobs = await reader.listFailedGraphJobs(scope, profile);
        if (failedJobs.length === 0) return 0;

        const now = nowIso();
        const mutations: LogicalMutation[] = [];
        let retried = 0;

        for (const failedJob of failedJobs) {
          const doc = await reader.getDocument(scope, failedJob.memoryId);
          if (
            !doc ||
            doc.status !== 'active' ||
            doc.revision !== failedJob.revision ||
            doc.index.graph.indexVersion !== profile
          ) {
            continue;
          }
          retried += 1;
          mutations.push(
            {
              op: 'entity.put',
              entityType: 'memory_job',
              scope,
              key: failedJob.jobId,
              state: toJobState(failedJob, {
                state: 'pending',
                claimToken: null,
                reason: null,
                updatedAt: now,
              }),
            },
            {
              op: 'entity.put',
              entityType: 'memory_document',
              scope,
              key: doc.memoryId,
              state: toDocumentState(doc, failedJob.context, {
                graphState: 'pending',
                graphReason: null,
              }),
            },
          );
        }

        await commitMemory(scope, mutations, now);
        return retried;
      });
    },
  };

  const recent: PlannedRecentMemoryStore = {
    recall(scope, input, now) {
      assertDataScope(scope);
      return readGateway.reader.memory.recallRecentMessages(scope, input, now);
    },

    async ingest(scope, input, now) {
      assertDataScope(scope);
      const { sourceKind, connectionId, conversationId } = input.conversation;
      const streamKey = agentStreamKey(scope, 'memory');

      return locks.runExclusive(streamKey, async () => {
        const reader = readGateway.reader.memory;
        const receipts: RecentMessageReceipt[] = [];
        const mutations: LogicalMutation[] = [];

        // Local intra-batch overlay so multiple messages in one ingest call see each other's updates.
        const msgCache = new Map<string, BackendRecentMessageRow>();
        const windowCache = new Map<string, BackendRecentWindowRow | null>();
        const openWindowByThread = new Map<string, BackendRecentWindowRow | null>();
        const windowStats = new Map<string, { messages: number; characters: number }>();

        const loadWindow = async (windowId: string): Promise<BackendRecentWindowRow | null> => {
          if (windowCache.has(windowId)) return windowCache.get(windowId) ?? null;
          const fetched = await reader.getRecentWindow(scope, windowId);
          windowCache.set(windowId, fetched);
          return fetched;
        };

        const loadWindowStats = async (
          windowId: string,
        ): Promise<{ messages: number; characters: number }> => {
          const cached = windowStats.get(windowId);
          if (cached) return cached;
          const fetched = await reader.getRecentWindowStats(scope, windowId);
          const copy = { messages: fetched.messages, characters: fetched.characters };
          windowStats.set(windowId, copy);
          return copy;
        };

        const resolveCurrentWindow = async (threadKey: string): Promise<string> => {
          let openWin: BackendRecentWindowRow | null;
          if (openWindowByThread.has(threadKey)) {
            openWin = openWindowByThread.get(threadKey) ?? null;
          } else {
            openWin = await reader.findOpenRecentWindow(
              scope,
              sourceKind,
              connectionId,
              conversationId,
              threadKey,
            );
            openWindowByThread.set(threadKey, openWin);
            if (openWin) windowCache.set(openWin.windowId, openWin);
          }

          if (openWin && openWin.state === 'open') {
            if (!isWindowDue(openWin, now)) {
              return openWin.windowId;
            }
            const sealed: BackendRecentWindowRow = {
              ...openWin,
              state: 'sealed',
              sealedAt: now,
            };
            windowCache.set(sealed.windowId, sealed);
            openWindowByThread.set(threadKey, null);
            mutations.push({
              op: 'entity.put',
              entityType: 'recent_window',
              scope,
              key: sealed.windowId,
              state: toRecentWindowState(sealed),
            });
          }

          const newWindowId = randomUUID();
          const opened: BackendRecentWindowRow = {
            windowId: newWindowId,
            scope,
            sourceKind,
            connectionId,
            conversationId,
            threadKey,
            state: 'open',
            revision: 1,
            openedAt: now,
            lastReceivedAt: now,
            sealedAt: null,
            claimToken: null,
            leaseUntil: null,
          };
          windowCache.set(newWindowId, opened);
          openWindowByThread.set(threadKey, opened);
          windowStats.set(newWindowId, { messages: 0, characters: 0 });
          mutations.push({
            op: 'entity.put',
            entityType: 'recent_window',
            scope,
            key: newWindowId,
            state: toRecentWindowState(opened),
          });
          return newWindowId;
        };

        const reviseWindowAfterChange = async (windowId: string, sourceChanged: boolean) => {
          const stats = await loadWindowStats(windowId);
          const win = await loadWindow(windowId);
          if (!win) return;

          if (stats.messages <= 0) {
            windowCache.set(windowId, null);
            if (openWindowByThread.get(win.threadKey)?.windowId === windowId) {
              openWindowByThread.set(win.threadKey, null);
            }
            mutations.push({
              op: 'entity.delete',
              entityType: 'recent_window',
              scope,
              target: { kind: 'key', key: windowId },
            });
            return;
          }

          let nextState = win.state;
          if (nextState === 'open') {
            if (
              isWindowDue(win, now) ||
              stats.messages >= WINDOW_MAX_MESSAGES ||
              stats.characters >= WINDOW_MAX_CHARACTERS
            ) {
              nextState = 'sealed';
            }
          } else if (sourceChanged || nextState === 'processing') {
            nextState = 'sealed';
          }

          const updated: BackendRecentWindowRow = {
            ...win,
            revision: win.revision + 1,
            state: nextState,
            lastReceivedAt: sourceChanged ? now : win.lastReceivedAt,
            sealedAt: nextState === 'sealed' ? (win.sealedAt ?? now) : win.sealedAt,
            claimToken: null,
            leaseUntil: null,
          };
          windowCache.set(windowId, updated);
          if (openWindowByThread.get(win.threadKey)?.windowId === windowId) {
            openWindowByThread.set(win.threadKey, nextState === 'open' ? updated : null);
          }
          mutations.push({
            op: 'entity.put',
            entityType: 'recent_window',
            scope,
            key: windowId,
            state: toRecentWindowState(updated),
          });
        };

        for (const change of input.messages) {
          const { messageId, sourceRevision } = change;
          const sentAt = Date.parse(change.sentAt);
          const expiresAt = sentAt + RETENTION_MS;
          if (expiresAt <= now) {
            receipts.push({ messageId, sourceRevision, status: 'expired' });
            continue;
          }

          const previous =
            msgCache.get(messageId) ??
            (await reader.getRecentMessage(
              scope,
              sourceKind,
              connectionId,
              conversationId,
              messageId,
            ));

          if (previous) {
            if (sourceRevision < previous.sourceRevision) {
              receipts.push({ messageId, sourceRevision, status: 'stale' });
              continue;
            }
            if (sourceRevision === previous.sourceRevision) {
              if (!isSameRecentMessage(previous, change, sentAt)) {
                throw new ApplicationError('conflict', 'recent_message_revision_conflict');
              }
              receipts.push({ messageId, sourceRevision, status: 'duplicate' });
              continue;
            }
            if (previous.sentAt !== sentAt) {
              throw new ApplicationError('conflict', 'recent_message_sent_at_conflict');
            }
          }

          const upsert = change.op === 'upsert' ? change : null;
          const threadKey = upsert?.threadId ?? '';
          const oldWindowId = previous?.windowId ?? null;
          const nextWindowId = upsert
            ? oldWindowId && previous?.threadKey === threadKey
              ? oldWindowId
              : await resolveCurrentWindow(threadKey)
            : null;

          const rowId = previous ? previous.id : await monotonicIds.next('recent_message');
          const nextBody = upsert?.text ?? '';

          // Update cached window stats before revising windows.
          if (oldWindowId && oldWindowId !== nextWindowId) {
            const oldStats = await loadWindowStats(oldWindowId);
            oldStats.messages = Math.max(0, oldStats.messages - 1);
            oldStats.characters = Math.max(0, oldStats.characters - (previous?.body.length ?? 0));
          }
          if (nextWindowId) {
            const nextStats = await loadWindowStats(nextWindowId);
            if (oldWindowId === nextWindowId && previous) {
              nextStats.characters = Math.max(
                0,
                nextStats.characters - previous.body.length + nextBody.length,
              );
            } else {
              nextStats.messages += 1;
              nextStats.characters += nextBody.length;
            }
          }

          const nextRow: BackendRecentMessageRow = {
            id: rowId,
            scope,
            sourceKind,
            connectionId,
            conversationId,
            sourceMessageId: messageId,
            sourceRevision,
            sentAt,
            expiresAt,
            threadKey,
            authorId: upsert?.authorId ?? null,
            authorRole: upsert?.authorRole ?? null,
            replyToMessageId: upsert?.replyToMessageId ?? null,
            windowId: nextWindowId,
            state: upsert ? 'active' : 'retracted',
            body: nextBody,
          };
          msgCache.set(messageId, nextRow);

          mutations.push({
            op: 'entity.put',
            entityType: 'recent_message',
            scope,
            key: [rowId],
            state: {
              id: rowId,
              sourceKind,
              connectionId,
              conversationId,
              sourceMessageId: messageId,
              sourceRevision,
              sentAt,
              expiresAt,
              threadKey,
              authorId: nextRow.authorId,
              authorRole: nextRow.authorRole,
              replyToMessageId: nextRow.replyToMessageId,
              windowId: nextRow.windowId,
              state: nextRow.state,
              body: nextRow.body,
              searchText: upsert?.searchText ?? '',
            },
          });

          if (oldWindowId && oldWindowId !== nextWindowId) {
            await reviseWindowAfterChange(oldWindowId, true);
          }
          if (nextWindowId) {
            await reviseWindowAfterChange(nextWindowId, true);
          }

          receipts.push({ messageId, sourceRevision, status: 'applied' });
        }

        await commitMemory(scope, mutations);
        return receipts;
      });
    },

    async claim(scope, input, now) {
      assertDataScope(scope);
      if (input.conversations.length === 0) return null;
      const streamKey = agentStreamKey(scope, 'memory');

      return locks.runExclusive(streamKey, async () => {
        const reader = readGateway.reader.memory;
        const mutations: LogicalMutation[] = [];

        // 1. Seal any open windows that are now due.
        const dueOpen = await reader.listDueOpenRecentWindows(
          scope,
          input.conversations,
          now - IDLE_MS,
          now - MAX_AGE_MS,
        );
        const sealedNow: BackendRecentWindowRow[] = [];
        for (const win of dueOpen) {
          const sealed: BackendRecentWindowRow = {
            ...win,
            state: 'sealed',
            sealedAt: now,
          };
          sealedNow.push(sealed);
          mutations.push({
            op: 'entity.put',
            entityType: 'recent_window',
            scope,
            key: sealed.windowId,
            state: toRecentWindowState(sealed),
          });
        }

        // 2. Pick earliest claimable window across already-sealed/expired + newly sealed.
        const existingClaimable = await reader.findClaimableRecentWindow(
          scope,
          input.conversations,
          now,
        );

        const candidates: {
          readonly window: BackendRecentWindowRow;
          readonly messages: readonly BackendRecentMessageRow[];
        }[] = [];

        if (existingClaimable) {
          const msgs = await reader.listRecentWindowMessages(scope, existingClaimable.windowId);
          if (msgs.some((m) => m.expiresAt > now)) {
            candidates.push({ window: existingClaimable, messages: msgs });
          }
        }
        for (const sealed of sealedNow) {
          if (existingClaimable && sealed.windowId === existingClaimable.windowId) continue;
          const msgs = await reader.listRecentWindowMessages(scope, sealed.windowId);
          if (msgs.some((m) => m.expiresAt > now)) {
            candidates.push({ window: sealed, messages: msgs });
          }
        }

        if (candidates.length === 0) {
          await commitMemory(scope, mutations);
          return null;
        }

        candidates.sort((a, b) => {
          const sa = a.window.sealedAt ?? Number.MAX_SAFE_INTEGER;
          const sb = b.window.sealedAt ?? Number.MAX_SAFE_INTEGER;
          if (sa !== sb) return sa - sb;
          return a.window.windowId < b.window.windowId
            ? -1
            : a.window.windowId > b.window.windowId
              ? 1
              : 0;
        });

        const chosen = candidates[0]!;
        const expiredMsgs = chosen.messages.filter((m) => m.expiresAt <= now);
        const activeMsgs = chosen.messages
          .filter((m) => m.expiresAt > now)
          .sort((a, b) => (a.sentAt !== b.sentAt ? a.sentAt - b.sentAt : a.id - b.id));

        let nextRevision = chosen.window.revision;
        if (expiredMsgs.length > 0) {
          for (const msg of expiredMsgs) {
            mutations.push({
              op: 'entity.delete',
              entityType: 'recent_message',
              scope,
              target: { kind: 'key', key: [msg.id] },
            });
          }
          nextRevision += 1;
        }

        const claimToken = randomUUID();
        const leaseUntil = Math.min(now + LEASE_MS, ...activeMsgs.map((m) => m.expiresAt));
        const claimedWindow: BackendRecentWindowRow = {
          ...chosen.window,
          revision: nextRevision,
          state: 'processing',
          sealedAt: chosen.window.sealedAt ?? now,
          claimToken,
          leaseUntil,
        };
        mutations.push({
          op: 'entity.put',
          entityType: 'recent_window',
          scope,
          key: claimedWindow.windowId,
          state: toRecentWindowState(claimedWindow),
        });

        await commitMemory(scope, mutations);

        return {
          windowId: claimedWindow.windowId,
          revision: claimedWindow.revision,
          claimToken,
          leaseUntil: new Date(leaseUntil).toISOString(),
          conversation: {
            sourceKind: claimedWindow.sourceKind,
            connectionId: claimedWindow.connectionId,
            conversationId: claimedWindow.conversationId,
          },
          messages: activeMsgs.map(toRecentMessageHit),
        };
      });
    },

    async finish(scope, input, now) {
      assertDataScope(scope);
      const streamKey = agentStreamKey(scope, 'memory');

      await locks.runExclusive(streamKey, async () => {
        const win = await readGateway.reader.memory.getRecentWindow(scope, input.windowId);
        if (win && win.revision === input.revision && win.claimToken === input.claimToken) {
          if (win.state === 'processing' && win.leaseUntil !== null && win.leaseUntil > now) {
            const finished: BackendRecentWindowRow = {
              ...win,
              state: input.outcome,
              leaseUntil: null,
            };
            await commitMemory(scope, [
              {
                op: 'entity.put',
                entityType: 'recent_window',
                scope,
                key: finished.windowId,
                state: toRecentWindowState(finished),
              },
            ]);
            return;
          }
          if (win.state === input.outcome) {
            return;
          }
        }
        throw new ApplicationError('conflict', 'recent_window_claim_invalid');
      });
    },

    async prune(now, limit) {
      if (limit <= 0) return 0;
      // Deadlock-free cross-scope prune: discover candidate scopes lock-free -> per-stream lock -> re-query live expired rows under lock & emit exact key deletes.
      const expired = await readGateway.reader.memory.listExpiredRecentMessageIds(now, limit);
      if (expired.length === 0) return 0;

      const byStream = new Map<
        StreamKey,
        {
          readonly scope: DataScope;
          readonly candidateIds: Set<number>;
        }
      >();
      for (const item of expired) {
        const streamKey = agentStreamKey(item.scope, 'memory');
        let group = byStream.get(streamKey);
        if (!group) {
          group = { scope: item.scope, candidateIds: new Set<number>() };
          byStream.set(streamKey, group);
        }
        group.candidateIds.add(item.id);
      }

      let deletedCount = 0;

      for (const [streamKey, group] of byStream) {
        const remainingBudget = limit - deletedCount;
        if (remainingBudget <= 0) break;

        await locks.runExclusive(streamKey, async () => {
          const reader = readGateway.reader.memory;
          // Re-query live expired messages for ONLY this scope inside its StreamLock (O(A) instead of O(A^2))
          // so concurrent prune() calls never double-delete, double-count, or bump window revisions unnecessarily.
          const liveExpired = await reader.listExpiredRecentMessageIds(
            now,
            remainingBudget,
            group.scope,
          );
          const toDelete: { readonly id: number; readonly windowId: string }[] = [];
          for (const row of liveExpired) {
            if (toDelete.length >= remainingBudget) break;
            if (
              row.scope.tenantId === group.scope.tenantId &&
              row.scope.accountId === group.scope.accountId &&
              row.scope.agentId === group.scope.agentId &&
              group.candidateIds.has(row.id)
            ) {
              toDelete.push({ id: row.id, windowId: row.windowId });
            }
          }
          if (toDelete.length === 0) return;

          const mutations: LogicalMutation[] = [];
          const deletedIds = new Set<number>();
          const affectedWindows = new Set<string>();

          for (const item of toDelete) {
            deletedIds.add(item.id);
            if (item.windowId) affectedWindows.add(item.windowId);
            mutations.push({
              op: 'entity.delete',
              entityType: 'recent_message',
              scope: group.scope,
              target: { kind: 'key', key: [item.id] },
            });
          }

          for (const windowId of affectedWindows) {
            const win = await reader.getRecentWindow(group.scope, windowId);
            if (!win) continue;
            const windowMessages = await reader.listRecentWindowMessages(group.scope, windowId);
            const removedFromWindow = windowMessages.some((msg) => deletedIds.has(msg.id));
            if (!removedFromWindow) continue;

            const remaining = windowMessages.filter((msg) => !deletedIds.has(msg.id));
            if (remaining.length === 0) {
              mutations.push({
                op: 'entity.delete',
                entityType: 'recent_window',
                scope: group.scope,
                target: { kind: 'key', key: windowId },
              });
            } else {
              const remainingChars = remaining.reduce((sum, msg) => sum + msg.body.length, 0);
              let nextState = win.state;
              if (nextState === 'open') {
                if (
                  isWindowDue(win, now) ||
                  remaining.length >= WINDOW_MAX_MESSAGES ||
                  remainingChars >= WINDOW_MAX_CHARACTERS
                ) {
                  nextState = 'sealed';
                }
              } else if (nextState === 'processing') {
                nextState = 'sealed';
              }
              const updated: BackendRecentWindowRow = {
                ...win,
                revision: win.revision + 1,
                state: nextState,
                sealedAt: nextState === 'sealed' ? (win.sealedAt ?? now) : win.sealedAt,
                claimToken: null,
                leaseUntil: null,
              };
              mutations.push({
                op: 'entity.put',
                entityType: 'recent_window',
                scope: group.scope,
                key: windowId,
                state: toRecentWindowState(updated),
              });
            }
          }

          await commitMemory(group.scope, mutations);
          deletedCount += toDelete.length;
        });
      }

      return deletedCount;
    },
  };

  const recentJsonl: PlannedRecentJsonlStore = {
    recall(scope, input) {
      assertDataScope(scope);
      return readGateway.reader.memory.recallRecentJsonl(scope, input);
    },

    list(scope, input, now) {
      assertDataScope(scope);
      return readGateway.reader.memory.listRecentMemory(scope, input, now);
    },

    async importBatch(scope, input, now) {
      assertDataScope(scope);
      const importKeyHash = createHash('sha256').update(input.importKey).digest('hex');
      const streamKey = agentStreamKey(scope, 'memory');

      return locks.runExclusive(streamKey, async () => {
        const reader = readGateway.reader.memory;
        const previous = await reader.getRecentJsonlImportByHash(scope, importKeyHash);
        const { format, startLine, nextLine, hash, chunks, skippedRecords } = input;

        if (previous) {
          if (previous.deleted) {
            throw new ApplicationError('conflict', 'recent_jsonl_import_deleted');
          }
          if (previous.format !== format) {
            throw new ApplicationError('conflict', 'recent_jsonl_format_conflict');
          }
          if (
            previous.lastStartLine === startLine &&
            previous.nextLine === nextLine &&
            previous.lastHash === hash
          ) {
            return {
              id: previous.id,
              nextLine,
              addedChunks: previous.lastAddedChunks ?? 0,
              skippedRecords: previous.lastSkippedRecords ?? 0,
            };
          }
          if (previous.nextLine !== startLine) {
            throw new ApplicationError('conflict', 'recent_jsonl_batch_out_of_order');
          }
        }

        const id = previous ? previous.id : randomUUID();
        const rowIds = await monotonicIds.allocate('recent_jsonl_chunk', chunks.length);
        const mutations: LogicalMutation[] = [
          {
            op: 'entity.put',
            entityType: 'recent_jsonl_import',
            scope,
            key: id,
            state: {
              id,
              importKeyHash,
              deleted: false,
              format,
              lastStartLine: startLine,
              nextLine,
              lastHash: hash,
              lastAddedChunks: chunks.length,
              lastSkippedRecords: skippedRecords,
            },
          },
        ];

        for (let i = 0; i < chunks.length; i++) {
          const chunk = chunks[i]!;
          const rowId = rowIds[i]!;
          mutations.push({
            op: 'entity.put',
            entityType: 'recent_jsonl_chunk',
            scope,
            key: [rowId],
            state: {
              rowId,
              importId: id,
              line: chunk.line,
              part: chunk.part,
              body: chunk.text,
              role: chunk.role,
              occurredAt: chunk.occurredAt ?? null,
              indexedAt: now,
              searchText: chunk.searchText,
            },
          });
        }

        await commitMemory(scope, mutations);
        return {
          id,
          nextLine,
          addedChunks: chunks.length,
          skippedRecords,
        };
      });
    },

    async remove(scope, id, chunkIds) {
      assertDataScope(scope);
      const streamKey = agentStreamKey(scope, 'memory');

      return locks.runExclusive(streamKey, async () => {
        const row = await readGateway.reader.memory.getRecentJsonlImportById(scope, id);
        if (!row) return false;
        if (row.deleted) return true;

        const mutations: LogicalMutation[] = [];
        if (chunkIds === undefined) {
          mutations.push(
            {
              op: 'entity.delete',
              entityType: 'recent_jsonl_chunk',
              scope,
              target: { kind: 'parent', parentKey: id },
            },
            {
              op: 'entity.put',
              entityType: 'recent_jsonl_import',
              scope,
              key: id,
              state: {
                id,
                importKeyHash: row.importKeyHash,
                deleted: true,
                format: null,
                lastStartLine: null,
                nextLine: null,
                lastHash: null,
                lastAddedChunks: null,
                lastSkippedRecords: null,
              },
            },
          );
        } else {
          for (const chunkId of chunkIds) {
            const [owner, line, part] = chunkId.split(':');
            const lineNumber = Number(line);
            const partNumber = Number(part);
            if (
              owner === id &&
              Number.isSafeInteger(lineNumber) &&
              Number.isSafeInteger(partNumber) &&
              chunkId === `${id}:${lineNumber}:${partNumber}`
            ) {
              mutations.push({
                op: 'entity.delete',
                entityType: 'recent_jsonl_chunk',
                scope,
                target: { kind: 'key', key: [id, lineNumber, partNumber] },
              });
            }
          }
        }

        await commitMemory(scope, mutations);
        return true;
      });
    },
  };

  return { documents, recent, recentJsonl };
}
