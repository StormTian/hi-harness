import { originalConversationMigration } from './0038-original-conversation.js';
import { wikiManualObservationsMigration } from './0036-wiki-manual-observations.js';
import { wikiEvidenceMigration } from './0037-wiki-evidence.js';
import { localGuestMigration } from './0035-local-guest.js';
import { followupDraftsMigration } from './0034-followup-drafts.js';
import { accountAvatarsMigration } from './0032-account-avatars.js';
import { eventQueuesMigration } from './0031-event-queues.js';
import { modelUsageSourceMigration } from './0030-model-usage-source.js';
import type { DatabaseSync } from 'node:sqlite';
import type { SqliteStorageHandle, SqliteStorageOptions } from '@hi-harness/storage';
import { initialMigration } from './0001-initial.js';
import { goalsMigration } from './0002-goals.js';

import { eventsMigration } from './0003-events.js';
import { agentScopeMigration } from './0004-agent-scope.js';
import { accountsMigration } from './0005-accounts.js';
import { accountProfilesMigration } from './0006-account-profiles.js';
import { externalAccountsMigration } from './0007-external-accounts.js';
import { eventTimeIndexMigration } from './0008-event-time-index.js';
import { progressMigration } from './0009-progress.js';
import { goalUpdatesMigration } from './0010-goal-updates.js';
import { taskWorkerMigration } from './0011-task-worker.js';
import { progressPublishedMigration } from './0012-progress-published.js';
import { progressReportsMigration } from './0013-progress-reports.js';
import { eventSourceTimeIndexMigration } from './0014-event-source-time-index.js';
import { taskDueMigration } from './0015-task-due.js';
import { memoryMigration } from './0016-memory.js';
import { memoryTypeMigration } from './0017-memory-type.js';
import { memoryLinksMigration } from './0018-memory-links.js';
import { recentMemoryMigration } from './0019-recent-memory.js';
import { recentJsonlMigration } from './0020-recent-jsonl.js';
import { memoryGraphSettingsMigration } from './0021-memory-graph-settings.js';
import { schedulerTimingMigration } from './0025-scheduler-timing.js';

import { modelUsageMigration } from './0022-model-usage.js';
import { taskConfirmationMigration } from './0023-task-confirmation.js';
import { taskLifecycleMigration } from './0024-task-lifecycle.js';

import { wikiBrowseMigration } from './0026-wiki-browse.js';

import { conversationRowsMigration } from './0027-conversation-rows.js';

import { diagnosticTimeMigration } from './0028-diagnostic-time.js';
import { outputIndexMigration } from './0029-output-index.js';
import { promptObservationMigration } from './0033-prompt-observation.js';

const migrations = [
  initialMigration,
  goalsMigration,
  eventsMigration,
  agentScopeMigration,
  accountsMigration,
  accountProfilesMigration,
  externalAccountsMigration,
  eventTimeIndexMigration,
  progressMigration,
  goalUpdatesMigration,
  taskWorkerMigration,
  progressPublishedMigration,
  progressReportsMigration,
  eventSourceTimeIndexMigration,
  taskDueMigration,
  memoryMigration,
  memoryTypeMigration,
  memoryLinksMigration,
  recentMemoryMigration,
  recentJsonlMigration,
  memoryGraphSettingsMigration,
  modelUsageMigration,
  taskConfirmationMigration,
  taskLifecycleMigration,
  schedulerTimingMigration,
  wikiBrowseMigration,
  conversationRowsMigration,
  diagnosticTimeMigration,
  outputIndexMigration,
  modelUsageSourceMigration,
  eventQueuesMigration,
  accountAvatarsMigration,
  promptObservationMigration,
  followupDraftsMigration,
  localGuestMigration,
  wikiManualObservationsMigration,
  wikiEvidenceMigration,
  originalConversationMigration,
];
export const SQLITE_V1_LATEST_SCHEMA_VERSION = migrations.length;
const latestVersion = SQLITE_V1_LATEST_SCHEMA_VERSION;

export type SqliteV1MigrationOptions = Pick<
  SqliteStorageOptions,
  'legacyScope' | 'legacyWorkspaceId'
>;

export function applySqliteV1Migrations(
  database: DatabaseSync,
  options?: SqliteV1MigrationOptions,
): Pick<SqliteStorageHandle, 'schemaVersion' | 'startup'> {
  // 检查和迁移共用写事务，避免并发初始化竞争。
  database.exec('PRAGMA busy_timeout = 5000; BEGIN IMMEDIATE;');
  try {
    const version = Number(database.prepare('PRAGMA user_version').get()?.['user_version']);
    if (version < 0 || version > latestVersion) {
      throw new Error(`Unsupported SQLite schema version: ${version}`);
    }
    // The unpublished Memory branch occupied v12–16 before the release migrations landed.
    if (
      version >= progressPublishedMigration.version &&
      database
        .prepare('SELECT name FROM schema_migrations WHERE version = ?')
        .get(progressPublishedMigration.version)?.['name'] === memoryMigration.name
    ) {
      throw new Error('Unsupported SQLite schema: unpublished Memory preview');
    }
    // The earlier items preview used v9 for Task before the other schema assigned v9 to Progress.
    const previewTask =
      version === progressMigration.version &&
      database
        .prepare('UPDATE schema_migrations SET version = ? WHERE version = ? AND name = ?')
        .run(taskWorkerMigration.version, version, taskWorkerMigration.name).changes === 1;
    // 本任务的早期预览占用了 v14；保留已有时间列和内容，只移动登记并补建来源索引。
    const previewTaskDue =
      version === eventSourceTimeIndexMigration.version &&
      database
        .prepare('UPDATE schema_migrations SET version = ? WHERE version = ? AND name = ?')
        .run(taskDueMigration.version, version, taskDueMigration.name).changes === 1;
    // Installed Task previews used v22/v23 before release assigned v22 to model usage.
    const previewConfirmation =
      (version === 22 || version === 23) &&
      database.prepare('SELECT name FROM schema_migrations WHERE version = 22').get()?.['name'] ===
        taskConfirmationMigration.name;
    const previewLifecycle = previewConfirmation && version === 23;
    if (previewLifecycle) {
      const moved = database
        .prepare('UPDATE schema_migrations SET version = ? WHERE version = 23 AND name = ?')
        .run(taskLifecycleMigration.version, taskLifecycleMigration.name);
      if (moved.changes !== 1) throw new Error('Unsupported SQLite Task preview migration');
    }
    if (previewConfirmation) {
      database
        .prepare('UPDATE schema_migrations SET version = ? WHERE version = 22 AND name = ?')
        .run(taskConfirmationMigration.version, taskConfirmationMigration.name);
    }
    // This feature previously shipped the output index as v28 on development databases.
    const previewOutput =
      version === diagnosticTimeMigration.version &&
      database
        .prepare('UPDATE schema_migrations SET version = ? WHERE version = ? AND name = ?')
        .run(outputIndexMigration.version, version, outputIndexMigration.name).changes === 1;
    // Prompt retention previews occupied v30 and v32 before the corresponding release migrations.
    const previewPromptObservation =
      (version === modelUsageSourceMigration.version ||
        version === accountAvatarsMigration.version) &&
      database
        .prepare('UPDATE schema_migrations SET version = ? WHERE version = ? AND name = ?')
        .run(promptObservationMigration.version, version, promptObservationMigration.name)
        .changes === 1;
    const appliedVersion = previewConfirmation
      ? modelUsageMigration.version - 1
      : previewTask || previewTaskDue || previewOutput || previewPromptObservation
        ? version - 1
        : version;
    for (const migration of migrations) {
      if (migration.version <= appliedVersion) continue;
      if (
        (previewOutput && migration === outputIndexMigration) ||
        (previewPromptObservation && migration === promptObservationMigration) ||
        (previewTask && migration === taskWorkerMigration) ||
        (previewTaskDue && migration === taskDueMigration) ||
        (previewConfirmation && migration === taskConfirmationMigration) ||
        (previewLifecycle && migration === taskLifecycleMigration)
      ) {
        database.exec(`PRAGMA user_version = ${migration.version}`);
        continue;
      }
      database.exec(migration.sql);
      if ('apply' in migration) migration.apply(database, options);
      database
        .prepare('INSERT INTO schema_migrations(version, name, applied_at) VALUES (?, ?, ?)')
        .run(migration.version, migration.name, new Date().toISOString());
      database.exec(`PRAGMA user_version = ${migration.version}`);
    }
    // Some installations recorded these schema versions before all indexes existed.
    if (version >= conversationRowsMigration.version) database.exec(conversationRowsMigration.sql);
    if (version >= eventQueuesMigration.version) database.exec(eventQueuesMigration.sql);
    database.exec('COMMIT');
    return {
      schemaVersion: latestVersion,
      startup: version === 0 ? 'initialized' : version < latestVersion ? 'migrated' : 'ready',
    };
  } catch (error) {
    // SQLite 可能已因写入失败自动回滚。
    if (database.isTransaction) database.exec('ROLLBACK');
    throw error;
  }
}
