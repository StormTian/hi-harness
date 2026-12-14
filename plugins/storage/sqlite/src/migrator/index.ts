export {
  readSqliteV2Metadata,
  SQLITE_V2_META_FILENAME,
  writeSqliteV2Metadata,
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
} from './types.js';
export {
  assertMigrationTargetAllowed,
  assertSafeMigrationPaths,
  cleanupAbandonedStagingDirectories,
  createStagingDirectory,
  STAGING_DIR_PREFIX,
  withMigrationStaging,
  type ResolvedMigrationPaths,
} from './safety.js';
export {
  applySqliteV1Migrations,
  SQLITE_V1_LATEST_SCHEMA_VERSION,
  type SqliteV1MigrationOptions,
} from '@hi-harness/sqlite-store-shared';
export { migrateSqliteV1ToV2 } from './v1-to-v2.js';
export { migrateSqliteV2ToV2 } from './v2-to-v2.js';
