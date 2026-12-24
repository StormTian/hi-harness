import { WIKI_VISIBLE } from '../schema.js';
import { prepareCached } from '../stmt-cache.js';
import type { DatabaseSync, SQLInputValue } from 'node:sqlite';
import {
  ApplicationError,
  type ConversationHistoryQuery,
  type ConversationRun,
  type ConversationRunDetail,
  type DiagnosticRange,
  type EventRecord,
  type EventSearchQuery,
  type EventTarget,
  type JsonValue,
  type Page,
  type PageQuery,
  type RequestContext,
} from '@hi-harness/contracts';
import {
  resolveRecordStreamDomain,
  type ConversationRowQuery,
  type DiagnosticCollection,
  type EventDeliveryMetadata,
  type EventInboxMetadata,
  type RecordBackendReader,
  type RecordScope,
  type RecordStreamDomain,
  type ScheduleTiming,
  type StoredRecord,
  type StoredScheduleQuery,
} from '@hi-harness/storage';
import { assertSqlIdentifier, diagnosticPredicatesFor, seedOutputIndexSql } from '../schema.js';
import { createSqliteHistoryReader } from './history-read.js';

export type RecordDbResolver = (
  scope: RecordScope,
  domain: RecordStreamDomain,
) => DatabaseSync | null;

export interface SqliteRecordsReaderOptions {
  readonly recordTable?: string;
  readonly readOnly?: boolean;
  readonly serialize?: <T>(op: () => T) => Promise<T>;
}

export interface SqliteRecordsReader extends RecordBackendReader {
  canReuse(scope: RecordScope, collection: string, id: string, revision: number): Promise<boolean>;
}

const OWNER = 'tenant=? AND account=? AND agent=?';
const TARGET_KEY =
  "json_array(json_extract(value,'$.target.type'),json_extract(value,'$.target.id'))";
const DELIVERY_TARGET =
  "json_array(json_extract(value,'$.delivery.target.type'),json_extract(value,'$.delivery.target.id'))";

function scopeTuple(scope: RecordScope): [string, string, string] {
  return [scope.tenantId, scope.accountId, scope.agentId];
}

function decodeRecord<T>(row: Record<string, unknown>): StoredRecord<T> {
  return {
    id: String(row['id']),
    revision: Number(row['revision']),
    value: JSON.parse(String(row['value'])) as T,
  };
}

function assertPageLimit(value: number, max: number): number {
  if (!Number.isInteger(value) || value < 1 || value > max) {
    throw new Error('invalid_page_size');
  }
  return value;
}

function eventTargetKey(target: { type: string; id: string }): string {
  return JSON.stringify([target.type, target.id]);
}

function queryConversationRows(
  db: DatabaseSync,
  table: string,
  scope: readonly [string, string, string],
  query: ConversationRowQuery,
): Record<string, unknown>[] {
  const conversation = "json_extract(value,'$.conversationId')";
  const seq = "json_extract(value,'$.seq')";
  const messageId = "json_extract(value,'$.messageId')";
  const created = "json_extract(value,'$.createdAt')";
  const storedTime = (field: string) =>
    `CASE WHEN ${field} GLOB '[0-9]*' THEN julianday(${field}) END`;
  const human = "json_extract(value,'$.role')='user' AND json_extract(value,'$.origin') IS NULL";
  const decision = `(json_extract(value,'$.role')<>'system' OR json_extract(value,'$.sourceRef') GLOB 'goal:*'
  OR json_extract(value,'$.sourceRef') GLOB 'speak:*')`;
  const workConversation = "json_extract(value,'$.view.conversationId')";
  const workMessage = "json_extract(value,'$.view.messageId')";
  const workRun = "json_extract(value,'$.view.runId')";
  const unfinished = "json_extract(value,'$.phase')<>'settled'";
  const nonterminal =
    "json_extract(value,'$.view.state') NOT IN ('succeeded','failed','cancelled')";

  const collection = {
    creations: 'conversation-creations',
    views: 'conversation-views',
    messages: 'conversation-messages',
    work: 'conversation-work',
    deliveries: 'conversation-deliveries',
    runs: 'conversation-run-index',
    changes: 'conversation-changes',
  }[query.kind];
  const clauses = [OWNER, `collection='${collection}'`];
  const args: SQLInputValue[] = [...scope];
  let order = 'rowid';
  let index: string | undefined;
  let byRowid = false;
  let latest = 'latest' in query && query.latest === true;
  let limit = 'limit' in query ? query.limit : undefined;
  const add = (predicate: string, ...values: SQLInputValue[]) => {
    clauses.push(predicate);
    args.push(...values);
  };

  switch (query.kind) {
    case 'creations':
      add(
        "json_extract(value,'$') IN (SELECT value FROM json_each(?))",
        JSON.stringify(query.conversationIds),
      );
      break;
    case 'views':
      if (query.recentSidechats) {
        const { before, onlyId, archived } = query.recentSidechats;
        add(
          archived === true
            ? "json_extract(value,'$.purpose')='history' AND json_extract(value,'$.sidechatArchived') = 1 AND json_extract(value,'$.sidechatOrigin') IS NOT 'external'"
            : "json_extract(value,'$.purpose')='history' AND json_extract(value,'$.sidechatArchived') IS NOT 1 AND json_extract(value,'$.sidechatOrigin') IS NOT 'external'",
        );
        if (onlyId) add('id=?', onlyId);
        if (before)
          add(
            created + '<=? AND (' + created + '<? OR id>?)',
            before.createdAt,
            before.createdAt,
            before.id,
          );
        order = created + ' DESC, id';
      }
      if (query.main) {
        add("coalesce(json_extract(value,'$.purpose'),'main') NOT IN ('goal','history')");
      }
      if (query.goalId !== undefined) {
        add("json_extract(value,'$.goalId')=?", query.goalId);
      }
      if (query.history) {
        add(
          "json_extract(value,'$.purpose')='history' AND json_extract(value,'$.historySession.profileId')=? AND json_extract(value,'$.historySession.nativeSessionId')=?",
          query.history.profileId,
          query.history.nativeSessionId,
        );
      }
      break;
    case 'messages': {
      if (query.conversationId !== undefined) {
        add(`${conversation}=?`, query.conversationId);
        order = seq;
      }
      if (query.messageId !== undefined) {
        add(`${messageId}=?`, query.messageId);
        index = 'records_chat_message_id';
      }
      if (query.originRunId !== undefined) {
        add("json_extract(value,'$.originRunId')=?", query.originRunId);
      }
      if (query.afterSeq !== undefined) add(`${seq}>?`, query.afterSeq);
      if (query.throughSeq !== undefined) add(`${seq}<=?`, query.throughSeq);
      if (query.human || query.latestHumanAt) add(human);
      if (query.latestHumanAt) {
        order = created;
        latest = true;
        limit = 1;
      }
      if (query.eventDecision || query.outputReview || query.excludeTranscriptOnly)
        add("json_extract(value,'$.transcriptOnly') IS NOT 1");
      if (query.outputReview) {
        add('(' + decision + " OR json_extract(value,'$.sourceRef') GLOB 'output-digest:*')");
      } else if (query.eventDecision) {
        add(decision);
        if (query.conversationId && query.latest) index = 'records_chat_message_decision';
      }
      if (query.cardResponses) {
        add("json_extract(value,'$.cardResponse') IS NOT NULL");
        index = 'records_chat_message_card_response';
        if (query.cardResponseRunIds) {
          add(
            "json_extract(value,'$.cardResponse.runId') IN (SELECT value FROM json_each(?))",
            JSON.stringify(query.cardResponseRunIds),
          );
        }
      }
      if (query.sourceRef !== undefined) {
        add("json_extract(value,'$.sourceRef')=?", query.sourceRef);
        index = 'records_chat_message_source';
      }
      if (query.steeringRunId !== undefined) {
        add("json_extract(value,'$.steering.runId')=?", query.steeringRunId);
        index = 'records_chat_message_steering';
      }
      for (const [field, runId, lookup] of [
        ['userInputRequest', query.requestRunId, 'records_chat_message_request'],
        ['userInputReply', query.replyRunId, 'records_chat_message_reply'],
      ] as const) {
        if (runId === undefined) continue;
        add(`json_extract(value,'$.${field}.runId')=?`, runId);
        if (query.requestId !== undefined) {
          add(`json_extract(value,'$.${field}.requestId')=?`, query.requestId);
        }
        index = lookup;
      }
      if (query.from !== undefined || query.to !== undefined) {
        const dates: string[] = [];
        const times: string[] = [];
        if (query.from !== undefined) {
          dates.push(`${storedTime(created)}>=julianday(?)`);
          times.push(query.from);
        }
        if (query.to !== undefined) {
          dates.push(`${storedTime(created)}<=julianday(?)`);
          times.push(query.to);
        }
        if (query.messageIds?.length) {
          byRowid = true;
          add(
            `rowid IN (
            SELECT rowid FROM ${table} INDEXED BY records_chat_message_time
            WHERE ${OWNER} AND collection='conversation-messages' AND ${dates.join(' AND ')}
            UNION ALL SELECT rowid FROM ${table} INDEXED BY records_chat_message_id
            WHERE ${OWNER} AND collection='conversation-messages' AND ${messageId} IN (SELECT value FROM json_each(?)))`,
            ...scope,
            ...times,
            ...scope,
            JSON.stringify(query.messageIds),
          );
        } else {
          add(dates.join(' AND '), ...times);
          index = 'records_chat_message_time';
        }
      } else if (query.messageIds) {
        add(`${messageId} IN (SELECT value FROM json_each(?))`, JSON.stringify(query.messageIds));
        index = 'records_chat_message_id';
      }
      break;
    }
    case 'work': {
      const scoped = query.conversationId !== undefined;
      if (scoped) {
        add(`${workConversation}=?`, query.conversationId!);
      }
      if (query.unfinished) {
        add(unfinished);
        index = 'records_chat_work_unfinished';
      }
      if (query.nonterminal) {
        add(nonterminal);
        index = 'records_chat_work_nonterminal';
      }
      if (query.unresolvedOutcome) {
        add(
          `(json_extract(value,'$.view.state')='unknown_outcome' OR
            (json_extract(value,'$.outcomeUnconfirmed')=1 AND ${workRun}<>''))`,
        );
      }
      if (query.historyExceptionsAfter !== undefined) {
        const exceptional = `json_extract(value,'$.background') IS NOT NULL OR json_extract(value,'$.outcomeUnconfirmed')=1 OR ${unfinished}`;
        add(`(${exceptional} OR json_extract(value,'$.view.state')='cancelled')`);
        index = 'records_chat_work_history_exceptions';
        add(
          `(${exceptional} OR rowid>(
            SELECT rowid FROM ${table} WHERE ${OWNER} AND collection='conversation-work' AND id=?))`,
          ...scope,
          query.historyExceptionsAfter,
        );
      }
      if (query.schedule) {
        const key = "json_extract(value,'$.clientMessageId')";
        const prefix = 'schedule:' + query.schedule.id + ':';
        index = 'records_chat_work_client';
        order = key;
        add(key + '>=? AND ' + key + '<?', prefix, prefix + (query.schedule.before ?? '~'));
        add(
          "json_extract(value,'$.background') IS NOT NULL AND json_extract(value,'$.trigger.kind')='platform' AND json_extract(value,'$.trigger.sourceId')=" +
            key,
        );
      }
      if (query.clientMessageId !== undefined) {
        add("json_extract(value,'$.clientMessageId')=?", query.clientMessageId);
      }
      if (query.from !== undefined || query.to !== undefined) {
        index = 'records_chat_work_time';
        const time = storedTime("json_extract(value,'$.view.updatedAt')");
        if (query.from !== undefined) add(`${time}>=julianday(?)`, query.from);
        if (query.to !== undefined) add(`${time}<=julianday(?)`, query.to);
      }
      const messages = query.windowMessageIds ?? query.messageIds;
      const runs = query.windowMessageIds ?? query.runIds;
      if (messages && !runs) {
        add(`${workMessage} IN (SELECT value FROM json_each(?))`, JSON.stringify(messages));
        index = 'records_chat_work_message';
      } else if (!messages && runs) {
        add(
          `${workRun} IS NOT NULL AND ${workRun} IN (SELECT value FROM json_each(?))`,
          JSON.stringify(runs),
        );
        index = 'records_chat_work_run';
      } else if (messages && runs) {
        const inConversation = scoped ? ` AND ${workConversation}=?` : '';
        const where = `WHERE ${OWNER} AND collection='conversation-work'${inConversation}`;
        const keys = scoped ? [...scope, query.conversationId!] : scope;
        const parts = [
          `SELECT rowid FROM ${table} INDEXED BY records_chat_work_message ${where} AND ${workMessage} IN (SELECT value FROM json_each(?))`,
          `SELECT rowid FROM ${table} INDEXED BY records_chat_work_run ${where} AND ${workRun} IS NOT NULL AND ${workRun} IN (SELECT value FROM json_each(?))`,
        ];
        const values: SQLInputValue[] = [
          ...keys,
          JSON.stringify(messages),
          ...keys,
          JSON.stringify(runs),
        ];
        if (query.windowMessageIds) {
          parts.push(
            `SELECT rowid FROM ${table} INDEXED BY records_chat_work_nonterminal ${where} AND ${nonterminal}`,
            `SELECT rowid FROM (SELECT rowid FROM ${table} INDEXED BY records_chat_work_conversation ${where} ORDER BY rowid DESC LIMIT 1)`,
          );
          values.push(...keys, ...keys);
        }
        add(`rowid IN (${parts.join(' UNION ALL ')})`, ...values);
        byRowid = true;
      }
      break;
    }
    case 'deliveries': {
      index = 'records_chat_delivery_message';
      if (query.messageIds) {
        add(`${messageId} IN (SELECT value FROM json_each(?))`, JSON.stringify(query.messageIds));
      }
      if (query.conversationId !== undefined) {
        add(
          `${messageId} IN (SELECT ${messageId} FROM ${table} INDEXED BY records_chat_message_seq
          WHERE ${OWNER} AND collection='conversation-messages' AND ${conversation}=?)`,
          ...scope,
          query.conversationId,
        );
      }
      break;
    }
    case 'runs': {
      if (query.conversationId !== undefined) {
        add("json_extract(value,'$')=?", query.conversationId);
      }
      if (query.includeRunIds) {
        const sameConversation =
          query.conversationId === undefined
            ? ''
            : " AND json_extract(w.value,'$.view.conversationId')=?";
        add(
          `(id IN (SELECT value FROM json_each(?)) OR NOT EXISTS (
          SELECT 1 FROM ${table} AS w
          WHERE w.tenant=${table}.tenant AND w.account=${table}.account AND w.agent=${table}.agent
            AND w.collection='conversation-work' AND json_extract(w.value,'$.view.runId')=+${table}.id${sameConversation}))`,
          JSON.stringify(query.includeRunIds),
          ...(query.conversationId === undefined ? [] : [query.conversationId]),
        );
      }
      break;
    }
    case 'changes':
      add('id>?', query.after.toString().padStart(16, '0'));
      order = 'id';
      break;
    default:
      throw new ApplicationError('invalid_request', 'Unknown conversation query');
  }
  if (limit !== undefined) {
    if (!Number.isSafeInteger(limit) || limit < 0) {
      throw new ApplicationError('invalid_request', 'Invalid conversation row limit');
    }
    args.push(limit);
  }
  const rows = prepareCached(
    db,
    `SELECT id,revision,value FROM ${table} ${byRowid ? 'NOT INDEXED' : index ? 'INDEXED BY ' + index : ''}
     WHERE ${clauses.join(' AND ')} ORDER BY ${order} ${latest ? 'DESC' : 'ASC'} ${limit === undefined ? '' : 'LIMIT ?'}`,
  ).all(...args);
  return latest ? rows.reverse() : rows;
}

function querySearchEvents(
  db: DatabaseSync,
  table: string,
  scope: readonly [string, string, string],
  query: EventSearchQuery,
): Page<StoredRecord<EventRecord>> {
  const time = "julianday(json_extract(value, '$.received.event.timestamp'))";
  const clauses = [`${OWNER} AND collection='events'`];
  const params: SQLInputValue[] = [...scope];
  for (const [path, value] of [
    ['client.detail.plugin_id', query.source?.pluginId],
    ['client.detail.connection_id', query.source?.connectionId],
    ['client.app', query.source?.app],
  ] as const) {
    if (value !== undefined) {
      clauses.push(`json_extract(value, '$.received.event.${path}')=?`);
      params.push(value);
    }
  }
  if (query.from) {
    clauses.push(`${time}>=julianday(?)`);
    params.push(query.from);
  }
  if (query.to) {
    clauses.push(`${time}<=julianday(?)`);
    params.push(query.to);
  }
  if (query.query) {
    clauses.push(
      `EXISTS (SELECT 1 FROM json_tree(${table}.value, '$.received.event.body') WHERE type='text' AND instr(lower(atom), lower(?))>0)`,
    );
    params.push(query.query);
  }
  if (query.cursor) {
    let cursor: unknown;
    try {
      cursor = JSON.parse(Buffer.from(query.cursor, 'base64url').toString('utf8'));
    } catch {
      throw new ApplicationError('invalid_request', 'Invalid event cursor');
    }
    if (
      !Array.isArray(cursor) ||
      cursor.length !== 2 ||
      typeof cursor[0] !== 'number' ||
      !Number.isFinite(cursor[0]) ||
      typeof cursor[1] !== 'string'
    ) {
      throw new ApplicationError('invalid_request', 'Invalid event cursor');
    }
    clauses.push(`${time}<=? AND (${time}, id)<(?, ?)`);
    params.push(cursor[0], cursor[0], cursor[1]);
  }
  const limit = query.limit ?? 20;
  const rows = prepareCached(
    db,
    `SELECT id, revision, value, ${time} AS event_time FROM ${table} WHERE ${clauses.join(' AND ')} ORDER BY event_time DESC, id DESC LIMIT ?`,
  ).all(...params, limit + 1);
  const items = rows.slice(0, limit).map((row) => decodeRecord<EventRecord>(row));
  const last = rows[items.length - 1];
  return {
    items,
    ...(rows.length > limit && last
      ? {
          nextCursor: Buffer.from(JSON.stringify([last['event_time'], last['id']])).toString(
            'base64url',
          ),
        }
      : {}),
  };
}

/**
 * Shared SQLite `RecordBackendReader` implementation parameterized by `DatabaseSync`
 * (single unified DB for SQLite v1, or per-domain resolver for SQLite v2 `1+3N`).
 */
export function createSqliteRecordsReader(
  dbOrResolver: DatabaseSync | RecordDbResolver,
  options: SqliteRecordsReaderOptions = {},
): SqliteRecordsReader {
  const table = assertSqlIdentifier(options.recordTable ?? 'records', 'record table');
  const readOnly = Boolean(options.readOnly);
  const diagnosticPredicates = diagnosticPredicatesFor(table);
  const seedSql = seedOutputIndexSql(table);

  const resolveDb: RecordDbResolver =
    typeof dbOrResolver === 'function' ? dbOrResolver : () => dbOrResolver;

  const resolveForCollection = (scope: RecordScope, collection: string): DatabaseSync | null =>
    resolveDb(scope, resolveRecordStreamDomain(scope.agentId, collection));

  const readHistory = createSqliteHistoryReader((scope) => resolveDb({ ...scope }, 'main'), {
    recordTable: table,
    ...(options.serialize ? { serialize: options.serialize } : {}),
  });

  function ensureOutputIndex(db: DatabaseSync, scope: readonly [string, string, string]): void {
    if (readOnly) return;
    if (
      !prepareCached(
        db,
        'SELECT 1 FROM output_index_scopes WHERE tenant=? AND account=? AND agent=?',
      ).get(...scope)
    ) {
      prepareCached(db, seedSql).run(...scope);
      prepareCached(db, 'INSERT OR IGNORE INTO output_index_scopes VALUES(?,?,?)').run(...scope);
    }
  }

  function queryScheduleRows(
    db: DatabaseSync,
    scope: readonly [string, string, string],
    query: StoredScheduleQuery,
    timing: boolean,
  ): Record<string, unknown>[] {
    if (!Number.isInteger(query.limit) || query.limit < 1 || query.limit > 200) {
      throw new ApplicationError('invalid_request', 'Invalid page size');
    }
    const columns = timing
      ? `id, json_extract(value, '$.state') AS state,
         json_extract(value, '$.nextFireAt') AS next_fire,
         json_extract(value, '$.pending.retryAt') AS pending_at,
         json_extract(value, '$.pending.parked') AS parked,
         json_extract(value, '$.pending.delivery.target') AS target`
      : 'id, revision, value';
    const ownerScope = `${OWNER} AND collection='schedules'
      AND json_extract(value, '$.ownerPrincipalId')=?`;
    const ownerArgs: SQLInputValue[] = [...scope, query.ownerPrincipalId];
    const createdAt = "json_extract(value, '$.createdAt')";
    const displayCursor =
      !timing && query.groupForDisplay && query.cursor?.match(/^([0-3])\.(.+)$/);
    const grouped = !timing && query.groupForDisplay && (!query.cursor || displayCursor);
    const groupRank = `CASE json_extract(value, '$.state')
      WHEN 'active' THEN CASE json_extract(value, '$.rule.kind') WHEN 'once' THEN 3 ELSE 2 END
      WHEN 'paused' THEN 1 ELSE 0 END`;
    const afterCursor = timing
      ? 'id > ?'
      : `(${grouped ? groupRank + ', ' : ''}${createdAt}, id) <
         (SELECT ${grouped ? '?, ' : ''}${createdAt}, id FROM ${table} WHERE ${ownerScope} AND id=?)`;
    return prepareCached(
      db,
      `SELECT ${columns}${grouped ? ', ' + groupRank + ' AS schedule_group' : ''} FROM ${table} INDEXED BY records_schedule_timing
      WHERE ${ownerScope}
      ${timing ? '' : "AND coalesce(json_extract(value, '$.deleted'), 0)=0"}
      ${query.cursor ? `AND ${afterCursor}` : ''}
      ${query.state && query.state !== 'all' ? "AND json_extract(value, '$.state')=?" : ''}
      ${
        query.goalId
          ? `AND CASE json_extract(value,'$.target.type')
            WHEN 'goal_session' THEN (SELECT goal_id FROM goal_sessions WHERE goal_session_id=json_extract(value,'$.target.id'))
            ELSE CASE WHEN json_extract(value,'$.target.type') IS NULL THEN json_extract(value,'$.source.goalId') END
          END = ?`
          : ''
      }
      ORDER BY ${grouped ? 'schedule_group DESC, ' : ''}${timing ? 'id' : `${createdAt} DESC, id DESC`} LIMIT ?`,
    ).all(
      ...ownerArgs,
      ...(displayCursor ? [Number(displayCursor[1])] : []),
      ...(query.cursor && !timing ? ownerArgs : []),
      ...(query.cursor ? [displayCursor ? displayCursor[2]! : query.cursor] : []),
      ...(query.state && query.state !== 'all' ? [query.state] : []),
      ...(query.goalId ? [query.goalId] : []),
      query.limit + 1,
    );
  }

  return {
    async get<T = JsonValue>(
      scope: RecordScope,
      collection: string,
      id: string,
    ): Promise<StoredRecord<T> | null> {
      const db = resolveForCollection(scope, collection);
      if (!db) return null;
      const row = prepareCached(
        db,
        `SELECT revision, value FROM ${table} WHERE ${OWNER} AND collection=? AND id=?`,
      ).get(...scopeTuple(scope), collection, id);
      if (!row) return null;
      return {
        id,
        revision: Number(row['revision']),
        value: JSON.parse(String(row['value'])) as T,
      };
    },

    async getRaw(
      scope: RecordScope,
      collection: string,
      id: string,
    ): Promise<{ readonly revision: number; readonly json: string } | null> {
      const db = resolveForCollection(scope, collection);
      if (!db) return null;
      const row = prepareCached(
        db,
        `SELECT revision, value FROM ${table} WHERE ${OWNER} AND collection=? AND id=?`,
      ).get(...scopeTuple(scope), collection, id);
      if (!row) return null;
      return {
        revision: Number(row['revision']),
        json: String(row['value']),
      };
    },

    async getRevision(scope: RecordScope, collection: string, id: string): Promise<number | null> {
      const db = resolveForCollection(scope, collection);
      if (!db) return null;
      const row = prepareCached(
        db,
        `SELECT revision FROM ${table} WHERE ${OWNER} AND collection=? AND id=?`,
      ).get(...scopeTuple(scope), collection, id);
      return row ? Number(row['revision']) : null;
    },

    async canReuse(
      scope: RecordScope,
      collection: string,
      id: string,
      revision: number,
    ): Promise<boolean> {
      const db = resolveForCollection(scope, collection);
      if (!db) return false;
      const row = prepareCached(
        db,
        `SELECT revision FROM ${table} WHERE ${OWNER} AND collection=? AND id=?`,
      ).get(...scopeTuple(scope), collection, id);
      return row !== undefined && Number(row['revision']) === revision;
    },

    async getMany<T = JsonValue>(
      scope: RecordScope,
      collection: string,
      ids: readonly string[],
    ): Promise<StoredRecord<T>[]> {
      if (ids.length === 0) return [];
      const db = resolveForCollection(scope, collection);
      if (!db) return [];
      const rows = prepareCached(
        db,
        `SELECT r.id,r.revision,r.value,wanted.key AS position FROM json_each(?) AS wanted
         CROSS JOIN ${table} AS r ON r.tenant=? AND r.account=? AND r.agent=? AND r.collection=? AND r.id=wanted.value`,
      ).all(JSON.stringify(ids), ...scopeTuple(scope), collection);
      return rows
        .sort((a, b) => Number(a['position']) - Number(b['position']))
        .map((row) => decodeRecord<T>(row));
    },

    async list<T = JsonValue>(
      scope: RecordScope,
      collection: string,
      query: PageQuery,
    ): Promise<Page<StoredRecord<T>>> {
      const limit = assertPageLimit(query.limit, 200);
      const db = resolveForCollection(scope, collection);
      if (!db) return { items: [] };
      const rows = prepareCached(
        db,
        `SELECT id, revision, value FROM ${table} WHERE ${OWNER} AND collection=? AND id>? ORDER BY id LIMIT ?`,
      ).all(...scopeTuple(scope), collection, query.cursor ?? '', limit + 1);
      const items = rows.slice(0, limit).map((row) => decodeRecord<T>(row));
      const last = items.at(-1);
      return { items, ...(rows.length > limit && last ? { nextCursor: last.id } : {}) };
    },

    async listByPrefix<T = JsonValue>(
      scope: RecordScope,
      collection: string,
      prefix: string,
      limit: number,
    ): Promise<StoredRecord<T>[]> {
      if (!Number.isInteger(limit) || limit < 0) {
        throw new Error('invalid_page_size');
      }
      if (limit === 0) return [];
      const db = resolveForCollection(scope, collection);
      if (!db) return [];
      if (prefix === '') {
        const rows = prepareCached(
          db,
          `SELECT id, revision, value FROM ${table} WHERE ${OWNER} AND collection=? ORDER BY id LIMIT ?`,
        ).all(...scopeTuple(scope), collection, limit);
        return rows.map((row) => decodeRecord<T>(row));
      }
      const rows = prepareCached(
        db,
        `SELECT id, revision, value FROM ${table}
           WHERE ${OWNER} AND collection=? AND id>=? AND substr(id, 1, length(?))=?
           ORDER BY id LIMIT ?`,
      ).all(...scopeTuple(scope), collection, prefix, prefix, prefix, limit);
      return rows.map((row) => decodeRecord<T>(row));
    },

    async eventInboxTargets(
      scope: RecordScope,
      query: PageQuery,
    ): Promise<Page<{ key: string; target: EventTarget }>> {
      const limit = assertPageLimit(query.limit, 100);
      const db = resolveDb(scope, 'events');
      if (!db) return { items: [] };
      const rows = prepareCached(
        db,
        `SELECT ${TARGET_KEY} AS key FROM ${table}
        WHERE ${OWNER} AND collection='event_inbox' AND json_extract(value,'$.tag')='do'
          AND ${TARGET_KEY}>? GROUP BY ${TARGET_KEY} ORDER BY ${TARGET_KEY} LIMIT ?`,
      ).all(...scopeTuple(scope), query.cursor ?? '', limit + 1);
      const items = rows.slice(0, limit).map((row) => {
        const value = String(row['key']);
        const [type, id] = JSON.parse(value) as [EventTarget['type'], string];
        return { key: value, target: { type, id } };
      });
      return { items, ...(rows.length > limit ? { nextCursor: items.at(-1)!.key } : {}) };
    },

    async eventInboxPage(
      scope: RecordScope,
      query: PageQuery & { target: EventTarget; through?: string; actionOnly?: boolean },
    ): Promise<Page<StoredRecord<EventInboxMetadata>>> {
      const limit = assertPageLimit(query.limit, 100);
      const db = resolveDb(scope, 'events');
      if (!db) return { items: [] };
      const cursor = query.cursor ? (JSON.parse(query.cursor) as [string, string]) : ['', ''];
      const params: SQLInputValue[] = [
        ...scopeTuple(scope),
        eventTargetKey(query.target),
        cursor[0]!,
        cursor[1]!,
      ];
      if (query.through) params.push(query.through);
      const rows = prepareCached(
        db,
        `SELECT id,revision,json_extract(value,'$.eventId') AS eventId,
          json_extract(value,'$.tag') AS tag,json_extract(value,'$.group') AS dispatchGroup,json_extract(value,'$.enqueuedAt') AS enqueuedAt
        FROM ${table} WHERE ${OWNER} AND collection='event_inbox' AND ${TARGET_KEY}=?
          AND (json_extract(value,'$.enqueuedAt'),id)>(?,?)
          ${query.through ? "AND json_extract(value,'$.enqueuedAt')<=?" : ''}
          ${query.actionOnly ? "AND json_extract(value,'$.tag')='do'" : ''}
        ORDER BY json_extract(value,'$.enqueuedAt'),id LIMIT ?`,
      ).all(...params, limit + 1);
      const items = rows.slice(0, limit).map((row) => ({
        id: String(row['id']),
        revision: Number(row['revision']),
        value: {
          eventId: String(row['eventId']),
          target: query.target,
          ...(row['dispatchGroup']
            ? {
                group: JSON.parse(String(row['dispatchGroup'])) as {
                  batchId: string;
                  index: number;
                },
              }
            : {}),
          tag: row['tag'] as 'do' | 'wait',
          enqueuedAt: String(row['enqueuedAt']),
        },
      }));
      const last = items.at(-1);
      return {
        items,
        ...(rows.length > limit && last
          ? { nextCursor: JSON.stringify([last.value.enqueuedAt, last.id]) }
          : {}),
      };
    },

    async eventDeliveryPage(
      scope: RecordScope,
      query: PageQuery & { state?: 'queued' | 'pending'; target?: EventTarget; eventId?: string },
    ): Promise<Page<EventDeliveryMetadata>> {
      const limit = assertPageLimit(query.limit, 10);
      const db = resolveDb(scope, 'events');
      if (!db) return { items: [] };
      const params: SQLInputValue[] = [...scopeTuple(scope), query.cursor ?? ''];
      if (query.state) params.push(query.state);
      if (query.target) params.push(eventTargetKey(query.target));
      if (query.eventId) params.push(query.eventId);
      const rows = prepareCached(
        db,
        `SELECT id,${DELIVERY_TARGET} AS target,json_extract(value,'$.state') AS state
        FROM ${table} WHERE ${OWNER} AND collection='event_delivery_queue' AND id>?
        ${query.state ? "AND json_extract(value,'$.state')=?" : ''}
        ${query.target ? `AND ${DELIVERY_TARGET}=?` : ''}
        ${query.eventId ? `AND EXISTS (SELECT 1 FROM json_each(json_extract(${table}.value,'$.eventIds')) WHERE value=?)` : ''}
        ORDER BY id LIMIT ?`,
      ).all(...params, limit + 1);
      const items = rows.slice(0, limit).map((row) => {
        const [type, id] = JSON.parse(String(row['target'])) as [EventTarget['type'], string];
        return {
          id: String(row['id']),
          target: { type, id },
          state: row['state'] as 'queued' | 'pending',
        };
      });
      return { items, ...(rows.length > limit ? { nextCursor: items.at(-1)!.id } : {}) };
    },

    async eventOutstanding(
      scope: RecordScope,
      eventId: string,
    ): Promise<'queued' | 'pending' | null> {
      const db = resolveDb(scope, 'events');
      if (!db) return null;
      const scopeVals = scopeTuple(scope);
      const row = prepareCached(
        db,
        `SELECT json_extract(value,'$.state') AS state FROM ${table}
        WHERE ${OWNER} AND collection='event_delivery_queue'
        AND EXISTS (SELECT 1 FROM json_each(json_extract(${table}.value,'$.eventIds')) WHERE value=?)
        ORDER BY (json_extract(value,'$.state')='pending') DESC LIMIT 1`,
      ).get(...scopeVals, eventId);
      if (row) return row['state'] as 'queued' | 'pending';
      return prepareCached(
        db,
        `SELECT 1 FROM ${table} WHERE ${OWNER} AND collection='event_inbox'
        AND json_extract(value,'$.eventId')=? LIMIT 1`,
      ).get(...scopeVals, eventId)
        ? 'queued'
        : null;
    },

    async *diagnosticRows<T = JsonValue>(
      scope: RecordScope,
      collection: DiagnosticCollection,
      range: DiagnosticRange,
    ): AsyncIterable<StoredRecord<T>> {
      const db = resolveForCollection(scope, collection);
      if (!db) return;
      const predicate = diagnosticPredicates[collection];
      const firstPageSql = `SELECT id,revision,value FROM ${table} WHERE ${OWNER} AND collection=? AND ${predicate} ORDER BY id ASC LIMIT ?`;
      const nextPageSql = `SELECT id,revision,value FROM ${table} WHERE ${OWNER} AND collection=? AND ${predicate} AND id>? ORDER BY id ASC LIMIT ?`;
      const scopeVals = scopeTuple(scope);
      const batchSize = 250;
      let cursorId: string | undefined;
      while (true) {
        const rows =
          cursorId === undefined
            ? prepareCached(db, firstPageSql).all(
                ...scopeVals,
                collection,
                range.from,
                range.to,
                batchSize,
              )
            : prepareCached(db, nextPageSql).all(
                ...scopeVals,
                collection,
                range.from,
                range.to,
                cursorId,
                batchSize,
              );
        if (rows.length === 0) break;
        for (const row of rows) {
          yield decodeRecord<T>(row);
        }
        if (rows.length < batchSize) break;
        cursorId = String(rows[rows.length - 1]!['id']);
      }
    },

    async outputReservations(
      scope: RecordScope,
      principal: string,
      since: string,
      except: string,
    ): Promise<string[]> {
      const db = resolveDb(scope, 'main');
      if (!db) return [];
      const scopeVals = scopeTuple(scope);
      ensureOutputIndex(db, scopeVals);
      return prepareCached(
        db,
        'SELECT reserved FROM output_index INDEXED BY output_reservations WHERE tenant=? AND account=? AND agent=? AND principal=? AND reserved>=? AND id<>? ORDER BY reserved DESC LIMIT 101',
      )
        .all(...scopeVals, principal, since, except)
        .map((row) => String(row['reserved']));
    },

    async outputIds(scope: RecordScope, principal: string, query): Promise<string[]> {
      const db = resolveDb(scope, 'main');
      if (!db) return [];
      const scopeVals = scopeTuple(scope);
      ensureOutputIndex(db, scopeVals);
      if (query.kind === 'textByRun') {
        if (!query.runIds.length) return [];
        return prepareCached(
          db,
          'SELECT id AS value FROM output_index WHERE tenant=? AND account=? AND agent=? AND principal=? AND text=1 AND merged IS NULL AND run IN (SELECT value FROM json_each(?))',
        )
          .all(...scopeVals, principal, JSON.stringify(query.runIds))
          .map((row) => String(row['value']));
      }
      let clause: string;
      const args: string[] = [];
      const index = {
        duplicate: 'output_duplicate',
        history: 'output_history',
        children: 'output_children',
        attention: 'output_attention',
        pendingText: 'output_resume',
        resume: 'output_resume',
      }[query.kind];
      switch (query.kind) {
        case 'children':
          clause = 'merged=? AND id>? ORDER BY id LIMIT 100';
          args.push(query.parent, query.after);
          break;
        case 'duplicate':
          clause =
            "merged IS NULL AND fingerprint=? AND status NOT IN ('cancelled','expired','failed')" +
            (query.runId ? ' AND run=?' : '') +
            ' LIMIT 1';
          args.push(query.fingerprint);
          if (query.runId) args.push(query.runId);
          break;
        case 'history':
          clause = "status='written' AND merged IS NULL AND item=? ORDER BY created DESC LIMIT 5";
          args.push(query.item);
          break;
        case 'attention':
          clause = "status='written' AND merged IS NULL AND text=1 ORDER BY created DESC LIMIT 100";
          break;
        case 'pendingText':
          // Apply the recent window to confirmed conversation copies only. An
          // arbitrarily long queue of unwritten requests must not consume it.
          clause = `outstanding=1 AND status IN ('deferred','reviewing','accepted','unknown_outcome')
            AND text=1 AND merged IS NULL AND EXISTS (
              SELECT 1 FROM ${table} AS r, json_each(r.value, '$.deliveries') AS d
              WHERE r.tenant=output_index.tenant AND r.account=output_index.account
                AND r.agent=output_index.agent AND r.collection='output-requests' AND r.id=output_index.id
                AND json_extract(d.value, '$.channelId')='conversation'
                AND json_extract(d.value, '$.state')='written'
                AND json_extract(d.value, '$.messageId')<>''
            ) ORDER BY created DESC, id LIMIT 100`;
          break;
        case 'resume':
          clause = 'outstanding=1 AND id>? ORDER BY id LIMIT 100';
          args.push(query.after);
          break;
      }
      return prepareCached(
        db,
        `SELECT id AS value FROM output_index INDEXED BY ${index} WHERE tenant=? AND account=? AND agent=? AND principal=? AND ${clause}`,
      )
        .all(...scopeVals, principal, ...args)
        .map((row) => String(row['value']));
    },

    async activeFollowups<T = JsonValue>(
      scope: RecordScope,
      principal: string,
      conversationId: string,
    ): Promise<StoredRecord<T>[]> {
      const db = resolveDb(scope, 'main');
      if (!db) return [];
      const rows = prepareCached(
        db,
        `SELECT id, revision, value FROM ${table} INDEXED BY records_followup_conversation
        WHERE ${OWNER} AND collection='goal-followups'
        AND json_extract(value,'$.owner')=? AND json_extract(value,'$.conversationId')=?
        AND json_extract(value,'$.state') IN ('preparing','ready','confirming') ORDER BY id`,
      ).all(...scopeTuple(scope), principal, conversationId);
      return rows.map((row) => decodeRecord<T>(row));
    },

    async followupStatus(
      scope: RecordScope,
      principal: string,
      ids: readonly string[],
      pluginId: string,
      ideaId: string,
      legacy: boolean,
    ): Promise<{ id: string; state: string; goalId?: string }[]> {
      if (ids.length === 0) return [];
      const db = resolveDb(scope, 'main');
      if (!db) return [];
      const rows = prepareCached(
        db,
        `SELECT r.id,json_extract(r.value,'$.state') AS state,json_extract(r.value,'$.goalId') AS goalId
        FROM json_each(?) AS wanted CROSS JOIN ${table} AS r INDEXED BY records_followup_status
        WHERE r.tenant=? AND r.account=? AND r.agent=? AND r.collection='goal-followups'
          AND r.id=wanted.value AND json_extract(r.value,'$.owner')=?
          AND ((json_extract(r.value,'$.pluginId')=? AND json_extract(r.value,'$.ideaId')=?)
            OR (? AND json_extract(r.value,'$.pluginId') IS NULL AND json_extract(r.value,'$.ideaId') IS NULL))`,
      ).all(JSON.stringify(ids), ...scopeTuple(scope), principal, pluginId, ideaId, Number(legacy));
      return rows.map((row) => ({
        id: String(row['id']),
        state: String(row['state']),
        ...(typeof row['goalId'] === 'string' ? { goalId: row['goalId'] } : {}),
      }));
    },

    async conversationRows<T = JsonValue>(
      scope: RecordScope,
      query: ConversationRowQuery,
    ): Promise<StoredRecord<T>[]> {
      const db = resolveDb(scope, 'main');
      if (!db) return [];
      return queryConversationRows(db, table, scopeTuple(scope), query).map((row) =>
        decodeRecord<T>(row),
      );
    },

    async lastConversationMessageSeq(scope: RecordScope, conversationId: string): Promise<number> {
      const db = resolveDb(scope, 'main');
      if (!db) return 0;
      const row = prepareCached(
        db,
        `SELECT json_extract(value,'$.seq') AS seq FROM ${table} INDEXED BY records_chat_message_seq
         WHERE ${OWNER} AND collection='conversation-messages'
           AND json_extract(value,'$.conversationId')=? ORDER BY json_extract(value,'$.seq') DESC LIMIT 1`,
      ).get(...scopeTuple(scope), conversationId);
      return Number(row?.['seq'] ?? 0);
    },

    async getConversationRuns(
      scope: RecordScope,
      ids: readonly string[],
    ): Promise<StoredRecord<ConversationRun>[]> {
      if (ids.length === 0) return [];
      const db = resolveDb(scope, 'main');
      if (!db) return [];
      const scopeVals = scopeTuple(scope);
      const records: StoredRecord<ConversationRun>[] = [];
      const query = prepareCached(
        db,
        `SELECT id,revision,value -> '$.run' AS value FROM ${table} WHERE ${OWNER}
          AND collection='conversation-run-details' AND id=?`,
      );
      const fallback = prepareCached(
        db,
        `SELECT revision, value FROM ${table} WHERE ${OWNER} AND collection='conversation-run-details' AND id=?`,
      );
      for (const id of ids) {
        let row: Record<string, unknown> | undefined;
        try {
          row = query.get(...scopeVals, id);
        } catch (error) {
          if (
            !(
              error instanceof Error &&
              'code' in error &&
              error.code === 'ERR_SQLITE_ERROR' &&
              error.message === 'malformed JSON'
            )
          ) {
            throw error;
          }
          const raw = fallback.get(...scopeVals, id);
          if (raw) {
            const detail = JSON.parse(String(raw['value'])) as ConversationRunDetail;
            if (detail?.run !== undefined) {
              records.push({
                id,
                revision: Number(raw['revision']),
                value: detail.run,
              });
            }
          }
          continue;
        }
        if (row && row['value'] !== null) records.push(decodeRecord<ConversationRun>(row));
      }
      return records;
    },

    async wikiPage(
      scope: RecordScope,
      query: {
        type?: string;
        offset: number;
        limit: number;
        superseded: string[];
        includeCounts?: boolean;
      },
    ): Promise<{ ids: string[]; counts: { type: string; count: number }[] }> {
      const db = resolveDb(scope, 'main');
      if (!db) return { ids: [], counts: [] };
      const visible = `${OWNER} AND ${WIKI_VISIBLE}
        AND id NOT IN (SELECT value FROM json_each(?))`;
      const params: SQLInputValue[] = [...scopeTuple(scope), JSON.stringify(query.superseded)];
      const counts =
        query.includeCounts === false
          ? []
          : prepareCached(
              db,
              `SELECT json_extract(value,'$.type') AS type, count(*) AS count
        FROM ${table} WHERE ${visible} GROUP BY json_extract(value,'$.type')`,
            )
              .all(...params)
              .map((row) => ({ type: String(row['type']), count: Number(row['count']) }));
      const ids = prepareCached(
        db,
        `SELECT id FROM ${table}
        WHERE ${visible} ${query.type ? "AND json_extract(value,'$.type')=?" : ''}
        ORDER BY json_extract(value,'$.createdAt') DESC,id LIMIT ? OFFSET ?`,
      )
        .all(...params, ...(query.type ? [query.type] : []), query.limit, query.offset)
        .map((row) => String(row['id']));
      return { ids, counts };
    },

    async searchEvents(
      scope: RecordScope,
      query: EventSearchQuery,
    ): Promise<Page<StoredRecord<EventRecord>>> {
      const db = resolveDb(scope, 'events');
      if (!db) return { items: [] };
      return querySearchEvents(db, table, scopeTuple(scope), query);
    },

    async listScheduleTiming(
      scope: RecordScope,
      query: StoredScheduleQuery,
    ): Promise<Page<ScheduleTiming>> {
      const db = resolveDb(scope, 'main');
      if (!db) {
        if (!Number.isInteger(query.limit) || query.limit < 1 || query.limit > 200) {
          throw new ApplicationError('invalid_request', 'Invalid page size');
        }
        return { items: [] };
      }
      const rows = queryScheduleRows(db, scopeTuple(scope), query, true);
      const items: ScheduleTiming[] = rows.slice(0, query.limit).map((row) => ({
        scheduleId: String(row['id']),
        state: String(row['state']),
        nextFireAt: row['next_fire'] === null ? null : String(row['next_fire']),
        pendingAt: row['pending_at'] === null ? null : Number(row['pending_at']),
        parked: Boolean(row['parked']),
        target: row['target'] === null ? null : JSON.parse(String(row['target'])),
      }));
      return {
        items,
        ...(rows.length > query.limit ? { nextCursor: items.at(-1)!.scheduleId } : {}),
      };
    },

    async listSchedules<T = JsonValue>(
      scope: RecordScope,
      query: StoredScheduleQuery,
    ): Promise<Page<StoredRecord<T>>> {
      const db = resolveDb(scope, 'main');
      if (!db) {
        if (!Number.isInteger(query.limit) || query.limit < 1 || query.limit > 200) {
          throw new ApplicationError('invalid_request', 'Invalid page size');
        }
        return { items: [] };
      }
      const rows = queryScheduleRows(db, scopeTuple(scope), query, false);
      const items = rows.slice(0, query.limit).map((row) => decodeRecord<T>(row));
      if (rows.length <= query.limit) return { items };
      const last = rows[query.limit - 1]!;
      const group = last['schedule_group'];
      return {
        items,
        nextCursor: group === undefined ? String(last['id']) : `${group}.${last['id']}`,
      };
    },

    readHistory(
      context: RequestContext,
      query: ConversationHistoryQuery,
      startedAt?: number,
    ): Promise<JsonValue> {
      return readHistory(context, query, startedAt);
    },
  };
}
