export {
  configureSqliteConnection,
  readDataVersion,
  runQuickCheck,
  type SqliteConnectionOptions,
} from './pragma.js';
export {
  assertSqlIdentifier,
  diagnosticPredicatesFor,
  dropOutputIndexTriggersSql,
  MIGRATION_QUARANTINE_TABLE_SQL,
  outputIndexTriggersSql,
  PA_EVENTS_INDEX_STATEMENTS,
  PA_EVENTS_INDEXES_SQL,
  PA_EVENTS_SCHEMA_SQL,
  PA_EVENTS_TABLES_SQL,
  PA_MAIN_INDEX_STATEMENTS,
  PA_MAIN_INDEXES_SQL,
  PA_MAIN_RUNTIME_INDEX_STATEMENTS,
  PA_MAIN_SCHEMA_SQL,
  PA_MAIN_TABLES_SQL,
  ORIGINAL_CONVERSATION_INDEX_SQL,
  PROGRESS_FEED_TIME_INDEX_SQL,
  PROGRESS_META_TASK_INDEX_SQL,
  PA_MEMORY_INDEX_STATEMENTS,
  PA_MEMORY_INDEXES_SQL,
  PA_MEMORY_SCHEMA_SQL,
  PA_MEMORY_TABLES_SQL,
  seedOutputIndexSql,
  SHARED_INDEX_STATEMENTS,
  SHARED_INDEXES_SQL,
  SHARED_SCHEMA_SQL,
  SHARED_TABLES_SQL,
  SQLITE_V2_SCHEMA_VERSION,
  UNIFIED_SCHEMA_SQL,
} from './schema.js';
export { clearStatementCache, prepareCached } from './stmt-cache.js';
export * from './readers/index.js';
export {
  applyMutationBatchesToSqlite,
  applyMutationBatchToSqlite,
  type SqliteWriteOptions,
} from './writer.js';
export {
  applySqliteV1Migrations,
  SQLITE_V1_LATEST_SCHEMA_VERSION,
  type SqliteV1MigrationOptions,
} from './v1-migrations/index.js';
