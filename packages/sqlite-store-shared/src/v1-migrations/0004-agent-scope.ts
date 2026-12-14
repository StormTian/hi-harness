import type { DatabaseSync } from 'node:sqlite';
import { assertDataScope } from '@hi-harness/contracts';
import type { SqliteStorageOptions } from '@hi-harness/storage';
import { createLogger } from '@hi-harness/observability';

/** Runs inside migrate's transaction; ambiguous legacy ownership aborts without changing data. */
export const agentScopeMigration = {
  version: 4,
  name: 'tenant-account-agent',
  sql: '',
  apply(
    db: DatabaseSync,
    options?: Pick<SqliteStorageOptions, 'legacyScope' | 'legacyWorkspaceId'>,
  ) {
    const oldRecords = db.prepare('SELECT * FROM records').all();
    const oldGoals = db.prepare('SELECT goal_id, tenant_id, workspace_id FROM goals').all();
    if (oldRecords.length || oldGoals.length) {
      if (!options?.legacyScope || !options.legacyWorkspaceId)
        throw new Error('Legacy database requires explicit legacyScope and legacyWorkspaceId');
      assertDataScope(options.legacyScope);
      if (
        oldRecords.some(
          (r) =>
            r['tenant'] !== options.legacyScope!.tenantId ||
            r['workspace'] !== options.legacyWorkspaceId,
        ) ||
        oldGoals.some(
          (r) =>
            r['tenant_id'] !== options.legacyScope!.tenantId ||
            r['workspace_id'] !== options.legacyWorkspaceId,
        )
      )
        throw new Error('Legacy database contains multiple ownership scopes; migrate separately');
    }
    db.exec(`ALTER TABLE records RENAME TO legacy_records;
      CREATE TABLE records (
        tenant TEXT NOT NULL, account TEXT NOT NULL, agent TEXT NOT NULL,
        collection TEXT NOT NULL, id TEXT NOT NULL, revision INTEGER NOT NULL, value TEXT NOT NULL,
        PRIMARY KEY(tenant,account,agent,collection,id)
      ) STRICT;
      DROP INDEX goals_scope_id;
      ALTER TABLE goals ADD COLUMN account_id TEXT NOT NULL DEFAULT '';
      ALTER TABLE goals ADD COLUMN agent_id TEXT NOT NULL DEFAULT '';
      ALTER TABLE goals DROP COLUMN workspace_id;
      CREATE INDEX goals_scope_id ON goals(tenant_id,account_id,agent_id,goal_id);`);
    const insert = db.prepare('INSERT INTO records VALUES (?,?,?,?,?,?,?)');
    for (const row of oldRecords)
      insert.run(
        options!.legacyScope!.tenantId,
        options!.legacyScope!.accountId,
        options!.legacyScope!.agentId,
        row['collection']!,
        row['id']!,
        row['revision']!,
        row['value']!,
      );
    if (oldGoals.length)
      db.prepare('UPDATE goals SET account_id=?,agent_id=?').run(
        options!.legacyScope!.accountId,
        options!.legacyScope!.agentId,
      );
    if (db.prepare("SELECT name FROM sqlite_master WHERE name='hh_records_v2'").get()) {
      // The old gateway schema already carries account and Agent. A workspace collision fails
      // the unique constraint and rolls back the entire migration, rather than merging owners.
      for (const row of db.prepare('SELECT * FROM hh_records_v2').all()) {
        if (!row['tenant'] || !row['account']) throw new Error('Invalid legacy record scope');
        insert.run(
          row['tenant']!,
          row['account']!,
          row['agent']!,
          row['collection']!,
          row['id']!,
          row['revision']!,
          row['value']!,
        );
      }
      db.exec('DROP TABLE hh_records_v2');
    }
    if (
      db.prepare("SELECT name FROM sqlite_master WHERE name='hh_records'").get() &&
      Number(db.prepare('SELECT count(*) AS n FROM hh_records').get()!['n'])
    )
      createLogger('storage').warn('storage.legacy_records_unmapped');
    db.exec('DROP TABLE legacy_records');
  },
};
