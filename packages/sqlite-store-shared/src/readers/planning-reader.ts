import { setImmediate as yieldToIO } from 'node:timers/promises';
import { readDataVersion } from '../pragma.js';
import { prepareCached } from '../stmt-cache.js';
import { createHash } from 'node:crypto';
import type { DatabaseSync, SQLOutputValue } from 'node:sqlite';
import {
  ApplicationError,
  assertDataScope,
  isProgressKind,
  resolveProgressEmoji,
  validateProgressEmoji,
  type DataScope,
  type GoalProgress,
  type GoalSession,
  type Page,
  type PageQuery,
  type ProgressAttachmentMeta,
  type ProgressCoverMeta,
  type ProgressMetaV1,
  type ProgressSourceRef,
  type Task,
  type TaskConfirmationReceipt,
  type TaskGroupCount,
  type TaskOwner,
} from '@hi-harness/contracts';
import type {
  FeedProgressV2Query,
  FeedProgressV2Result,
  GoalRecord,
  GoalStorageScope,
  ListStoredGoalsQuery,
  ListStoredTasksQuery,
  PlanningBackendReader,
  ProgressRecordWithMeta,
  TaskTiming,
} from '@hi-harness/storage';

type Row = Record<string, SQLOutputValue>;

function scopeValues(scope: DataScope): [string, string, string] {
  assertDataScope(scope);
  return [scope.tenantId, scope.accountId, scope.agentId];
}

function operationGoalId(scope: GoalStorageScope, owner: string, operationId: string): string {
  return createHash('sha256')
    .update(JSON.stringify([scopeValues(scope), owner, operationId]))
    .digest('hex');
}

const GOAL_SELECT = `SELECT g.*, s.goal_session_id FROM goals g
  JOIN goal_sessions s ON s.goal_id = g.goal_id`;

function goalFromRow(row: Row): GoalRecord {
  return {
    scope: {
      tenantId: String(row['tenant_id']),
      accountId: String(row['account_id']),
      agentId: String(row['agent_id']),
    },
    goalId: String(row['goal_id']),
    goalSessionId: String(row['goal_session_id']),
    ownerPrincipalId: String(row['owner_principal_id']),
    homeConversationId: String(row['home_conversation_id']),
    title: String(row['title']),
    description: String(row['description']),
    kind: row['kind'] as GoalRecord['kind'],
    domain: row['domain'] as string | null,
    doneWhen: JSON.parse(String(row['done_when'])) as string[],
    rules: JSON.parse(String(row['rules_json'])) as string[],
    state: row['state'] as GoalRecord['state'],
    revision: Number(row['revision']),
    generation: Number(row['generation']),
    createdAt: String(row['created_at']),
    updatedAt: String(row['updated_at']),
  };
}

const VISIBLE_TASKS = `(t.goal_id IS NULL OR EXISTS (SELECT 1 FROM goals g WHERE g.goal_id=t.goal_id
  AND g.tenant_id=t.tenant_id AND g.account_id=t.account_id AND g.agent_id=t.agent_id AND g.owner_principal_id=?))`;

const BLOCKED_BY_EXPR = `(SELECT json_group_array(d.value) FROM json_each(t.depends_on) d
  JOIN tasks p ON p.task_id = d.value WHERE p.state <> 'done')`;

const TASK_SELECT = `SELECT t.*, ${BLOCKED_BY_EXPR} AS blocked_by FROM tasks t
  WHERE t.tenant_id = ? AND t.account_id = ? AND t.agent_id = ?`;

const BOARD_ORDER = `ORDER BY t.state IN ('done','closed'), t.worker <> 'human', t.created_at DESC, t.task_id DESC`;

function taskFromRow(row: Row): Task {
  return {
    taskId: String(row['task_id']),
    goalId: row['goal_id'] === null ? null : String(row['goal_id']),
    conversationId: row['conversation_id'] === null ? null : String(row['conversation_id']),
    worker: row['worker'] as Task['worker'],
    title: String(row['title']),
    description: String(row['description']),
    doneWhen: JSON.parse(String(row['done_when'])) as string[],
    dependsOn: JSON.parse(String(row['depends_on'])) as string[],
    blockedBy: JSON.parse(String(row['blocked_by'])) as string[],
    checkAt: row['check_at'] === null ? null : String(row['check_at']),
    dueAt: row['due_at'] === null ? null : String(row['due_at']),
    state: row['state'] as Task['state'],
    confirmation: row['confirmation']
      ? (JSON.parse(String(row['confirmation'])) as NonNullable<Task['confirmation']>)
      : null,
    revision: Number(row['revision']),
    createdAt: String(row['created_at']),
    updatedAt: String(row['updated_at']),
  };
}

function listTasksQuery(
  database: DatabaseSync,
  scope: [string, string, string],
  query: ListStoredTasksQuery,
): Page<Task> {
  if (!Number.isInteger(query.limit) || query.limit < 1 || query.limit > 100) {
    throw new RangeError('Task list limit must be between 1 and 100');
  }
  const where = ['1 = 1'];
  const params: (string | number)[] = [];
  if (query.visibleToPrincipal !== undefined) {
    where.push(VISIBLE_TASKS);
    params.push(query.visibleToPrincipal);
  }
  if (query.goalId !== undefined) {
    where.push('t.goal_id = ?');
    params.push(query.goalId);
  }
  if (query.conversationOwnedOnly) where.push('t.conversation_id IS NOT NULL');
  if (query.conversationId !== undefined) {
    where.push('t.conversation_id = ?');
    params.push(query.conversationId);
  }
  if (query.unfinished) where.push("t.state NOT IN ('done','closed')");
  if (query.needsMe) {
    where.push(
      "(t.state='awaiting_confirmation' OR (t.worker='human' AND t.state IN ('open','in_progress')))",
    );
  }
  if (query.worker) {
    where.push('t.worker = ?');
    params.push(query.worker);
  }
  if (query.state) {
    where.push('t.state = ?');
    params.push(query.state);
  }
  const groupFilter = query.groupTotals
    ? { where: where.join(' AND '), params: [...params] }
    : undefined;
  if (query.cursor !== undefined) {
    const parts = query.cursor.split('\n');
    const [state, worker, createdAt, taskId] = parts;
    if (
      parts.length !== 4 ||
      (state !== 'open' &&
        state !== 'in_progress' &&
        state !== 'awaiting_confirmation' &&
        state !== 'done' &&
        state !== 'closed') ||
      (worker !== 'human' && worker !== 'agent') ||
      !createdAt ||
      !Number.isFinite(Date.parse(createdAt)) ||
      !taskId
    ) {
      throw new ApplicationError(
        'invalid_request',
        'Invalid task list cursor. Omit cursor for the first page; otherwise use the returned nextCursor unchanged.',
      );
    }
    const done = `(t.state IN ('done','closed'))`;
    const machine = `(t.worker <> 'human')`;
    where.push(`(${done} > ? OR (${done} = ? AND (${machine} > ? OR (${machine} = ? AND
      (t.created_at < ? OR (t.created_at = ? AND t.task_id < ?))))))`);
    const d = state === 'done' || state === 'closed' ? 1 : 0;
    const m = worker === 'human' ? 0 : 1;
    params.push(d, d, m, m, createdAt, createdAt, taskId);
  }
  const rows = prepareCached(
    database,
    `${TASK_SELECT} AND ${where.join(' AND ')} ${BOARD_ORDER} LIMIT ?`,
  ).all(...scope, ...params, query.limit + 1);
  const items: (Task & { groupCount?: number })[] = rows.slice(0, query.limit).map(taskFromRow);
  if (groupFilter && items.length) {
    const owners = [...new Set(items.map((task) => task.goalId))];
    const counts = prepareCached(
      database,
      `SELECT t.goal_id,COUNT(*) AS n FROM tasks t
      WHERE t.tenant_id=? AND t.account_id=? AND t.agent_id=? AND ${groupFilter.where}
      AND (t.goal_id IN (SELECT value FROM json_each(?)) OR (t.goal_id IS NULL AND ?=1))
      GROUP BY t.goal_id`,
    ).all(...scope, ...groupFilter.params, JSON.stringify(owners), Number(owners.includes(null)));
    const totals = new Map(counts.map((row) => [row['goal_id'], Number(row['n'])]));
    for (const task of items) task.groupCount = totals.get(task.goalId)!;
  }
  const last = items[items.length - 1];
  return rows.length > query.limit && last
    ? { items, nextCursor: [last.state, last.worker, last.createdAt, last.taskId].join('\n') }
    : { items };
}

const PROGRESS_SCOPE_WHERE = 'p.tenant_id = ? AND p.account_id = ? AND p.agent_id = ?';
const PROGRESS_SUBJECT_WHERE = 'p.subject_type = ? AND p.subject_id = ?';
const PROGRESS_GOAL_JOIN = `LEFT JOIN goals g ON p.subject_type = 'goal' AND g.goal_id = p.subject_id
  AND g.tenant_id = p.tenant_id AND g.account_id = p.account_id AND g.agent_id = p.agent_id`;
const PROGRESS_META_JOIN = `LEFT JOIN records r ON r.tenant = p.tenant_id AND r.account = p.account_id
  AND r.agent = p.agent_id AND r.collection = 'progress-meta' AND r.id = p.progress_id`;

function parseSourceRef(raw: unknown): ProgressSourceRef | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const obj = raw as Record<string, unknown>;
  if (
    typeof obj['conversationId'] !== 'string' ||
    !obj['conversationId'] ||
    typeof obj['artifactId'] !== 'string' ||
    !obj['artifactId']
  ) {
    return null;
  }
  return { conversationId: obj['conversationId'], artifactId: obj['artifactId'] };
}

function parseProgressMetaSafe(
  raw: SQLOutputValue | undefined,
  progressId?: string,
): ProgressMetaV1 | null {
  if (typeof raw !== 'string' || !raw) return null;
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      console.warn(
        JSON.stringify({
          event: 'progress.meta_invalid_shape',
          ...(progressId ? { progressId } : {}),
        }),
      );
      return null;
    }
    const obj = parsed as Record<string, unknown>;
    if (obj['version'] !== 1) return null;
    const kind = isProgressKind(obj['kind']) ? obj['kind'] : 'update';
    const emoji = resolveProgressEmoji(kind, validateProgressEmoji(obj['emoji']));
    let cover: ProgressCoverMeta | undefined;
    if (obj['cover'] && typeof obj['cover'] === 'object' && !Array.isArray(obj['cover'])) {
      const c = obj['cover'] as Record<string, unknown>;
      const source = parseSourceRef(c['source']);
      if (source) {
        cover = {
          source,
          ...(typeof c['sha256'] === 'string' ? { sha256: c['sha256'] } : {}),
          ...(typeof c['alt'] === 'string' && c['alt'] ? { alt: c['alt'] } : {}),
        };
      }
    }
    let attachments: ProgressAttachmentMeta[] | undefined;
    if (Array.isArray(obj['attachments'])) {
      const list: ProgressAttachmentMeta[] = [];
      for (const item of obj['attachments']) {
        if (!item || typeof item !== 'object' || Array.isArray(item)) continue;
        const a = item as Record<string, unknown>;
        const source = parseSourceRef(a['source']);
        if (
          !source ||
          typeof a['ref'] !== 'string' ||
          !a['ref'] ||
          typeof a['name'] !== 'string' ||
          !a['name']
        ) {
          continue;
        }
        list.push({
          ref: a['ref'],
          ...(typeof a['sha256'] === 'string' ? { sha256: a['sha256'] } : {}),
          name: a['name'],
          ...(typeof a['mediaType'] === 'string' && a['mediaType']
            ? { mediaType: a['mediaType'] }
            : {}),
          ...(typeof a['sizeBytes'] === 'number' &&
          Number.isFinite(a['sizeBytes']) &&
          a['sizeBytes'] >= 0
            ? { sizeBytes: a['sizeBytes'] }
            : {}),
          source,
        });
      }
      if (list.length > 0) attachments = list;
    }
    return {
      version: 1,
      kind,
      emoji,
      ...(typeof obj['goalSessionId'] === 'string' && obj['goalSessionId']
        ? { goalSessionId: obj['goalSessionId'] }
        : {}),
      ...(typeof obj['taskId'] === 'string' &&
      obj['taskId'].length > 0 &&
      obj['taskId'].trim() === obj['taskId']
        ? { taskId: obj['taskId'] }
        : {}),
      ...(cover ? { cover } : {}),
      ...(attachments ? { attachments } : {}),
      ...(typeof obj['requestDigest'] === 'string' && obj['requestDigest']
        ? { requestDigest: obj['requestDigest'] }
        : {}),
      ...(typeof obj['mediaDigest'] === 'string' && obj['mediaDigest']
        ? { mediaDigest: obj['mediaDigest'] }
        : {}),
      ...(typeof obj['sourceConversationId'] === 'string' && obj['sourceConversationId']
        ? { sourceConversationId: obj['sourceConversationId'] }
        : {}),
      ...(typeof obj['sourceArtifactRoot'] === 'string' && obj['sourceArtifactRoot']
        ? { sourceArtifactRoot: obj['sourceArtifactRoot'] }
        : {}),
    };
  } catch {
    console.warn(
      JSON.stringify({ event: 'progress.meta_corrupt', ...(progressId ? { progressId } : {}) }),
    );
    return null;
  }
}

function progressFromRow(row: Row, legacy = false, meta?: ProgressMetaV1 | null): GoalProgress {
  const parsedMeta = meta === undefined ? parseProgressMetaSafe(row['meta_json']) : meta;
  return {
    progressId: String(row['progress_id']),
    subject: { type: 'goal', id: String(row['subject_id']) },
    summary: String(row['summary']),
    content: String(row['content']),
    recordedAt: String(row['recorded_at']),
    actor: {
      type: row['actor_type'] as GoalProgress['actor']['type'],
      id: String(row['actor_id']),
    },
    ...(row['run_id'] === null ? {} : { runId: String(row['run_id']) }),
    evidenceRefs: JSON.parse(String(row['evidence_refs'])) as GoalProgress['evidenceRefs'],
    ...(row['card_json'] === null
      ? {}
      : { card: JSON.parse(String(row['card_json'])) as NonNullable<GoalProgress['card']> }),
    ...(parsedMeta
      ? {
          kind: parsedMeta.kind,
          ...(parsedMeta.emoji ? { emoji: parsedMeta.emoji } : {}),
          ...(parsedMeta.taskId ? { taskId: parsedMeta.taskId } : {}),
        }
      : {}),
    ...(legacy ? { legacy: true as const } : {}),
    ...(row['subject_title'] === undefined || row['subject_title'] === null
      ? {}
      : { subjectTitle: String(row['subject_title']) }),
  };
}

function assertValidTimezoneOrThrow(tz: string): void {
  if (dayFormatterCache.has(tz)) return;
  try {
    const formatter = new Intl.DateTimeFormat('en-CA', {
      timeZone: tz,
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
    });
    if (dayFormatterCache.size >= 32) {
      const oldest = dayFormatterCache.keys().next().value;
      if (oldest) dayFormatterCache.delete(oldest);
    }
    dayFormatterCache.set(tz, formatter);
  } catch {
    throw new ApplicationError('invalid_request', 'Invalid progress cursor');
  }
}

function parseProgressV2Cursor(
  value: string,
  goalId?: string,
): [string, number, string | undefined] {
  let cursor: unknown;
  try {
    cursor = JSON.parse(Buffer.from(value, 'base64url').toString('utf8'));
  } catch {
    throw new ApplicationError('invalid_request', 'Invalid progress cursor');
  }
  if (
    !Array.isArray(cursor) ||
    (goalId
      ? cursor.length !== 4 || cursor[3] !== goalId
      : cursor.length !== 2 && cursor.length !== 3) ||
    typeof cursor[0] !== 'string' ||
    !cursor[0] ||
    !Number.isFinite(Date.parse(cursor[0])) ||
    typeof cursor[1] !== 'number' ||
    !Number.isSafeInteger(cursor[1]) ||
    cursor[1] < 0 ||
    (cursor.length >= 3 && (typeof cursor[2] !== 'string' || !cursor[2]))
  ) {
    throw new ApplicationError('invalid_request', 'Invalid progress cursor');
  }
  const boundTz = cursor.length >= 3 ? (cursor[2] as string) : undefined;
  if (boundTz !== undefined) {
    assertValidTimezoneOrThrow(boundTz);
  }
  return [cursor[0], cursor[1], boundTz];
}

const dayFormatterCache = new Map<string, Intl.DateTimeFormat>();

function resolveValidTimezone(timezone?: string): { tz: string; formatter: Intl.DateTimeFormat } {
  const candidate = timezone?.trim() || 'UTC';
  const cached = dayFormatterCache.get(candidate);
  if (cached) return { tz: candidate, formatter: cached };
  try {
    const formatter = new Intl.DateTimeFormat('en-CA', {
      timeZone: candidate,
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
    });
    if (dayFormatterCache.size >= 32) {
      const oldest = dayFormatterCache.keys().next().value;
      if (oldest) dayFormatterCache.delete(oldest);
    }
    dayFormatterCache.set(candidate, formatter);
    return { tz: candidate, formatter };
  } catch {
    const utcCached = dayFormatterCache.get('UTC');
    if (utcCached) return { tz: 'UTC', formatter: utcCached };
    const formatter = new Intl.DateTimeFormat('en-CA', {
      timeZone: 'UTC',
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
    });
    dayFormatterCache.set('UTC', formatter);
    return { tz: 'UTC', formatter };
  }
}

function formatDayKeyWithFormatter(iso: string, formatter: Intl.DateTimeFormat): string {
  const date = new Date(iso);
  if (!Number.isFinite(date.getTime())) return iso.slice(0, 10);
  return formatter.format(date);
}

function attachTaskTitles(
  db: DatabaseSync,
  scope: GoalStorageScope,
  items: ProgressRecordWithMeta[],
): ProgressRecordWithMeta[] {
  const taskIds = [
    ...new Set(items.map((item) => item.meta?.taskId).filter((id): id is string => Boolean(id))),
  ];
  if (taskIds.length === 0) return items;
  const rows = prepareCached(
    db,
    `SELECT t.task_id, t.title FROM tasks t
     WHERE t.tenant_id = ? AND t.account_id = ? AND t.agent_id = ?
       AND t.task_id IN (SELECT value FROM json_each(?))`,
  ).all(...scopeValues(scope), JSON.stringify(taskIds));
  const titles = new Map(rows.map((r) => [String(r['task_id']), String(r['title'])]));
  return items.map((item) => {
    const taskTitle = item.meta?.taskId ? titles.get(item.meta.taskId) : undefined;
    return taskTitle ? { ...item, taskTitle } : item;
  });
}

function parseProgressCursor(value: string): number {
  let cursor: unknown;
  try {
    cursor = JSON.parse(Buffer.from(value, 'base64url').toString('utf8'));
  } catch {
    throw new ApplicationError('invalid_request', 'Invalid progress cursor');
  }
  if (!Array.isArray(cursor) || cursor.length !== 1 || !Number.isSafeInteger(cursor[0])) {
    throw new ApplicationError('invalid_request', 'Invalid progress cursor');
  }
  return cursor[0] as number;
}

function progressPage(
  database: DatabaseSync,
  table: 'progress' | 'progress_legacy',
  scope: GoalStorageScope,
  condition: string,
  conditionValues: readonly string[],
  query: PageQuery,
  withTitle = false,
): Page<GoalProgress> {
  if (!Number.isInteger(query.limit) || query.limit < 1 || query.limit > 100) {
    throw new RangeError('Progress list limit must be between 1 and 100');
  }
  const seq = query.cursor === undefined ? null : parseProgressCursor(query.cursor);
  const select =
    table === 'progress'
      ? withTitle
        ? `SELECT p.*, g.title AS subject_title, r.value AS meta_json FROM ${table} p
           ${PROGRESS_GOAL_JOIN}
           ${PROGRESS_META_JOIN}`
        : `SELECT p.*, r.value AS meta_json FROM ${table} p ${PROGRESS_META_JOIN}`
      : withTitle
        ? `SELECT p.*, g.title AS subject_title FROM ${table} p
           ${PROGRESS_GOAL_JOIN}`
        : `SELECT * FROM ${table} p`;
  const cursorCondition = seq === null ? '' : ' AND p.seq < ?';
  const rows = prepareCached(
    database,
    `${select} WHERE ${PROGRESS_SCOPE_WHERE} AND ${condition}${cursorCondition} ORDER BY p.seq DESC LIMIT ?`,
  ).all(...scopeValues(scope), ...conditionValues, ...(seq === null ? [] : [seq]), query.limit + 1);
  const items = rows
    .slice(0, query.limit)
    .map((row) => progressFromRow(row, table === 'progress_legacy'));
  const lastSeq = rows[Math.min(rows.length, query.limit) - 1]?.['seq'];
  return rows.length > query.limit && typeof lastSeq === 'number'
    ? { items, nextCursor: Buffer.from(JSON.stringify([lastSeq])).toString('base64url') }
    : { items };
}

const VALID_TASK_META = `r.collection = 'progress-meta'
  AND json_valid(r.value)
  AND json_extract(r.value, '$.version') = 1
  AND json_type(r.value, '$.taskId') = 'text'
  AND json_extract(r.value, '$.taskId') <> ''
  AND trim(json_extract(r.value, '$.taskId')) = json_extract(r.value, '$.taskId')`;
const MATCH_TASK = `(CASE WHEN json_valid(r.value) THEN json_extract(r.value, '$.taskId') END) IS NOT NULL
  AND (CASE WHEN json_valid(r.value) THEN json_extract(r.value, '$.taskId') END) = ?`;

// Cache only keys for expensive pages. A write by this connection or another one invalidates them.
const sparsePages = new WeakMap<DatabaseSync, Map<string, number[]>>();
function changeStamp(db: DatabaseSync) {
  return [readDataVersion(db), prepareCached(db, 'SELECT total_changes() AS n').get()!['n']].join(
    ':',
  );
}

// Walk the time index in bounded ranges. Scope and owner checks precede the page limit.
// No statement or transaction is held across a yield.
async function timelineKeys(
  db: DatabaseSync,
  scope: GoalStorageScope,
  goalId: string,
  owner: string | undefined,
  task: string | undefined,
  after: ReturnType<typeof parseProgressV2Cursor> | undefined,
  count: number,
) {
  const version = db.isTransaction ? undefined : changeStamp(db);
  const key = JSON.stringify([version, ...scopeValues(scope), goalId, owner, task, after, count]);
  const cached = version && sparsePages.get(db)?.get(key);
  if (cached) return cached;
  const ids: number[] = [];
  let beforeTime: string | undefined;
  let start = performance.now();
  let scanned = false;
  while (ids.length < count) {
    // Keep all ties at the boundary together. progress_window can seek by time without
    // sorting the candidate range by sequence just to find its lower bound.
    const before = beforeTime
      ? ' AND m.recorded_at < ?'
      : after
        ? ' AND m.recorded_at <= ? AND (m.recorded_at,m.seq) < (?,?)'
        : '';
    const params = beforeTime ? [beforeTime] : after ? [after[0], after[0], after[1]] : [];
    const range = `m.subject_type='goal' AND m.subject_id=?${before}`;
    const end = prepareCached(
      db,
      `SELECT m.recorded_at FROM progress m WHERE ${range} ORDER BY m.recorded_at DESC LIMIT 1 OFFSET 1023`,
    ).get(goalId, ...params);
    const rows = prepareCached(
      db,
      `SELECT m.seq
      FROM progress m CROSS JOIN progress p ON p.seq=m.seq
      WHERE ${range} ${end ? 'AND m.recorded_at >= ?' : ''}
        AND ${task ? '' : 'NOT'} EXISTS (
          SELECT 1 FROM records r WHERE r.tenant=? AND r.account=? AND r.agent=?
          AND r.id=m.progress_id AND ${VALID_TASK_META} ${task ? 'AND ' + MATCH_TASK : ''}
        )
        AND ${PROGRESS_SCOPE_WHERE} ${owner ? 'AND p.owner_id=?' : ''}
      ORDER BY m.recorded_at DESC,m.seq DESC LIMIT ?`,
    ).all(
      goalId,
      ...params,
      ...(end ? [String(end['recorded_at'])] : []),
      ...scopeValues(scope),
      ...(task ? [task] : []),
      ...scopeValues(scope),
      ...(owner ? [owner] : []),
      count - ids.length,
    );
    for (const row of rows) ids.push(Number(row['seq']));
    if (!end || ids.length === count) break;
    scanned = true;
    beforeTime = String(end['recorded_at']);
    if (version && performance.now() - start >= 4) {
      await yieldToIO();
      start = performance.now();
    }
  }
  if (scanned && version && version === changeStamp(db)) {
    const pages = sparsePages.get(db) ?? new Map<string, number[]>();
    if (pages.size >= 32) pages.delete(pages.keys().next().value!);
    pages.set(key, ids);
    sparsePages.set(db, pages);
  }
  return ids;
}

function readTimelineRows(
  db: DatabaseSync,
  scope: GoalStorageScope,
  owner: string | undefined,
  ids: number[],
) {
  if (!ids.length) return [];
  return prepareCached(
    db,
    `SELECT p.*,g.title AS subject_title,r.value AS meta_json
    FROM json_each(?) ids CROSS JOIN progress p ON p.seq=ids.value ${PROGRESS_GOAL_JOIN} ${PROGRESS_META_JOIN}
    WHERE ${PROGRESS_SCOPE_WHERE} ${owner ? 'AND p.owner_id=?' : ''}
    ORDER BY p.recorded_at DESC,p.seq DESC`,
  ).all(JSON.stringify(ids), ...scopeValues(scope), ...(owner ? [owner] : []));
}

export type PlanningDbResolver = (scope: DataScope) => DatabaseSync | null;

/**
 * Shared SQLite `PlanningBackendReader` covering `goals`, `tasks`, and `goalProgress`
 * parameterized by `DatabaseSync` (single v1 DB or per-PA `pa-main.sqlite` resolver).
 */
export function createSqlitePlanningReader(
  dbOrResolver: DatabaseSync | PlanningDbResolver,
): PlanningBackendReader {
  const resolveDb: PlanningDbResolver =
    typeof dbOrResolver === 'function' ? dbOrResolver : () => dbOrResolver;

  return {
    async getGoal(scope: GoalStorageScope, goalId: string): Promise<GoalRecord | null> {
      const db = resolveDb(scope);
      if (!db) return null;
      const row = prepareCached(
        db,
        `${GOAL_SELECT} WHERE g.tenant_id = ? AND g.account_id = ? AND g.agent_id = ? AND g.goal_id = ?`,
      ).get(...scopeValues(scope), goalId);
      return row ? goalFromRow(row) : null;
    },

    async getGoalBySession(
      scope: GoalStorageScope,
      goalSessionId: string,
    ): Promise<GoalRecord | null> {
      const db = resolveDb(scope);
      if (!db) return null;
      const row = prepareCached(
        db,
        `${GOAL_SELECT} WHERE g.tenant_id = ? AND g.account_id = ? AND g.agent_id = ? AND s.goal_session_id = ?`,
      ).get(...scopeValues(scope), goalSessionId);
      return row ? goalFromRow(row) : null;
    },

    async getGoalByOperation(
      scope: GoalStorageScope,
      owner: string,
      operationId: string,
    ): Promise<GoalRecord | null> {
      const db = resolveDb(scope);
      if (!db) return null;
      const row = prepareCached(
        db,
        `${GOAL_SELECT} WHERE g.tenant_id = ? AND g.account_id = ? AND g.agent_id = ? AND g.goal_id = ?`,
      ).get(...scopeValues(scope), operationGoalId(scope, owner, operationId));
      return row ? goalFromRow(row) : null;
    },

    async listGoals(
      scope: GoalStorageScope,
      query: ListStoredGoalsQuery,
    ): Promise<Page<GoalRecord>> {
      if (!Number.isInteger(query.limit) || query.limit < 1 || query.limit > 100) {
        throw new RangeError('Goal list limit must be an integer between 1 and 100');
      }
      const states = query.filter?.states ?? 'all';
      if (states !== 'all' && states.length === 0) {
        throw new Error('State filter must not be empty');
      }
      const db = resolveDb(scope);
      if (!db) return { items: [] };
      const rows = prepareCached(
        db,
        `${GOAL_SELECT}
        WHERE g.tenant_id = ? AND g.account_id = ? AND g.agent_id = ? AND g.goal_id > ?
          ${query.visibleToPrincipal === undefined ? '' : 'AND g.owner_principal_id = ?'}
          AND (? IS NULL OR g.state IN (SELECT value FROM json_each(?)))
        ORDER BY g.goal_id LIMIT ?`,
      ).all(
        ...scopeValues(scope),
        query.cursor ?? '',
        ...(query.visibleToPrincipal === undefined ? [] : [query.visibleToPrincipal]),
        states === 'all' ? null : JSON.stringify(states),
        states === 'all' ? null : JSON.stringify(states),
        query.limit + 1,
      );
      const items = rows.slice(0, query.limit).map(goalFromRow);
      return rows.length > query.limit
        ? { items, nextCursor: items[items.length - 1]!.goalId }
        : { items };
    },

    async getGoalSession(scope: GoalStorageScope, goalId: string): Promise<GoalSession | null> {
      const db = resolveDb(scope);
      if (!db) return null;
      const row = prepareCached(
        db,
        `SELECT s.* FROM goal_sessions s
        JOIN goals g ON g.goal_id = s.goal_id
        WHERE g.tenant_id = ? AND g.account_id = ? AND g.agent_id = ? AND g.goal_id = ?`,
      ).get(...scopeValues(scope), goalId);
      if (!row) return null;
      return {
        goalSessionId: String(row['goal_session_id']),
        goalId: String(row['goal_id']),
        planVersion: Number(row['plan_version']),
        checkpointVersion: Number(row['checkpoint_version']),
        ...(row['current_round_id'] === null
          ? {}
          : { currentRoundId: String(row['current_round_id']) }),
        pendingEventIds: JSON.parse(String(row['pending_event_ids'])) as string[],
        state: row['state'] as GoalSession['state'],
      };
    },

    async countGoalsByOwner(scope: GoalStorageScope, ownerPrincipalId: string): Promise<number> {
      const db = resolveDb(scope);
      if (!db) return 0;
      const row = prepareCached(
        db,
        `SELECT COUNT(*) AS total FROM goals
        WHERE tenant_id = ? AND account_id = ? AND agent_id = ? AND owner_principal_id = ?`,
      ).get(...scopeValues(scope), ownerPrincipalId);
      return Number(row?.['total'] ?? 0);
    },

    async hasAnyGoal(scope: GoalStorageScope): Promise<boolean> {
      const db = resolveDb(scope);
      if (!db) return false;
      return Boolean(
        prepareCached(
          db,
          'SELECT 1 FROM goals WHERE tenant_id = ? AND account_id = ? AND agent_id = ? LIMIT 1',
        ).get(...scopeValues(scope)),
      );
    },

    async getTask(scope: GoalStorageScope, taskId: string): Promise<Task | null> {
      const db = resolveDb(scope);
      if (!db) return null;
      const row = prepareCached(db, `${TASK_SELECT} AND t.task_id = ?`).get(
        ...scopeValues(scope),
        taskId,
      );
      return row ? taskFromRow(row) : null;
    },

    async listTasks(
      scope: GoalStorageScope,
      goalId: string,
      query: PageQuery,
    ): Promise<Page<Task>> {
      const db = resolveDb(scope);
      if (!db) {
        if (!Number.isInteger(query.limit) || query.limit < 1 || query.limit > 100) {
          throw new RangeError('Task list limit must be between 1 and 100');
        }
        return { items: [] };
      }
      return listTasksQuery(db, scopeValues(scope), { ...query, goalId });
    },

    async listAllTasks(scope: GoalStorageScope, query: ListStoredTasksQuery): Promise<Page<Task>> {
      const db = resolveDb(scope);
      if (!db) {
        if (!Number.isInteger(query.limit) || query.limit < 1 || query.limit > 100) {
          throw new RangeError('Task list limit must be between 1 and 100');
        }
        return { items: [] };
      }
      return listTasksQuery(db, scopeValues(scope), query);
    },

    async goalTaskStatus(scope, goalId) {
      const db = resolveDb(scope);
      const row =
        db &&
        prepareCached(
          db,
          `
        SELECT MAX(state NOT IN ('done','closed')) AS unfinished, MAX(updated_at) AS last_change
        FROM tasks WHERE tenant_id=? AND account_id=? AND agent_id=? AND goal_id=?
      `,
        ).get(...scopeValues(scope), goalId);
      return {
        unfinished: Boolean(row?.['unfinished']),
        lastChange: typeof row?.['last_change'] === 'string' ? row['last_change'] : null,
      };
    },

    async listGoalTasksAll(scope: GoalStorageScope, goalId: string): Promise<Task[]> {
      const db = resolveDb(scope);
      if (!db) return [];
      const rows = prepareCached(db, `${TASK_SELECT} AND t.goal_id = ? ORDER BY t.task_id`).all(
        ...scopeValues(scope),
        goalId,
      );
      return rows.map(taskFromRow);
    },

    async listTaskTiming(
      scope: GoalStorageScope,
      query: { state?: Task['state'] | Task['state'][]; limit?: number; cursor?: string },
    ): Promise<Page<TaskTiming>> {
      const limit = query.limit ?? 200;
      if (
        !Number.isInteger(limit) ||
        limit < 1 ||
        limit > 200 ||
        (query.cursor !== undefined && typeof query.cursor !== 'string')
      ) {
        throw new ApplicationError('invalid_request', 'Invalid timing page');
      }
      const db = resolveDb(scope);
      if (!db) return { items: [] };
      const states =
        query.state === undefined ? [] : Array.isArray(query.state) ? query.state : [query.state];
      const rows = prepareCached(
        db,
        `SELECT task_id, goal_id, conversation_id, worker, title, check_at, due_at FROM tasks
          WHERE tenant_id = ? AND account_id = ? AND agent_id = ? AND task_id > ?
          ${states.length ? `AND state IN (${states.map(() => '?').join(',')})` : ''} ORDER BY task_id LIMIT ?`,
      ).all(...scopeValues(scope), query.cursor ?? '', ...states, limit + 1);
      const items = rows.slice(0, limit).map(
        (row): TaskTiming => ({
          taskId: String(row['task_id']),
          goalId: row['goal_id'] === null ? null : String(row['goal_id']),
          conversationId: row['conversation_id'] === null ? null : String(row['conversation_id']),
          worker: row['worker'] as Task['worker'],
          title: String(row['title']),
          checkAt: row['check_at'] === null ? null : String(row['check_at']),
          dueAt: row['due_at'] === null ? null : String(row['due_at']),
        }),
      );
      return { items, ...(rows.length > limit ? { nextCursor: items.at(-1)!.taskId } : {}) };
    },

    async dueGoals(
      scope: GoalStorageScope,
      principalId: string,
      now: string,
      limit: number,
    ): Promise<{ goalId: string; title: string; human: number; agent: number }[]> {
      const db = resolveDb(scope);
      if (!db) return [];
      const firstTime =
        'min(coalesce(julianday(t.check_at), 1e99), coalesce(julianday(t.due_at), 1e99))';
      const rows = prepareCached(
        db,
        `SELECT g.goal_id,g.title,sum(t.worker='human') AS human,sum(t.worker='agent') AS agent
        FROM tasks t JOIN goals g ON g.goal_id=t.goal_id AND g.tenant_id=t.tenant_id AND g.account_id=t.account_id AND g.agent_id=t.agent_id
        WHERE t.tenant_id=? AND t.account_id=? AND t.agent_id=? AND g.owner_principal_id=? AND g.state='active'
        AND t.state IN ('open','in_progress') AND ${firstTime} <= julianday(?)
        GROUP BY g.goal_id ORDER BY min(${firstTime}),g.goal_id LIMIT ?`,
      ).all(...scopeValues(scope), principalId, now, limit);
      return rows.map((row) => ({
        goalId: String(row['goal_id']),
        title: String(row['title']),
        human: Number(row['human']),
        agent: Number(row['agent']),
      }));
    },

    async taskCounts(
      scope: GoalStorageScope,
      principalId: string,
      goalId?: string,
    ): Promise<TaskGroupCount[]> {
      const db = resolveDb(scope);
      if (!db) return [];
      return prepareCached(
        db,
        `SELECT t.worker,t.state,COUNT(*) AS count FROM tasks t
        WHERE t.tenant_id=? AND t.account_id=? AND t.agent_id=? AND ${VISIBLE_TASKS}
        ${goalId === undefined ? '' : 'AND t.goal_id=?'} GROUP BY t.worker,t.state ORDER BY t.worker,t.state`,
      )
        .all(...scopeValues(scope), principalId, ...(goalId === undefined ? [] : [goalId]))
        .map((row) => ({
          worker: row['worker'] as Task['worker'],
          state: row['state'] as Task['state'],
          count: Number(row['count']),
        }));
    },

    async countOpenTasks(
      scope: GoalStorageScope,
      principalId: string,
      worker: Task['worker'],
      owner: TaskOwner,
    ): Promise<{ current: number; total: number | null }> {
      const db = resolveDb(scope);
      if (!db) return { current: 0, total: worker === 'agent' ? null : 0 };
      const column = 'goalId' in owner ? 'goal_id' : 'conversation_id';
      const id = 'goalId' in owner ? owner.goalId : owner.conversationId;
      const common = `FROM tasks t WHERE t.tenant_id=? AND t.account_id=? AND t.agent_id=?
        AND t.worker=? AND t.state NOT IN ('done','closed')`;
      if (worker === 'agent') {
        const row = prepareCached(db, `SELECT COUNT(*) AS current ${common} AND t.${column}=?`).get(
          ...scopeValues(scope),
          worker,
          id,
        )!;
        return { current: Number(row['current']), total: null };
      }
      const row = prepareCached(
        db,
        `SELECT COUNT(*) AS total, COUNT(CASE WHEN t.${column}=? THEN 1 END) AS current
        ${common} AND ${VISIBLE_TASKS}`,
      ).get(id, ...scopeValues(scope), worker, principalId)!;
      return { current: Number(row['current']), total: Number(row['total']) };
    },

    async pendingConfirmations(
      scope: GoalStorageScope,
      principalId: string,
    ): Promise<TaskConfirmationReceipt[]> {
      const db = resolveDb(scope);
      if (!db) return [];
      return prepareCached(
        db,
        `SELECT receipt FROM task_confirmation_responses
        WHERE tenant_id=? AND account_id=? AND agent_id=? AND principal_id=? AND delivered=0 ORDER BY rowid`,
      )
        .all(...scopeValues(scope), principalId)
        .map((r) => JSON.parse(String(r['receipt'])) as TaskConfirmationReceipt);
    },

    async getConfirmationReceipt(
      scope: GoalStorageScope,
      confirmationId: string,
      principalId: string,
    ): Promise<TaskConfirmationReceipt | null> {
      const db = resolveDb(scope);
      if (!db) return null;
      const row = prepareCached(
        db,
        `SELECT receipt FROM task_confirmation_responses
        WHERE tenant_id=? AND account_id=? AND agent_id=? AND confirmation_id=? AND principal_id=?`,
      ).get(...scopeValues(scope), confirmationId, principalId);
      return row ? (JSON.parse(String(row['receipt'])) as TaskConfirmationReceipt) : null;
    },

    async getConfirmationById(
      scope: GoalStorageScope,
      confirmationId: string,
    ): Promise<TaskConfirmationReceipt | null> {
      const db = resolveDb(scope);
      if (!db) return null;
      const row = prepareCached(
        db,
        `SELECT receipt FROM task_confirmation_responses
        WHERE tenant_id=? AND account_id=? AND agent_id=? AND confirmation_id=?`,
      ).get(...scopeValues(scope), confirmationId);
      return row ? (JSON.parse(String(row['receipt'])) as TaskConfirmationReceipt) : null;
    },

    async listProgress(
      scope: GoalStorageScope,
      subject: GoalProgress['subject'],
      query: PageQuery,
    ): Promise<Page<GoalProgress>> {
      const db = resolveDb(scope);
      if (!db) {
        if (!Number.isInteger(query.limit) || query.limit < 1 || query.limit > 100) {
          throw new RangeError('Progress list limit must be between 1 and 100');
        }
        return { items: [] };
      }
      return progressPage(
        db,
        'progress',
        scope,
        PROGRESS_SUBJECT_WHERE,
        [subject.type, subject.id],
        query,
      );
    },

    async timelineProgress(
      scope: GoalStorageScope,
      subject: GoalProgress['subject'],
      query: PageQuery & {
        scope?: import('@hi-harness/storage').GoalTimelineScope;
        ownerId?: string;
      },
    ): Promise<import('@hi-harness/storage').GoalTimelinePage> {
      if (!Number.isInteger(query.limit) || query.limit < 1 || query.limit > 100) {
        throw new RangeError('Progress list limit must be between 1 and 100');
      }
      if (query.scope === 'goal_only') {
        const after = query.cursor ? parseProgressV2Cursor(query.cursor) : undefined;
        const db = resolveDb(scope);
        if (!db) return { items: [], scopeApplied: 'goal_only', hasLegacy: false };
        const ids = await timelineKeys(
          db,
          scope,
          subject.id,
          query.ownerId,
          undefined,
          after,
          query.limit + 1,
        );
        const rows = readTimelineRows(db, scope, query.ownerId, ids);
        const hasLegacy = after
          ? undefined
          : Boolean(
              prepareCached(
                db,
                `SELECT 1 FROM progress_legacy p
                 WHERE ${PROGRESS_SCOPE_WHERE} AND ${PROGRESS_SUBJECT_WHERE} LIMIT 1`,
              ).get(...scopeValues(scope), subject.type, subject.id),
            );
        const slice = rows.slice(0, query.limit);
        const items = slice.map((row) => {
          const meta = parseProgressMetaSafe(row['meta_json'], String(row['progress_id']));
          return { ...progressFromRow(row, false, meta), seq: Number(row['seq']) };
        });
        const last = slice[slice.length - 1];
        return {
          items,
          scopeApplied: 'goal_only',
          ...(hasLegacy !== undefined ? { hasLegacy } : {}),
          ...(rows.length > query.limit && last
            ? {
                nextCursor: Buffer.from(
                  JSON.stringify([String(last['recorded_at']), Number(last['seq'])]),
                ).toString('base64url'),
              }
            : {}),
        };
      }
      let after: [string, string] | undefined;
      if (query.cursor !== undefined) {
        try {
          const value = JSON.parse(Buffer.from(query.cursor, 'base64url').toString('utf8'));
          if (
            !Array.isArray(value) ||
            value.length !== 2 ||
            value.some((v) => typeof v !== 'string')
          ) {
            throw new Error('shape');
          }
          after = [value[0] as string, value[1] as string];
        } catch {
          throw new ApplicationError('invalid_request', 'Invalid progress cursor');
        }
      }
      const db = resolveDb(scope);
      if (!db) return { items: [], scopeApplied: query.scope ?? 'all' };
      const columns =
        'seq, progress_id, tenant_id, account_id, agent_id, owner_id, subject_type, subject_id, ' +
        'operation_id, summary, content, card_json, evidence_refs, actor_type, actor_id, run_id, recorded_at';
      const side = (table: string, legacy: number) =>
        `SELECT * FROM (SELECT ${columns}, ${legacy} AS is_legacy FROM ${table} p
         WHERE ${PROGRESS_SCOPE_WHERE} AND ${PROGRESS_SUBJECT_WHERE}${after ? ' AND (p.recorded_at, p.progress_id) < (?, ?)' : ''}
         ORDER BY p.recorded_at DESC, p.progress_id DESC LIMIT ?)`;
      const values = [
        ...scopeValues(scope),
        subject.type,
        subject.id,
        ...(after ?? []),
        query.limit + 1,
      ];
      if (query.scope === 'legacy_only') {
        const rows = prepareCached(db, side('progress_legacy', 1)).all(...values);
        const items = rows.slice(0, query.limit).map((row) => progressFromRow(row, true));
        const last = rows[query.limit - 1];
        return {
          items,
          scopeApplied: 'legacy_only',
          ...(rows.length > query.limit && last
            ? {
                nextCursor: Buffer.from(
                  JSON.stringify([String(last['recorded_at']), String(last['progress_id'])]),
                ).toString('base64url'),
              }
            : {}),
        };
      }
      const rows = prepareCached(
        db,
        `${side('progress', 0)} UNION ALL ${side('progress_legacy', 1)}
           ORDER BY recorded_at DESC, progress_id DESC LIMIT ?`,
      ).all(...values, ...values, query.limit + 1);
      const items = rows
        .slice(0, query.limit)
        .map((row) => progressFromRow(row, row['is_legacy'] === 1));
      const last = rows[query.limit - 1];
      return {
        items,
        scopeApplied: 'all',
        ...(rows.length > query.limit && last
          ? {
              nextCursor: Buffer.from(
                JSON.stringify([String(last['recorded_at']), String(last['progress_id'])]),
              ).toString('base64url'),
            }
          : {}),
      };
    },

    async getProgressMetaByIds(
      scope: GoalStorageScope,
      progressIds: readonly string[],
    ): Promise<ReadonlyMap<string, ProgressMetaV1>> {
      const uniqueIds = [...new Set(progressIds.filter(Boolean))];
      if (uniqueIds.length === 0) return new Map();
      const db = resolveDb(scope);
      if (!db) return new Map();
      const rows = prepareCached(
        db,
        `SELECT r.id, r.value FROM records r
         WHERE r.tenant = ? AND r.account = ? AND r.agent = ?
           AND r.collection = 'progress-meta'
           AND r.id IN (SELECT value FROM json_each(?))`,
      ).all(...scopeValues(scope), JSON.stringify(uniqueIds));
      const out = new Map<string, ProgressMetaV1>();
      for (const row of rows) {
        const id = String(row['id']);
        const meta = parseProgressMetaSafe(row['value'], id);
        if (meta) out.set(id, meta);
      }
      return out;
    },

    async feedProgress(
      scope: GoalStorageScope,
      ownerId: string,
      query: PageQuery,
    ): Promise<Page<GoalProgress>> {
      const db = resolveDb(scope);
      if (!db) {
        if (!Number.isInteger(query.limit) || query.limit < 1 || query.limit > 100) {
          throw new RangeError('Progress list limit must be between 1 and 100');
        }
        return { items: [] };
      }
      return progressPage(db, 'progress', scope, 'p.owner_id = ?', [ownerId], query, true);
    },

    async feedProgressV2(
      scope: GoalStorageScope,
      ownerId: string,
      query: FeedProgressV2Query = {},
    ): Promise<FeedProgressV2Result> {
      const limit = query.limit ?? 30;
      const days = query.days ?? 2;
      if (!Number.isInteger(limit) || limit < 1 || limit > 100) {
        throw new RangeError('Progress list limit must be between 1 and 100');
      }
      if (!Number.isInteger(days) || days < 1 || days > 14) {
        throw new RangeError('Progress feed days must be between 1 and 14');
      }
      const { goalId } = query;
      const after = query.cursor ? parseProgressV2Cursor(query.cursor, goalId) : undefined;
      const subject = goalId ? " AND p.subject_type = 'goal' AND p.subject_id = ?" : '';
      const params = [...scopeValues(scope), ownerId, ...(goalId ? [goalId] : [])];
      const db = resolveDb(scope);
      const includeTotal = !!goalId && !after && query.afterSeq === undefined;
      if (!db) return { items: [], latestSeq: 0, ...(includeTotal ? { totalCount: 0 } : {}) };

      const startedReadTx = !db.isTransaction;
      if (startedReadTx) db.exec('BEGIN DEFERRED');
      try {
        // Read the count and sequence in the same snapshot as the page. Constrain the
        // aggregate to this goal's index range even before SQLite has table statistics.
        const stats = prepareCached(
          db,
          `SELECT COALESCE(MAX(p.seq), 0) AS max_seq${includeTotal ? ', COUNT(*) AS total_count' : ''}
           FROM progress p${goalId ? ' INDEXED BY progress_subject' : ''}
           WHERE ${PROGRESS_SCOPE_WHERE} AND p.owner_id = ?${subject}`,
        ).get(...params);
        const latestSeq = Number(stats?.['max_seq'] ?? 0);

        if (query.afterSeq !== undefined) {
          if (!Number.isSafeInteger(query.afterSeq) || query.afterSeq < 0) {
            throw new ApplicationError('invalid_request', 'Invalid afterSeq');
          }
          // Advance strictly by contiguous written seq (ASC) so burst writes (>limit) never skip items.
          const rows = prepareCached(
            db,
            `SELECT p.*, g.title AS subject_title, r.value AS meta_json
             FROM progress p
             ${PROGRESS_GOAL_JOIN}
             ${PROGRESS_META_JOIN}
             WHERE ${PROGRESS_SCOPE_WHERE} AND p.owner_id = ?${subject} AND p.seq > ?
             ORDER BY p.seq ASC LIMIT ?`,
          ).all(...params, query.afterSeq, limit + 1);
          const hasMoreNewer = rows.length > limit;
          const batch = rows.slice(0, limit);
          const deliveredThroughSeq =
            batch.length > 0
              ? Number(batch[batch.length - 1]!['seq'])
              : Math.min(latestSeq, query.afterSeq);
          const mapped: ProgressRecordWithMeta[] = batch
            .map((row) => {
              const meta = parseProgressMetaSafe(row['meta_json'], String(row['progress_id']));
              return { progress: progressFromRow(row, false, meta), seq: Number(row['seq']), meta };
            })
            .sort((a, b) =>
              a.progress.recordedAt !== b.progress.recordedAt
                ? b.progress.recordedAt < a.progress.recordedAt
                  ? -1
                  : 1
                : b.seq - a.seq,
            );
          return {
            items: attachTaskTitles(db, scope, mapped),
            latestSeq: deliveredThroughSeq,
            ...(hasMoreNewer ? { hasMoreNewer: true } : {}),
          };
        }

        const { tz: boundTz, formatter: dayFormatter } = resolveValidTimezone(
          after?.[2] ?? query.timezone,
        );
        // Order strictly by `recorded_at DESC, seq DESC` using `progress_feed_time` so late-recorded
        // older items never crowd out newer days and composite cursors paginate deterministically.
        const cursorCond = after ? ' AND (p.recorded_at, p.seq) < (?, ?)' : '';
        const rows = prepareCached(
          db,
          `SELECT p.*, g.title AS subject_title, r.value AS meta_json
           FROM progress p
           ${PROGRESS_GOAL_JOIN}
           ${PROGRESS_META_JOIN}
           WHERE ${PROGRESS_SCOPE_WHERE} AND p.owner_id = ?${subject}${cursorCond}
           ORDER BY p.recorded_at DESC, p.seq DESC LIMIT ?`,
        ).all(...params, ...(after ? [after[0], after[1]] : []), limit + 1);

        const selected: ProgressRecordWithMeta[] = [];
        const seenDays = new Set<string>();
        let hasMore = false;

        for (let i = 0; i < rows.length; i++) {
          if (selected.length >= limit) {
            hasMore = true;
            break;
          }
          const row = rows[i]!;
          const recordedAt = String(row['recorded_at']);
          const dayKey = formatDayKeyWithFormatter(recordedAt, dayFormatter);
          if (!seenDays.has(dayKey) && seenDays.size >= days) {
            hasMore = true;
            break;
          }
          seenDays.add(dayKey);
          const meta = parseProgressMetaSafe(row['meta_json'], String(row['progress_id']));
          selected.push({
            progress: progressFromRow(row, false, meta),
            seq: Number(row['seq']),
            meta,
          });
        }

        const items = attachTaskTitles(db, scope, selected);
        const last = items[items.length - 1];
        const page: FeedProgressV2Result = { items, latestSeq };
        if (includeTotal) page.totalCount = Number(stats?.['total_count'] ?? 0);
        if (hasMore && last) {
          page.nextCursor = Buffer.from(
            JSON.stringify([
              last.progress.recordedAt,
              last.seq,
              boundTz,
              ...(goalId ? [goalId] : []),
            ]),
          ).toString('base64url');
        }
        return page;
      } finally {
        if (startedReadTx) db.exec('ROLLBACK');
      }
    },

    async getProgressById(
      scope: GoalStorageScope,
      ownerId: string,
      progressId: string,
    ): Promise<ProgressRecordWithMeta | null> {
      const db = resolveDb(scope);
      if (!db) return null;
      const row = prepareCached(
        db,
        `SELECT p.*, g.title AS subject_title, r.value AS meta_json
         FROM progress p
         ${PROGRESS_GOAL_JOIN}
         ${PROGRESS_META_JOIN}
         WHERE ${PROGRESS_SCOPE_WHERE} AND p.owner_id = ? AND p.progress_id = ?`,
      ).get(...scopeValues(scope), ownerId, progressId);
      if (!row) return null;
      const meta = parseProgressMetaSafe(row['meta_json'], String(row['progress_id']));
      const entry: ProgressRecordWithMeta = {
        progress: progressFromRow(row, false, meta),
        seq: Number(row['seq']),
        meta,
      };
      return attachTaskTitles(db, scope, [entry])[0]!;
    },

    async getProgressWithMetaByOperation(
      scope: GoalStorageScope,
      operationId: string,
    ): Promise<ProgressRecordWithMeta | null> {
      const db = resolveDb(scope);
      if (!db) return null;
      const row = prepareCached(
        db,
        `SELECT p.*, g.title AS subject_title, r.value AS meta_json
         FROM progress p
         ${PROGRESS_GOAL_JOIN}
         ${PROGRESS_META_JOIN}
         WHERE ${PROGRESS_SCOPE_WHERE} AND p.operation_id = ?`,
      ).get(...scopeValues(scope), operationId);
      if (!row) return null;
      const meta = parseProgressMetaSafe(row['meta_json']);
      return {
        progress: progressFromRow(row, false, meta),
        seq: Number(row['seq']),
        meta,
      };
    },

    async listTaskProgress(
      scope: GoalStorageScope,
      ownerId: string,
      taskId: string,
      query?: PageQuery & { goalId?: string },
    ): Promise<Page<ProgressRecordWithMeta>> {
      const limit = query?.limit ?? 20;
      if (!Number.isInteger(limit) || limit < 1 || limit > 100) {
        throw new RangeError('Progress list limit must be between 1 and 100');
      }
      const after = query?.cursor ? parseProgressV2Cursor(query.cursor) : undefined;
      const db = resolveDb(scope);
      if (!db) return { items: [] };
      const goalCond = query?.goalId ? ' AND p.subject_id = ?' : '';
      const cursorCond = after ? ' AND (p.recorded_at, p.seq) < (?, ?)' : '';
      // Use the selective task index for small matches. For large tasks seek in time order
      // instead of fetching every matching body to sort a single page.
      const dense =
        query?.goalId &&
        prepareCached(
          db,
          `SELECT 1 FROM records r
        WHERE r.tenant=? AND r.account=? AND r.agent=? AND r.collection='progress-meta' AND json_valid(r.value) AND ${MATCH_TASK}
        LIMIT 1 OFFSET 1023`,
        ).get(...scopeValues(scope), taskId);
      const rows =
        dense && query?.goalId
          ? readTimelineRows(
              db,
              scope,
              ownerId,
              await timelineKeys(db, scope, query.goalId, ownerId, taskId, after, limit + 1),
            )
          : prepareCached(
              db,
              `WITH top_ids AS (
           SELECT p.seq, p.recorded_at
           FROM records r
           CROSS JOIN progress p ON p.progress_id = r.id
             AND p.tenant_id = r.tenant AND p.account_id = r.account AND p.agent_id = r.agent
           WHERE r.tenant = ? AND r.account = ? AND r.agent = ?
             AND ${VALID_TASK_META} AND ${MATCH_TASK}
             AND p.owner_id = ?
             AND p.subject_type = 'goal'${goalCond}${cursorCond}
           ORDER BY p.recorded_at DESC, p.seq DESC LIMIT ?
         )
         SELECT p.*, g.title AS subject_title, r.value AS meta_json
         FROM top_ids t
         JOIN progress p ON p.seq = t.seq
         ${PROGRESS_GOAL_JOIN}
         ${PROGRESS_META_JOIN}
         ORDER BY t.recorded_at DESC, t.seq DESC`,
            ).all(
              ...scopeValues(scope),
              taskId,
              ownerId,
              ...(query?.goalId ? [query.goalId] : []),
              ...(after ? [after[0], after[1]] : []),
              limit + 1,
            );
      const mapped: ProgressRecordWithMeta[] = rows.slice(0, limit).map((row) => {
        const meta = parseProgressMetaSafe(row['meta_json'], String(row['progress_id']));
        return { progress: progressFromRow(row, false, meta), seq: Number(row['seq']), meta };
      });
      const items = attachTaskTitles(db, scope, mapped);
      const last = items[items.length - 1];
      return rows.length > limit && last
        ? {
            items,
            nextCursor: Buffer.from(JSON.stringify([last.progress.recordedAt, last.seq])).toString(
              'base64url',
            ),
          }
        : { items };
    },

    async countProgressSince(
      scope: GoalStorageScope,
      subject: GoalProgress['subject'],
      since: string,
    ): Promise<number> {
      const db = resolveDb(scope);
      if (!db) return 0;
      const row = prepareCached(
        db,
        `SELECT COUNT(*) AS count FROM progress p WHERE ${PROGRESS_SCOPE_WHERE} AND ${PROGRESS_SUBJECT_WHERE}
           AND p.recorded_at >= ?`,
      ).get(...scopeValues(scope), subject.type, subject.id, since);
      return Number(row?.['count'] ?? 0);
    },

    async getProgressByOperation(
      scope: GoalStorageScope,
      operationId: string,
    ): Promise<GoalProgress | null> {
      const db = resolveDb(scope);
      if (!db) return null;
      const row = prepareCached(
        db,
        `SELECT p.*, r.value AS meta_json FROM progress p
         ${PROGRESS_META_JOIN}
         WHERE ${PROGRESS_SCOPE_WHERE} AND p.operation_id = ?`,
      ).get(...scopeValues(scope), operationId);
      return row ? progressFromRow(row) : null;
    },
  };
}
