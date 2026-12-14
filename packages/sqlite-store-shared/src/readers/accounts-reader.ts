import { prepareCached } from '../stmt-cache.js';
import type { DatabaseSync } from 'node:sqlite';
import type { AccountBackendReader, StoredAccount } from '@hi-harness/storage';
import { assertSqlIdentifier } from '../schema.js';

const ACCOUNT_COLUMNS = `tenant_id AS tenantId, account_id AS accountId, username,
  password_hash AS passwordHash, external_provider AS externalProvider,
  external_subject AS externalSubject, created_at AS createdAt`;

/**
 * Checks whether a single SQLite database contains non-initial user/business data
 * owned by `(tenantId, accountId)`. Works on both unified v1 DBs and individual v2 files.
 */
export function hasLocalDataInDatabase(
  db: DatabaseSync,
  tenantId: string,
  accountId: string,
  recordTable = 'records',
): boolean {
  const table = assertSqlIdentifier(recordTable, 'record table');
  const keys = [tenantId, accountId];

  const hasRecordsTable = prepareCached(
    db,
    "SELECT 1 FROM sqlite_schema WHERE type='table' AND name=?",
  ).get(table);

  if (hasRecordsTable) {
    const records = prepareCached(
      db,
      `SELECT 1 FROM ${table} r WHERE tenant=? AND account=? AND (
      (agent='' AND collection='agent_directory_v1' AND id='directory' AND revision=1)
      OR (agent='' AND collection='background-budget' AND id='account' AND revision=1)
      OR (agent='default' AND (
        (collection='conversation-views' AND revision=1 AND json_extract(value,'$.title')='主聊'
          AND json_extract(value,'$.purpose') IS NULL)
        OR (collection='conversation-changes' AND json_extract(value,'$.type')='conversation.created'
          AND id='0000000000000001')
        OR (collection='conversation-control' AND ((id='main' AND json_extract(value,'$.cursor')<=1) OR (id='native-run-bodies' AND revision=1)))
        OR (collection='event_storage' AND id IN ('window-v1','inbox-v1') AND value='{"version":1}')
        OR (collection='memory-processing' AND id='current' AND NOT EXISTS
          (SELECT 1 FROM json_each(r.value,'$.conversations') WHERE json_extract(json_each.value,'$.lastSeq')>0))
        OR collection='default-schedules'
        OR (collection='schedules' AND revision=1 AND EXISTS
          (SELECT 1 FROM ${table} d WHERE d.tenant=r.tenant AND d.account=r.account AND d.agent=r.agent
            AND d.collection='default-schedules' AND json_extract(d.value,'$.scheduleId')=r.id))
      ))
    ) IS NOT TRUE LIMIT 1`,
    ).get(...keys);
    if (records) return true;
  }

  const ownedTables = prepareCached(
    db,
    `SELECT s.name, group_concat(c.name) AS cols FROM sqlite_schema s,
      pragma_table_info(s.name) c WHERE s.type='table' AND c.name IN ('tenant','account','tenant_id','account_id')
      AND s.name NOT IN (?,'accounts','account_profiles','account_sessions','local_guest_spaces','output_index','output_index_scopes')
      GROUP BY s.name`,
  ).all(table);

  for (const { name, cols } of ownedTables) {
    const columns = String(cols).split(',');
    const pair =
      columns.includes('tenant') && columns.includes('account')
        ? ['tenant', 'account']
        : columns.includes('tenant_id') && columns.includes('account_id')
          ? ['tenant_id', 'account_id']
          : undefined;
    if (
      pair &&
      prepareCached(
        db,
        `SELECT 1 FROM "${String(name).replaceAll('"', '""')}" WHERE ${pair[0]}=? AND ${pair[1]}=? LIMIT 1`,
      ).get(...keys)
    ) {
      return true;
    }
  }

  return false;
}

export interface SqliteAccountsReaderOptions {
  readonly recordTable?: string;
  /**
   * Optional provider returning additional per-PA databases (main/events/memory)
   * for `(tenantId, accountId)` so `hasLocalData` checks across all `1+3N` files in SQLite v2.
   */
  readonly listAccountDatabases?: (
    tenantId: string,
    accountId: string,
  ) => readonly DatabaseSync[] | Promise<readonly DatabaseSync[]>;
}

function toStoredAccount(row: Record<string, unknown> | undefined): StoredAccount | null {
  if (!row) return null;
  return {
    tenantId: String(row['tenantId']),
    accountId: String(row['accountId']),
    username: String(row['username']),
    passwordHash: row['passwordHash'] === null ? null : String(row['passwordHash']),
    externalProvider: row['externalProvider'] === null ? null : String(row['externalProvider']),
    externalSubject: row['externalSubject'] === null ? null : String(row['externalSubject']),
    createdAt: String(row['createdAt']),
  };
}

/**
 * Shared SQLite `AccountBackendReader` parameterized by `DatabaseSync` (`shared.sqlite` or unified v1 DB).
 */
export function createSqliteAccountsReader(
  dbOrGetter: DatabaseSync | (() => DatabaseSync),
  options: SqliteAccountsReaderOptions = {},
): AccountBackendReader {
  const table = assertSqlIdentifier(options.recordTable ?? 'records', 'record table');
  const getDb = typeof dbOrGetter === 'function' ? dbOrGetter : () => dbOrGetter;

  return {
    async currentGuestId(tenantId: string): Promise<string> {
      const row = prepareCached(
        getDb(),
        'SELECT account_id FROM local_guest_spaces WHERE tenant_id=?',
      ).get(tenantId);
      return row ? String(row['account_id']) : 'local-user';
    },

    async find(username: string): Promise<StoredAccount | null> {
      const row = prepareCached(
        getDb(),
        `SELECT ${ACCOUNT_COLUMNS} FROM accounts WHERE username = ?`,
      ).get(username);
      return toStoredAccount(row);
    },

    async findExternal(provider: string, subject: string): Promise<StoredAccount | null> {
      const row = prepareCached(
        getDb(),
        `SELECT ${ACCOUNT_COLUMNS} FROM accounts WHERE external_provider = ? AND external_subject = ?`,
      ).get(provider, subject);
      return toStoredAccount(row);
    },

    async get(tenantId: string, accountId: string): Promise<StoredAccount | null> {
      const row = prepareCached(
        getDb(),
        `SELECT ${ACCOUNT_COLUMNS} FROM accounts WHERE tenant_id = ? AND account_id = ?`,
      ).get(tenantId, accountId);
      return toStoredAccount(row);
    },

    async list(): Promise<StoredAccount[]> {
      return prepareCached(
        getDb(),
        `SELECT ${ACCOUNT_COLUMNS} FROM accounts ORDER BY created_at, account_id`,
      )
        .all()
        .map((row) => toStoredAccount(row)!);
    },

    async displayName(tenantId: string, accountId: string): Promise<string | null> {
      const row = prepareCached(
        getDb(),
        'SELECT display_name FROM account_profiles WHERE tenant_id = ? AND account_id = ?',
      ).get(tenantId, accountId);
      return row ? String(row['display_name']) : null;
    },

    async avatarDataUrl(tenantId: string, accountId: string): Promise<string | null> {
      const row = prepareCached(
        getDb(),
        'SELECT data_url FROM account_avatars WHERE tenant_id = ? AND account_id = ?',
      ).get(tenantId, accountId);
      return row ? String(row['data_url']) : null;
    },

    async session(tokenHash: string, now: string): Promise<StoredAccount | null> {
      const row = prepareCached(
        getDb(),
        `SELECT ${ACCOUNT_COLUMNS} FROM accounts WHERE (tenant_id, account_id) IN
        (SELECT tenant_id, account_id FROM account_sessions WHERE token_hash = ? AND expires_at > ?)`,
      ).get(tokenHash, now);
      return toStoredAccount(row);
    },

    async hasLocalData(tenantId: string, accountId: string): Promise<boolean> {
      if (hasLocalDataInDatabase(getDb(), tenantId, accountId, table)) {
        return true;
      }
      if (options.listAccountDatabases) {
        const extraDbs = await options.listAccountDatabases(tenantId, accountId);
        for (const extraDb of extraDbs) {
          if (hasLocalDataInDatabase(extraDb, tenantId, accountId, table)) {
            return true;
          }
        }
      }
      return false;
    },
  };
}
