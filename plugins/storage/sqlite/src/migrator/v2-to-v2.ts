import path from 'node:path';
import { backup, DatabaseSync } from 'node:sqlite';
import { ApplicationError, assertDataScope, type DataScope } from '@hi-harness/contracts';
import {
  createPrivateDirectory,
  getLocalPathSizeBytes,
  isLocalRegularFile,
  listDirectories,
  preparePrivateFile,
  readOptionalTextFile,
  recoverInterruptedDirectorySwap,
} from '@hi-harness/fs';
import {
  configureSqliteConnection,
  PA_EVENTS_SCHEMA_SQL,
  PA_MAIN_RUNTIME_INDEX_STATEMENTS,
  PA_MAIN_SCHEMA_SQL,
  PA_MEMORY_SCHEMA_SQL,
  SHARED_SCHEMA_SQL,
  SQLITE_V2_SCHEMA_VERSION,
} from '@hi-harness/sqlite-store-shared';
import type { PhysicalAgentDomain } from '@hi-harness/storage';
import { computeAgentDirName } from '../layout.js';
import {
  advanceSqliteSequence,
  ALL_AUTHORITATIVE_TABLES,
  assertSufficientDiskSpace,
  assertValidBatchSize,
  closeQuietly,
  commonTableColumns,
  copyMemoryChunksAndFtsInBatches,
  copyQueryInBatches,
  copyRecentTableWithFtsInBatches,
  countTableRows,
  createTargetSqliteDb,
  DEFAULT_MIGRATION_BATCH_SIZE,
  DEFAULT_MIGRATION_BUSY_TIMEOUT_MS,
  DERIVED_CHECK_TABLES,
  emitProgress,
  finalizeAndCloseTargetDb,
  listSqliteObjects,
  openReadOnlySqlite,
  PA_EVENTS_AUTHORITATIVE_TABLES,
  PA_MAIN_AUTHORITATIVE_TABLES,
  PA_MEMORY_AUTHORITATIVE_TABLES,
  readSqliteSequence,
  rebuildPaMainOutputIndex,
  runQuickCheckOnFiles,
  SHARED_AUTHORITATIVE_TABLES,
  verifyPaMainOutputIndex,
  verifyPaMemoryFts,
  writeAgentScopeDescriptor,
  yieldToEventLoop,
  type CopyProgressTracker,
} from './helpers.js';
import {
  assertMigrationTargetAllowed,
  assertSafeMigrationPaths,
  withMigrationStaging,
} from './safety.js';
import {
  readSqliteV2Metadata,
  writeSqliteV2Metadata,
  type SqliteV2MigrationMethod,
  type SqliteV2MigrationResult,
  type SqliteV2ToV2MigrationOptions,
} from './types.js';

const DOMAIN_FILENAMES: Readonly<Record<PhysicalAgentDomain, string>> = {
  main: 'pa-main.sqlite',
  events: 'pa-events.sqlite',
  memory: 'pa-memory.sqlite',
};

const DOMAIN_SCHEMAS: Readonly<Record<PhysicalAgentDomain, string>> = {
  main: PA_MAIN_SCHEMA_SQL,
  events: PA_EVENTS_SCHEMA_SQL,
  memory: PA_MEMORY_SCHEMA_SQL,
};

const AGENT_DOMAINS: readonly PhysicalAgentDomain[] = ['main', 'events', 'memory'];

const BACKUP_PAGES_PER_STEP = 4096;

interface DiscoveredV2Agent {
  readonly scope: DataScope;
  readonly dirName: string;
  readonly domains: readonly PhysicalAgentDomain[];
}

interface V2FilePair {
  readonly kind: 'shared' | PhysicalAgentDomain;
  readonly scope?: DataScope;
  readonly label: string;
  readonly sourcePath: string;
  readonly targetPath: string;
}

interface SnapshotExpectedCounts {
  readonly tables: Readonly<Record<string, number>>;
  readonly fts: Readonly<Record<string, number>>;
}

function parseV2ScopeJson(raw: string, expectedDirName: string): DataScope | null {
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null;
    const obj = parsed as Record<string, unknown>;
    if (
      typeof obj['tenantId'] !== 'string' ||
      typeof obj['accountId'] !== 'string' ||
      typeof obj['agentId'] !== 'string'
    ) {
      return null;
    }
    const scope: DataScope = {
      tenantId: obj['tenantId'],
      accountId: obj['accountId'],
      agentId: obj['agentId'],
    };
    assertDataScope(scope);
    if (computeAgentDirName(scope) !== expectedDirName) {
      return null;
    }
    return scope;
  } catch {
    return null;
  }
}

async function discoverSourceV2Agents(sourceDir: string): Promise<readonly DiscoveredV2Agent[]> {
  const agentsRoot = path.join(sourceDir, 'agents');
  const dirNames = await listDirectories(agentsRoot);
  const discovered: DiscoveredV2Agent[] = [];

  for (const dirName of dirNames) {
    const agentDir = path.join(agentsRoot, dirName);
    const presentDomains: PhysicalAgentDomain[] = [];
    for (const domain of AGENT_DOMAINS) {
      if (await isLocalRegularFile(path.join(agentDir, DOMAIN_FILENAMES[domain]))) {
        presentDomains.push(domain);
      }
    }

    const scopeRaw = await readOptionalTextFile(path.join(agentDir, 'scope.json'));
    const scope = scopeRaw !== null ? parseV2ScopeJson(scopeRaw, dirName) : null;
    if (!scope) {
      if (presentDomains.length > 0) {
        throw new ApplicationError(
          'invalid_request',
          `storage_migration_invalid_source: invalid or missing scope.json in agents/${dirName}`,
        );
      }
      continue;
    }

    discovered.push({
      scope,
      dirName,
      domains: presentDomains,
    });
  }

  return discovered.sort((left, right) =>
    left.dirName < right.dirName ? -1 : left.dirName > right.dirName ? 1 : 0,
  );
}

function openStagedWritable(filePath: string, busyTimeoutMs: number): DatabaseSync {
  const db = new DatabaseSync(filePath);
  try {
    configureSqliteConnection(db, {
      readOnly: false,
      synchronous: 'NORMAL',
      busyTimeoutMs,
    });
    return db;
  } catch (error) {
    closeQuietly(db);
    throw error;
  }
}

function tablesForKind(kind: 'shared' | PhysicalAgentDomain): readonly string[] {
  switch (kind) {
    case 'shared':
      return SHARED_AUTHORITATIVE_TABLES;
    case 'main':
      return PA_MAIN_AUTHORITATIVE_TABLES;
    case 'events':
      return PA_EVENTS_AUTHORITATIVE_TABLES;
    case 'memory':
      return PA_MEMORY_AUTHORITATIVE_TABLES;
  }
}

/** Captures authoritative & FTS counts from `srcDb` inside the active read snapshot. */
function captureSourceFileCounts(
  srcDb: DatabaseSync,
  kind: 'shared' | PhysicalAgentDomain,
): SnapshotExpectedCounts {
  const srcTables = listSqliteObjects(srcDb);
  const tables: Record<string, number> = {};
  for (const table of tablesForKind(kind)) {
    tables[table] = srcTables.has(table) ? countTableRows(srcDb, table) : 0;
  }
  const fts: Record<string, number> = {};
  if (kind === 'memory') {
    for (const ftsTable of [
      'memory_fts',
      'memory_recent_fts',
      'memory_recent_jsonl_fts',
    ] as const) {
      fts[ftsTable] = srcTables.has(ftsTable) ? countTableRows(srcDb, ftsTable) : 0;
    }
  }
  return { tables, fts };
}

async function countRowsInV2SourceFiles(
  pairs: readonly V2FilePair[],
  busyTimeoutMs: number,
  signal: AbortSignal | undefined,
): Promise<number> {
  let total = 0;
  for (const pair of pairs) {
    signal?.throwIfAborted();
    const db = openReadOnlySqlite(pair.sourcePath, busyTimeoutMs);
    try {
      const tables = listSqliteObjects(db);
      for (const table of tablesForKind(pair.kind)) {
        if (tables.has(table)) {
          total += countTableRows(db, table);
        }
      }
    } finally {
      closeQuietly(db);
    }
    await yieldToEventLoop();
  }
  return total;
}

async function copySingleV2FileLogically(options: {
  readonly pair: V2FilePair;
  readonly batchSize: number;
  readonly busyTimeoutMs: number;
  readonly progress: CopyProgressTracker;
}): Promise<SnapshotExpectedCounts> {
  const { pair, batchSize, busyTimeoutMs, progress } = options;
  const srcDb = openReadOnlySqlite(pair.sourcePath, busyTimeoutMs);
  let dstDb: DatabaseSync | null = null;
  let inReadTx = false;
  try {
    // Capture expected source counts and stream rows from the exact same read snapshot.
    srcDb.exec('BEGIN;');
    inReadTx = true;
    const expectedCounts = captureSourceFileCounts(srcDb, pair.kind);
    const srcTables = listSqliteObjects(srcDb);
    dstDb = openStagedWritable(pair.targetPath, busyTimeoutMs);

    if (pair.kind === 'shared' || pair.kind === 'events') {
      for (const table of tablesForKind(pair.kind)) {
        if (!srcTables.has(table)) continue;
        const cols = commonTableColumns(srcDb, dstDb, table);
        await copyQueryInBatches({
          sourceDb: srcDb,
          targetDb: dstDb,
          targetTable: table,
          columns: cols,
          selectSql: `SELECT ${cols.join(', ')} FROM ${table}`,
          batchSize,
          progress,
          detail: `${pair.label}:${table}`,
        });
      }
    } else if (pair.kind === 'main') {
      let maxProgressSeq = 0;
      const sourceProgressSeq = readSqliteSequence(srcDb, 'progress');

      for (const table of PA_MAIN_AUTHORITATIVE_TABLES) {
        if (!srcTables.has(table)) continue;
        const cols = commonTableColumns(srcDb, dstDb, table);
        const res = await copyQueryInBatches({
          sourceDb: srcDb,
          targetDb: dstDb,
          targetTable: table,
          columns: cols,
          selectSql: `SELECT ${cols.join(', ')} FROM ${table}`,
          batchSize,
          progress,
          detail: `${pair.label}:${table}`,
          ...(table === 'progress' ? { trackMaxIntColumn: 'seq' } : {}),
        });
        if (table === 'progress') {
          maxProgressSeq = res.maxIntValue;
        }
      }

      if (pair.scope) {
        rebuildPaMainOutputIndex(dstDb, pair.scope);
      }
      for (const sql of PA_MAIN_RUNTIME_INDEX_STATEMENTS) {
        dstDb.exec(sql);
      }
      advanceSqliteSequence(dstDb, 'progress', Math.max(sourceProgressSeq, maxProgressSeq));
    } else {
      // memory
      const sourceRecentMessageSeq = readSqliteSequence(srcDb, 'memory_recent_messages');
      const sourceJsonlSeq = readSqliteSequence(srcDb, 'memory_recent_jsonl_chunks');
      let maxRecentMessageId = 0;
      let maxJsonlRowId = 0;

      for (const table of PA_MEMORY_AUTHORITATIVE_TABLES) {
        if (!srcTables.has(table)) continue;
        if (table === 'memory_chunks') {
          await copyMemoryChunksAndFtsInBatches({
            sourceDb: srcDb,
            targetDb: dstDb,
            sourceHasFts: srcTables.has('memory_fts'),
            batchSize,
            progress,
            detail: `${pair.label}:memory_chunks`,
          });
        } else if (table === 'memory_recent_messages') {
          const cols = commonTableColumns(srcDb, dstDb, 'memory_recent_messages');
          const res = await copyRecentTableWithFtsInBatches({
            sourceDb: srcDb,
            targetDb: dstDb,
            baseTable: 'memory_recent_messages',
            ftsTable: 'memory_recent_fts',
            idColumn: 'id',
            columns: cols,
            sourceHasFts: srcTables.has('memory_recent_fts'),
            batchSize,
            progress,
            detail: `${pair.label}:memory_recent_messages`,
          });
          maxRecentMessageId = res.maxId;
        } else if (table === 'memory_recent_jsonl_chunks') {
          const cols = commonTableColumns(srcDb, dstDb, 'memory_recent_jsonl_chunks');
          const res = await copyRecentTableWithFtsInBatches({
            sourceDb: srcDb,
            targetDb: dstDb,
            baseTable: 'memory_recent_jsonl_chunks',
            ftsTable: 'memory_recent_jsonl_fts',
            idColumn: 'row_id',
            columns: cols,
            sourceHasFts: srcTables.has('memory_recent_jsonl_fts'),
            batchSize,
            progress,
            detail: `${pair.label}:memory_recent_jsonl_chunks`,
          });
          maxJsonlRowId = res.maxId;
        } else {
          const cols = commonTableColumns(srcDb, dstDb, table);
          await copyQueryInBatches({
            sourceDb: srcDb,
            targetDb: dstDb,
            targetTable: table,
            columns: cols,
            selectSql: `SELECT ${cols.join(', ')} FROM ${table}`,
            batchSize,
            progress,
            detail: `${pair.label}:${table}`,
          });
        }
      }

      advanceSqliteSequence(
        dstDb,
        'memory_recent_messages',
        Math.max(sourceRecentMessageSeq, maxRecentMessageId),
      );
      advanceSqliteSequence(
        dstDb,
        'memory_recent_jsonl_chunks',
        Math.max(sourceJsonlSeq, maxJsonlRowId),
      );
    }

    finalizeAndCloseTargetDb(dstDb);
    dstDb = null;
    return expectedCounts;
  } finally {
    closeQuietly(dstDb);
    if (inReadTx) {
      try {
        srcDb.exec('COMMIT;');
      } catch {
        // Ignore read-tx cleanup failure.
      }
    }
    closeQuietly(srcDb);
  }
}

function resolveV2MigrationMethod(
  options: Pick<SqliteV2ToV2MigrationOptions, 'forceLogical' | 'method'>,
  sameSchema: boolean,
): 'backup' | 'vacuum-into' | 'v2-logical' {
  if (options.forceLogical || !sameSchema || options.method === 'v2-logical') {
    return 'v2-logical';
  }
  if (options.method === 'vacuum-into') {
    return 'vacuum-into';
  }
  return 'backup';
}

/**
 * Offline migrator between SQLite v2 `1 + 3N` directories (for cloning, rebuilding a
 * `needs_rebuild` instance, or offline v2 schema upgrades).
 *
 * - Default same-schema fast path (`'backup'`): uses Node 24's async SQLite Online Backup API
 *   (`backup(srcDb, targetPath, { rate: 4096 })`) inside a consistent `BEGIN` read snapshot,
 *   capturing expected row counts from that exact snapshot before closing `srcDb`.
 * - Explicit defragment path (`method: 'vacuum-into'`): runs read-only `VACUUM INTO ?`.
 * - Cross-schema / logical path (`forceLogical || method === 'v2-logical'`): initializes fresh
 *   target schemas, streams tables in async transactional chunks, and rebuilds `output_index`,
 *   FTS5 indexes, and `sqlite_sequence`.
 */
export async function migrateSqliteV2ToV2(
  options: SqliteV2ToV2MigrationOptions,
): Promise<SqliteV2MigrationResult> {
  const mode = options.mode ?? 'initialize';
  const batchSize = assertValidBatchSize(options.batchSize ?? DEFAULT_MIGRATION_BATCH_SIZE);
  const busyTimeoutMs = options.busyTimeoutMs ?? DEFAULT_MIGRATION_BUSY_TIMEOUT_MS;
  const targetSchemaVersion = options.targetSchemaVersion ?? SQLITE_V2_SCHEMA_VERSION;
  const signal = options.signal;
  const onProgress = options.onProgress;
  const now = options.now ?? (() => new Date().toISOString());

  if (!Number.isInteger(targetSchemaVersion) || targetSchemaVersion !== SQLITE_V2_SCHEMA_VERSION) {
    throw new ApplicationError(
      'invalid_request',
      `storage_v2_unsupported_schema_version: target=${String(targetSchemaVersion)} (supported=${SQLITE_V2_SCHEMA_VERSION})`,
    );
  }

  signal?.throwIfAborted();

  const { canonicalSource, canonicalTarget } = await assertSafeMigrationPaths(
    options.sourceDir,
    options.targetDir,
  );

  await recoverInterruptedDirectorySwap(canonicalSource);

  const sourceSharedPath = path.join(canonicalSource, 'shared.sqlite');
  if (!(await isLocalRegularFile(sourceSharedPath))) {
    throw new ApplicationError('not_found', 'storage_migration_source_not_found');
  }

  const sourceSizeBytes = await getLocalPathSizeBytes(canonicalSource);
  await assertSufficientDiskSpace(
    canonicalTarget,
    sourceSizeBytes,
    options.minFreeSpaceHeadroomBytes,
  );

  await assertMigrationTargetAllowed(canonicalTarget, mode);

  const sourceMeta = await readSqliteV2Metadata(canonicalSource);
  const sourceSchemaVersion = sourceMeta?.schemaVersion ?? SQLITE_V2_SCHEMA_VERSION;
  if (sourceSchemaVersion !== SQLITE_V2_SCHEMA_VERSION) {
    throw new ApplicationError(
      'invalid_request',
      `storage_v2_unsupported_schema_version: source=${String(sourceSchemaVersion)} (supported=${SQLITE_V2_SCHEMA_VERSION})`,
    );
  }
  const discoveredAgents = await discoverSourceV2Agents(canonicalSource);
  const method: SqliteV2MigrationMethod = resolveV2MigrationMethod(
    options,
    sourceSchemaVersion === targetSchemaVersion,
  );
  const isPhysicalCopy = method === 'backup' || method === 'vacuum-into';

  const counts = await withMigrationStaging(canonicalTarget, mode, signal, async (stagingDir) => {
    const filePairs: V2FilePair[] = [
      {
        kind: 'shared',
        label: 'shared.sqlite',
        sourcePath: sourceSharedPath,
        targetPath: path.join(stagingDir, 'shared.sqlite'),
      },
    ];

    for (const agent of discoveredAgents) {
      for (const domain of agent.domains) {
        const filename = DOMAIN_FILENAMES[domain];
        filePairs.push({
          kind: domain,
          scope: agent.scope,
          label: `agents/${agent.dirName}/${filename}`,
          sourcePath: path.join(canonicalSource, 'agents', agent.dirName, filename),
          targetPath: path.join(stagingDir, 'agents', agent.dirName, filename),
        });
      }
    }

    // Per-file expected row counts captured inside each file's consistent copy snapshot (P2-12).
    const snapshotCountsByLabel = new Map<string, SnapshotExpectedCounts>();

    if (isPhysicalCopy) {
      // ------------------------------------------------------------------
      // Fast path: async SQLite Online Backup API (default) or VACUUM INTO
      // ------------------------------------------------------------------
      const schemaTotal = Math.max(1, discoveredAgents.length);
      let schemaCompleted = 0;
      if (discoveredAgents.length === 0) {
        emitProgress(onProgress, signal, {
          phase: 'schema',
          completed: 1,
          total: 1,
          detail: 'staging-ready',
        });
        await yieldToEventLoop();
      } else {
        for (const agent of discoveredAgents) {
          signal?.throwIfAborted();
          await writeAgentScopeDescriptor(stagingDir, agent.scope);
          schemaCompleted += 1;
          emitProgress(onProgress, signal, {
            phase: 'schema',
            completed: schemaCompleted,
            total: schemaTotal,
            detail: `agents/${agent.dirName}/scope.json`,
          });
          await yieldToEventLoop();
        }
      }

      let copiedFiles = 0;
      const totalFiles = filePairs.length;
      for (const pair of filePairs) {
        signal?.throwIfAborted();
        await createPrivateDirectory(path.dirname(pair.targetPath));
        const srcDb = openReadOnlySqlite(pair.sourcePath, busyTimeoutMs);
        let inReadTx = false;
        try {
          if (method === 'backup') {
            srcDb.exec('BEGIN;');
            inReadTx = true;
            snapshotCountsByLabel.set(pair.label, captureSourceFileCounts(srcDb, pair.kind));
            await backup(srcDb, pair.targetPath, {
              rate: BACKUP_PAGES_PER_STEP,
              progress: ({ remainingPages, totalPages }) => {
                if (remainingPages > 0 && totalPages > 0) {
                  emitProgress(onProgress, signal, {
                    phase: 'copy',
                    completed: copiedFiles,
                    total: totalFiles,
                    detail: `${pair.label} (${totalPages - remainingPages}/${totalPages} pages)`,
                  });
                }
              },
            });
            srcDb.exec('COMMIT;');
            inReadTx = false;
          } else {
            // Explicit defragment path: VACUUM INTO ?
            srcDb.prepare('VACUUM INTO ?').run(pair.targetPath);
            snapshotCountsByLabel.set(pair.label, captureSourceFileCounts(srcDb, pair.kind));
          }
        } finally {
          if (inReadTx) {
            try {
              srcDb.exec('COMMIT;');
            } catch {
              // Ignore read-tx cleanup failure.
            }
          }
          closeQuietly(srcDb);
        }
        await preparePrivateFile(pair.targetPath);
        copiedFiles += 1;
        emitProgress(onProgress, signal, {
          phase: 'copy',
          completed: copiedFiles,
          total: totalFiles,
          detail: pair.label,
        });
        await yieldToEventLoop();
      }
    } else {
      // ------------------------------------------------------------------
      // Logical path: initialize target schemas + async chunked copy + rebuild indexes
      // ------------------------------------------------------------------
      const totalSchemaFiles = filePairs.length;
      let schemaCompleted = 0;

      for (const agent of discoveredAgents) {
        signal?.throwIfAborted();
        await writeAgentScopeDescriptor(stagingDir, agent.scope);
      }

      for (const pair of filePairs) {
        signal?.throwIfAborted();
        const schemaSql = pair.kind === 'shared' ? SHARED_SCHEMA_SQL : DOMAIN_SCHEMAS[pair.kind];
        const db = await createTargetSqliteDb(pair.targetPath, schemaSql, busyTimeoutMs, {
          dropOutputTriggers: pair.kind === 'main',
        });
        closeQuietly(db);
        schemaCompleted += 1;
        emitProgress(onProgress, signal, {
          phase: 'schema',
          completed: schemaCompleted,
          total: totalSchemaFiles,
          detail: pair.label,
        });
        await yieldToEventLoop();
      }

      const totalRowsToCopy = await countRowsInV2SourceFiles(filePairs, busyTimeoutMs, signal);
      const progressTracker: CopyProgressTracker = {
        completed: 0,
        total: totalRowsToCopy,
        signal,
        onProgress,
      };
      if (totalRowsToCopy === 0) {
        emitProgress(onProgress, signal, {
          phase: 'copy',
          completed: 0,
          total: 0,
          detail: 'empty',
        });
        await yieldToEventLoop();
      }

      for (const pair of filePairs) {
        signal?.throwIfAborted();
        const expected = await copySingleV2FileLogically({
          pair,
          batchSize,
          busyTimeoutMs,
          progress: progressTracker,
        });
        snapshotCountsByLabel.set(pair.label, expected);
        await yieldToEventLoop();
      }
    }

    // ------------------------------------------------------------------
    // Phase 3: 'check' — PRAGMA quick_check on every target .sqlite file
    // ------------------------------------------------------------------
    await runQuickCheckOnFiles(
      filePairs.map((pair) => ({ filePath: pair.targetPath, label: pair.label })),
      busyTimeoutMs,
      signal,
      onProgress,
    );

    // ------------------------------------------------------------------
    // Phase 4: 'verify' — exact per-file per-table COUNT(*) vs copy snapshot
    // ------------------------------------------------------------------
    const verifiedCounts: Record<string, number> = {};
    for (const table of ALL_AUTHORITATIVE_TABLES) {
      verifiedCounts[table] = 0;
    }
    for (const derived of DERIVED_CHECK_TABLES) {
      verifiedCounts[derived] = 0;
    }

    let verifyCompleted = 0;
    const verifyTotal = filePairs.length;
    for (const pair of filePairs) {
      signal?.throwIfAborted();
      const expectedSnapshot = snapshotCountsByLabel.get(pair.label)!;
      const dstDb = openReadOnlySqlite(pair.targetPath, busyTimeoutMs);
      try {
        for (const table of tablesForKind(pair.kind)) {
          const expected = expectedSnapshot.tables[table] ?? 0;
          const actual = countTableRows(dstDb, table);
          if (actual !== expected) {
            throw new ApplicationError(
              'unavailable',
              `storage_migration_verify_failed: ${pair.label} table ${table} target (${actual}) !== source (${expected})`,
            );
          }
          verifiedCounts[table]! += actual;
        }

        if (pair.kind === 'main') {
          verifiedCounts['output_index']! += verifyPaMainOutputIndex(dstDb, pair.label);
        } else if (pair.kind === 'memory') {
          if (isPhysicalCopy) {
            for (const ftsTable of [
              'memory_fts',
              'memory_recent_fts',
              'memory_recent_jsonl_fts',
            ] as const) {
              const expectedFts = expectedSnapshot.fts[ftsTable] ?? 0;
              const actualFts = countTableRows(dstDb, ftsTable);
              if (actualFts !== expectedFts) {
                throw new ApplicationError(
                  'unavailable',
                  `storage_migration_verify_failed: ${pair.label} ${ftsTable} target (${actualFts}) !== source (${expectedFts})`,
                );
              }
              verifiedCounts[ftsTable]! += actualFts;
            }
          } else {
            verifiedCounts['memory_fts']! += verifyPaMemoryFts(dstDb, pair.label);
            for (const ftsTable of ['memory_recent_fts', 'memory_recent_jsonl_fts'] as const) {
              const expectedFts = expectedSnapshot.fts[ftsTable] ?? 0;
              const actualFts = countTableRows(dstDb, ftsTable);
              if (actualFts !== expectedFts) {
                throw new ApplicationError(
                  'unavailable',
                  `storage_migration_verify_failed: ${pair.label} ${ftsTable} target (${actualFts}) !== source (${expectedFts})`,
                );
              }
              verifiedCounts[ftsTable]! += actualFts;
            }
          }
        }
      } finally {
        closeQuietly(dstDb);
      }

      verifyCompleted += 1;
      emitProgress(onProgress, signal, {
        phase: 'verify',
        completed: verifyCompleted,
        total: verifyTotal,
        detail: pair.label,
      });
      await yieldToEventLoop();
    }

    await writeSqliteV2Metadata(stagingDir, {
      schemaVersion: SQLITE_V2_SCHEMA_VERSION,
      createdAt: now(),
      migratedFrom: 'sqlite-v2',
    });

    return verifiedCounts;
  });

  return {
    sourceKind: 'sqlite-v2',
    method,
    targetDir: canonicalTarget,
    schemaVersion: SQLITE_V2_SCHEMA_VERSION,
    agents: discoveredAgents.map((agent) => agent.scope),
    counts,
  };
}
