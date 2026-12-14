import { eventVectorExpired } from '@hi-harness/storage';
import { prepareCached } from '../stmt-cache.js';
import type { DatabaseSync, SQLInputValue } from 'node:sqlite';
import {
  ApplicationError,
  assertDataScope,
  isBackgroundPauseReason,
  type DataScope,
  type JsonValue,
  type MemoryDateRange,
  type MemoryGraphFailure,
  type RecentConversationRef,
  type RecentJsonlChunk,
  type RecentJsonlFormat,
  type RecentMemoryListItem,
  type RecentMemoryPage,
  type RecentMessageHit,
  type RequestContext,
} from '@hi-harness/contracts';
import type {
  BackendMemoryChunk,
  BackendMemoryDocument,
  BackendMemoryFact,
  BackendMemoryFactHit,
  BackendMemoryHit,
  BackendMemoryIndex,
  BackendMemoryIndexKind,
  BackendMemoryJobRow,
  BackendMemoryLinks,
  BackendMemoryReceipt,
  BackendMemorySearchFilter,
  BackendMemoryVectorHit,
  BackendRecentJsonlImportRow,
  BackendRecentMessageRow,
  BackendRecentWindowRow,
  MemoryBackendReader,
} from '@hi-harness/storage';

type Row = Record<string, unknown>;

const parse = <T>(value: unknown): T => JSON.parse(String(value)) as T;

function scopeValues(scope: DataScope): [string, string, string] {
  assertDataScope(scope);
  return [scope.tenantId, scope.accountId, scope.agentId];
}

// Pure entity-alias helpers (structurally identical to `@hi-harness/memory` links.ts, zero package cycle).
const FULL_PERSON_NAME_RE =
  /(?:^|[^\p{L}\p{N}_.@/-])(\p{Script=Han}{2,6})\s*\(\s*(\p{Script=Han}{2,4})\s*\)/gu;
const ROLE_NAMES = new Set(['用户', '同事', '助手', '员工', '实习', '实习生', '负责人', '管理员']);

function normalizeEntityName(name: string): string {
  return name.normalize('NFKC').toLowerCase().replace(/\s+/g, '');
}

function groundedPersonNames(name: string, quotes: readonly { text: string }[]): Set<string> {
  const normalized = normalizeEntityName(name);
  const names = new Set<string>();
  for (const { text } of quotes) {
    for (const [, nick, full] of text.normalize('NFKC').matchAll(FULL_PERSON_NAME_RE)) {
      if (nick === full || ROLE_NAMES.has(nick!) || ROLE_NAMES.has(full!)) continue;
      const pair = `${nick}(${full})`;
      if (normalized === nick || normalized === full || normalized === pair) names.add(pair);
    }
  }
  return names;
}

function entityAliases(name: string): string[] {
  const text = normalizeEntityName(name);
  const parts = /^(.+?)\((.+)\)$/.exec(text);
  return parts ? [text, ...[parts[1]!, parts[2]!].filter((part) => part.length >= 2)] : [text];
}

function indexFromRow(row: Row): BackendMemoryIndex {
  const revision = Number(row['revision']);
  const active = row['status'] === 'active';
  const channel = (kind: BackendMemoryIndexKind) => {
    const state = active ? String(row[kind + '_state']) : 'disabled';
    const profile = row[kind + '_profile'];
    const reason = active ? row[kind + '_reason'] : 'deleted';
    return {
      state: state as BackendMemoryIndex['vector']['state'],
      ...(state === 'ready' ? { indexedRevision: revision } : {}),
      ...(typeof profile === 'string' ? { indexVersion: profile } : {}),
      ...(typeof reason === 'string' ? { reason } : {}),
    };
  };
  return {
    keyword: active
      ? { state: 'ready', indexedRevision: revision, indexVersion: String(row['keyword_version']) }
      : { state: 'disabled', reason: 'deleted' },
    vector: channel('vector'),
    graph: channel('graph'),
  };
}

function documentFromRow(row: Row): BackendMemoryDocument {
  return {
    memoryId: String(row['id']),
    revision: Number(row['revision']),
    status: row['status'] as 'active' | 'deleted',
    document: row['document'] === null ? null : parse<JsonValue>(row['document']),
    contentHash: row['content_hash'] === null ? null : String(row['content_hash']),
    createdAt: String(row['created_at']),
    updatedAt: String(row['updated_at']),
    index: indexFromRow(row),
  };
}

function filtersSql(filter: BackendMemorySearchFilter): { sql: string; values: SQLInputValue[] } {
  const clauses: string[] = [];
  const values: SQLInputValue[] = [];
  if (filter.goalId === undefined) {
    clauses.push("json_extract(d.document,'$.goalId') IS NULL");
  } else {
    clauses.push(
      "(json_extract(d.document,'$.goalId') IS NULL OR json_extract(d.document,'$.goalId')=?)",
    );
    values.push(filter.goalId);
  }
  if (filter.sourceKinds?.length) {
    clauses.push(
      `json_extract(d.document,'$.source.kind') IN (${filter.sourceKinds.map(() => '?').join(',')})`,
    );
    values.push(...filter.sourceKinds);
  }
  if (filter.excludeSourceKinds?.length) {
    clauses.push(
      `json_extract(d.document,'$.source.kind') NOT IN (${filter.excludeSourceKinds.map(() => '?').join(',')})`,
    );
    values.push(...filter.excludeSourceKinds);
  }
  if (filter.types?.length) {
    clauses.push(`json_extract(d.document,'$.type') IN (${filter.types.map(() => '?').join(',')})`);
    values.push(...filter.types);
  }
  for (const tag of filter.tags ?? []) {
    clauses.push(
      "EXISTS(SELECT 1 FROM json_each(json_extract(d.document,'$.tags')) WHERE value=?)",
    );
    values.push(tag);
  }
  return { sql: clauses.length ? ' AND ' + clauses.join(' AND ') : '', values };
}

function hitFromRow(row: Row): BackendMemoryHit {
  return {
    memoryId: String(row['memory_id']),
    revision: Number(row['revision']),
    document: parse<JsonValue>(row['document']),
    chunk: parse<BackendMemoryChunk>(row['chunk']),
  };
}

function jobFromRow(row: Row): BackendMemoryJobRow {
  const reason =
    row['reason'] === null || row['reason'] === undefined ? null : String(row['reason']);
  return {
    jobId: String(row['id']),
    scope: {
      tenantId: String(row['tenant']),
      accountId: String(row['account']),
      agentId: String(row['agent']),
    },
    kind: row['kind'] as BackendMemoryIndexKind,
    profile: String(row['profile']),
    memoryId: String(row['memory_id']),
    revision: Number(row['revision']),
    state: row['state'] as BackendMemoryJobRow['state'],
    claimToken: row['claim_token'] === null ? null : String(row['claim_token']),
    context: parse<RequestContext>(row['context']),
    reason,
    ...(isBackgroundPauseReason(reason) ? { backgroundPauseReason: reason } : {}),
    createdAt: String(row['created_at']),
    updatedAt: String(row['updated_at']),
  };
}

function recentMessageRow(row: Row): BackendRecentMessageRow {
  return {
    id: Number(row['id']),
    scope: {
      tenantId: String(row['tenant']),
      accountId: String(row['account']),
      agentId: String(row['agent']),
    },
    sourceKind: row['source_kind'] as RecentConversationRef['sourceKind'],
    connectionId: String(row['connection_id']),
    conversationId: String(row['conversation_id']),
    sourceMessageId: String(row['source_message_id']),
    sourceRevision: Number(row['source_revision']),
    sentAt: Number(row['sent_at']),
    expiresAt: Number(row['expires_at']),
    threadKey: String(row['thread_key']),
    authorId: row['author_id'] === null ? null : String(row['author_id']),
    authorRole: row['author_role'] === null ? null : String(row['author_role']),
    replyToMessageId:
      row['reply_to_message_id'] === null ? null : String(row['reply_to_message_id']),
    windowId: row['window_id'] === null ? null : String(row['window_id']),
    state: row['state'] as 'active' | 'retracted',
    body: String(row['body']),
  };
}

function recentWindowRow(row: Row): BackendRecentWindowRow {
  return {
    windowId: String(row['window_id']),
    scope: {
      tenantId: String(row['tenant']),
      accountId: String(row['account']),
      agentId: String(row['agent']),
    },
    sourceKind: row['source_kind'] as RecentConversationRef['sourceKind'],
    connectionId: String(row['connection_id']),
    conversationId: String(row['conversation_id']),
    threadKey: String(row['thread_key']),
    state: row['state'] as BackendRecentWindowRow['state'],
    revision: Number(row['revision']),
    openedAt: Number(row['opened_at']),
    lastReceivedAt: Number(row['last_received_at']),
    sealedAt: row['sealed_at'] === null ? null : Number(row['sealed_at']),
    claimToken: row['claim_token'] === null ? null : String(row['claim_token']),
    leaseUntil: row['lease_until'] === null ? null : Number(row['lease_until']),
  };
}

function recentMessageHit(row: Row): RecentMessageHit {
  return {
    conversation: {
      sourceKind: row['source_kind'] as RecentConversationRef['sourceKind'],
      connectionId: String(row['connection_id']),
      conversationId: String(row['conversation_id']),
    },
    messageId: String(row['source_message_id']),
    sourceRevision: Number(row['source_revision']),
    sentAt: new Date(Number(row['sent_at'])).toISOString(),
    ...(row['thread_key'] ? { threadId: String(row['thread_key']) } : {}),
    ...(row['author_id'] === null ? {} : { authorId: String(row['author_id']) }),
    ...(row['author_role'] === null ? {} : { authorRole: String(row['author_role']) }),
    ...(row['reply_to_message_id'] === null
      ? {}
      : { replyToMessageId: String(row['reply_to_message_id']) }),
    text: String(row['body']),
    windowId: String(row['window_id']),
  };
}

function recentJsonlChunkHit(row: Row): RecentJsonlChunk {
  const id = String(row['import_id']);
  const line = Number(row['line']);
  const part = Number(row['part']);
  return {
    id,
    chunkId: `${id}:${line}:${part}`,
    line,
    part,
    text: String(row['body']),
    role: row['role'] as RecentJsonlChunk['role'],
    ...(row['occurred_at'] === null ? {} : { occurredAt: String(row['occurred_at']) }),
  };
}

function recentJsonlImportRow(row: Row): BackendRecentJsonlImportRow {
  return {
    id: String(row['id']),
    scope: {
      tenantId: String(row['tenant']),
      accountId: String(row['account']),
      agentId: String(row['agent']),
    },
    importKeyHash: String(row['import_key_hash']),
    deleted: row['deleted'] === 1,
    format: row['format'] === null ? null : (row['format'] as RecentJsonlFormat),
    lastStartLine: row['last_start_line'] === null ? null : Number(row['last_start_line']),
    nextLine: row['next_line'] === null ? null : Number(row['next_line']),
    lastHash: row['last_hash'] === null ? null : String(row['last_hash']),
    lastAddedChunks: row['last_added_chunks'] === null ? null : Number(row['last_added_chunks']),
    lastSkippedRecords:
      row['last_skipped_records'] === null ? null : Number(row['last_skipped_records']),
  };
}

type RecentListCursor = [time: number, kind: 0 | 1, rowId: number];

function parseRecentListCursor(cursor?: string): RecentListCursor {
  if (cursor === undefined) return [Number.MAX_SAFE_INTEGER, 1, Number.MAX_SAFE_INTEGER];
  if (!/^[A-Za-z0-9_-]{1,128}$/.test(cursor)) {
    throw new ApplicationError('invalid_request', 'invalid_recent_memory_cursor');
  }
  let decoded: unknown;
  try {
    decoded = JSON.parse(Buffer.from(cursor, 'base64url').toString('utf8'));
  } catch {
    throw new ApplicationError('invalid_request', 'invalid_recent_memory_cursor');
  }
  if (!Array.isArray(decoded) || decoded.length !== 3) {
    throw new ApplicationError('invalid_request', 'invalid_recent_memory_cursor');
  }
  const [time, kind, rowId] = decoded;
  if (
    !Number.isSafeInteger(time) ||
    (kind !== 0 && kind !== 1) ||
    !Number.isSafeInteger(rowId) ||
    rowId < 1
  ) {
    throw new ApplicationError('invalid_request', 'invalid_recent_memory_cursor');
  }
  return [time as number, kind, rowId as number];
}

const ALLOWED_CTE = `WITH allowed AS (
  SELECT DISTINCT json_extract(value, '$.sourceKind') AS source_kind,
    json_extract(value, '$.connectionId') AS connection_id,
    json_extract(value, '$.conversationId') AS conversation_id FROM json_each(?)
)`;
const ALLOWED_KEY = `allowed.source_kind=r.source_kind AND allowed.connection_id=r.connection_id
  AND allowed.conversation_id=r.conversation_id`;
const ALLOWED_CONVERSATION = `EXISTS (SELECT 1 FROM allowed WHERE ${ALLOWED_KEY})`;

export interface MemoryDbSource {
  getDb(scope: DataScope): DatabaseSync | null;
  listAllDbs?: () => readonly DatabaseSync[] | Promise<readonly DatabaseSync[]>;
  forEachDb?: (visitor: (db: DatabaseSync) => void) => void | Promise<void>;
}

/**
 * Shared SQLite `MemoryBackendReader` covering long-term memory (`memory_*`),
 * recent conversation memory (`memory_recent_*`, `memory_extraction_windows`),
 * and recent JSONL imports (`memory_recent_jsonl_*`), including FTS5 queries.
 */
export function createSqliteMemoryReader(
  dbOrSource: DatabaseSync | MemoryDbSource,
): MemoryBackendReader {
  const source: MemoryDbSource =
    'getDb' in dbOrSource
      ? dbOrSource
      : {
          getDb: () => dbOrSource,
          listAllDbs: () => [dbOrSource],
        };

  const visitAllDbs = async (visitor: (db: DatabaseSync) => void): Promise<void> => {
    if (source.forEachDb) {
      await source.forEachDb(visitor);
      return;
    }
    if (source.listAllDbs) {
      for (const db of await source.listAllDbs()) {
        visitor(db);
      }
    }
  };

  function isGraphEnabledOnDb(
    db: DatabaseSync,
    scope: DataScope,
    defaultEnabled: boolean,
  ): boolean {
    const row = prepareCached(
      db,
      'SELECT enabled FROM memory_graph_settings WHERE tenant=? AND account=? AND agent=?',
    ).get(...scopeValues(scope));
    return row ? row['enabled'] === 1 : defaultEnabled;
  }

  return {
    async getDocument(scope: DataScope, memoryId: string): Promise<BackendMemoryDocument | null> {
      const db = source.getDb(scope);
      if (!db) return null;
      const row = prepareCached(
        db,
        'SELECT * FROM memory_documents WHERE tenant=? AND account=? AND agent=? AND id=?',
      ).get(...scopeValues(scope), memoryId);
      return row ? documentFromRow(row) : null;
    },

    async originalNeighbors(scope, memoryId, revision) {
      const db = source.getDb(scope);
      if (!db) return [];
      const keys = scopeValues(scope);
      // Resolve the boundary from the current revision, never from tool arguments.
      const eligible = `tenant=? AND account=? AND agent=? AND status='active'
        AND json_extract(document,'$.source.kind')='original'
        AND json_extract(document,'$.goalId') IS NULL`;
      const time = "julianday(json_extract(document,'$.source.occurredAt'))";
      const event = "(substr(json_extract(document,'$.source.id'),1,6)='event:')";
      const thread = "json_extract(document,'$.source.conversationId')";
      const anchor = prepareCached(
        db,
        `SELECT ${thread} AS thread, ${time} AS at_time,
        ${event} AS is_event, json_extract(document,'$.source.id') AS source_id
        FROM memory_documents WHERE ${eligible} AND id=? AND revision=?`,
      ).get(...keys, memoryId, revision);
      if (
        !anchor ||
        typeof anchor['thread'] !== 'string' ||
        !anchor['thread'].trim() ||
        typeof anchor['at_time'] !== 'number' ||
        typeof anchor['is_event'] !== 'number' ||
        typeof anchor['source_id'] !== 'string'
      )
        return [];
      const side = (before: boolean) => {
        const order = before ? 'DESC' : 'ASC';
        const rows = prepareCached(
          db,
          `SELECT json_extract(document,'$.content') AS content,
          json_extract(document,'$.source.occurredAt') AS occurred_at
          FROM memory_documents WHERE ${eligible} AND ${thread}=? AND ${event}=?
          AND (${time},id) ${before ? '<' : '>'} (?,?)
          AND json_extract(document,'$.source.id')<>?
          ORDER BY ${time} ${order},id ${order} LIMIT 6`,
        ).all(
          ...keys,
          anchor['thread']!,
          anchor['is_event']!,
          anchor['at_time']!,
          memoryId,
          anchor['source_id']!,
        );
        return (before ? rows.reverse() : rows).map((row) => ({
          side: before ? ('before' as const) : ('after' as const),
          content: String(row['content']),
          occurredAt: String(row['occurred_at']),
        }));
      };
      return [...side(true), ...side(false)];
    },

    async getDocumentContext(scope: DataScope, memoryId: string): Promise<RequestContext | null> {
      const db = source.getDb(scope);
      if (!db) return null;
      const row = prepareCached(
        db,
        'SELECT context FROM memory_documents WHERE tenant=? AND account=? AND agent=? AND id=?',
      ).get(...scopeValues(scope), memoryId);
      if (!row || row['context'] === null || row['context'] === undefined) return null;
      return parse<RequestContext>(row['context']);
    },

    async listDocuments(
      scope: DataScope,
      filter: BackendMemorySearchFilter,
      query: string,
      limit: number,
      cursor?: string,
    ): Promise<readonly BackendMemoryDocument[]> {
      const db = source.getDb(scope);
      if (!db) return [];
      const selection = filtersSql(filter);
      return prepareCached(
        db,
        `SELECT d.* FROM memory_documents d
        WHERE d.tenant=? AND d.account=? AND d.agent=? AND d.status='active'${selection.sql}
          AND d.id>? AND (?='' OR instr(lower(json_extract(d.document,'$.content')),lower(?))>0
          OR instr(lower(COALESCE(json_extract(d.document,'$.title'),'')),lower(?))>0)
        ORDER BY d.id LIMIT ?`,
      )
        .all(...scopeValues(scope), ...selection.values, cursor ?? '', query, query, query, limit)
        .map(documentFromRow);
    },

    async getChunks(scope: DataScope, memoryId: string): Promise<readonly BackendMemoryChunk[]> {
      const db = source.getDb(scope);
      if (!db) return [];
      return prepareCached(
        db,
        'SELECT value FROM memory_chunks WHERE tenant=? AND account=? AND agent=? AND memory_id=? ORDER BY rowid',
      )
        .all(...scopeValues(scope), memoryId)
        .map((row) => parse<BackendMemoryChunk>(row['value']));
    },

    async keywordSearch(
      scope: DataScope,
      terms: readonly string[],
      filter: BackendMemorySearchFilter,
      limit: number,
    ): Promise<readonly BackendMemoryHit[]> {
      if (!terms.length) return [];
      const db = source.getDb(scope);
      if (!db) return [];
      const query = [...new Set(terms)]
        .map((term) => '"' + term.replaceAll('"', '""') + '"')
        .join(' OR ');
      const selection = filtersSql(filter);
      return prepareCached(
        db,
        `SELECT c.memory_id,c.revision,c.value AS chunk,d.document
        FROM memory_fts CROSS JOIN memory_chunks c ON c.rowid=memory_fts.rowid
        JOIN memory_documents d ON d.tenant=c.tenant AND d.account=c.account AND d.agent=c.agent AND d.id=c.memory_id
        WHERE memory_fts MATCH ? AND c.tenant=? AND c.account=? AND c.agent=? AND d.status='active' AND d.revision=c.revision${selection.sql}
        ORDER BY bm25(memory_fts,5.0,1.0),c.memory_id,c.rowid LIMIT ?`,
      )
        .all(query, ...scopeValues(scope), ...selection.values, limit)
        .map(hitFromRow);
    },

    async expiredEventVectors(now, limit) {
      const results: {
        scope: DataScope;
        memoryId: string;
        revision: number;
        context: RequestContext;
      }[] = [];
      await visitAllDbs((db) => {
        if (results.length >= limit) return;
        const rows = prepareCached(
          db,
          `SELECT tenant,account,agent,id,revision,context,created_at,
          json_extract(document,'$.source') AS source FROM memory_documents
          WHERE status='active' AND vector_profile IS NOT NULL
          AND json_extract(document,'$.source.kind') IN ('event','original')`,
        ).iterate();
        for (const row of rows) {
          if (
            !eventVectorExpired(
              { source: parse<JsonValue>(row['source']) },
              String(row['created_at']),
              now,
            )
          )
            continue;
          results.push({
            scope: {
              tenantId: String(row['tenant']),
              accountId: String(row['account']),
              agentId: String(row['agent']),
            },
            memoryId: String(row['id']),
            revision: Number(row['revision']),
            context: parse<RequestContext>(row['context']),
          });
          if (results.length >= limit) return;
        }
      });
      return results;
    },

    async vectorCandidates(scope, profile, filter, limit, visit, now = Date.now()) {
      const db = source.getDb(scope);
      if (!db) return [];
      const selection = filtersSql(filter);
      // Never hold a SQLite cursor across a yield. Bound the scan at its initial high-water
      // mark so an active writer cannot extend a recall indefinitely.
      const upper = visit
        ? Number(
            prepareCached(db, 'SELECT MAX(rowid) AS id FROM memory_vectors').get()?.['id'] ?? 0,
          )
        : 0;
      const pageSize = 128;
      const statement = prepareCached(
        db,
        `SELECT v.rowid AS cursor,v.memory_id,v.revision,v.segment_id,v.source_span,v.vector,c.value AS chunk,d.document,d.created_at
        FROM memory_vectors v JOIN memory_documents d ON d.tenant=v.tenant AND d.account=v.account AND d.agent=v.agent AND d.id=v.memory_id
        JOIN memory_chunks c ON c.tenant=v.tenant AND c.account=v.account AND c.agent=v.agent AND c.memory_id=v.memory_id AND c.chunk_id=v.chunk_id
        WHERE v.tenant=? AND v.account=? AND v.agent=? AND v.profile=? AND d.status='active' AND d.revision=v.revision AND c.revision=v.revision AND d.vector_profile=v.profile AND d.vector_state='ready'${selection.sql}${visit ? ' AND v.rowid>? AND v.rowid<=? ORDER BY v.rowid LIMIT ?' : ' ORDER BY v.memory_id,v.chunk_id,v.segment_id'}`,
      );
      const params = [...scopeValues(scope), profile, ...selection.values];
      let cursor = 0;
      let eligible = 0;
      const results: BackendMemoryVectorHit[] = [];
      for (;;) {
        const rows = visit
          ? statement.iterate(...params, cursor, upper, pageSize)
          : statement.iterate(...params);
        let count = 0;
        for (const row of rows) {
          cursor = Number(row['cursor']);
          count++;
          const hit = hitFromRow(row);
          if (eventVectorExpired(hit.document, String(row['created_at']), now)) continue;
          if (++eligible > limit)
            throw new ApplicationError('unavailable', 'vector_capacity_exceeded');
          const segment: BackendMemoryVectorHit = {
            ...hit,
            segmentId: String(row['segment_id']),
            vector: parse<readonly number[]>(row['vector']),
            ...(row['source_span'] === null
              ? {}
              : { sourceSpan: parse<{ start: number; end: number }>(row['source_span']) }),
          };
          if (visit) visit(segment);
          else results.push(segment);
        }
        if (!visit || count < pageSize || cursor >= upper) break;
        await new Promise<void>((resolve) => setImmediate(resolve));
      }
      return results;
    },

    async graphCandidates(
      scope: DataScope,
      profile: string,
      filter: BackendMemorySearchFilter,
      limit: number,
    ): Promise<readonly BackendMemoryFactHit[]> {
      const db = source.getDb(scope);
      if (!db) return [];
      const selection = filtersSql(filter);
      const from = `FROM memory_graph g JOIN memory_documents d ON d.tenant=g.tenant AND d.account=g.account AND d.agent=g.agent AND d.id=g.memory_id
        JOIN memory_chunks c ON c.tenant=g.tenant AND c.account=g.account AND c.agent=g.agent AND c.memory_id=g.memory_id AND c.chunk_id=g.chunk_id
        WHERE g.tenant=? AND g.account=? AND g.agent=? AND g.profile=? AND d.status='active' AND d.revision=g.revision AND c.revision=g.revision AND d.graph_profile=g.profile AND d.graph_state='ready'${selection.sql}`;
      const values: SQLInputValue[] = [...scopeValues(scope), profile, ...selection.values];
      const rows = prepareCached(
        db,
        `SELECT g.memory_id,g.revision,g.chunk_id,g.fact,g.vector ${from} ORDER BY g.memory_id,g.fact_id LIMIT ?`,
      ).all(...values, limit + 1);
      if (rows.length > limit) {
        throw new ApplicationError('unavailable', 'graph_capacity_exceeded');
      }
      const documents = new Map<string, JsonValue>();
      for (const row of prepareCached(db, `SELECT DISTINCT d.id,d.document ${from}`).all(
        ...values,
      )) {
        documents.set(String(row['id']), parse<JsonValue>(row['document']));
      }
      const chunks = new Map<string, BackendMemoryChunk>();
      for (const row of prepareCached(
        db,
        `SELECT DISTINCT c.memory_id,c.chunk_id,c.value ${from}`,
      ).all(...values)) {
        chunks.set(
          `${String(row['memory_id'])}\u0000${String(row['chunk_id'])}`,
          parse<BackendMemoryChunk>(row['value']),
        );
      }
      return rows.map((row): BackendMemoryFactHit => {
        const fact = parse<BackendMemoryFact>(row['fact']);
        const blob = row['vector'];
        const memoryId = String(row['memory_id']);
        return {
          memoryId,
          revision: Number(row['revision']),
          document: documents.get(memoryId)!,
          chunk: chunks.get(`${memoryId}\u0000${String(row['chunk_id'])}`)!,
          fact:
            blob instanceof Uint8Array
              ? {
                  ...fact,
                  vector: Array.from(
                    new Float32Array(blob.buffer, blob.byteOffset, blob.byteLength / 4),
                  ),
                }
              : fact,
        };
      });
    },

    async browseGraph(
      scope: DataScope,
      profile: string,
      filter: BackendMemorySearchFilter,
      query: string,
      limit: number,
    ): Promise<readonly BackendMemoryFactHit[]> {
      const db = source.getDb(scope);
      if (!db) return [];
      const selection = filtersSql(filter);
      const normalized = normalizeEntityName(query);
      const read = (match: string, relevance = ''): BackendMemoryFactHit[] =>
        prepareCached(
          db,
          `WITH search(text, name) AS (VALUES (lower(?), ?))
        SELECT g.memory_id,g.revision,g.fact,c.value AS chunk,d.document
        FROM memory_graph g JOIN memory_documents d ON d.tenant=g.tenant AND d.account=g.account AND d.agent=g.agent AND d.id=g.memory_id
        JOIN memory_chunks c ON c.tenant=g.tenant AND c.account=g.account AND c.agent=g.agent AND c.memory_id=g.memory_id AND c.chunk_id=g.chunk_id
        CROSS JOIN search
        WHERE g.tenant=? AND g.account=? AND g.agent=? AND g.profile=? AND d.status='active'
          AND d.revision=g.revision AND c.revision=g.revision AND d.graph_profile=g.profile AND d.graph_state='ready'${selection.sql}
          ${match}
        ORDER BY ${relevance}d.updated_at DESC,g.memory_id,g.fact_id LIMIT ?`,
        )
          .all(query, normalized, ...scopeValues(scope), profile, ...selection.values, limit)
          .map((row) => ({ ...hitFromRow(row), fact: parse<BackendMemoryFact>(row['fact']) }));

      if (!query) return read('');
      const entityMatch = `
        instr(lower(json_extract(g.fact,'$.subject.name')),search.text)>0
        OR instr(lower(json_extract(g.fact,'$.object.name')),search.text)>0`;
      const direct = read(
        `AND (${entityMatch} OR instr(lower(json_extract(g.fact,'$.statement')),search.text)>0
          OR instr(lower(json_extract(g.fact,'$.value')),search.text)>0)`,
        `CASE WHEN ${entityMatch} THEN 0 ELSE 1 END,`,
      );
      if (
        direct.length < limit &&
        /^\p{Script=Han}{2,6}(?:\(\p{Script=Han}{2,4}\))?$/u.test(normalized)
      ) {
        const aliases = read(`AND (json_extract(g.fact,'$.subject.subtype')='person'
          OR json_extract(g.fact,'$.object.subtype')='person') AND EXISTS (
          SELECT 1 FROM json_each(g.fact,'$.quotes') quote
          WHERE instr(replace(replace(replace(json_extract(quote.value,'$.text'),'（','('),'）',')'),' ',''),search.name)>0
        )`);
        const matched = new Map(direct.map((row) => [row.fact.factId, row]));
        for (const row of aliases) {
          const { subject, object, quotes, factId } = row.fact;
          if (
            [subject, object].some(
              (ref) =>
                ref?.type === 'ACTOR' &&
                ref.subtype === 'person' &&
                [...groundedPersonNames(ref.name, quotes)].some((name) =>
                  entityAliases(name).includes(normalized),
                ),
            )
          ) {
            matched.set(factId, row);
          }
        }
        if (matched.size) return [...matched.values()].slice(0, limit);
      }
      if (direct.length) return direct;
      return read(`AND (instr(lower(json_extract(d.document,'$.title')),search.text)>0
        OR instr(lower(json_extract(d.document,'$.source.id')),search.text)>0
        OR instr(lower(json_extract(d.document,'$.source.uri')),search.text)>0
        OR instr(lower(json_extract(c.value,'$.content')),search.text)>0)`);
    },

    async timeCandidates(
      scope: DataScope,
      window: Pick<MemoryDateRange, 'from' | 'to'>,
      filter: BackendMemorySearchFilter,
      limit: number,
    ): Promise<readonly BackendMemoryHit[]> {
      const db = source.getDb(scope);
      if (!db) return [];
      const selection = filtersSql(filter);
      const timestamp =
        "coalesce(json_extract(d.document,'$.source.factOccurredAt'),json_extract(d.document,'$.source.occurredAt'))";
      return prepareCached(
        db,
        `SELECT c.memory_id,c.revision,c.value AS chunk,d.document
        FROM memory_chunks c JOIN memory_documents d ON d.tenant=c.tenant AND d.account=c.account AND d.agent=c.agent AND d.id=c.memory_id
        WHERE c.tenant=? AND c.account=? AND c.agent=? AND d.status='active' AND d.revision=c.revision
          AND substr(${timestamp},1,10)>=? AND substr(${timestamp},1,10)<?${selection.sql}
        ORDER BY ${timestamp} DESC,c.memory_id,c.rowid LIMIT ?`,
      )
        .all(...scopeValues(scope), window.from, window.to, ...selection.values, limit)
        .map(hitFromRow);
    },

    async memoryLinks(scope: DataScope, profile: string): Promise<BackendMemoryLinks> {
      const db = source.getDb(scope);
      if (!db) return { entities: [], facts: [] };
      const values = [...scopeValues(scope), profile];
      return {
        entities: prepareCached(
          db,
          'SELECT left_key,right_key,verdict FROM memory_entity_links WHERE tenant=? AND account=? AND agent=? AND profile=? ORDER BY left_key,right_key',
        )
          .all(...values)
          .map((row) => ({
            leftKey: String(row['left_key']),
            rightKey: String(row['right_key']),
            verdict: row['verdict'] as 'same' | 'different',
          })),
        facts: prepareCached(
          db,
          'SELECT effect_fact,cause_fact,verdict FROM memory_fact_links WHERE tenant=? AND account=? AND agent=? AND profile=? ORDER BY effect_fact,cause_fact',
        )
          .all(...values)
          .map((row) => ({
            effectFact: String(row['effect_fact']),
            causeFact: String(row['cause_fact']),
            verdict: row['verdict'] as 'causal' | 'not_causal',
          })),
      };
    },

    async graphEnabled(scope: DataScope, defaultEnabled: boolean): Promise<boolean> {
      const db = source.getDb(scope);
      if (!db) return defaultEnabled;
      return isGraphEnabledOnDb(db, scope, defaultEnabled);
    },

    async jobCounts(
      scope: DataScope,
      kind?: BackendMemoryIndexKind,
      profile?: string,
    ): Promise<{ pending: number; processing: number; failed: number }> {
      const result = { pending: 0, processing: 0, failed: 0 };
      const db = source.getDb(scope);
      if (!db) return result;
      const clauses = (kind ? ' AND j.kind=?' : '') + (profile ? ' AND j.profile=?' : '');
      const values = [
        ...scopeValues(scope),
        ...(kind ? [kind] : []),
        ...(profile ? [profile] : []),
      ];
      const rows = prepareCached(
        db,
        "SELECT j.state,COUNT(*) AS count FROM memory_jobs j JOIN memory_documents d ON d.tenant=j.tenant AND d.account=j.account AND d.agent=j.agent AND d.id=j.memory_id WHERE j.tenant=? AND j.account=? AND j.agent=? AND j.state IN ('pending','processing','failed') AND d.status='active' AND d.revision=j.revision AND ((j.kind='vector' AND d.vector_profile=j.profile) OR (j.kind='graph' AND d.graph_profile=j.profile))" +
          clauses +
          ' GROUP BY j.state',
      ).all(...values);
      for (const row of rows) {
        result[row['state'] as keyof typeof result] = Number(row['count']);
      }
      return result;
    },

    async graphReadyCount(scope: DataScope, profile: string): Promise<number> {
      const db = source.getDb(scope);
      if (!db) return 0;
      const row = prepareCached(
        db,
        "SELECT COUNT(*) AS count FROM memory_documents WHERE tenant=? AND account=? AND agent=? AND status='active' AND graph_profile=? AND graph_state='ready'",
      ).get(...scopeValues(scope), profile);
      return Number(row?.['count'] ?? 0);
    },

    async graphFailures(scope: DataScope, profile: string): Promise<readonly MemoryGraphFailure[]> {
      const db = source.getDb(scope);
      if (!db) return [];
      const rows = prepareCached(
        db,
        `SELECT j.state AS outcome,coalesce(j.reason,'graph_index_failed') AS reason,COUNT(*) AS count,
            MAX(j.updated_at) AS last_failed_at
         FROM memory_jobs j JOIN memory_documents d
           ON d.tenant=j.tenant AND d.account=j.account AND d.agent=j.agent AND d.id=j.memory_id
         WHERE j.tenant=? AND j.account=? AND j.agent=? AND j.kind='graph' AND j.profile=?
           AND j.state IN ('failed','skipped') AND d.status='active' AND d.revision=j.revision AND d.graph_profile=j.profile
         GROUP BY outcome,coalesce(j.reason,'graph_index_failed') ORDER BY outcome DESC,count DESC,last_failed_at DESC,reason
         LIMIT 10`,
      ).all(...scopeValues(scope), profile);
      return rows.map((row) => ({
        reason: String(row['reason']),
        count: Number(row['count']),
        lastFailedAt: String(row['last_failed_at']),
        outcome: row['outcome'] === 'skipped' ? ('skipped' as const) : ('failed' as const),
      }));
    },

    async getOperation(
      scope: DataScope,
      principalId: string,
      operationId: string,
    ): Promise<{ readonly requestHash: string; readonly receipt: BackendMemoryReceipt } | null> {
      const db = source.getDb(scope);
      if (!db) return null;
      const row = prepareCached(
        db,
        'SELECT request_hash, receipt FROM memory_operations WHERE tenant=? AND account=? AND agent=? AND principal=? AND operation_id=?',
      ).get(...scopeValues(scope), principalId, operationId);
      if (!row) return null;
      return {
        requestHash: String(row['request_hash']),
        receipt: parse<BackendMemoryReceipt>(row['receipt']),
      };
    },

    async getJob(scope: DataScope, jobId: string): Promise<BackendMemoryJobRow | null> {
      const db = source.getDb(scope);
      if (!db) return null;
      const row = prepareCached(
        db,
        'SELECT * FROM memory_jobs WHERE tenant=? AND account=? AND agent=? AND id=?',
      ).get(...scopeValues(scope), jobId);
      return row ? jobFromRow(row) : null;
    },

    async findJobByTuple(
      scope: DataScope,
      memoryId: string,
      revision: number,
      kind: BackendMemoryIndexKind,
      profile: string,
    ): Promise<BackendMemoryJobRow | null> {
      const db = source.getDb(scope);
      if (!db) return null;
      const row = prepareCached(
        db,
        `SELECT * FROM memory_jobs
           WHERE tenant=? AND account=? AND agent=? AND memory_id=? AND revision=? AND kind=? AND profile=?`,
      ).get(...scopeValues(scope), memoryId, revision, kind, profile);
      return row ? jobFromRow(row) : null;
    },

    async listActiveJobsForDocument(
      scope: DataScope,
      memoryId: string,
      kind?: BackendMemoryIndexKind,
    ): Promise<readonly BackendMemoryJobRow[]> {
      const db = source.getDb(scope);
      if (!db) return [];
      const rows = prepareCached(
        db,
        `SELECT * FROM memory_jobs
           WHERE tenant=? AND account=? AND agent=? AND memory_id=?
             ${kind ? 'AND kind=?' : ''}
             AND state IN ('pending','processing')`,
      ).all(...scopeValues(scope), memoryId, ...(kind ? [kind] : []));
      return rows.map(jobFromRow);
    },

    async hasReadyVectorForProfile(
      scope: DataScope,
      memoryId: string,
      revision: number,
      profile: string,
    ): Promise<boolean> {
      const db = source.getDb(scope);
      if (!db) return false;
      const key = [...scopeValues(scope), memoryId] as const;
      return Boolean(
        prepareCached(
          db,
          `SELECT 1 FROM memory_jobs
             WHERE tenant=? AND account=? AND agent=? AND memory_id=? AND revision=? AND kind='vector' AND profile=? AND state='ready'
               AND (EXISTS(SELECT 1 FROM memory_vectors WHERE tenant=? AND account=? AND agent=? AND memory_id=? AND revision=? AND profile=?)
                 OR NOT EXISTS(SELECT 1 FROM memory_chunks WHERE tenant=? AND account=? AND agent=? AND memory_id=? AND revision=?))`,
        ).get(...key, revision, profile, ...key, revision, profile, ...key, revision),
      );
    },

    async findNextClaimableJob(
      kind: BackendMemoryIndexKind,
      profile: string,
      graphDefaultEnabled = true,
      excludedAccounts: readonly { tenantId: string; accountId: string }[] = [],
    ): Promise<BackendMemoryJobRow | null> {
      const graphFilter =
        kind === 'graph'
          ? ` AND COALESCE((SELECT s.enabled FROM memory_graph_settings s
               WHERE s.tenant=j.tenant AND s.account=j.account AND s.agent=j.agent),?)=1`
          : '';
      const excludedJson = JSON.stringify(excludedAccounts);
      let best: BackendMemoryJobRow | null = null;
      await visitAllDbs((db) => {
        const row = prepareCached(
          db,
          `SELECT j.* FROM memory_jobs j JOIN memory_documents d ON d.tenant=j.tenant AND d.account=j.account AND d.agent=j.agent AND d.id=j.memory_id
             WHERE j.state='pending' AND j.kind=? AND j.profile=? AND d.status='active' AND d.document IS NOT NULL AND d.revision=j.revision AND d.${kind}_profile=j.profile${graphFilter}
               AND NOT EXISTS (SELECT 1 FROM json_each(?) excluded WHERE json_extract(excluded.value,'$.tenantId')=j.tenant AND json_extract(excluded.value,'$.accountId')=j.account)
             ORDER BY j.created_at,j.id LIMIT 1`,
        ).get(
          kind,
          profile,
          ...(kind === 'graph' ? [Number(graphDefaultEnabled)] : []),
          excludedJson,
        );
        if (!row) return;
        const candidate = jobFromRow(row);
        if (
          !best ||
          candidate.createdAt < best.createdAt ||
          (candidate.createdAt === best.createdAt && candidate.jobId < best.jobId)
        ) {
          best = candidate;
        }
      });
      return best;
    },

    async listProcessingJobs(): Promise<readonly BackendMemoryJobRow[]> {
      const result: BackendMemoryJobRow[] = [];
      await visitAllDbs((db) => {
        const rows = prepareCached(db, "SELECT * FROM memory_jobs WHERE state='processing'").all();
        for (const row of rows) result.push(jobFromRow(row));
      });
      return result;
    },

    async listFailedGraphJobs(
      scope: DataScope,
      profile: string,
    ): Promise<readonly BackendMemoryJobRow[]> {
      const db = source.getDb(scope);
      if (!db) return [];
      const rows = prepareCached(
        db,
        `SELECT j.* FROM memory_jobs j
           JOIN memory_documents d
             ON d.tenant=j.tenant AND d.account=j.account AND d.agent=j.agent AND d.id=j.memory_id
           WHERE j.tenant=? AND j.account=? AND j.agent=? AND j.profile=? AND j.kind='graph'
             AND j.state IN ('failed','skipped') AND d.status='active' AND d.revision=j.revision AND d.graph_profile=j.profile
           ORDER BY j.created_at, j.id`,
      ).all(...scopeValues(scope), profile);
      return rows.map(jobFromRow);
    },

    async findClaimableGraphFollowers(
      anchor: BackendMemoryJobRow,
      anchorDocument: JsonValue,
      limit: number,
      maxContentBytes: number,
      graphDefaultEnabled = true,
    ): Promise<readonly BackendMemoryJobRow[]> {
      if (limit < 1) return [];
      const db = source.getDb(anchor.scope);
      if (!db) return [];
      if (!isGraphEnabledOnDb(db, anchor.scope, graphDefaultEnabled)) return [];
      const rows = prepareCached(
        db,
        `SELECT j.* FROM memory_jobs j
           JOIN memory_documents d ON d.tenant=j.tenant AND d.account=j.account AND d.agent=j.agent
             AND d.id=j.memory_id AND d.revision=j.revision
           JOIN memory_chunks c ON c.tenant=j.tenant AND c.account=j.account AND c.agent=j.agent
             AND c.memory_id=j.memory_id AND c.revision=j.revision
           WHERE j.tenant=? AND j.account=? AND j.agent=? AND j.profile=? AND j.kind='graph'
             AND j.state='pending' AND d.status='active' AND d.document IS NOT NULL AND d.graph_profile=j.profile
             AND json_extract(j.context,'$.principalId')=?
             AND json_extract(j.context,'$.delegationRef') IS ?
             AND json_extract(d.document,'$.goalId') IS json_extract(?,'$.goalId')
             AND (SELECT COUNT(*) FROM memory_chunks other WHERE other.tenant=c.tenant
               AND other.account=c.account AND other.agent=c.agent AND other.memory_id=c.memory_id
               AND other.revision=c.revision)=1
             AND length(CAST(json_extract(c.value,'$.content') AS BLOB))<=?
           ORDER BY j.created_at,j.id LIMIT ?`,
      ).all(
        ...scopeValues(anchor.scope),
        anchor.profile,
        anchor.context.principalId,
        anchor.context.delegationRef ?? null,
        JSON.stringify(anchorDocument),
        maxContentBytes,
        limit,
      );
      return rows.map(jobFromRow);
    },

    async listActiveDocumentsNeedingProfile(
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
    > {
      const col = kind === 'vector' ? 'vector_profile' : 'graph_profile';
      const results: {
        readonly scope: DataScope;
        readonly memoryId: string;
        readonly revision: number;
        readonly graphNotRequested: boolean;
        readonly context: RequestContext;
      }[] = [];
      await visitAllDbs((db) => {
        const rows = prepareCached(
          db,
          `SELECT tenant, account, agent, id, revision, graph_reason, context
             FROM memory_documents
             WHERE status='active' AND ${col} IS NOT ?${kind === 'vector' ? " AND vector_reason IS NOT 'event_vector_expired'" : ''}`,
        ).all(profile);
        for (const row of rows) {
          results.push({
            scope: {
              tenantId: String(row['tenant']),
              accountId: String(row['account']),
              agentId: String(row['agent']),
            },
            memoryId: String(row['id']),
            revision: Number(row['revision']),
            graphNotRequested:
              row['graph_reason'] === 'not_requested' || row['graph_reason'] === 'configured_off',
            context: parse<RequestContext>(row['context']),
          });
        }
      });
      return results;
    },

    async recallRecentMessages(
      scope: DataScope,
      input: {
        conversations: readonly RecentConversationRef[];
        terms: readonly string[];
        from: number;
        to: number;
        limit: number;
      },
      now: number,
    ): Promise<RecentMessageHit[]> {
      if (!input.conversations.length) return [];
      const db = source.getDb(scope);
      if (!db) return [];
      const key = scopeValues(scope);
      const match = [...new Set(input.terms)]
        .map((term) => `"${term.replaceAll('"', '""')}"`)
        .join(' OR ');
      const lexical = match.length > 0;
      const relation = lexical
        ? 'memory_recent_fts CROSS JOIN memory_recent_messages AS r ON r.id=memory_recent_fts.rowid CROSS JOIN allowed'
        : 'memory_recent_messages AS r JOIN allowed';
      return prepareCached(
        db,
        `${ALLOWED_CTE}
          SELECT r.* FROM ${relation} ON ${ALLOWED_KEY}
          WHERE ${lexical ? 'memory_recent_fts MATCH ? AND' : ''}
            r.tenant=? AND r.account=? AND r.agent=? AND r.state='active'
            AND r.expires_at>? AND r.sent_at>=? AND r.sent_at<?
          ORDER BY ${lexical ? 'bm25(memory_recent_fts),' : ''} r.sent_at DESC, r.id DESC LIMIT ?`,
      )
        .all(
          JSON.stringify(input.conversations),
          ...(lexical ? [match] : []),
          ...key,
          now,
          input.from,
          input.to,
          input.limit,
        )
        .map(recentMessageHit);
    },

    async getRecentMessage(
      scope: DataScope,
      sourceKind: RecentConversationRef['sourceKind'],
      connectionId: string,
      conversationId: string,
      sourceMessageId: string,
    ): Promise<BackendRecentMessageRow | null> {
      const db = source.getDb(scope);
      if (!db) return null;
      const row = prepareCached(
        db,
        `SELECT * FROM memory_recent_messages
           WHERE tenant=? AND account=? AND agent=? AND source_kind=? AND connection_id=?
             AND conversation_id=? AND source_message_id=?`,
      ).get(...scopeValues(scope), sourceKind, connectionId, conversationId, sourceMessageId);
      return row ? recentMessageRow(row) : null;
    },

    async findOpenRecentWindow(
      scope: DataScope,
      sourceKind: RecentConversationRef['sourceKind'],
      connectionId: string,
      conversationId: string,
      threadKey: string,
    ): Promise<BackendRecentWindowRow | null> {
      const db = source.getDb(scope);
      if (!db) return null;
      const row = prepareCached(
        db,
        `SELECT * FROM memory_extraction_windows
           WHERE tenant=? AND account=? AND agent=? AND source_kind=? AND connection_id=?
             AND conversation_id=? AND thread_key=? AND state='open'`,
      ).get(...scopeValues(scope), sourceKind, connectionId, conversationId, threadKey);
      return row ? recentWindowRow(row) : null;
    },

    async getRecentWindow(
      scope: DataScope,
      windowId: string,
    ): Promise<BackendRecentWindowRow | null> {
      const db = source.getDb(scope);
      if (!db) return null;
      const row = prepareCached(
        db,
        'SELECT * FROM memory_extraction_windows WHERE tenant=? AND account=? AND agent=? AND window_id=?',
      ).get(...scopeValues(scope), windowId);
      return row ? recentWindowRow(row) : null;
    },

    async getRecentWindowStats(
      scope: DataScope,
      windowId: string,
    ): Promise<{ messages: number; characters: number }> {
      const db = source.getDb(scope);
      if (!db) return { messages: 0, characters: 0 };
      const row = prepareCached(
        db,
        `SELECT COUNT(*) AS messages, COALESCE(SUM(length(body)),0) AS characters
           FROM memory_recent_messages
           WHERE tenant=? AND account=? AND agent=? AND window_id=?`,
      ).get(...scopeValues(scope), windowId);
      return {
        messages: Number(row?.['messages'] ?? 0),
        characters: Number(row?.['characters'] ?? 0),
      };
    },

    async listDueOpenRecentWindows(
      scope: DataScope,
      conversations: readonly RecentConversationRef[],
      idleBefore: number,
      openedBefore: number,
    ): Promise<readonly BackendRecentWindowRow[]> {
      if (!conversations.length) return [];
      const db = source.getDb(scope);
      if (!db) return [];
      return prepareCached(
        db,
        `${ALLOWED_CTE}
          SELECT r.* FROM memory_extraction_windows AS r
          WHERE r.tenant=? AND r.account=? AND r.agent=? AND r.state='open'
            AND (r.last_received_at<=? OR r.opened_at<=?) AND ${ALLOWED_CONVERSATION}
          ORDER BY r.opened_at, r.window_id`,
      )
        .all(JSON.stringify(conversations), ...scopeValues(scope), idleBefore, openedBefore)
        .map(recentWindowRow);
    },

    async findClaimableRecentWindow(
      scope: DataScope,
      conversations: readonly RecentConversationRef[],
      now: number,
    ): Promise<BackendRecentWindowRow | null> {
      if (!conversations.length) return null;
      const db = source.getDb(scope);
      if (!db) return null;
      const row = prepareCached(
        db,
        `${ALLOWED_CTE}
          SELECT r.* FROM memory_extraction_windows AS r
          WHERE r.tenant=? AND r.account=? AND r.agent=?
            AND (r.state='sealed' OR (r.state='processing' AND r.lease_until<=?))
            AND ${ALLOWED_CONVERSATION}
            AND EXISTS (SELECT 1 FROM memory_recent_messages AS m
              WHERE m.window_id=r.window_id AND m.expires_at>?)
          ORDER BY r.sealed_at, r.window_id LIMIT 1`,
      ).get(JSON.stringify(conversations), ...scopeValues(scope), now, now);
      return row ? recentWindowRow(row) : null;
    },

    async listRecentWindowMessages(
      scope: DataScope,
      windowId: string,
    ): Promise<readonly BackendRecentMessageRow[]> {
      const db = source.getDb(scope);
      if (!db) return [];
      return prepareCached(
        db,
        `SELECT * FROM memory_recent_messages
           WHERE tenant=? AND account=? AND agent=? AND window_id=?
           ORDER BY sent_at, id`,
      )
        .all(...scopeValues(scope), windowId)
        .map(recentMessageRow);
    },

    async listExpiredRecentMessageIds(
      now: number,
      limit: number,
      targetScope?: DataScope,
    ): Promise<
      readonly { readonly scope: DataScope; readonly id: number; readonly windowId: string }[]
    > {
      if (limit <= 0) return [];
      if (targetScope) {
        const db = source.getDb(targetScope);
        if (!db) return [];
        const rows = prepareCached(
          db,
          `SELECT tenant, account, agent, id, window_id
             FROM memory_recent_messages
             WHERE tenant=? AND account=? AND agent=? AND expires_at<=?
             ORDER BY expires_at, id LIMIT ?`,
        ).all(...scopeValues(targetScope), now, limit);
        return rows.map((row) => ({
          scope: {
            tenantId: String(row['tenant']),
            accountId: String(row['account']),
            agentId: String(row['agent']),
          },
          id: Number(row['id']),
          windowId: row['window_id'] === null ? '' : String(row['window_id']),
        }));
      }
      const candidates: {
        readonly scope: DataScope;
        readonly id: number;
        readonly windowId: string;
        readonly expiresAt: number;
      }[] = [];
      await visitAllDbs((db) => {
        const rows = prepareCached(
          db,
          `SELECT tenant, account, agent, id, window_id, expires_at
             FROM memory_recent_messages
             WHERE expires_at<=? ORDER BY expires_at, id LIMIT ?`,
        ).all(now, limit);
        for (const row of rows) {
          candidates.push({
            scope: {
              tenantId: String(row['tenant']),
              accountId: String(row['account']),
              agentId: String(row['agent']),
            },
            id: Number(row['id']),
            windowId: row['window_id'] === null ? '' : String(row['window_id']),
            expiresAt: Number(row['expires_at']),
          });
        }
      });
      candidates.sort((a, b) =>
        a.expiresAt !== b.expiresAt ? a.expiresAt - b.expiresAt : a.id - b.id,
      );
      return candidates.slice(0, limit).map(({ scope, id, windowId }) => ({
        scope,
        id,
        windowId,
      }));
    },

    async recallRecentJsonl(
      scope: DataScope,
      input: { ids?: readonly string[]; terms: readonly string[]; limit: number },
    ): Promise<RecentJsonlChunk[]> {
      const db = source.getDb(scope);
      if (!db) return [];
      const key = scopeValues(scope);
      const ids = input.ids ? JSON.stringify(input.ids) : null;
      const recallScope = `c.tenant=? AND c.account=? AND c.agent=?
        AND (? IS NULL OR c.import_id IN (SELECT value FROM json_each(?)))`;
      const terms = [...new Set(input.terms)].map((term) => `"${term.replaceAll('"', '""')}"`);
      const rows = terms.length
        ? prepareCached(
            db,
            `SELECT c.* FROM memory_recent_jsonl_fts
               CROSS JOIN memory_recent_jsonl_chunks AS c ON c.row_id=memory_recent_jsonl_fts.rowid
               WHERE memory_recent_jsonl_fts MATCH ? AND ${recallScope}
               ORDER BY bm25(memory_recent_jsonl_fts), c.indexed_at DESC, c.row_id DESC LIMIT ?`,
          ).all(terms.join(' OR '), ...key, ids, ids, input.limit)
        : prepareCached(
            db,
            `SELECT c.* FROM memory_recent_jsonl_chunks AS c
               WHERE ${recallScope} ORDER BY c.indexed_at DESC, c.row_id DESC LIMIT ?`,
          ).all(...key, ids, ids, input.limit);
      return rows.map(recentJsonlChunkHit);
    },

    async listRecentMemory(
      scope: DataScope,
      input: { limit: number; cursor?: string; ids?: readonly string[] },
      now: number,
    ): Promise<RecentMemoryPage> {
      const cursor = parseRecentListCursor(input.cursor);
      const db = source.getDb(scope);
      if (!db) return { items: [] };
      const key = scopeValues(scope);
      const pageSize = input.limit + 1;
      const ids = input.ids ? JSON.stringify(input.ids) : null;
      const rows = prepareCached(
        db,
        `WITH message_page AS (
            SELECT sent_at AS sort_time, 0 AS kind, id AS row_id FROM memory_recent_messages
            WHERE tenant=? AND account=? AND agent=? AND state='active' AND expires_at>?
              AND ? IS NULL
              AND (sent_at, 0, id) < (?, ?, ?)
            ORDER BY sent_at DESC, id DESC LIMIT ?
          ), jsonl_page AS (
            SELECT indexed_at AS sort_time, 1 AS kind, row_id FROM memory_recent_jsonl_chunks
            WHERE tenant=? AND account=? AND agent=? AND (indexed_at, 1, row_id) < (?, ?, ?)
              AND (? IS NULL OR import_id IN (SELECT value FROM json_each(?)))
            ORDER BY indexed_at DESC, row_id DESC LIMIT ?
          ), page AS (
            SELECT * FROM message_page UNION ALL SELECT * FROM jsonl_page
            ORDER BY sort_time DESC, kind DESC, row_id DESC LIMIT ?
          )
          SELECT page.*, m.source_kind, m.connection_id, m.conversation_id, m.source_message_id,
            m.source_revision, m.sent_at, m.thread_key, m.author_id, m.author_role, m.reply_to_message_id,
            m.window_id, c.import_id, c.line, c.part, c.role, c.occurred_at,
            COALESCE(m.body, c.body) AS body
          FROM page
          LEFT JOIN memory_recent_messages AS m ON page.kind=0 AND m.id=page.row_id
          LEFT JOIN memory_recent_jsonl_chunks AS c ON page.kind=1 AND c.row_id=page.row_id
          ORDER BY page.sort_time DESC, page.kind DESC, page.row_id DESC`,
      ).all(...key, now, ids, ...cursor, pageSize, ...key, ...cursor, ids, ids, pageSize, pageSize);
      const page = rows.slice(0, input.limit);
      const items = page.map(
        (row): RecentMemoryListItem =>
          row['kind'] === 1
            ? { kind: 'jsonl', item: recentJsonlChunkHit(row) }
            : { kind: 'message', item: recentMessageHit(row) },
      );
      const last = page.at(-1);
      if (!last || rows.length <= input.limit) return { items };
      const next = [last['sort_time'], last['kind'], last['row_id']];
      return { items, nextCursor: Buffer.from(JSON.stringify(next)).toString('base64url') };
    },

    async getRecentJsonlImportByHash(
      scope: DataScope,
      importKeyHash: string,
    ): Promise<BackendRecentJsonlImportRow | null> {
      const db = source.getDb(scope);
      if (!db) return null;
      const row = prepareCached(
        db,
        `SELECT * FROM memory_recent_jsonl_imports
           WHERE tenant=? AND account=? AND agent=? AND import_key_hash=?`,
      ).get(...scopeValues(scope), importKeyHash);
      return row ? recentJsonlImportRow(row) : null;
    },

    async getRecentJsonlImportById(
      scope: DataScope,
      id: string,
    ): Promise<BackendRecentJsonlImportRow | null> {
      const db = source.getDb(scope);
      if (!db) return null;
      const row = prepareCached(
        db,
        `SELECT * FROM memory_recent_jsonl_imports
           WHERE tenant=? AND account=? AND agent=? AND id=?`,
      ).get(...scopeValues(scope), id);
      return row ? recentJsonlImportRow(row) : null;
    },
  };
}
