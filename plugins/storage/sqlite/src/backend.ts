import type { DatabaseSync } from 'node:sqlite';
import type { DataScope } from '@hi-harness/contracts';
import {
  applyMutationBatchesToSqlite,
  applyMutationBatchToSqlite,
  createSqliteAccountsReader,
  createSqliteMemoryReader,
  createSqlitePlanningReader,
  createSqliteRecordsReader,
  createSqliteStatsReader,
  readDataVersion,
  readSqliteMaxSeq,
  runQuickCheck,
} from '@hi-harness/sqlite-store-shared';
import type {
  AgentStreamDomain,
  BackendApplyOptions,
  LogicalMutationBatch,
  MonotonicSequenceEntityType,
  RecordScope,
  RecordStreamDomain,
  StorageBackend,
  StorageBackendHealth,
  StorageBackendReader,
  StorageBackendWriter,
  StreamKey,
} from '@hi-harness/storage';
import { SqliteV2Layout } from './layout.js';

export interface SqliteV2BackendOptions {
  readonly id: string;
  readonly rootDir: string;
  readonly exclusive?: boolean;
  readonly existingOnly?: boolean;
  readonly synchronous?: 'FULL' | 'NORMAL';
  readonly busyTimeoutMs?: number;
  readonly nowMs?: () => number;
  /**
   * Optional predicate indicating whether this backend currently acts as Primary.
   * When `writer.apply` / `applyBatch` omits `options.enforceExpectedRevision`,
   * falls back to `isPrimary?.() ?? false`.
   */
  readonly isPrimary?: () => boolean;
}

export interface SqliteV2Backend extends StorageBackend {
  readonly format: 'sqlite';
  readonly formatVersion: 2;
  readonly layout: SqliteV2Layout;
}

/**
 * Creates and initializes a SQLite v2 `1 + 3N` `StorageBackend` backed by `SqliteV2Layout`'s
 * persistent per-file RO/RW connection pool and `@hi-harness/sqlite-store-shared` readers/writer.
 */
export async function createSqliteV2Backend(
  options: SqliteV2BackendOptions,
): Promise<SqliteV2Backend> {
  const layout = new SqliteV2Layout({
    rootDir: options.rootDir,
    ...(options.exclusive !== undefined ? { exclusive: options.exclusive } : {}),
    ...(options.existingOnly !== undefined ? { existingOnly: options.existingOnly } : {}),
    ...(options.synchronous !== undefined ? { synchronous: options.synchronous } : {}),
    ...(options.busyTimeoutMs !== undefined ? { busyTimeoutMs: options.busyTimeoutMs } : {}),
  });

  try {
    await layout.initialize();
  } catch (error) {
    await layout.close().catch(() => undefined);
    throw error;
  }

  const records = createSqliteRecordsReader(
    (scope: RecordScope, domain: RecordStreamDomain): DatabaseSync | null => {
      if (domain === 'shared') {
        return layout.getSharedReadOnlyDb();
      }
      return layout.getReadOnlyDb(scope, domain);
    },
    { readOnly: true },
  );

  const accounts = createSqliteAccountsReader(() => layout.getSharedReadOnlyDb(), {
    listAccountDatabases: async (tenantId: string, accountId: string) => {
      await layout.refreshAgentsIfShared();
      return layout.listAccountReadOnlyDbs(tenantId, accountId, ['main', 'events', 'memory']);
    },
  });

  const planning = createSqlitePlanningReader((scope: DataScope) =>
    layout.getReadOnlyDb(scope, 'main'),
  );

  const memory = createSqliteMemoryReader({
    getDb: (scope: DataScope) => layout.getReadOnlyDb(scope, 'memory'),
    forEachDb: async (visitor) => {
      await layout.refreshAgentsIfShared();
      layout.forEachReadOnlyDb('memory', visitor);
    },
    listAllDbs: async () => {
      await layout.refreshAgentsIfShared();
      return layout.listAllReadOnlyDbs('memory');
    },
  });

  const stats = createSqliteStatsReader(
    {
      getDb: (scope: DataScope) => layout.getReadOnlyDb(scope, 'main'),
      listAccountDbs: async (tenantId: string, accountId: string) => {
        await layout.refreshAgentsIfShared();
        return layout.listAccountReadOnlyDbs(tenantId, accountId, ['main']);
      },
    },
    options.nowMs ? { nowMs: options.nowMs } : {},
  );

  const reader: StorageBackendReader = {
    records,
    accounts,
    planning,
    memory,
    stats,

    async maxSeq(entityType: MonotonicSequenceEntityType): Promise<number> {
      await layout.refreshAgentsIfShared();
      const targetDomain: AgentStreamDomain = entityType === 'goal_progress' ? 'main' : 'memory';
      let globalMax = 0;
      layout.forEachReadOnlyDb(targetDomain, (db) => {
        const candidate = readSqliteMaxSeq(db, entityType);
        if (candidate > globalMax) globalMax = candidate;
      });
      return globalMax;
    },

    async dataVersion(streamKey: StreamKey): Promise<number> {
      const db = layout.getReadOnlyDbForStream(streamKey);
      if (!db) return 0;
      return readDataVersion(db);
    },
  };

  const resolveEnforceExpectedRevision = (applyOptions?: BackendApplyOptions): boolean =>
    applyOptions?.enforceExpectedRevision ?? options.isPrimary?.() ?? false;

  const writer: StorageBackendWriter = {
    async apply(batch: LogicalMutationBatch, applyOptions?: BackendApplyOptions): Promise<void> {
      if (batch.mutations.length === 0) return;
      const db = await layout.getWritableDb(batch.streamKey);
      applyMutationBatchToSqlite(db, batch, {
        enforceExpectedRevision: resolveEnforceExpectedRevision(applyOptions),
      });
    },

    async applyBatch(
      batches: readonly LogicalMutationBatch[],
      applyOptions?: BackendApplyOptions,
    ): Promise<void> {
      if (batches.length === 0) return;
      const enforceExpectedRevision = resolveEnforceExpectedRevision(applyOptions);

      // Group consecutive non-empty batches sharing the same streamKey into a single
      // local SQLite transaction while preserving exact global order across stream switches.
      let index = 0;
      while (index < batches.length) {
        const first = batches[index]!;
        if (first.mutations.length === 0) {
          index += 1;
          continue;
        }
        const streamKey = first.streamKey;
        const group: LogicalMutationBatch[] = [first];
        index += 1;
        while (index < batches.length && batches[index]!.streamKey === streamKey) {
          if (batches[index]!.mutations.length > 0) {
            group.push(batches[index]!);
          }
          index += 1;
        }
        const db = await layout.getWritableDb(streamKey);
        if (group.length === 1) {
          applyMutationBatchToSqlite(db, group[0]!, { enforceExpectedRevision });
        } else {
          applyMutationBatchesToSqlite(db, group, { enforceExpectedRevision });
        }
      }
    },
  };

  return {
    id: options.id,
    format: 'sqlite',
    formatVersion: 2,
    capabilities: { supportsBatchApply: true },
    layout,
    reader,
    writer,

    async health(): Promise<StorageBackendHealth> {
      if (layout.isClosed) {
        return { ok: false, detail: 'storage_closed' };
      }
      try {
        const db = layout.getSharedReadOnlyDb();
        db.prepare('SELECT 1').get();
        if (!runQuickCheck(db)) {
          return { ok: false, detail: 'shared_sqlite_quick_check_failed' };
        }
        return { ok: true };
      } catch (error) {
        return {
          ok: false,
          detail: error instanceof Error ? error.message : String(error),
        };
      }
    },

    async close(): Promise<void> {
      await layout.close();
    },
  };
}
