import path from 'node:path';
import type { PluginManifest } from '@hi-harness/contracts';
import { isLocalRegularFile } from '@hi-harness/fs';
import type { StoragePluginDefinition } from '@hi-harness/plugin-sdk';
import { SQLITE_V2_SCHEMA_VERSION } from '@hi-harness/sqlite-store-shared';
import {
  StorageManager,
  type SqliteStorageOptions,
  type StandaloneStorageHandle,
  type StorageBackendOpenContext,
  type StorageFormatRegistration,
} from '@hi-harness/storage';
import { createSqliteV2Backend, type SqliteV2Backend } from './backend.js';
import {
  cleanupAbandonedStagingDirectories,
  migrateSqliteV1ToV2,
  migrateSqliteV2ToV2,
  SQLITE_V1_LATEST_SCHEMA_VERSION,
} from './migrator/index.js';

export { SQLITE_V1_LATEST_SCHEMA_VERSION, SQLITE_V2_SCHEMA_VERSION };
export {
  computeAgentDirName,
  SqliteV2Layout,
  type SqliteV2LayoutOptions,
  type SqliteV2LayoutStats,
} from './layout.js';
export {
  createSqliteV2Backend,
  type SqliteV2Backend,
  type SqliteV2BackendOptions,
} from './backend.js';
export {
  applySqliteV1Migrations,
  assertMigrationTargetAllowed,
  assertSafeMigrationPaths,
  cleanupAbandonedStagingDirectories,
  createStagingDirectory,
  migrateSqliteV1ToV2,
  migrateSqliteV2ToV2,
  readSqliteV2Metadata,
  SQLITE_V2_META_FILENAME,
  STAGING_DIR_PREFIX,
  withMigrationStaging,
  writeSqliteV2Metadata,
  type ResolvedMigrationPaths,
  type SqliteV1ToV2MigrationOptions,
  type SqliteV2Metadata,
  type SqliteV2MigrationMethod,
  type SqliteV2MigrationMode,
  type SqliteV2MigrationPhase,
  type SqliteV2MigrationProgress,
  type SqliteV2MigrationQuarantineSummary,
  type SqliteV2MigrationResult,
  type SqliteV2MigrationSourceKind,
  type SqliteV2ToV2MigrationOptions,
} from './migrator/index.js';

export interface SqliteV2FormatRegistration extends StorageFormatRegistration {
  readonly format: 'sqlite';
  readonly formatVersion: 2;
  readonly type: 'standard';
  readonly displayName: string;
  readonly formatComment: string;
  readonly create: (context: StorageBackendOpenContext) => Promise<SqliteV2Backend>;
}

async function openSqliteV2FromContext(
  context: StorageBackendOpenContext,
): Promise<SqliteV2Backend> {
  const synchronous =
    context.options?.['synchronous'] === 'NORMAL' || context.options?.['synchronous'] === 'FULL'
      ? context.options['synchronous']
      : undefined;
  const busyTimeoutMs =
    typeof context.options?.['busyTimeoutMs'] === 'number'
      ? context.options['busyTimeoutMs']
      : undefined;

  return createSqliteV2Backend({
    id: context.instanceId,
    rootDir: context.rootDir,
    ...(context.exclusive !== undefined ? { exclusive: context.exclusive } : {}),
    ...(context.existingOnly !== undefined ? { existingOnly: context.existingOnly } : {}),
    ...(synchronous !== undefined ? { synchronous } : {}),
    ...(busyTimeoutMs !== undefined ? { busyTimeoutMs } : {}),
  });
}

const DEFAULT_STANDALONE_V2_ID = 'standard-sqlite-v2-001';

function resolveStandaloneRootDir(targetPath: string): string {
  const resolved = path.resolve(targetPath);
  return resolved.endsWith('.sqlite') ? `${resolved.slice(0, -'.sqlite'.length)}.v2` : resolved;
}

/**
 * Opens a standalone SQLite v2 (1+3N) `StorageManager` handle via
 * `StorageManager.openStandalone`. When given `{ dataRoot }` without an explicit
 * `databasePath`, persists `db/db.json` so subsequent `startRuntimeService` boots
 * reopen the exact same instance.
 */
export async function openSqliteStorage(
  options: SqliteStorageOptions | string,
): Promise<StandaloneStorageHandle> {
  const isString = typeof options === 'string';
  const exclusive = isString ? true : (options.exclusive ?? false);
  let rootDir: string;
  let layoutPath: string | undefined;

  if (isString) {
    rootDir = resolveStandaloneRootDir(options);
  } else if (options.databasePath) {
    rootDir = resolveStandaloneRootDir(options.databasePath);
  } else {
    const dbRoot = path.join(path.resolve(options.dataRoot), 'db');
    rootDir = path.join(dbRoot, 'instances', DEFAULT_STANDALONE_V2_ID);
    layoutPath = path.join(dbRoot, 'db.json');
  }

  const existed = await isLocalRegularFile(path.join(rootDir, 'shared.sqlite'));
  const backend = await createSqliteV2Backend({
    id: DEFAULT_STANDALONE_V2_ID,
    rootDir,
    exclusive,
  });

  try {
    return await StorageManager.openStandalone({
      backend,
      id: DEFAULT_STANDALONE_V2_ID,
      format: 'sqlite',
      formatVersion: 2,
      config: { rootDir },
      ...(layoutPath ? { layoutPath, persistInitialLayout: true } : {}),
      exclusive,
      databasePath: rootDir,
      schemaVersion: SQLITE_V2_SCHEMA_VERSION,
      startup: existed ? 'ready' : 'initialized',
    });
  } catch (error) {
    await backend.close().catch(() => undefined);
    throw error;
  }
}

export const sqliteV2FormatRegistration: SqliteV2FormatRegistration = {
  format: 'sqlite',
  formatVersion: 2,
  type: 'standard',
  displayName: 'SQLite v2',
  formatComment: 'SQLite v2 (1+3N per-PA split)',
  create: openSqliteV2FromContext,
  factory: {
    open: openSqliteV2FromContext,
  },
};

export const manifest: PluginManifest & { kind: 'storage' } = {
  id: 'storage-sqlite',
  kind: 'storage',
  version: '0.1.0',
  contractVersion: 1,
  implementation: 'implemented',
  name: 'SQLite Storage',
  description: 'SQLite v2 1+3N per-PA split storage backend with encapsulated offline migrator.',
};

export const sqliteStoragePlugin: StoragePluginDefinition = {
  manifest,
  storageFormat: sqliteV2FormatRegistration,
  migrateFromV1: migrateSqliteV1ToV2,
  migrateFromV2: migrateSqliteV2ToV2,
  cleanupAbandonedStaging: cleanupAbandonedStagingDirectories,
};

export default sqliteStoragePlugin;
