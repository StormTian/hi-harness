import path from 'node:path';
import { DatabaseSync, type SQLInputValue } from 'node:sqlite';
import { ApplicationError, assertDataScope, type DataScope } from '@hi-harness/contracts';
import {
  getAvailableDiskSpaceBytes,
  prepareLocalDatabaseFile,
  writePrivateTextFile,
} from '@hi-harness/fs';
import {
  assertSqlIdentifier,
  configureSqliteConnection,
  dropOutputIndexTriggersSql,
  outputIndexTriggersSql,
  runQuickCheck,
  seedOutputIndexSql,
  SQLITE_V2_SCHEMA_VERSION,
} from '@hi-harness/sqlite-store-shared';
import { EVENT_COLLECTIONS } from '@hi-harness/storage';
import { computeAgentDirName } from '../layout.js';
import type { SqliteV2MigrationProgress } from './types.js';

export const DEFAULT_MIGRATION_BATCH_SIZE = 5000;
export const DEFAULT_MIGRATION_BUSY_TIMEOUT_MS = 5000;
export const DEFAULT_MIN_FREE_SPACE_HEADROOM_BYTES = 512 * 1024 * 1024; // 512 MiB

export const SORTED_EVENT_COLLECTIONS: readonly string[] = [...EVENT_COLLECTIONS].sort();

/** Authoritative tables stored in `shared.sqlite` in FK-safe insert order. */
export const SHARED_AUTHORITATIVE_TABLES = [
  'accounts',
  'account_sessions',
  'account_profiles',
  'account_avatars',
  'local_guest_spaces',
  'records',
] as const;

/** Authoritative tables stored in `pa-main.sqlite` in FK-safe insert order. */
export const PA_MAIN_AUTHORITATIVE_TABLES = [
  'records',
  'goals',
  'goal_sessions',
  'tasks',
  'task_confirmation_responses',
  'progress',
  'progress_legacy',
  'model_usage',
  'prompt_capture_enabled',
  'prompt_captures',
] as const;

/** Authoritative tables stored in `pa-events.sqlite`. */
export const PA_EVENTS_AUTHORITATIVE_TABLES = ['records'] as const;

/** Authoritative base tables stored in `pa-memory.sqlite` in FK-safe insert order. */
export const PA_MEMORY_AUTHORITATIVE_TABLES = [
  'memory_documents',
  'memory_operations',
  'memory_chunks',
  'memory_vectors',
  'memory_graph',
  'memory_graph_settings',
  'memory_entity_links',
  'memory_fact_links',
  'memory_jobs',
  'memory_extraction_windows',
  'memory_recent_messages',
  'memory_recent_jsonl_imports',
  'memory_recent_jsonl_chunks',
] as const;

/** All authoritative base tables across the v2 `1 + 3N` layout (deduplicated). */
export const ALL_AUTHORITATIVE_TABLES: readonly string[] = [
  'accounts',
  'account_sessions',
  'account_profiles',
  'account_avatars',
  'local_guest_spaces',
  'records',
  'goals',
  'goal_sessions',
  'tasks',
  'task_confirmation_responses',
  'progress',
  'progress_legacy',
  'model_usage',
  'prompt_capture_enabled',
  'prompt_captures',
  'memory_documents',
  'memory_operations',
  'memory_chunks',
  'memory_vectors',
  'memory_graph',
  'memory_graph_settings',
  'memory_entity_links',
  'memory_fact_links',
  'memory_jobs',
  'memory_extraction_windows',
  'memory_recent_messages',
  'memory_recent_jsonl_imports',
  'memory_recent_jsonl_chunks',
];

export const DERIVED_CHECK_TABLES = [
  'output_index',
  'memory_fts',
  'memory_recent_fts',
  'memory_recent_jsonl_fts',
] as const;

/** Yields control back to the Node event loop so IPC heartbeats and AbortSignals flow smoothly. */
export function yieldToEventLoop(): Promise<void> {
  return new Promise((resolve) => {
    setImmediate(resolve);
  });
}

/** Formats an absolute local file path as a read-only SQLite URI (`file:<encoded>?mode=ro`). */
export function toSqliteReadOnlyUri(filePath: string): string {
  const normalized = process.platform === 'win32' ? filePath.replaceAll('\\', '/') : filePath;
  const withLeadingSlash = normalized.startsWith('/') ? normalized : `/${normalized}`;
  const encoded = withLeadingSlash
    .replaceAll('%', '%25')
    .replaceAll('?', '%3F')
    .replaceAll('#', '%23');
  return `file:${encoded}?mode=ro`;
}

/**
 * Disk-space preflight: requires available space on the target filesystem to be at least
 * `Math.ceil(sourceSizeBytes * 1.2) + headroomBytes`. No-ops only if `statfs` is unavailable.
 */
export async function assertSufficientDiskSpace(
  canonicalTarget: string,
  sourceSizeBytes: number,
  minFreeSpaceHeadroomBytes = DEFAULT_MIN_FREE_SPACE_HEADROOM_BYTES,
): Promise<void> {
  if (!Number.isFinite(minFreeSpaceHeadroomBytes) || minFreeSpaceHeadroomBytes < 0) {
    throw new ApplicationError(
      'invalid_request',
      `Invalid minFreeSpaceHeadroomBytes: ${String(minFreeSpaceHeadroomBytes)}`,
    );
  }
  const availableBytes = await getAvailableDiskSpaceBytes(path.dirname(canonicalTarget));
  if (availableBytes === null) return;
  const requiredBytes = Math.ceil(sourceSizeBytes * 1.2) + minFreeSpaceHeadroomBytes;
  if (availableBytes < requiredBytes) {
    throw new ApplicationError(
      'unavailable',
      `storage_insufficient_disk_space: need ${requiredBytes} bytes (1.2x source ${sourceSizeBytes} + ${minFreeSpaceHeadroomBytes} headroom), only ${availableBytes} bytes available`,
    );
  }
}

export function assertValidBatchSize(batchSize: number): number {
  if (!Number.isInteger(batchSize) || batchSize < 1) {
    throw new ApplicationError(
      'invalid_request',
      `Invalid migration batchSize: ${String(batchSize)}`,
    );
  }
  return batchSize;
}

export function closeQuietly(db: DatabaseSync | null | undefined): void {
  if (!db) return;
  try {
    db.close();
  } catch {
    // Best-effort cleanup on rollback/failure path.
  }
}

export function openReadOnlySqlite(filePath: string, busyTimeoutMs: number): DatabaseSync {
  const db = new DatabaseSync(filePath, { readOnly: true });
  try {
    configureSqliteConnection(db, { readOnly: true, busyTimeoutMs });
    return db;
  } catch (error) {
    closeQuietly(db);
    throw error;
  }
}

export async function createTargetSqliteDb(
  filePath: string,
  schemaSql: string,
  busyTimeoutMs: number,
  options: { readonly dropOutputTriggers?: boolean } = {},
): Promise<DatabaseSync> {
  const resolved = await prepareLocalDatabaseFile(filePath);
  const db = new DatabaseSync(resolved);
  try {
    configureSqliteConnection(db, {
      readOnly: false,
      synchronous: 'NORMAL',
      busyTimeoutMs,
    });
    db.exec(schemaSql);
    db.exec(`PRAGMA user_version = ${SQLITE_V2_SCHEMA_VERSION};`);
    if (options.dropOutputTriggers) {
      db.exec(dropOutputIndexTriggersSql());
    }
    return db;
  } catch (error) {
    closeQuietly(db);
    throw error;
  }
}

/**
 * Creates a staging target database configured with high-speed bulk-load PRAGMAs scoped to
 * `main` (so read-only `ATTACH DATABASE 'file:...?mode=ro' AS v1` works concurrently) and
 * initializes table-only DDL (no secondary/JSON expression indexes or `output_index` triggers).
 */
export async function createBulkStagingTargetDb(
  filePath: string,
  tablesSql: string,
  busyTimeoutMs: number,
): Promise<DatabaseSync> {
  const resolved = await prepareLocalDatabaseFile(filePath);
  const db = new DatabaseSync(resolved);
  try {
    db.exec(
      `PRAGMA busy_timeout = ${busyTimeoutMs};
       PRAGMA main.journal_mode = OFF;
       PRAGMA main.synchronous = OFF;
       PRAGMA main.locking_mode = EXCLUSIVE;
       PRAGMA cache_size = -262144;
       PRAGMA temp_store = MEMORY;
       PRAGMA foreign_keys = OFF;`,
    );
    db.exec(tablesSql);
    db.exec(`PRAGMA user_version = ${SQLITE_V2_SCHEMA_VERSION};`);
    return db;
  } catch (error) {
    closeQuietly(db);
    throw error;
  }
}

/**
 * Opens an already-created staging target database with bulk-load PRAGMAs scoped to `main`.
 */
export function openBulkStagingTargetDb(filePath: string, busyTimeoutMs: number): DatabaseSync {
  const db = new DatabaseSync(filePath);
  try {
    db.exec(
      `PRAGMA busy_timeout = ${busyTimeoutMs};
       PRAGMA main.journal_mode = OFF;
       PRAGMA main.synchronous = OFF;
       PRAGMA main.locking_mode = EXCLUSIVE;
       PRAGMA cache_size = -262144;
       PRAGMA temp_store = MEMORY;
       PRAGMA foreign_keys = OFF;`,
    );
    return db;
  } catch (error) {
    closeQuietly(db);
    throw error;
  }
}

/**
 * Builds deferred secondary indexes in small batches, yielding to the event loop and checking
 * `AbortSignal` between batches so large index builds never starve heartbeats or cancellation.
 */
export async function buildDeferredIndexes(options: {
  readonly db: DatabaseSync;
  readonly statements: readonly string[];
  readonly label: string;
  readonly progress: CopyProgressTracker;
  readonly batchSize?: number;
}): Promise<void> {
  const { db, statements, label, progress, batchSize = 4 } = options;
  for (let i = 0; i < statements.length; i += batchSize) {
    progress.signal?.throwIfAborted();
    const slice = statements.slice(i, i + batchSize);
    db.exec(slice.join('\n'));
    emitProgress(progress.onProgress, progress.signal, {
      phase: 'copy',
      completed: progress.completed,
      ...(progress.total !== undefined ? { total: progress.total } : {}),
      detail: `${label}:indexes(${Math.min(i + slice.length, statements.length)}/${statements.length})`,
    });
    await yieldToEventLoop();
  }
}

/** Runs `PRAGMA foreign_key_check` and throws if any FK violation exists. */
export function assertForeignKeyCheckClean(db: DatabaseSync, label: string): void {
  const violations = db.prepare('PRAGMA foreign_key_check').all();
  if (violations.length > 0) {
    const sample = violations
      .slice(0, 3)
      .map((v) => `${String(v['table'])}(rowid=${String(v['rowid'])})->${String(v['parent'])}`)
      .join(', ');
    throw new ApplicationError(
      'unavailable',
      `storage_migration_fk_check_failed: ${label} has ${violations.length} foreign key violation(s): ${sample}`,
    );
  }
}

/**
 * Finalizes a bulk-loaded staging target DB:
 * 1. Verifies `PRAGMA foreign_key_check` returns 0 violations.
 * 2. Runs `PRAGMA analysis_limit = 400; PRAGMA optimize;`.
 * 3. Restores `locking_mode = NORMAL`, `synchronous = FULL`, `journal_mode = WAL`, and
 *    `journal_size_limit = 67108864`, checkpoints WAL cleanly, and closes the handle.
 */
export function finalizeBulkTargetDb(db: DatabaseSync, label: string): void {
  try {
    assertForeignKeyCheckClean(db, label);
    db.exec('PRAGMA analysis_limit = 400; PRAGMA optimize;');
    db.exec(
      `PRAGMA main.locking_mode = NORMAL;
       PRAGMA main.synchronous = FULL;
       PRAGMA main.journal_mode = WAL;
       PRAGMA main.journal_size_limit = 67108864;`,
    );
    const maxAttempts = 5;
    let lastBusy = 1;
    let lastLog = 0;
    let lastCheckpointed = 0;
    for (let attempt = 1; attempt <= maxAttempts; attempt++) {
      const row = db.prepare('PRAGMA main.wal_checkpoint(TRUNCATE)').get() as
        | Record<string, unknown>
        | undefined;
      lastBusy = Number(row?.['busy'] ?? 1);
      lastLog = Number(row?.['log'] ?? 0);
      lastCheckpointed = Number(row?.['checkpointed'] ?? 0);
      if (lastBusy === 0) break;
    }
    if (lastBusy !== 0) {
      throw new ApplicationError(
        'unavailable',
        `storage_migration_checkpoint_busy: ${label} busy=${lastBusy} log=${lastLog} checkpointed=${lastCheckpointed}`,
      );
    }
  } finally {
    db.close();
  }
}

/**
 * Restores `PRAGMA synchronous = FULL`, checkpoints WAL into the main DB file asserting
 * `busy === 0` so no trailing WAL frames remain, and closes the handle cleanly.
 */
export function finalizeAndCloseTargetDb(db: DatabaseSync): void {
  try {
    db.exec('PRAGMA synchronous = FULL;');
    const maxAttempts = 5;
    let lastBusy = 1;
    let lastLog = 0;
    let lastCheckpointed = 0;
    for (let attempt = 1; attempt <= maxAttempts; attempt++) {
      const row = db.prepare('PRAGMA main.wal_checkpoint(TRUNCATE)').get() as
        | Record<string, unknown>
        | undefined;
      lastBusy = Number(row?.['busy'] ?? 1);
      lastLog = Number(row?.['log'] ?? 0);
      lastCheckpointed = Number(row?.['checkpointed'] ?? 0);
      if (lastBusy === 0) break;
    }
    if (lastBusy !== 0) {
      throw new ApplicationError(
        'unavailable',
        `storage_migration_checkpoint_busy: busy=${lastBusy} log=${lastLog} checkpointed=${lastCheckpointed}`,
      );
    }
  } finally {
    db.close();
  }
}

/** Returns the set of existing tables and views in `db`. */
export function listSqliteObjects(db: DatabaseSync): Set<string> {
  const rows = db.prepare("SELECT name FROM sqlite_master WHERE type IN ('table', 'view')").all();
  return new Set(rows.map((row) => String(row['name'])));
}

/** Returns ordered column names for `tableName` via `PRAGMA table_info`. */
export function listTableColumns(db: DatabaseSync, tableName: string): string[] {
  const safeTable = assertSqlIdentifier(tableName, 'table name');
  const rows = db.prepare(`PRAGMA table_info(${safeTable})`).all();
  return rows.map((row) => String(row['name']));
}

/** Returns the ordered intersection of columns present in both `sourceDb` and `targetDb`. */
export function commonTableColumns(
  sourceDb: DatabaseSync,
  targetDb: DatabaseSync,
  tableName: string,
): string[] {
  const sourceCols = new Set(listTableColumns(sourceDb, tableName));
  const targetCols = listTableColumns(targetDb, tableName);
  return targetCols.filter((col) => sourceCols.has(col));
}

export function countTableRows(
  db: DatabaseSync,
  tableName: string,
  whereClause?: string,
  params: readonly SQLInputValue[] = [],
): number {
  const safeTable = assertSqlIdentifier(tableName, 'table name');
  const sql = whereClause
    ? `SELECT COUNT(*) AS n FROM ${safeTable} WHERE ${whereClause}`
    : `SELECT COUNT(*) AS n FROM ${safeTable}`;
  const row = db.prepare(sql).get(...params);
  return Number(row?.['n'] ?? 0);
}

export function readSqliteSequence(db: DatabaseSync, tableName: string): number {
  let maxSeq = 0;
  const hasSeqTable = Boolean(
    db
      .prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'sqlite_sequence'")
      .get(),
  );
  if (hasSeqTable) {
    const row = db.prepare('SELECT seq FROM sqlite_sequence WHERE name = ?').get(tableName);
    maxSeq = Math.max(maxSeq, row ? Number(row['seq'] ?? 0) : 0);
  }
  const hasHwmTable = Boolean(
    db
      .prepare(
        "SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'sequence_high_water_marks'",
      )
      .get(),
  );
  if (hasHwmTable) {
    const row = db
      .prepare('SELECT max_seq FROM sequence_high_water_marks WHERE table_name = ?')
      .get(tableName);
    maxSeq = Math.max(maxSeq, row ? Number(row['max_seq'] ?? 0) : 0);
  }
  return maxSeq;
}

export function advanceSqliteSequence(
  targetDb: DatabaseSync,
  tableName: string,
  minSeq: number,
): void {
  if (!Number.isSafeInteger(minSeq) || minSeq <= 0) return;
  const hasHwmTable = Boolean(
    targetDb
      .prepare(
        "SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'sequence_high_water_marks'",
      )
      .get(),
  );
  if (hasHwmTable) {
    targetDb
      .prepare(
        `INSERT INTO sequence_high_water_marks (table_name, max_seq) VALUES (?, ?)
         ON CONFLICT(table_name) DO UPDATE SET max_seq = MAX(max_seq, excluded.max_seq)`,
      )
      .run(tableName, minSeq);
  }
  const hasSeqTable = Boolean(
    targetDb
      .prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'sqlite_sequence'")
      .get(),
  );
  if (!hasSeqTable) return;
  const existing = targetDb
    .prepare('SELECT seq FROM sqlite_sequence WHERE name = ?')
    .get(tableName);
  if (!existing) {
    targetDb
      .prepare('INSERT INTO sqlite_sequence (name, seq) VALUES (?, ?)')
      .run(tableName, minSeq);
  } else if (Number(existing['seq'] ?? 0) < minSeq) {
    targetDb.prepare('UPDATE sqlite_sequence SET seq = ? WHERE name = ?').run(minSeq, tableName);
  }
}

export interface CopyProgressTracker {
  completed: number;
  readonly total: number | undefined;
  readonly signal: AbortSignal | undefined;
  readonly onProgress: ((progress: SqliteV2MigrationProgress) => void) | undefined;
}

export function emitProgress(
  onProgress: ((progress: SqliteV2MigrationProgress) => void) | undefined,
  signal: AbortSignal | undefined,
  progress: SqliteV2MigrationProgress,
): void {
  signal?.throwIfAborted();
  onProgress?.({
    ...progress,
    atMs: progress.atMs ?? Math.round(performance.now()),
  });
  signal?.throwIfAborted();
}

function toSqlValue(value: unknown): SQLInputValue {
  if (value === undefined || value === null) return null;
  if (
    typeof value === 'string' ||
    typeof value === 'number' ||
    typeof value === 'bigint' ||
    value instanceof Uint8Array
  ) {
    return value;
  }
  return String(value);
}

/**
 * Streams rows from `selectSql` on `sourceDb` and inserts them into `targetTable` on `targetDb`
 * in transactional chunks of `batchSize`, yielding to the event loop after every chunk so IPC
 * heartbeats and `AbortSignal` flow continuously.
 */
export async function copyQueryInBatches(options: {
  readonly sourceDb: DatabaseSync;
  readonly targetDb: DatabaseSync;
  readonly targetTable: string;
  readonly columns: readonly string[];
  readonly selectSql: string;
  readonly selectParams?: readonly SQLInputValue[];
  readonly batchSize: number;
  readonly progress: CopyProgressTracker;
  readonly detail: string;
  readonly trackMaxIntColumn?: string;
}): Promise<{ readonly copied: number; readonly maxIntValue: number }> {
  const {
    sourceDb,
    targetDb,
    targetTable,
    columns,
    selectSql,
    selectParams = [],
    batchSize,
    progress,
    detail,
    trackMaxIntColumn,
  } = options;

  if (columns.length === 0) {
    return { copied: 0, maxIntValue: 0 };
  }

  const safeTable = assertSqlIdentifier(targetTable, 'target table');
  const safeCols = columns.map((c) => assertSqlIdentifier(c, 'column name'));
  const placeholders = safeCols.map(() => '?').join(', ');
  const insertStmt = targetDb.prepare(
    `INSERT INTO ${safeTable} (${safeCols.join(', ')}) VALUES (${placeholders})`,
  );
  const selectStmt = sourceDb.prepare(selectSql);

  let copied = 0;
  let maxIntValue = 0;
  let chunkCount = 0;
  let inTx = false;

  const begin = (): void => {
    targetDb.exec('BEGIN IMMEDIATE');
    inTx = true;
  };
  const commit = (): void => {
    targetDb.exec('COMMIT');
    inTx = false;
  };

  try {
    progress.signal?.throwIfAborted();
    for (const rawRow of selectStmt.iterate(...selectParams)) {
      const row = rawRow as Record<string, unknown>;
      if (chunkCount === 0) {
        progress.signal?.throwIfAborted();
        begin();
      }

      const values = safeCols.map((col) => toSqlValue(row[col]));
      insertStmt.run(...values);

      if (trackMaxIntColumn !== undefined) {
        const candidate = Number(row[trackMaxIntColumn] ?? 0);
        if (Number.isSafeInteger(candidate) && candidate > maxIntValue) {
          maxIntValue = candidate;
        }
      }

      copied += 1;
      chunkCount += 1;

      if (chunkCount >= batchSize) {
        commit();
        progress.completed += chunkCount;
        chunkCount = 0;
        emitProgress(progress.onProgress, progress.signal, {
          phase: 'copy',
          completed: progress.completed,
          ...(progress.total !== undefined ? { total: progress.total } : {}),
          detail,
        });
        await yieldToEventLoop();
      }
    }

    if (chunkCount > 0) {
      commit();
      progress.completed += chunkCount;
      chunkCount = 0;
      emitProgress(progress.onProgress, progress.signal, {
        phase: 'copy',
        completed: progress.completed,
        ...(progress.total !== undefined ? { total: progress.total } : {}),
        detail,
      });
      await yieldToEventLoop();
    }
  } catch (error) {
    if (inTx && targetDb.isTransaction) {
      try {
        targetDb.exec('ROLLBACK');
      } catch {
        // Ignore rollback failure when already rolled back.
      }
    }
    throw error;
  }

  return { copied, maxIntValue };
}

function extractMemoryChunkFtsFields(
  valueRaw: unknown,
  fallbackTitle: unknown,
  fallbackText: unknown,
): { readonly titleTokens: string; readonly searchText: string } {
  try {
    const parsed = JSON.parse(String(valueRaw)) as Record<string, unknown> | null;
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      const hasSearchTitle = typeof parsed['searchTitle'] === 'string';
      const hasSearchText = typeof parsed['searchText'] === 'string';
      if (hasSearchText || hasSearchTitle) {
        return {
          titleTokens: hasSearchTitle ? (parsed['searchTitle'] as string) : '',
          searchText: hasSearchText ? (parsed['searchText'] as string) : '',
        };
      }
    }
  } catch {
    // Fall back to joined source FTS columns when chunk value is not standard JSON.
  }
  return {
    titleTokens: fallbackTitle == null ? '' : String(fallbackTitle),
    searchText: fallbackText == null ? '' : String(fallbackText),
  };
}

/**
 * Copies `memory_chunks` rows and rebuilds `memory_fts` directly from `memory_chunks.value`
 * (`searchTitle ?? ''`, `searchText ?? ''`) using each inserted chunk's local `lastInsertRowid`
 * (falling back to joined source `memory_fts` columns when absent in `value`).
 */
export async function copyMemoryChunksAndFtsInBatches(options: {
  readonly sourceDb: DatabaseSync;
  readonly targetDb: DatabaseSync;
  readonly sourceHasFts: boolean;
  readonly whereClause?: string;
  readonly selectParams?: readonly SQLInputValue[];
  readonly batchSize: number;
  readonly progress: CopyProgressTracker;
  readonly detail: string;
}): Promise<{ readonly copiedChunks: number; readonly copiedFts: number }> {
  const {
    sourceDb,
    targetDb,
    sourceHasFts,
    whereClause,
    selectParams = [],
    batchSize,
    progress,
    detail,
  } = options;

  const selectSql = sourceHasFts
    ? `SELECT c.tenant, c.account, c.agent, c.memory_id, c.revision, c.chunk_id, c.value,
              f.title_tokens AS __fts_title_tokens, f.search_text AS __fts_search_text
       FROM memory_chunks c
       LEFT JOIN memory_fts f ON f.rowid = c.rowid
       ${whereClause ? `WHERE ${whereClause}` : ''}
       ORDER BY c.rowid`
    : `SELECT c.tenant, c.account, c.agent, c.memory_id, c.revision, c.chunk_id, c.value
       FROM memory_chunks c
       ${whereClause ? `WHERE ${whereClause}` : ''}
       ORDER BY c.rowid`;

  const selectStmt = sourceDb.prepare(selectSql);
  const insertChunkStmt = targetDb.prepare(
    `INSERT INTO memory_chunks (tenant, account, agent, memory_id, revision, chunk_id, value)
     VALUES (?, ?, ?, ?, ?, ?, ?)`,
  );
  const insertFtsStmt = targetDb.prepare(
    'INSERT INTO memory_fts (rowid, title_tokens, search_text) VALUES (?, ?, ?)',
  );

  let copiedChunks = 0;
  let copiedFts = 0;
  let chunkCount = 0;
  let inTx = false;

  const begin = (): void => {
    targetDb.exec('BEGIN IMMEDIATE');
    inTx = true;
  };
  const commit = (): void => {
    targetDb.exec('COMMIT');
    inTx = false;
  };

  try {
    progress.signal?.throwIfAborted();
    for (const rawRow of selectStmt.iterate(...selectParams)) {
      const row = rawRow as Record<string, unknown>;
      if (chunkCount === 0) {
        progress.signal?.throwIfAborted();
        begin();
      }

      const inserted = insertChunkStmt.run(
        toSqlValue(row['tenant']),
        toSqlValue(row['account']),
        toSqlValue(row['agent']),
        toSqlValue(row['memory_id']),
        toSqlValue(row['revision']),
        toSqlValue(row['chunk_id']),
        toSqlValue(row['value']),
      );
      const localRowId = inserted.lastInsertRowid;
      const fts = extractMemoryChunkFtsFields(
        row['value'],
        row['__fts_title_tokens'],
        row['__fts_search_text'],
      );
      insertFtsStmt.run(localRowId, fts.titleTokens, fts.searchText);

      copiedChunks += 1;
      copiedFts += 1;
      chunkCount += 1;

      if (chunkCount >= batchSize) {
        commit();
        progress.completed += chunkCount;
        chunkCount = 0;
        emitProgress(progress.onProgress, progress.signal, {
          phase: 'copy',
          completed: progress.completed,
          ...(progress.total !== undefined ? { total: progress.total } : {}),
          detail,
        });
        await yieldToEventLoop();
      }
    }

    if (chunkCount > 0) {
      commit();
      progress.completed += chunkCount;
      chunkCount = 0;
      emitProgress(progress.onProgress, progress.signal, {
        phase: 'copy',
        completed: progress.completed,
        ...(progress.total !== undefined ? { total: progress.total } : {}),
        detail,
      });
      await yieldToEventLoop();
    }
  } catch (error) {
    if (inTx && targetDb.isTransaction) {
      try {
        targetDb.exec('ROLLBACK');
      } catch {
        // Ignore rollback failure.
      }
    }
    throw error;
  }

  return { copiedChunks, copiedFts };
}

/**
 * Copies a recent-memory table (`memory_recent_messages` or `memory_recent_jsonl_chunks`)
 * together with its matching FTS5 table via `LEFT JOIN <ftsTable> f ON f.rowid = base.<idCol>`.
 */
export async function copyRecentTableWithFtsInBatches(options: {
  readonly sourceDb: DatabaseSync;
  readonly targetDb: DatabaseSync;
  readonly baseTable: 'memory_recent_messages' | 'memory_recent_jsonl_chunks';
  readonly ftsTable: 'memory_recent_fts' | 'memory_recent_jsonl_fts';
  readonly idColumn: 'id' | 'row_id';
  readonly columns: readonly string[];
  readonly sourceHasFts: boolean;
  readonly whereClause?: string;
  readonly selectParams?: readonly SQLInputValue[];
  readonly batchSize: number;
  readonly progress: CopyProgressTracker;
  readonly detail: string;
}): Promise<{ readonly copied: number; readonly copiedFts: number; readonly maxId: number }> {
  const {
    sourceDb,
    targetDb,
    baseTable,
    ftsTable,
    idColumn,
    columns,
    sourceHasFts,
    whereClause,
    selectParams = [],
    batchSize,
    progress,
    detail,
  } = options;

  const safeCols = columns.map((c) => assertSqlIdentifier(c, 'column name'));
  const selectCols = safeCols.map((c) => `b.${c}`).join(', ');
  const selectSql = sourceHasFts
    ? `SELECT ${selectCols}, f.search_text AS __fts_search_text
       FROM ${baseTable} b
       LEFT JOIN ${ftsTable} f ON f.rowid = b.${idColumn}
       ${whereClause ? `WHERE ${whereClause}` : ''}
       ORDER BY b.${idColumn}`
    : `SELECT ${selectCols}
       FROM ${baseTable} b
       ${whereClause ? `WHERE ${whereClause}` : ''}
       ORDER BY b.${idColumn}`;

  const placeholders = safeCols.map(() => '?').join(', ');
  const insertBaseStmt = targetDb.prepare(
    `INSERT INTO ${baseTable} (${safeCols.join(', ')}) VALUES (${placeholders})`,
  );
  const insertFtsStmt = targetDb.prepare(
    `INSERT INTO ${ftsTable} (rowid, search_text) VALUES (?, ?)`,
  );
  const selectStmt = sourceDb.prepare(selectSql);

  let copied = 0;
  let copiedFts = 0;
  let maxId = 0;
  let chunkCount = 0;
  let inTx = false;

  const begin = (): void => {
    targetDb.exec('BEGIN IMMEDIATE');
    inTx = true;
  };
  const commit = (): void => {
    targetDb.exec('COMMIT');
    inTx = false;
  };

  try {
    progress.signal?.throwIfAborted();
    for (const rawRow of selectStmt.iterate(...selectParams)) {
      const row = rawRow as Record<string, unknown>;
      if (chunkCount === 0) {
        progress.signal?.throwIfAborted();
        begin();
      }

      const values = safeCols.map((col) => toSqlValue(row[col]));
      insertBaseStmt.run(...values);

      const rowId = Number(row[idColumn]);
      if (Number.isSafeInteger(rowId) && rowId > maxId) {
        maxId = rowId;
      }

      if (
        sourceHasFts &&
        row['__fts_search_text'] !== null &&
        row['__fts_search_text'] !== undefined
      ) {
        insertFtsStmt.run(rowId, String(row['__fts_search_text']));
        copiedFts += 1;
      }

      copied += 1;
      chunkCount += 1;

      if (chunkCount >= batchSize) {
        commit();
        progress.completed += chunkCount;
        chunkCount = 0;
        emitProgress(progress.onProgress, progress.signal, {
          phase: 'copy',
          completed: progress.completed,
          ...(progress.total !== undefined ? { total: progress.total } : {}),
          detail,
        });
        await yieldToEventLoop();
      }
    }

    if (chunkCount > 0) {
      commit();
      progress.completed += chunkCount;
      chunkCount = 0;
      emitProgress(progress.onProgress, progress.signal, {
        phase: 'copy',
        completed: progress.completed,
        ...(progress.total !== undefined ? { total: progress.total } : {}),
        detail,
      });
      await yieldToEventLoop();
    }
  } catch (error) {
    if (inTx && targetDb.isTransaction) {
      try {
        targetDb.exec('ROLLBACK');
      } catch {
        // Ignore rollback failure.
      }
    }
    throw error;
  }

  return { copied, copiedFts, maxId };
}

/**
 * Re-creates `output_index` triggers on `pa-main.sqlite`, seeding `output_index` and
 * `output_index_scopes` ONLY for scopes that actually have `collection = 'output-requests'` rows.
 */
export function rebuildPaMainOutputIndex(mainDb: DatabaseSync, scope: DataScope): void {
  assertDataScope(scope);
  mainDb.exec('BEGIN IMMEDIATE');
  try {
    mainDb.exec(outputIndexTriggersSql('records'));
    const outputScopes = mainDb
      .prepare(
        `SELECT DISTINCT tenant, account, agent
         FROM records
         WHERE collection = 'output-requests'`,
      )
      .all();
    const seedStmt = mainDb.prepare(seedOutputIndexSql('records'));
    const insertScopeStmt = mainDb.prepare(
      'INSERT OR IGNORE INTO output_index_scopes (tenant, account, agent) VALUES (?, ?, ?)',
    );
    for (const row of outputScopes) {
      const tenant = String(row['tenant']);
      const account = String(row['account']);
      const agent = String(row['agent']);
      seedStmt.run(tenant, account, agent);
      insertScopeStmt.run(tenant, account, agent);
    }
    mainDb.exec('COMMIT');
  } catch (error) {
    if (mainDb.isTransaction) {
      try {
        mainDb.exec('ROLLBACK');
      } catch {
        // Ignore rollback failure.
      }
    }
    throw error;
  }
}

/** Writes `<stagingDir>/agents/<agentDir>/scope.json` with private permissions. */
export async function writeAgentScopeDescriptor(
  stagingDir: string,
  scope: DataScope,
): Promise<string> {
  assertDataScope(scope);
  const agentDirName = computeAgentDirName(scope);
  const agentDirPath = path.join(stagingDir, 'agents', agentDirName);
  const scopePath = path.join(agentDirPath, 'scope.json');
  const payload = `${JSON.stringify(
    {
      tenantId: scope.tenantId,
      accountId: scope.accountId,
      agentId: scope.agentId,
    },
    null,
    2,
  )}\n`;
  await writePrivateTextFile(scopePath, payload);
  return agentDirPath;
}

/** Runs `PRAGMA quick_check` on every `.sqlite` file in `files`, yielding between files. */
export async function runQuickCheckOnFiles(
  files: readonly { readonly filePath: string; readonly label: string }[],
  busyTimeoutMs: number,
  signal: AbortSignal | undefined,
  onProgress: ((progress: SqliteV2MigrationProgress) => void) | undefined,
): Promise<void> {
  const total = files.length;
  let completed = 0;
  for (const entry of files) {
    signal?.throwIfAborted();
    const db = openReadOnlySqlite(entry.filePath, busyTimeoutMs);
    let ok = false;
    try {
      ok = runQuickCheck(db);
    } finally {
      closeQuietly(db);
    }
    if (!ok) {
      throw new ApplicationError(
        'unavailable',
        `storage_migration_quick_check_failed: ${entry.label}`,
      );
    }
    completed += 1;
    emitProgress(onProgress, signal, {
      phase: 'check',
      completed,
      total,
      detail: entry.label,
    });
    await yieldToEventLoop();
  }
}

/** Verifies `COUNT(output_index) === COUNT(records WHERE collection = 'output-requests')`. */
export function verifyPaMainOutputIndex(mainDb: DatabaseSync, label: string): number {
  const outputRequestsCount = countTableRows(mainDb, 'records', "collection = 'output-requests'");
  const outputIndexCount = countTableRows(mainDb, 'output_index');
  if (outputIndexCount !== outputRequestsCount) {
    throw new ApplicationError(
      'unavailable',
      `storage_migration_verify_failed: ${label} output_index (${outputIndexCount}) !== output-requests (${outputRequestsCount})`,
    );
  }
  return outputIndexCount;
}

/**
 * Verifies that `memory_fts` matches `memory_chunks` 1:1 on `memoryDb`
 * (`COUNT(memory_fts) === COUNT(memory_chunks)` and zero unmatched `memory_chunks.rowid`).
 */
export function verifyPaMemoryFts(memoryDb: DatabaseSync, label: string): number {
  const chunksCount = countTableRows(memoryDb, 'memory_chunks');
  const ftsCount = countTableRows(memoryDb, 'memory_fts');
  if (ftsCount !== chunksCount) {
    throw new ApplicationError(
      'unavailable',
      `storage_migration_verify_failed: ${label} memory_fts (${ftsCount}) !== memory_chunks (${chunksCount})`,
    );
  }
  const missingRow = memoryDb
    .prepare(
      `SELECT COUNT(*) AS n
       FROM memory_chunks c
       LEFT JOIN memory_fts f ON f.rowid = c.rowid
       WHERE f.rowid IS NULL`,
    )
    .get();
  const missing = Number(missingRow?.['n'] ?? 0);
  if (missing !== 0) {
    throw new ApplicationError(
      'unavailable',
      `storage_migration_verify_failed: ${label} ${missing} memory_chunks row(s) missing from memory_fts`,
    );
  }
  return ftsCount;
}
