import { chmod, mkdir } from 'node:fs/promises';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import {
  applyMutationBatchesToSqlite,
  applyMutationBatchToSqlite,
  clearStatementCache,
  configureSqliteConnection,
  createSqliteAccountsReader,
  createSqliteMemoryReader,
  createSqlitePlanningReader,
  createSqliteRecordsReader,
  createSqliteStatsReader,
  readDataVersion,
  readSqliteMaxSeq,
} from '../../packages/sqlite-store-shared/dist/index.js';
import { StorageManager } from '../../packages/storage/dist/index.js';
import { applySqliteV1Migrations } from '../../plugins/storage/sqlite/dist/index.js';

/**
 * Test-only fixture that seeds a genuine single-file SQLite v1 `pa.sqlite` using
 * `applySqliteV1Migrations` + `@hi-harness/sqlite-store-shared` + `StorageManager.openStandalone`.
 */
export async function openLegacyV1Fixture(options) {
  const databasePath =
    typeof options === 'string'
      ? path.resolve(options)
      : path.resolve(options.databasePath ?? path.join(options.dataRoot, 'db', 'pa.sqlite'));
  await mkdir(path.dirname(databasePath), { recursive: true, mode: 0o700 });
  await chmod(path.dirname(databasePath), 0o700);

  const db = new DatabaseSync(databasePath);
  await chmod(databasePath, 0o600);
  configureSqliteConnection(db, { busyTimeoutMs: 5000, synchronous: 'NORMAL' });
  const migration = applySqliteV1Migrations(db, typeof options === 'object' ? options : undefined);

  const records = createSqliteRecordsReader(() => db, { readOnly: false });
  const accounts = createSqliteAccountsReader(() => db, {
    listAccountDatabases: () => [db],
  });
  const planning = createSqlitePlanningReader(() => db);
  const memory = createSqliteMemoryReader({
    getDb: () => db,
    listAllDbs: () => [db],
  });
  const stats = createSqliteStatsReader({
    getDb: () => db,
    listAccountDbs: () => [db],
  });

  let closed = false;
  const backend = {
    id: 'legacy-v1-fixture',
    format: 'sqlite',
    formatVersion: 1,
    capabilities: { supportsBatchApply: true },
    reader: {
      records,
      accounts,
      planning,
      memory,
      stats,
      maxSeq: async (entityType) => readSqliteMaxSeq(db, entityType),
      dataVersion: async () => readDataVersion(db),
    },
    writer: {
      async apply(batch, applyOptions) {
        applyMutationBatchToSqlite(db, batch, {
          enforceExpectedRevision: applyOptions?.enforceExpectedRevision ?? true,
        });
      },
      async applyBatch(batches, applyOptions) {
        applyMutationBatchesToSqlite(db, batches, {
          enforceExpectedRevision: applyOptions?.enforceExpectedRevision ?? true,
        });
      },
    },
    async healthCheck() {
      return { ok: true };
    },
    async close() {
      if (closed) return;
      closed = true;
      clearStatementCache(db);
      db.close();
    },
  };

  try {
    return await StorageManager.openStandalone({
      backend,
      databasePath,
      schemaVersion: migration.schemaVersion,
      startup: migration.startup,
      exclusive: typeof options === 'object' ? (options.exclusive ?? true) : true,
    });
  } catch (error) {
    await backend.close().catch(() => undefined);
    throw error;
  }
}
