import type { DatabaseSync } from 'node:sqlite';
import { Worker } from 'node:worker_threads';
import {
  ApplicationError,
  assertDataScope,
  type ConversationHistoryQuery,
  type DataScope,
  type JsonValue,
  type RequestContext,
} from '@hi-harness/contracts';
import { assertSqlIdentifier } from '../schema.js';
import { byteLimit, timeoutHint } from './history-page.js';

const owner = 'tenant=? AND account=? AND agent=?';

export type Source = { bytes: number; value: string | null; checkedHeaders?: number };
export type HistoryRead =
  | {
      op: 'source';
      collection: string;
      id: string;
      remaining: number;
      from?: string;
      to?: string;
      headerLimit?: number;
    }
  | { op: 'view'; id: string }
  | {
      op: 'messages';
      conversation: string;
      seq: number;
      reverse: boolean;
      limit: number;
      remaining: number;
      from?: string;
      to?: string;
      day: number;
      row: number;
    }
  | { op: 'runs'; conversation: string; run: string; inclusive: boolean; limit: number };

function readSource(db: DatabaseSync | null, table: string, scope: string[], q: HistoryRead) {
  if (!db) {
    switch (q.op) {
      case 'view':
        return false;
      case 'source':
        return null;
      case 'messages':
        return { rows: [], bytes: 0, exhausted: true };
      case 'runs':
        return [];
    }
  }
  switch (q.op) {
    case 'view':
      return !!db
        .prepare(
          `SELECT 1 FROM ${table} WHERE ${owner} AND collection='conversation-views' AND id=?`,
        )
        .get(...scope, q.id);
    case 'source':
      if (q.collection === 'conversation-run-details' && (q.from || q.to)) {
        const time = "json_extract(run,'$.messages['||m.key||'].createdAt')";
        const outside = `NOT EXISTS (SELECT 1 FROM json_each(run,'$.messages') m
          WHERE ${time} IS NULL OR strftime('%Y-%m-%dT%H:%M:%fZ',${time}) IS NOT ${time} OR (${q.from ? `${time} >= ?` : '1'} AND ${q.to ? `${time} < ?` : '1'}))`;
        try {
          return (
            db
              .prepare(
                `WITH detail AS MATERIALIZED (
            SELECT octet_length(value) AS bytes,CASE WHEN octet_length(value)<=? THEN jsonb_extract(value,'$.run') END AS run
            FROM ${table} WHERE ${owner} AND collection=? AND id=?
          ), evaluated AS MATERIALIZED (SELECT *,CASE WHEN json_array_length(run,'$.messages') BETWEEN 1 AND ? AND ${outside}
            THEN json_array_length(run,'$.messages') ELSE 0 END AS checkedHeaders FROM detail)
            SELECT bytes,checkedHeaders,CASE WHEN run IS NULL THEN NULL WHEN checkedHeaders>0
            THEN json_object('run',json_object('runId',run->>'$.runId','conversationId',run->>'$.conversationId',
              'sessionId',run->>'$.sessionId','messages',json('[]'))) ELSE json_object('run',json(run)) END AS value
            FROM evaluated`,
              )
              .get(
                q.remaining,
                ...scope,
                q.collection,
                q.id,
                Math.min(64, q.headerLimit ?? 0),
                ...(q.from ? [new Date(q.from).toISOString()] : []),
                ...(q.to ? [new Date(q.to).toISOString()] : []),
              ) ?? null
          );
        } catch (e) {
          if (
            !(
              e instanceof Error &&
              'code' in e &&
              e.code === 'ERR_SQLITE_ERROR' &&
              e.message === 'malformed JSON'
            )
          ) {
            throw e;
          }
        }
      }
      return (
        db
          .prepare(
            `SELECT octet_length(value) AS bytes,
      CASE WHEN octet_length(value)<=? THEN value END AS value FROM ${table}
      WHERE ${owner} AND collection=? AND id=?`,
          )
          .get(q.remaining, ...scope, q.collection, q.id) ?? null
      );
    case 'messages': {
      const seq = "json_extract(value,'$.seq')";
      const day =
        "CASE WHEN json_extract(value,'$.createdAt') GLOB '[0-9]*' THEN julianday(json_extract(value,'$.createdAt')) END";
      const dir = q.reverse ? 'DESC' : 'ASC';
      const op = q.reverse ? '<' : '>';
      const timed = q.from !== undefined || q.to !== undefined;
      const base = `WHERE ${owner} AND collection='conversation-messages'`;
      const headers = timed
        ? db
            .prepare(
              `SELECT id,rowid AS row,${day} AS day FROM ${table} INDEXED BY records_chat_message_time
        ${base} ${q.from ? 'AND ' + day + '>=julianday(?)' : ''} ${q.to ? 'AND ' + day + '<julianday(?)' : ''}
        AND ${day}${op}=? AND (${day},rowid)${op}(?,?) ORDER BY ${day} ${dir},rowid ${dir} LIMIT ?`,
            )
            .all(
              ...scope,
              ...(q.from ? [q.from] : []),
              ...(q.to ? [q.to] : []),
              q.day,
              q.day,
              q.row,
              q.limit,
            )
        : db
            .prepare(
              `SELECT id,${seq} AS seq FROM ${table} INDEXED BY records_chat_message_seq ${base}
        AND json_extract(value,'$.conversationId')=? AND ${seq}${op}? ORDER BY ${seq} ${dir} LIMIT ?`,
            )
            .all(...scope, q.conversation, q.seq, q.limit);
      const load = db.prepare(
        `SELECT octet_length(value) AS bytes, CASE WHEN octet_length(value)<=? THEN value END AS value
        FROM ${table} WHERE ${owner} AND collection='conversation-messages' AND id=?`,
      );
      const rows = [];
      let bytes = 0;
      for (const h of headers) {
        if (bytes >= 65536) break;
        const id = String(h['id']);
        if (timed) {
          const prefix = JSON.stringify(q.conversation);
          if (!id.startsWith('[' + prefix + ',')) {
            rows.push({ ...h, other: true });
            continue;
          }
        }
        const body = load.get(q.remaining - bytes, ...scope, id)!;
        if (body['value'] !== null) bytes += Number(body['bytes']);
        rows.push({ ...h, ...body });
        if (body['value'] === null && Number(body['bytes']) <= byteLimit) break;
      }
      return { rows, bytes, exhausted: rows.length === headers.length && headers.length < q.limit };
    }
    case 'runs':
      return db
        .prepare(
          `SELECT id FROM ${table} INDEXED BY records_chat_runs_conversation
      WHERE ${owner} AND collection='conversation-run-index' AND json_extract(value,'$')=?
      AND id ${q.inclusive ? '>=' : '>'} ? ORDER BY id LIMIT ?`,
        )
        .all(...scope, q.conversation, q.run, q.limit);
  }
}

export interface SqliteHistoryReaderOptions {
  readonly recordTable?: string;
  readonly serialize?: <T>(op: () => T) => Promise<T>;
}

export function createSqliteHistoryReader(
  resolveDb: DatabaseSync | ((scope: DataScope) => DatabaseSync | null),
  options: SqliteHistoryReaderOptions = {},
): (
  context: RequestContext,
  query: ConversationHistoryQuery,
  startedAt?: number,
) => Promise<JsonValue> {
  const table = assertSqlIdentifier(options.recordTable ?? 'records', 'record table');
  const read = options.serialize ?? (async <T>(op: () => T): Promise<T> => op());
  const getDb =
    typeof resolveDb === 'function' ? resolveDb : (_scope: DataScope): DatabaseSync => resolveDb;
  let active = 0;

  return async (
    context: RequestContext,
    q: ConversationHistoryQuery,
    start = performance.now(),
  ): Promise<JsonValue> => {
    assertDataScope(context.scope);
    const timeout = {
      items: [],
      partial: true,
      reason: 'timeout',
      scannedRecords: 0,
      message: timeoutHint,
    };
    if (performance.now() >= start + 7000) return timeout;
    if (active >= 2) {
      return {
        items: [],
        partial: true,
        reason: 'busy',
        scannedRecords: 0,
        message: 'History search is busy. Retry with the same filters.',
      };
    }
    const scope = [context.scope.tenantId, context.scope.accountId, context.scope.agentId];
    const w = new Worker(new URL('./history-worker.js', import.meta.url), {
      execArgv: [],
      workerData: {
        q,
        start,
        scope,
        principal: context.principalId,
        delegation: context.delegationRef,
      },
    });
    active++;
    let closed = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      return await new Promise<JsonValue>((resolve, reject) => {
        timer = setTimeout(() => resolve(timeout), Math.max(0, start + 7000 - performance.now()));
        w.once('error', reject);
        w.once('exit', () => reject(new Error('History worker exited')));
        w.on('message', async (m) => {
          if ('result' in m) return resolve(m.result);
          if ('error' in m) return reject(new ApplicationError(m.error, m.message));
          try {
            const value = await read(() =>
              closed || performance.now() >= m.end
                ? undefined
                : readSource(getDb(context.scope), table, scope, m.request),
            );
            if (!closed) w.postMessage({ id: m.id, value });
          } catch (e) {
            if (!closed) reject(e);
          }
        });
      });
    } finally {
      closed = true;
      clearTimeout(timer);
      await w.terminate();
      active--;
    }
  };
}
