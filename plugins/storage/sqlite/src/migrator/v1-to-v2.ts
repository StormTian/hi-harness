import path from 'node:path';
import { backup, DatabaseSync, type SQLInputValue } from 'node:sqlite';
import {
  ApplicationError,
  assertAccountScope,
  assertDataScope,
  type DataScope,
} from '@hi-harness/contracts';
import { getLocalFileSizeBytes, isLocalRegularFile, removePrivateFile } from '@hi-harness/fs';
import {
  applySqliteV1Migrations,
  assertSqlIdentifier,
  PA_EVENTS_INDEX_STATEMENTS,
  PA_EVENTS_TABLES_SQL,
  PA_MAIN_INDEX_STATEMENTS,
  PA_MAIN_RUNTIME_INDEX_STATEMENTS,
  PA_MAIN_TABLES_SQL,
  PA_MEMORY_INDEX_STATEMENTS,
  PA_MEMORY_TABLES_SQL,
  SHARED_INDEX_STATEMENTS,
  SHARED_TABLES_SQL,
  SQLITE_V1_LATEST_SCHEMA_VERSION,
  SQLITE_V2_SCHEMA_VERSION,
} from '@hi-harness/sqlite-store-shared';
import { computeAgentDirName } from '../layout.js';
import {
  advanceSqliteSequence,
  ALL_AUTHORITATIVE_TABLES,
  assertSufficientDiskSpace,
  assertValidBatchSize,
  buildDeferredIndexes,
  closeQuietly,
  commonTableColumns,
  countTableRows,
  createBulkStagingTargetDb,
  DEFAULT_MIGRATION_BATCH_SIZE,
  DEFAULT_MIGRATION_BUSY_TIMEOUT_MS,
  DERIVED_CHECK_TABLES,
  emitProgress,
  finalizeBulkTargetDb,
  listSqliteObjects,
  listTableColumns,
  openBulkStagingTargetDb,
  openReadOnlySqlite,
  PA_MAIN_AUTHORITATIVE_TABLES,
  PA_MEMORY_AUTHORITATIVE_TABLES,
  readSqliteSequence,
  rebuildPaMainOutputIndex,
  runQuickCheckOnFiles,
  SHARED_AUTHORITATIVE_TABLES,
  SORTED_EVENT_COLLECTIONS,
  toSqliteReadOnlyUri,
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
  writeSqliteV2Metadata,
  type SqliteV1ToV2MigrationOptions,
  type SqliteV2MigrationQuarantineSummary,
  type SqliteV2MigrationResult,
} from './types.js';

const TARGET_V1_SCHEMA_VERSION = SQLITE_V1_LATEST_SCHEMA_VERSION;

interface ScopeSourceTableSpec {
  readonly table: string;
  readonly tenantCol: string;
  readonly accountCol: string;
  readonly agentCol: string;
}

const V1_AGENT_SCOPE_TABLES: readonly ScopeSourceTableSpec[] = [
  { table: 'records', tenantCol: 'tenant', accountCol: 'account', agentCol: 'agent' },
  { table: 'goals', tenantCol: 'tenant_id', accountCol: 'account_id', agentCol: 'agent_id' },
  { table: 'tasks', tenantCol: 'tenant_id', accountCol: 'account_id', agentCol: 'agent_id' },
  {
    table: 'task_confirmation_responses',
    tenantCol: 'tenant_id',
    accountCol: 'account_id',
    agentCol: 'agent_id',
  },
  { table: 'progress', tenantCol: 'tenant_id', accountCol: 'account_id', agentCol: 'agent_id' },
  {
    table: 'progress_legacy',
    tenantCol: 'tenant_id',
    accountCol: 'account_id',
    agentCol: 'agent_id',
  },
  { table: 'model_usage', tenantCol: 'tenant', accountCol: 'account', agentCol: 'agent' },
  {
    table: 'prompt_capture_enabled',
    tenantCol: 'tenant',
    accountCol: 'account',
    agentCol: 'agent',
  },
  { table: 'prompt_captures', tenantCol: 'tenant', accountCol: 'account', agentCol: 'agent' },
  { table: 'memory_documents', tenantCol: 'tenant', accountCol: 'account', agentCol: 'agent' },
  { table: 'memory_operations', tenantCol: 'tenant', accountCol: 'account', agentCol: 'agent' },
  { table: 'memory_chunks', tenantCol: 'tenant', accountCol: 'account', agentCol: 'agent' },
  { table: 'memory_vectors', tenantCol: 'tenant', accountCol: 'account', agentCol: 'agent' },
  { table: 'memory_graph', tenantCol: 'tenant', accountCol: 'account', agentCol: 'agent' },
  { table: 'memory_graph_settings', tenantCol: 'tenant', accountCol: 'account', agentCol: 'agent' },
  { table: 'memory_entity_links', tenantCol: 'tenant', accountCol: 'account', agentCol: 'agent' },
  { table: 'memory_fact_links', tenantCol: 'tenant', accountCol: 'account', agentCol: 'agent' },
  { table: 'memory_jobs', tenantCol: 'tenant', accountCol: 'account', agentCol: 'agent' },
  {
    table: 'memory_extraction_windows',
    tenantCol: 'tenant',
    accountCol: 'account',
    agentCol: 'agent',
  },
  {
    table: 'memory_recent_messages',
    tenantCol: 'tenant',
    accountCol: 'account',
    agentCol: 'agent',
  },
  {
    table: 'memory_recent_jsonl_imports',
    tenantCol: 'tenant',
    accountCol: 'account',
    agentCol: 'agent',
  },
  {
    table: 'memory_recent_jsonl_chunks',
    tenantCol: 'tenant',
    accountCol: 'account',
    agentCol: 'agent',
  },
];

interface QuarantinedRowEntry {
  readonly srcTable: string;
  readonly srcRowid: number | null;
  readonly reason: string;
  readonly rowJson: string;
  readonly quarantinedAt: string;
}

interface V1PreflightScanResult {
  readonly agents: readonly DataScope[];
  readonly sharedAccounts: readonly (readonly [tenantId: string, accountId: string])[];
  readonly quarantinedEntries: readonly QuarantinedRowEntry[];
  readonly quarantinedByTable: Readonly<Record<string, number>>;
  readonly quarantinedRowidsByTable: ReadonlyMap<string, ReadonlySet<number>>;
}

function isValidDataScopeParts(tenant: unknown, account: unknown, agent: unknown): boolean {
  if (typeof tenant !== 'string' || typeof account !== 'string' || typeof agent !== 'string') {
    return false;
  }
  if (!tenant || !account || !agent) return false;
  try {
    assertDataScope({ tenantId: tenant, accountId: account, agentId: agent });
    return true;
  } catch {
    return false;
  }
}

function isValidAccountScopeParts(tenant: unknown, account: unknown): boolean {
  if (typeof tenant !== 'string' || typeof account !== 'string') return false;
  if (!tenant || !account) return false;
  try {
    assertAccountScope({ tenantId: tenant, accountId: account });
    return true;
  } catch {
    return false;
  }
}

function serializeRowJson(row: Record<string, unknown>): string {
  const cleaned: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(row)) {
    if (key === '__src_rowid') continue;
    if (value instanceof Uint8Array) {
      cleaned[key] = Buffer.from(value).toString('base64');
    } else if (typeof value === 'bigint') {
      cleaned[key] = value.toString();
    } else {
      cleaned[key] = value;
    }
  }
  return JSON.stringify(cleaned);
}

/**
 * Inspects a v1 SQLite database inside the caller's read snapshot:
 * 1. Discovers all valid agent scopes and valid shared `(tenant, account)` pairs.
 * 2. Detects invalid-scope rows, orphan FK rows (cascading from invalid-scope parents), and
 *    orphan FTS rows so they can be quarantined into `shared.sqlite:migration_quarantine`
 *    (or fail closed when `strictAnomalies: true`).
 */
function scanV1ScopesAndAnomalies(
  sourceDb: DatabaseSync,
  sourceTables: ReadonlySet<string>,
  quarantinedAt: string,
): V1PreflightScanResult {
  const agentsByDir = new Map<string, DataScope>();
  const sharedAccountMap = new Map<string, readonly [string, string]>();
  const quarantinedEntries: QuarantinedRowEntry[] = [];
  const quarantinedByTable: Record<string, number> = {};
  const quarantinedRowidsByTable = new Map<string, Set<number>>();

  const addAgent = (tenantId: string, accountId: string, agentId: string): void => {
    const scope: DataScope = { tenantId, accountId, agentId };
    const dirName = computeAgentDirName(scope);
    if (!agentsByDir.has(dirName)) {
      agentsByDir.set(dirName, scope);
    }
  };

  const addSharedAccount = (tenantId: string, accountId: string): void => {
    const key = `${tenantId}\0${accountId}`;
    if (!sharedAccountMap.has(key)) {
      sharedAccountMap.set(key, [tenantId, accountId]);
    }
  };

  const quarantineRow = (
    table: string,
    rowidValue: unknown,
    reason: string,
    row: Record<string, unknown>,
  ): boolean => {
    const parsedRowid = rowidValue === null || rowidValue === undefined ? null : Number(rowidValue);
    const rowid = parsedRowid !== null && Number.isSafeInteger(parsedRowid) ? parsedRowid : null;
    let seen = quarantinedRowidsByTable.get(table);
    if (!seen) {
      seen = new Set<number>();
      quarantinedRowidsByTable.set(table, seen);
    }
    if (rowid !== null) {
      if (seen.has(rowid)) return false;
      seen.add(rowid);
    }
    quarantinedEntries.push({
      srcTable: table,
      srcRowid: rowid,
      reason,
      rowJson: serializeRowJson(row),
      quarantinedAt,
    });
    quarantinedByTable[table] = (quarantinedByTable[table] ?? 0) + 1;
    return true;
  };

  const isRowQuarantined = (table: string, rowidValue: unknown): boolean => {
    const seen = quarantinedRowidsByTable.get(table);
    if (!seen || seen.size === 0) return false;
    return seen.has(Number(rowidValue));
  };

  // ------------------------------------------------------------------------
  // 1. Scope discovery & invalid-scope quarantine across all scoped tables
  // ------------------------------------------------------------------------
  if (sourceTables.has('records')) {
    const triples = sourceDb
      .prepare('SELECT DISTINCT tenant, account, agent FROM records')
      .all() as Record<string, unknown>[];
    for (const triple of triples) {
      const tenant = triple['tenant'];
      const account = triple['account'];
      const agent = triple['agent'];
      if (agent === '') {
        if (isValidAccountScopeParts(tenant, account)) {
          addSharedAccount(String(tenant), String(account));
          continue;
        }
      } else if (isValidDataScopeParts(tenant, account, agent)) {
        addAgent(String(tenant), String(account), String(agent));
        continue;
      }
      const badRows = sourceDb
        .prepare(
          'SELECT rowid AS __src_rowid, * FROM records WHERE tenant IS ? AND account IS ? AND agent IS ?',
        )
        .all(
          (tenant ?? null) as SQLInputValue,
          (account ?? null) as SQLInputValue,
          (agent ?? null) as SQLInputValue,
        ) as Record<string, unknown>[];
      for (const row of badRows) {
        quarantineRow('records', row['__src_rowid'], 'invalid_scope', row);
      }
    }
  }

  for (const spec of V1_AGENT_SCOPE_TABLES) {
    if (spec.table === 'records' || !sourceTables.has(spec.table)) continue;
    const triples = sourceDb
      .prepare(
        `SELECT DISTINCT ${spec.tenantCol} AS t, ${spec.accountCol} AS a, ${spec.agentCol} AS g
         FROM ${spec.table}`,
      )
      .all() as Record<string, unknown>[];
    for (const triple of triples) {
      const tenant = triple['t'];
      const account = triple['a'];
      const agent = triple['g'];
      if (isValidDataScopeParts(tenant, account, agent)) {
        addAgent(String(tenant), String(account), String(agent));
        continue;
      }
      const badRows = sourceDb
        .prepare(
          `SELECT rowid AS __src_rowid, * FROM ${spec.table}
           WHERE ${spec.tenantCol} IS ? AND ${spec.accountCol} IS ? AND ${spec.agentCol} IS ?`,
        )
        .all(
          (tenant ?? null) as SQLInputValue,
          (account ?? null) as SQLInputValue,
          (agent ?? null) as SQLInputValue,
        ) as Record<string, unknown>[];
      for (const row of badRows) {
        quarantineRow(spec.table, row['__src_rowid'], 'invalid_scope', row);
      }
    }
  }

  // ------------------------------------------------------------------------
  // 2. Orphan FK detection (cascading from any invalid-scope parents above)
  // ------------------------------------------------------------------------

  // 2a. account_sessions -> accounts
  if (sourceTables.has('account_sessions')) {
    const orphans = sourceTables.has('accounts')
      ? (sourceDb
          .prepare(
            `SELECT s.rowid AS __src_rowid, s.*
             FROM account_sessions s
             LEFT JOIN accounts a ON a.tenant_id = s.tenant_id AND a.account_id = s.account_id
             WHERE a.account_id IS NULL`,
          )
          .all() as Record<string, unknown>[])
      : (sourceDb.prepare('SELECT rowid AS __src_rowid, * FROM account_sessions').all() as Record<
          string,
          unknown
        >[]);
    for (const row of orphans) {
      quarantineRow('account_sessions', row['__src_rowid'], 'orphan_fk:accounts', row);
    }
  }

  // 2b. account_profiles / account_avatars -> accounts (preserving local guest spaces)
  const guestAccountKeys = new Set<string>();
  if (sourceTables.has('local_guest_spaces')) {
    const guestRows = sourceDb
      .prepare('SELECT tenant_id, account_id FROM local_guest_spaces')
      .all() as Record<string, unknown>[];
    for (const g of guestRows) {
      guestAccountKeys.add(`${String(g['tenant_id'])}\0${String(g['account_id'])}`);
    }
  }
  const isKnownGuestAccount = (tenantId: unknown, accountId: unknown): boolean => {
    const t = String(tenantId ?? '');
    const a = String(accountId ?? '');
    return a === 'local-user' || a.startsWith('guest-') || guestAccountKeys.has(`${t}\0${a}`);
  };
  for (const profileTable of ['account_profiles', 'account_avatars'] as const) {
    if (!sourceTables.has(profileTable) || !sourceTables.has('accounts')) continue;
    const candidates = sourceDb
      .prepare(
        `SELECT p.rowid AS __src_rowid, p.*
         FROM ${profileTable} p
         LEFT JOIN accounts a ON a.tenant_id = p.tenant_id AND a.account_id = p.account_id
         WHERE a.account_id IS NULL`,
      )
      .all() as Record<string, unknown>[];
    for (const row of candidates) {
      if (isKnownGuestAccount(row['tenant_id'], row['account_id'])) continue;
      quarantineRow(profileTable, row['__src_rowid'], 'orphan_fk:accounts', row);
    }
  }

  // 2c. goal_sessions -> goals (must match a non-quarantined goal)
  const quarantinedGoalIds = new Set<string>();
  if (sourceTables.has('goals') && (quarantinedRowidsByTable.get('goals')?.size ?? 0) > 0) {
    for (const rowid of quarantinedRowidsByTable.get('goals')!) {
      const g = sourceDb.prepare('SELECT goal_id FROM goals WHERE rowid = ?').get(rowid);
      if (g?.['goal_id'] != null) quarantinedGoalIds.add(String(g['goal_id']));
    }
  }
  if (sourceTables.has('goal_sessions')) {
    const orphans = sourceTables.has('goals')
      ? (sourceDb
          .prepare(
            `SELECT gs.rowid AS __src_rowid, gs.*
             FROM goal_sessions gs
             LEFT JOIN goals g ON g.goal_id = gs.goal_id
             WHERE g.goal_id IS NULL`,
          )
          .all() as Record<string, unknown>[])
      : (sourceDb.prepare('SELECT rowid AS __src_rowid, * FROM goal_sessions').all() as Record<
          string,
          unknown
        >[]);
    for (const row of orphans) {
      quarantineRow('goal_sessions', row['__src_rowid'], 'orphan_fk:goals', row);
    }
    if (quarantinedGoalIds.size > 0) {
      const stmt = sourceDb.prepare(
        'SELECT rowid AS __src_rowid, * FROM goal_sessions WHERE goal_id = ?',
      );
      for (const gid of quarantinedGoalIds) {
        for (const row of stmt.all(gid) as Record<string, unknown>[]) {
          quarantineRow('goal_sessions', row['__src_rowid'], 'orphan_fk:goals', row);
        }
      }
    }
  }

  // 2d. tasks -> goals (must reference a non-quarantined goal in the SAME agent scope)
  if (sourceTables.has('tasks')) {
    const orphans = sourceTables.has('goals')
      ? (sourceDb
          .prepare(
            `SELECT t.rowid AS __src_rowid, t.*
             FROM tasks t
             LEFT JOIN goals g
               ON g.goal_id = t.goal_id
              AND g.tenant_id = t.tenant_id
              AND g.account_id = t.account_id
              AND g.agent_id = t.agent_id
             WHERE t.goal_id IS NOT NULL AND g.goal_id IS NULL`,
          )
          .all() as Record<string, unknown>[])
      : (sourceDb
          .prepare('SELECT rowid AS __src_rowid, * FROM tasks WHERE goal_id IS NOT NULL')
          .all() as Record<string, unknown>[]);
    for (const row of orphans) {
      quarantineRow('tasks', row['__src_rowid'], 'orphan_fk:goals', row);
    }
    if (quarantinedGoalIds.size > 0) {
      const stmt = sourceDb.prepare('SELECT rowid AS __src_rowid, * FROM tasks WHERE goal_id = ?');
      for (const gid of quarantinedGoalIds) {
        for (const row of stmt.all(gid) as Record<string, unknown>[]) {
          quarantineRow('tasks', row['__src_rowid'], 'orphan_fk:goals', row);
        }
      }
    }
  }

  // 2e. task_confirmation_responses -> tasks (in same agent scope)
  if (sourceTables.has('task_confirmation_responses')) {
    const orphans = sourceTables.has('tasks')
      ? (sourceDb
          .prepare(
            `SELECT r.rowid AS __src_rowid, r.*
             FROM task_confirmation_responses r
             LEFT JOIN tasks t
               ON t.task_id = r.task_id
              AND t.tenant_id = r.tenant_id
              AND t.account_id = r.account_id
              AND t.agent_id = r.agent_id
             WHERE t.task_id IS NULL`,
          )
          .all() as Record<string, unknown>[])
      : (sourceDb
          .prepare('SELECT rowid AS __src_rowid, * FROM task_confirmation_responses')
          .all() as Record<string, unknown>[]);
    for (const row of orphans) {
      quarantineRow('task_confirmation_responses', row['__src_rowid'], 'orphan_fk:tasks', row);
    }
    const quarantinedTaskRowids = quarantinedRowidsByTable.get('tasks');
    if (sourceTables.has('tasks') && quarantinedTaskRowids && quarantinedTaskRowids.size > 0) {
      const findTask = sourceDb.prepare('SELECT task_id FROM tasks WHERE rowid = ?');
      const findResps = sourceDb.prepare(
        'SELECT rowid AS __src_rowid, * FROM task_confirmation_responses WHERE task_id = ?',
      );
      for (const rowid of quarantinedTaskRowids) {
        const t = findTask.get(rowid);
        if (t?.['task_id'] == null) continue;
        for (const row of findResps.all(String(t['task_id'])) as Record<string, unknown>[]) {
          quarantineRow('task_confirmation_responses', row['__src_rowid'], 'orphan_fk:tasks', row);
        }
      }
    }
  }

  // 2f. memory_chunks & memory_vectors -> memory_documents
  const quarantinedDocKeys = new Set<string>();
  if (
    sourceTables.has('memory_documents') &&
    (quarantinedRowidsByTable.get('memory_documents')?.size ?? 0) > 0
  ) {
    const findDoc = sourceDb.prepare(
      'SELECT tenant, account, agent, id FROM memory_documents WHERE rowid = ?',
    );
    for (const rowid of quarantinedRowidsByTable.get('memory_documents')!) {
      const d = findDoc.get(rowid);
      if (d) {
        quarantinedDocKeys.add(
          `${String(d['tenant'])}\0${String(d['account'])}\0${String(d['agent'])}\0${String(d['id'])}`,
        );
      }
    }
  }
  for (const childTable of ['memory_chunks', 'memory_vectors'] as const) {
    if (!sourceTables.has(childTable)) continue;
    const orphans = sourceTables.has('memory_documents')
      ? (sourceDb
          .prepare(
            `SELECT c.rowid AS __src_rowid, c.*
             FROM ${childTable} c
             LEFT JOIN memory_documents d
               ON d.tenant = c.tenant
              AND d.account = c.account
              AND d.agent = c.agent
              AND d.id = c.memory_id
             WHERE d.id IS NULL`,
          )
          .all() as Record<string, unknown>[])
      : (sourceDb.prepare(`SELECT rowid AS __src_rowid, * FROM ${childTable}`).all() as Record<
          string,
          unknown
        >[]);
    for (const row of orphans) {
      quarantineRow(childTable, row['__src_rowid'], 'orphan_fk:memory_documents', row);
    }
    if (quarantinedDocKeys.size > 0) {
      const findChildren = sourceDb.prepare(
        `SELECT rowid AS __src_rowid, * FROM ${childTable}
         WHERE tenant = ? AND account = ? AND agent = ? AND memory_id = ?`,
      );
      for (const composite of quarantinedDocKeys) {
        const [t, a, g, id] = composite.split('\0');
        for (const row of findChildren.all(t!, a!, g!, id!) as Record<string, unknown>[]) {
          quarantineRow(childTable, row['__src_rowid'], 'orphan_fk:memory_documents', row);
        }
      }
    }
  }

  // 2g. memory_recent_messages -> memory_extraction_windows (same agent scope)
  if (sourceTables.has('memory_recent_messages')) {
    const orphans = sourceTables.has('memory_extraction_windows')
      ? (sourceDb
          .prepare(
            `SELECT m.rowid AS __src_rowid, m.*
             FROM memory_recent_messages m
             LEFT JOIN memory_extraction_windows w
               ON w.window_id = m.window_id
              AND w.tenant = m.tenant
              AND w.account = m.account
              AND w.agent = m.agent
             WHERE m.window_id IS NOT NULL AND w.window_id IS NULL`,
          )
          .all() as Record<string, unknown>[])
      : (sourceDb
          .prepare(
            'SELECT rowid AS __src_rowid, * FROM memory_recent_messages WHERE window_id IS NOT NULL',
          )
          .all() as Record<string, unknown>[]);
    for (const row of orphans) {
      quarantineRow(
        'memory_recent_messages',
        row['__src_rowid'],
        'orphan_fk:memory_extraction_windows',
        row,
      );
    }
    const quarantinedWinRowids = quarantinedRowidsByTable.get('memory_extraction_windows');
    if (
      sourceTables.has('memory_extraction_windows') &&
      quarantinedWinRowids &&
      quarantinedWinRowids.size > 0
    ) {
      const findWin = sourceDb.prepare(
        'SELECT window_id FROM memory_extraction_windows WHERE rowid = ?',
      );
      const findMsgs = sourceDb.prepare(
        'SELECT rowid AS __src_rowid, * FROM memory_recent_messages WHERE window_id = ?',
      );
      for (const rowid of quarantinedWinRowids) {
        const w = findWin.get(rowid);
        if (w?.['window_id'] == null) continue;
        for (const row of findMsgs.all(String(w['window_id'])) as Record<string, unknown>[]) {
          quarantineRow(
            'memory_recent_messages',
            row['__src_rowid'],
            'orphan_fk:memory_extraction_windows',
            row,
          );
        }
      }
    }
  }

  // 2h. memory_recent_jsonl_chunks -> memory_recent_jsonl_imports (same agent scope)
  if (sourceTables.has('memory_recent_jsonl_chunks')) {
    const orphans = sourceTables.has('memory_recent_jsonl_imports')
      ? (sourceDb
          .prepare(
            `SELECT c.rowid AS __src_rowid, c.*
             FROM memory_recent_jsonl_chunks c
             LEFT JOIN memory_recent_jsonl_imports i
               ON i.id = c.import_id
              AND i.tenant = c.tenant
              AND i.account = c.account
              AND i.agent = c.agent
             WHERE i.id IS NULL`,
          )
          .all() as Record<string, unknown>[])
      : (sourceDb
          .prepare('SELECT rowid AS __src_rowid, * FROM memory_recent_jsonl_chunks')
          .all() as Record<string, unknown>[]);
    for (const row of orphans) {
      quarantineRow(
        'memory_recent_jsonl_chunks',
        row['__src_rowid'],
        'orphan_fk:memory_recent_jsonl_imports',
        row,
      );
    }
    const quarantinedImpRowids = quarantinedRowidsByTable.get('memory_recent_jsonl_imports');
    if (
      sourceTables.has('memory_recent_jsonl_imports') &&
      quarantinedImpRowids &&
      quarantinedImpRowids.size > 0
    ) {
      const findImp = sourceDb.prepare(
        'SELECT id FROM memory_recent_jsonl_imports WHERE rowid = ?',
      );
      const findChunks = sourceDb.prepare(
        'SELECT rowid AS __src_rowid, * FROM memory_recent_jsonl_chunks WHERE import_id = ?',
      );
      for (const rowid of quarantinedImpRowids) {
        const imp = findImp.get(rowid);
        if (imp?.['id'] == null) continue;
        for (const row of findChunks.all(String(imp['id'])) as Record<string, unknown>[]) {
          quarantineRow(
            'memory_recent_jsonl_chunks',
            row['__src_rowid'],
            'orphan_fk:memory_recent_jsonl_imports',
            row,
          );
        }
      }
    }
  }

  // ------------------------------------------------------------------------
  // 3. Orphan FTS rows (no matching valid base row)
  // ------------------------------------------------------------------------
  const ftsSpecs: ReadonlyArray<{
    readonly ftsTable: 'memory_fts' | 'memory_recent_fts' | 'memory_recent_jsonl_fts';
    readonly baseTable: 'memory_chunks' | 'memory_recent_messages' | 'memory_recent_jsonl_chunks';
    readonly baseIdCol: 'rowid' | 'id' | 'row_id';
  }> = [
    { ftsTable: 'memory_fts', baseTable: 'memory_chunks', baseIdCol: 'rowid' },
    { ftsTable: 'memory_recent_fts', baseTable: 'memory_recent_messages', baseIdCol: 'id' },
    {
      ftsTable: 'memory_recent_jsonl_fts',
      baseTable: 'memory_recent_jsonl_chunks',
      baseIdCol: 'row_id',
    },
  ];

  for (const spec of ftsSpecs) {
    if (!sourceTables.has(spec.ftsTable)) continue;
    if (!sourceTables.has(spec.baseTable)) {
      const allFts = sourceDb
        .prepare(`SELECT rowid AS __src_rowid, * FROM ${spec.ftsTable}`)
        .all() as Record<string, unknown>[];
      for (const row of allFts) {
        quarantineRow(spec.ftsTable, row['__src_rowid'], `orphan_fts:${spec.baseTable}`, row);
      }
      continue;
    }

    const orphans = sourceDb
      .prepare(
        `SELECT f.rowid AS __src_rowid, f.*
         FROM ${spec.ftsTable} f
         LEFT JOIN ${spec.baseTable} b ON b.${spec.baseIdCol} = f.rowid
         WHERE b.${spec.baseIdCol} IS NULL`,
      )
      .all() as Record<string, unknown>[];
    for (const row of orphans) {
      quarantineRow(spec.ftsTable, row['__src_rowid'], `orphan_fts:${spec.baseTable}`, row);
    }

    const quarantinedBaseRowids = quarantinedRowidsByTable.get(spec.baseTable);
    if (quarantinedBaseRowids && quarantinedBaseRowids.size > 0) {
      const findFts = sourceDb.prepare(
        `SELECT rowid AS __src_rowid, * FROM ${spec.ftsTable} WHERE rowid = ?`,
      );
      for (const baseRowid of quarantinedBaseRowids) {
        if (!isRowQuarantined(spec.baseTable, baseRowid)) continue;
        const row = findFts.get(baseRowid) as Record<string, unknown> | undefined;
        if (row) {
          quarantineRow(spec.ftsTable, row['__src_rowid'], `orphan_fts:${spec.baseTable}`, row);
        }
      }
    }
  }

  const agents = [...agentsByDir.entries()]
    .sort(([left], [right]) => (left < right ? -1 : left > right ? 1 : 0))
    .map(([, scope]) => scope);

  const sharedAccounts = [...sharedAccountMap.entries()]
    .sort(([left], [right]) => (left < right ? -1 : left > right ? 1 : 0))
    .map(([, pair]) => pair);

  return {
    agents,
    sharedAccounts,
    quarantinedEntries,
    quarantinedByTable,
    quarantinedRowidsByTable,
  };
}

interface V1SchemaCheckResult {
  readonly needsStagingUpgrade: boolean;
  readonly userVersion: number;
}

function inspectV1SchemaVersion(
  sourceDb: DatabaseSync,
  sourceTables: ReadonlySet<string>,
  options: Pick<SqliteV1ToV2MigrationOptions, 'legacyScope' | 'legacyWorkspaceId'>,
): V1SchemaCheckResult {
  const uvRow = sourceDb.prepare('PRAGMA user_version').get() as
    | Record<string, unknown>
    | undefined;
  const userVersion = Number(uvRow?.['user_version'] ?? 0);

  let migrationTableVersion = 0;
  if (sourceTables.has('schema_migrations')) {
    const row = sourceDb
      .prepare('SELECT COALESCE(MAX(version), 0) AS v FROM schema_migrations')
      .get();
    migrationTableVersion = Number(row?.['v'] ?? 0);
  }

  if (userVersion > TARGET_V1_SCHEMA_VERSION) {
    throw new ApplicationError(
      'invalid_request',
      `storage_v1_schema_upgrade_required (unsupported_legacy_v1_schema_version): source user_version (${userVersion}) > ${TARGET_V1_SCHEMA_VERSION}`,
    );
  }

  if (
    (userVersion >= 1 && userVersion < 4) ||
    (migrationTableVersion >= 1 && migrationTableVersion < 4)
  ) {
    if (!options.legacyScope || !options.legacyWorkspaceId) {
      throw new ApplicationError(
        'invalid_request',
        `storage_v1_schema_upgrade_required (unsupported_legacy_v1_schema_version): pre-v4 legacy database (user_version=${userVersion}, schema_migrations=${migrationTableVersion}) requires explicit legacyScope and legacyWorkspaceId`,
      );
    }
  }

  if (
    userVersion === 0 &&
    migrationTableVersion > 0 &&
    migrationTableVersion < TARGET_V1_SCHEMA_VERSION
  ) {
    throw new ApplicationError(
      'invalid_request',
      `storage_v1_schema_upgrade_required (unsupported_legacy_v1_schema_version): source schema_migrations version (${migrationTableVersion}) < ${TARGET_V1_SCHEMA_VERSION} with unset user_version; upgrade the legacy SQLite v1 database before migrating to v2`,
    );
  }

  if (userVersion >= 1 && userVersion < TARGET_V1_SCHEMA_VERSION) {
    return { needsStagingUpgrade: true, userVersion };
  }

  // Either already current or a minimal synthetic v1 DB without version metadata.
  if (sourceTables.has('goal_progress')) {
    throw new ApplicationError(
      'invalid_request',
      'storage_v1_schema_upgrade_required: legacy goal_progress table requires v1 upgrade before split',
    );
  }
  if (sourceTables.has('progress')) {
    const progressCols = listTableColumns(sourceDb, 'progress');
    if (progressCols.includes('published')) {
      throw new ApplicationError(
        'invalid_request',
        'storage_v1_schema_upgrade_required: legacy progress.published column requires v1 migration 0013 before split',
      );
    }
  }

  return { needsStagingUpgrade: false, userVersion };
}

function attachV1ReadOnly(targetDb: DatabaseSync, sourceFilePath: string): void {
  targetDb.prepare('ATTACH DATABASE ? AS v1').run(toSqliteReadOnlyUri(sourceFilePath));
}

function detachV1Quietly(targetDb: DatabaseSync): void {
  try {
    targetDb.exec('DETACH DATABASE v1;');
  } catch {
    // Ignore if already detached.
  }
}

function populateExcludedRowidsTemp(
  targetDb: DatabaseSync,
  excludedRowids: ReadonlySet<number> | undefined,
): boolean {
  if (!excludedRowids || excludedRowids.size === 0) return false;
  targetDb.exec(
    'CREATE TEMP TABLE IF NOT EXISTS _q_rowids (r INTEGER PRIMARY KEY); DELETE FROM temp._q_rowids;',
  );
  const insert = targetDb.prepare('INSERT INTO temp._q_rowids (r) VALUES (?)');
  targetDb.exec('BEGIN IMMEDIATE');
  try {
    for (const rowid of excludedRowids) {
      insert.run(rowid);
    }
    targetDb.exec('COMMIT');
  } catch (error) {
    if (targetDb.isTransaction) targetDb.exec('ROLLBACK');
    throw error;
  }
  return true;
}

/**
 * Copies `v1.records` into `main.records` for a single `(tenant, account, agent)` scope using
 * primary-key `(collection, id)` keyset pagination (O(log N + chunkSize) per chunk, zero JS row
 * marshalling), yielding to the event loop after every chunk.
 */
async function copyAttachedRecordsChunked(options: {
  readonly targetDb: DatabaseSync;
  readonly columns: readonly string[];
  readonly scope: readonly [tenant: string, account: string, agent: string];
  readonly collectionFilterSql?: string;
  readonly collectionFilterParams?: readonly SQLInputValue[];
  readonly batchSize: number;
  readonly progress: CopyProgressTracker;
  readonly detail: string;
}): Promise<number> {
  const {
    targetDb,
    columns,
    scope,
    collectionFilterSql,
    collectionFilterParams = [],
    batchSize,
    progress,
    detail,
  } = options;
  if (columns.length === 0) return 0;

  const safeCols = columns.map((c) => assertSqlIdentifier(c, 'column name'));
  const colList = safeCols.join(', ');
  const extraFilter = collectionFilterSql ? ` AND ${collectionFilterSql}` : '';

  const firstInsertStmt = targetDb.prepare(
    `INSERT INTO main.records (${colList})
     SELECT ${colList}
     FROM v1.records
     WHERE tenant = ? AND account = ? AND agent = ?${extraFilter}
     ORDER BY collection ASC, id ASC
     LIMIT ?`,
  );
  const nextInsertStmt = targetDb.prepare(
    `INSERT INTO main.records (${colList})
     SELECT ${colList}
     FROM v1.records
     WHERE tenant = ? AND account = ? AND agent = ?${extraFilter}
       AND (collection, id) > (?, ?)
     ORDER BY collection ASC, id ASC
     LIMIT ?`,
  );
  const lastKeyStmt = targetDb.prepare(
    `SELECT collection, id
     FROM main.records
     WHERE tenant = ? AND account = ? AND agent = ?
     ORDER BY collection DESC, id DESC
     LIMIT 1`,
  );

  let copiedTotal = 0;
  let cursor: readonly [string, string] | null = null;

  while (true) {
    progress.signal?.throwIfAborted();
    targetDb.exec('BEGIN IMMEDIATE');
    let changes = 0;
    try {
      const res =
        cursor === null
          ? firstInsertStmt.run(...scope, ...collectionFilterParams, batchSize)
          : nextInsertStmt.run(
              ...scope,
              ...collectionFilterParams,
              cursor[0],
              cursor[1],
              batchSize,
            );
      changes = Number(res.changes ?? 0);
      targetDb.exec('COMMIT');
    } catch (error) {
      if (targetDb.isTransaction) targetDb.exec('ROLLBACK');
      throw error;
    }

    if (changes === 0) break;

    copiedTotal += changes;
    progress.completed += changes;
    emitProgress(progress.onProgress, progress.signal, {
      phase: 'copy',
      completed: progress.completed,
      ...(progress.total !== undefined ? { total: progress.total } : {}),
      detail,
    });
    await yieldToEventLoop();

    if (changes < batchSize) break;

    const lastRow = lastKeyStmt.get(...scope) as Record<string, unknown> | undefined;
    if (!lastRow) break;
    cursor = [String(lastRow['collection']), String(lastRow['id'])];
  }

  return copiedTotal;
}

/**
 * Copies rows from `v1.<sourceTable>` into `main.<targetTable>` in pure-SQL `rowid`-keyset chunks
 * with zero JS row marshalling, optionally skipping quarantined rowids in `temp._q_rowids`.
 */
async function copyAttachedTableChunked(options: {
  readonly targetDb: DatabaseSync;
  readonly table: string;
  readonly columns: readonly string[];
  readonly fromSql?: string;
  readonly rowidExpr?: string;
  readonly selectPrefix?: string;
  readonly whereSql?: string;
  readonly whereParams?: readonly SQLInputValue[];
  readonly excludedRowids?: ReadonlySet<number> | undefined;
  readonly batchSize: number;
  readonly progress: CopyProgressTracker;
  readonly detail: string;
}): Promise<number> {
  const {
    targetDb,
    table,
    columns,
    whereSql,
    whereParams = [],
    excludedRowids,
    batchSize,
    progress,
    detail,
  } = options;
  if (columns.length === 0) return 0;

  const safeTable = assertSqlIdentifier(table, 'table name');
  const safeCols = columns.map((c) => assertSqlIdentifier(c, 'column name'));
  const colList = safeCols.join(', ');
  const prefix = options.selectPrefix ?? '';
  const selectColList = prefix ? safeCols.map((c) => `${prefix}${c}`).join(', ') : colList;
  const fromSql = options.fromSql ?? `v1.${safeTable}`;
  const rowidExpr = options.rowidExpr ?? 'rowid';

  const hasExcluded = populateExcludedRowidsTemp(targetDb, excludedRowids);
  const filterClauses: string[] = [];
  if (whereSql) filterClauses.push(`(${whereSql})`);
  if (hasExcluded) filterClauses.push(`${rowidExpr} NOT IN (SELECT r FROM temp._q_rowids)`);
  const staticWhere = filterClauses.length > 0 ? `${filterClauses.join(' AND ')} AND ` : '';

  const boundStmt = targetDb.prepare(
    `SELECT MAX(r) AS max_rowid, COUNT(*) AS cnt FROM (
       SELECT ${rowidExpr} AS r
       FROM ${fromSql}
       WHERE ${staticWhere}${rowidExpr} > ?
       ORDER BY ${rowidExpr} ASC
       LIMIT ?
     )`,
  );
  const insertStmt = targetDb.prepare(
    `INSERT INTO main.${safeTable} (${colList})
     SELECT ${selectColList}
     FROM ${fromSql}
     WHERE ${staticWhere}${rowidExpr} > ? AND ${rowidExpr} <= ?
     ORDER BY ${rowidExpr} ASC`,
  );

  let copiedTotal = 0;
  let lastRowid = Number.MIN_SAFE_INTEGER;
  let firstChunk = true;

  const firstBoundStmt = targetDb.prepare(
    `SELECT MAX(r) AS max_rowid, COUNT(*) AS cnt FROM (
       SELECT ${rowidExpr} AS r
       FROM ${fromSql}
       WHERE ${filterClauses.length > 0 ? filterClauses.join(' AND ') : '1 = 1'}
       ORDER BY ${rowidExpr} ASC
       LIMIT ?
     )`,
  );
  const firstInsertStmt = targetDb.prepare(
    `INSERT INTO main.${safeTable} (${colList})
     SELECT ${selectColList}
     FROM ${fromSql}
     WHERE ${staticWhere}${rowidExpr} <= ?
     ORDER BY ${rowidExpr} ASC`,
  );

  while (true) {
    progress.signal?.throwIfAborted();
    const bound = (
      firstChunk
        ? firstBoundStmt.get(...whereParams, batchSize)
        : boundStmt.get(...whereParams, lastRowid, batchSize)
    ) as Record<string, unknown> | undefined;
    const cnt = Number(bound?.['cnt'] ?? 0);
    if (cnt === 0) break;
    const maxRowid = Number(bound!['max_rowid']);

    targetDb.exec('BEGIN IMMEDIATE');
    let changes = 0;
    try {
      const res = firstChunk
        ? firstInsertStmt.run(...whereParams, maxRowid)
        : insertStmt.run(...whereParams, lastRowid, maxRowid);
      changes = Number(res.changes ?? 0);
      targetDb.exec('COMMIT');
    } catch (error) {
      if (targetDb.isTransaction) targetDb.exec('ROLLBACK');
      throw error;
    }

    firstChunk = false;
    lastRowid = maxRowid;
    copiedTotal += changes;
    progress.completed += changes;
    emitProgress(progress.onProgress, progress.signal, {
      phase: 'copy',
      completed: progress.completed,
      ...(progress.total !== undefined ? { total: progress.total } : {}),
      detail,
    });
    await yieldToEventLoop();

    if (cnt < batchSize) break;
  }

  return copiedTotal;
}

/**
 * Copies `v1.memory_chunks` (preserving `rowid`) and rebuilds `main.memory_fts` directly in SQL
 * per chunk, preferring JSON `searchTitle`/`searchText` from `value` and falling back to
 * `v1.memory_fts` when absent.
 */
async function copyAttachedMemoryChunksAndFtsChunked(options: {
  readonly targetDb: DatabaseSync;
  readonly scope: readonly [string, string, string];
  readonly sourceHasFts: boolean;
  readonly excludedRowids?: ReadonlySet<number> | undefined;
  readonly batchSize: number;
  readonly progress: CopyProgressTracker;
  readonly detail: string;
}): Promise<number> {
  const { targetDb, scope, sourceHasFts, excludedRowids, batchSize, progress, detail } = options;

  const hasExcluded = populateExcludedRowidsTemp(targetDb, excludedRowids);
  const exclClause = hasExcluded ? ' AND rowid NOT IN (SELECT r FROM temp._q_rowids)' : '';

  const firstBoundStmt = targetDb.prepare(
    `SELECT MAX(r) AS max_rowid, COUNT(*) AS cnt FROM (
       SELECT rowid AS r FROM v1.memory_chunks
       WHERE tenant = ? AND account = ? AND agent = ?${exclClause}
       ORDER BY rowid ASC
       LIMIT ?
     )`,
  );
  const nextBoundStmt = targetDb.prepare(
    `SELECT MAX(r) AS max_rowid, COUNT(*) AS cnt FROM (
       SELECT rowid AS r FROM v1.memory_chunks
       WHERE tenant = ? AND account = ? AND agent = ?${exclClause} AND rowid > ?
       ORDER BY rowid ASC
       LIMIT ?
     )`,
  );

  const firstChunkInsert = targetDb.prepare(
    `INSERT INTO main.memory_chunks (rowid, tenant, account, agent, memory_id, revision, chunk_id, value)
     SELECT rowid, tenant, account, agent, memory_id, revision, chunk_id, value
     FROM v1.memory_chunks
     WHERE tenant = ? AND account = ? AND agent = ?${exclClause} AND rowid <= ?
     ORDER BY rowid ASC`,
  );
  const nextChunkInsert = targetDb.prepare(
    `INSERT INTO main.memory_chunks (rowid, tenant, account, agent, memory_id, revision, chunk_id, value)
     SELECT rowid, tenant, account, agent, memory_id, revision, chunk_id, value
     FROM v1.memory_chunks
     WHERE tenant = ? AND account = ? AND agent = ?${exclClause} AND rowid > ? AND rowid <= ?
     ORDER BY rowid ASC`,
  );

  const buildFtsSql = (rangeClause: string): string =>
    sourceHasFts
      ? `INSERT INTO main.memory_fts (rowid, title_tokens, search_text)
         SELECT
           c.rowid,
           CASE
             WHEN json_valid(c.value) AND json_type(c.value) = 'object'
               AND (json_type(c.value, '$.searchTitle') = 'text' OR json_type(c.value, '$.searchText') = 'text')
             THEN CASE WHEN json_type(c.value, '$.searchTitle') = 'text' THEN json_extract(c.value, '$.searchTitle') ELSE '' END
             ELSE COALESCE(f.title_tokens, '')
           END,
           CASE
             WHEN json_valid(c.value) AND json_type(c.value) = 'object'
               AND (json_type(c.value, '$.searchTitle') = 'text' OR json_type(c.value, '$.searchText') = 'text')
             THEN CASE WHEN json_type(c.value, '$.searchText') = 'text' THEN json_extract(c.value, '$.searchText') ELSE '' END
             ELSE COALESCE(f.search_text, '')
           END
         FROM main.memory_chunks c
         LEFT JOIN v1.memory_fts f ON f.rowid = c.rowid
         WHERE ${rangeClause}`
      : `INSERT INTO main.memory_fts (rowid, title_tokens, search_text)
         SELECT
           c.rowid,
           CASE
             WHEN json_valid(c.value) AND json_type(c.value) = 'object' AND json_type(c.value, '$.searchTitle') = 'text'
             THEN json_extract(c.value, '$.searchTitle')
             ELSE ''
           END,
           CASE
             WHEN json_valid(c.value) AND json_type(c.value) = 'object' AND json_type(c.value, '$.searchText') = 'text'
             THEN json_extract(c.value, '$.searchText')
             ELSE ''
           END
         FROM main.memory_chunks c
         WHERE ${rangeClause}`;

  const firstFtsInsert = targetDb.prepare(buildFtsSql('c.rowid <= ?'));
  const nextFtsInsert = targetDb.prepare(buildFtsSql('c.rowid > ? AND c.rowid <= ?'));

  let copiedTotal = 0;
  let firstChunk = true;
  let lastRowid = Number.MIN_SAFE_INTEGER;

  while (true) {
    progress.signal?.throwIfAborted();
    const bound = (
      firstChunk
        ? firstBoundStmt.get(...scope, batchSize)
        : nextBoundStmt.get(...scope, lastRowid, batchSize)
    ) as Record<string, unknown> | undefined;
    const cnt = Number(bound?.['cnt'] ?? 0);
    if (cnt === 0) break;
    const maxRowid = Number(bound!['max_rowid']);

    targetDb.exec('BEGIN IMMEDIATE');
    let changes = 0;
    try {
      const res = firstChunk
        ? firstChunkInsert.run(...scope, maxRowid)
        : nextChunkInsert.run(...scope, lastRowid, maxRowid);
      changes = Number(res.changes ?? 0);
      if (firstChunk) {
        firstFtsInsert.run(maxRowid);
      } else {
        nextFtsInsert.run(lastRowid, maxRowid);
      }
      targetDb.exec('COMMIT');
    } catch (error) {
      if (targetDb.isTransaction) targetDb.exec('ROLLBACK');
      throw error;
    }

    firstChunk = false;
    lastRowid = maxRowid;
    copiedTotal += changes;
    progress.completed += changes;
    emitProgress(progress.onProgress, progress.signal, {
      phase: 'copy',
      completed: progress.completed,
      ...(progress.total !== undefined ? { total: progress.total } : {}),
      detail,
    });
    await yieldToEventLoop();

    if (cnt < batchSize) break;
  }

  return copiedTotal;
}

/**
 * Copies `memory_recent_messages` or `memory_recent_jsonl_chunks` together with its matching
 * FTS5 index rows in pure-SQL `id`/`row_id`-keyset chunks.
 */
async function copyAttachedRecentWithFtsChunked(options: {
  readonly targetDb: DatabaseSync;
  readonly baseTable: 'memory_recent_messages' | 'memory_recent_jsonl_chunks';
  readonly ftsTable: 'memory_recent_fts' | 'memory_recent_jsonl_fts';
  readonly idColumn: 'id' | 'row_id';
  readonly columns: readonly string[];
  readonly scope: readonly [string, string, string];
  readonly sourceHasFts: boolean;
  readonly excludedRowids?: ReadonlySet<number> | undefined;
  readonly batchSize: number;
  readonly progress: CopyProgressTracker;
  readonly detail: string;
}): Promise<{ readonly copied: number; readonly maxId: number }> {
  const {
    targetDb,
    baseTable,
    ftsTable,
    idColumn,
    columns,
    scope,
    sourceHasFts,
    excludedRowids,
    batchSize,
    progress,
    detail,
  } = options;
  if (columns.length === 0) return { copied: 0, maxId: 0 };

  const safeCols = columns.map((c) => assertSqlIdentifier(c, 'column name'));
  const colList = safeCols.join(', ');
  const hasExcluded = populateExcludedRowidsTemp(targetDb, excludedRowids);
  const exclClause = hasExcluded ? ` AND ${idColumn} NOT IN (SELECT r FROM temp._q_rowids)` : '';

  const firstBoundStmt = targetDb.prepare(
    `SELECT MAX(r) AS max_id, COUNT(*) AS cnt FROM (
       SELECT ${idColumn} AS r FROM v1.${baseTable}
       WHERE tenant = ? AND account = ? AND agent = ?${exclClause}
       ORDER BY ${idColumn} ASC
       LIMIT ?
     )`,
  );
  const nextBoundStmt = targetDb.prepare(
    `SELECT MAX(r) AS max_id, COUNT(*) AS cnt FROM (
       SELECT ${idColumn} AS r FROM v1.${baseTable}
       WHERE tenant = ? AND account = ? AND agent = ?${exclClause} AND ${idColumn} > ?
       ORDER BY ${idColumn} ASC
       LIMIT ?
     )`,
  );

  const firstBaseInsert = targetDb.prepare(
    `INSERT INTO main.${baseTable} (${colList})
     SELECT ${colList}
     FROM v1.${baseTable}
     WHERE tenant = ? AND account = ? AND agent = ?${exclClause} AND ${idColumn} <= ?
     ORDER BY ${idColumn} ASC`,
  );
  const nextBaseInsert = targetDb.prepare(
    `INSERT INTO main.${baseTable} (${colList})
     SELECT ${colList}
     FROM v1.${baseTable}
     WHERE tenant = ? AND account = ? AND agent = ?${exclClause} AND ${idColumn} > ? AND ${idColumn} <= ?
     ORDER BY ${idColumn} ASC`,
  );

  const firstFtsInsert = sourceHasFts
    ? targetDb.prepare(
        `INSERT INTO main.${ftsTable} (rowid, search_text)
         SELECT f.rowid, f.search_text
         FROM v1.${ftsTable} f
         INNER JOIN main.${baseTable} b ON b.${idColumn} = f.rowid
         WHERE b.${idColumn} <= ?`,
      )
    : null;
  const nextFtsInsert = sourceHasFts
    ? targetDb.prepare(
        `INSERT INTO main.${ftsTable} (rowid, search_text)
         SELECT f.rowid, f.search_text
         FROM v1.${ftsTable} f
         INNER JOIN main.${baseTable} b ON b.${idColumn} = f.rowid
         WHERE b.${idColumn} > ? AND b.${idColumn} <= ?`,
      )
    : null;

  let copiedTotal = 0;
  let maxId = 0;
  let firstChunk = true;
  let lastId = Number.MIN_SAFE_INTEGER;

  while (true) {
    progress.signal?.throwIfAborted();
    const bound = (
      firstChunk
        ? firstBoundStmt.get(...scope, batchSize)
        : nextBoundStmt.get(...scope, lastId, batchSize)
    ) as Record<string, unknown> | undefined;
    const cnt = Number(bound?.['cnt'] ?? 0);
    if (cnt === 0) break;
    const upperId = Number(bound!['max_id']);

    targetDb.exec('BEGIN IMMEDIATE');
    let changes = 0;
    try {
      const res = firstChunk
        ? firstBaseInsert.run(...scope, upperId)
        : nextBaseInsert.run(...scope, lastId, upperId);
      changes = Number(res.changes ?? 0);
      if (firstFtsInsert && nextFtsInsert) {
        if (firstChunk) {
          firstFtsInsert.run(upperId);
        } else {
          nextFtsInsert.run(lastId, upperId);
        }
      }
      targetDb.exec('COMMIT');
    } catch (error) {
      if (targetDb.isTransaction) targetDb.exec('ROLLBACK');
      throw error;
    }

    firstChunk = false;
    lastId = upperId;
    if (Number.isSafeInteger(upperId) && upperId > maxId) {
      maxId = upperId;
    }
    copiedTotal += changes;
    progress.completed += changes;
    emitProgress(progress.onProgress, progress.signal, {
      phase: 'copy',
      completed: progress.completed,
      ...(progress.total !== undefined ? { total: progress.total } : {}),
      detail,
    });
    await yieldToEventLoop();

    if (cnt < batchSize) break;
  }

  return { copied: copiedTotal, maxId };
}

/**
 * Offline migrator from legacy single-file SQLite v1 (`pa.sqlite`) to SQLite v2 `1 + 3N`
 * directory layout (`shared.sqlite` + per-PA `pa-main.sqlite`, `pa-events.sqlite`,
 * `pa-memory.sqlite`).
 *
 * Key guarantees:
 * - Source `pa.sqlite` is NEVER modified (older v1 sources auto-upgrade on an isolated staging copy).
 * - Disk-space preflight checks `1.2x source + headroom` before staging.
 * - Legacy anomalies (invalid scopes, orphan FKs, orphan FTS rows) are quarantined into
 *   `shared.sqlite:migration_quarantine` by default (or fail closed with `strictAnomalies: true`).
 * - Bulk-load PRAGMAs + zero-JS-marshalling chunked `ATTACH` copy + deferred index build +
 *   `yieldToEventLoop()` between every chunk/phase keep the event loop responsive for heartbeats.
 * - Verifies `PRAGMA foreign_key_check`, `PRAGMA quick_check`, exact count parity
 *   (`target + quarantined === source`), and bottom-up `syncPrivateDirectoryTree` before publish.
 */
export async function migrateSqliteV1ToV2(
  options: SqliteV1ToV2MigrationOptions,
): Promise<SqliteV2MigrationResult> {
  const mode = options.mode ?? 'initialize';
  const batchSize = assertValidBatchSize(options.batchSize ?? DEFAULT_MIGRATION_BATCH_SIZE);
  const busyTimeoutMs = options.busyTimeoutMs ?? DEFAULT_MIGRATION_BUSY_TIMEOUT_MS;
  const quarantineAnomalies = options.strictAnomalies
    ? false
    : (options.quarantineAnomalies ?? true);
  const signal = options.signal;
  const onProgress = options.onProgress;
  const now = options.now ?? (() => new Date().toISOString());

  signal?.throwIfAborted();

  const { canonicalSource, canonicalTarget } = await assertSafeMigrationPaths(
    options.sourceFilePath,
    options.targetDir,
  );

  if (!(await isLocalRegularFile(canonicalSource))) {
    throw new ApplicationError('not_found', 'storage_migration_source_not_found');
  }

  const sourceSizeBytes =
    (await getLocalFileSizeBytes(canonicalSource)) +
    (await getLocalFileSizeBytes(`${canonicalSource}-wal`)) +
    (await getLocalFileSizeBytes(`${canonicalSource}-journal`));
  await assertSufficientDiskSpace(
    canonicalTarget,
    sourceSizeBytes,
    options.minFreeSpaceHeadroomBytes,
  );

  await assertMigrationTargetAllowed(canonicalTarget, mode);

  let sourceDb: DatabaseSync | null = openReadOnlySqlite(canonicalSource, busyTimeoutMs);
  let sourceInReadTx = false;
  try {
    const initialTables = listSqliteObjects(sourceDb);
    if (!initialTables.has('records')) {
      throw new ApplicationError(
        'invalid_request',
        'storage_migration_invalid_source: missing core table records',
      );
    }
    const schemaCheck = inspectV1SchemaVersion(sourceDb, initialTables, options);

    const outcome = await withMigrationStaging(
      canonicalTarget,
      mode,
      signal,
      async (stagingDir) => {
        let attachSourcePath = canonicalSource;
        let upgradeCopyPath: string | null = null;

        // ------------------------------------------------------------------
        // Optional older v1 auto-upgrade on an isolated staging copy
        // ------------------------------------------------------------------
        if (schemaCheck.needsStagingUpgrade) {
          signal?.throwIfAborted();
          upgradeCopyPath = path.join(stagingDir, '.v1-upgrade-copy.sqlite');
          await backup(sourceDb!, upgradeCopyPath, { rate: 4096 });
          closeQuietly(sourceDb);
          sourceDb = null;

          let upgradeDb: DatabaseSync | null = null;
          try {
            upgradeDb = new DatabaseSync(upgradeCopyPath);
            upgradeDb.exec(`PRAGMA journal_mode = WAL; PRAGMA busy_timeout = ${busyTimeoutMs};`);
            applySqliteV1Migrations(upgradeDb, {
              ...(options.legacyScope ? { legacyScope: options.legacyScope } : {}),
              ...(options.legacyWorkspaceId
                ? { legacyWorkspaceId: options.legacyWorkspaceId }
                : {}),
            });
            upgradeDb.exec('PRAGMA wal_checkpoint(TRUNCATE);');
          } catch (error) {
            const msg = error instanceof Error ? error.message : String(error);
            throw new ApplicationError(
              'invalid_request',
              `storage_v1_schema_upgrade_required: failed to upgrade legacy v1 database (v${schemaCheck.userVersion} -> v${TARGET_V1_SCHEMA_VERSION}): ${msg}`,
            );
          } finally {
            closeQuietly(upgradeDb);
          }

          await removePrivateFile(`${upgradeCopyPath}-wal`).catch(() => undefined);
          await removePrivateFile(`${upgradeCopyPath}-shm`).catch(() => undefined);
          sourceDb = openReadOnlySqlite(upgradeCopyPath, busyTimeoutMs);
          attachSourcePath = upgradeCopyPath;
          await yieldToEventLoop();
        }

        const src = sourceDb!;
        // Hold a single consistent read snapshot on the source across discovery, anomaly scan, and counts.
        src.exec('BEGIN;');
        sourceInReadTx = true;

        const sourceTables = listSqliteObjects(src);
        const scan = scanV1ScopesAndAnomalies(src, sourceTables, now());

        if (!quarantineAnomalies && scan.quarantinedEntries.length > 0) {
          const breakdown = Object.entries(scan.quarantinedByTable)
            .map(([t, n]) => `${t}=${n}`)
            .join(', ');
          throw new ApplicationError(
            'unavailable',
            `storage_migration_verify_failed: detected ${scan.quarantinedEntries.length} legacy anomaly row(s) (${breakdown})`,
          );
        }

        const agents = scan.agents;

        // Pre-read authoritative & FTS counts from the consistent read snapshot.
        const sourceCounts: Record<string, number> = {};
        let totalRowsToCopy = 0;
        for (const table of ALL_AUTHORITATIVE_TABLES) {
          const count = sourceTables.has(table) ? countTableRows(src, table) : 0;
          sourceCounts[table] = count;
          totalRowsToCopy += Math.max(0, count - (scan.quarantinedByTable[table] ?? 0));
        }
        const sourceFtsCounts: Record<'memory_recent_fts' | 'memory_recent_jsonl_fts', number> = {
          memory_recent_fts: sourceTables.has('memory_recent_fts')
            ? countTableRows(src, 'memory_recent_fts')
            : 0,
          memory_recent_jsonl_fts: sourceTables.has('memory_recent_jsonl_fts')
            ? countTableRows(src, 'memory_recent_jsonl_fts')
            : 0,
        };

        const sourceProgressSeq = readSqliteSequence(src, 'progress');
        const sourceRecentMessageSeq = readSqliteSequence(src, 'memory_recent_messages');
        const sourceJsonlSeq = readSqliteSequence(src, 'memory_recent_jsonl_chunks');

        const eventPlaceholders = SORTED_EVENT_COLLECTIONS.map(() => '?').join(', ');

        interface TargetFilePlan {
          readonly filePath: string;
          readonly label: string;
          readonly kind: 'shared' | 'main' | 'events' | 'memory';
          readonly scope?: DataScope;
        }

        const sharedPath = path.join(stagingDir, 'shared.sqlite');
        const targetFiles: TargetFilePlan[] = [
          { filePath: sharedPath, label: 'shared.sqlite', kind: 'shared' },
        ];
        const agentPaths: Array<{
          readonly scope: DataScope;
          readonly dirName: string;
          readonly mainPath: string;
          readonly eventsPath: string;
          readonly memoryPath: string;
        }> = [];

        for (const scope of agents) {
          const dirName = computeAgentDirName(scope);
          const agentDir = path.join(stagingDir, 'agents', dirName);
          const mainPath = path.join(agentDir, 'pa-main.sqlite');
          const eventsPath = path.join(agentDir, 'pa-events.sqlite');
          const memoryPath = path.join(agentDir, 'pa-memory.sqlite');
          agentPaths.push({ scope, dirName, mainPath, eventsPath, memoryPath });
          targetFiles.push(
            { filePath: mainPath, label: `agents/${dirName}/pa-main.sqlite`, kind: 'main', scope },
            {
              filePath: eventsPath,
              label: `agents/${dirName}/pa-events.sqlite`,
              kind: 'events',
              scope,
            },
            {
              filePath: memoryPath,
              label: `agents/${dirName}/pa-memory.sqlite`,
              kind: 'memory',
              scope,
            },
          );
        }

        // ------------------------------------------------------------------
        // Phase 1: 'schema' — create table-only schemas (deferred indexes)
        // ------------------------------------------------------------------
        const totalSchemaFiles = targetFiles.length;
        let schemaCompleted = 0;

        {
          signal?.throwIfAborted();
          const db = await createBulkStagingTargetDb(sharedPath, SHARED_TABLES_SQL, busyTimeoutMs);
          closeQuietly(db);
          schemaCompleted += 1;
          emitProgress(onProgress, signal, {
            phase: 'schema',
            completed: schemaCompleted,
            total: totalSchemaFiles,
            detail: 'shared.sqlite',
          });
          await yieldToEventLoop();
        }

        for (const pa of agentPaths) {
          signal?.throwIfAborted();
          await writeAgentScopeDescriptor(stagingDir, pa.scope);

          const mainDb = await createBulkStagingTargetDb(
            pa.mainPath,
            PA_MAIN_TABLES_SQL,
            busyTimeoutMs,
          );
          closeQuietly(mainDb);
          schemaCompleted += 1;
          emitProgress(onProgress, signal, {
            phase: 'schema',
            completed: schemaCompleted,
            total: totalSchemaFiles,
            detail: `agents/${pa.dirName}/pa-main.sqlite`,
          });
          await yieldToEventLoop();

          const eventsDb = await createBulkStagingTargetDb(
            pa.eventsPath,
            PA_EVENTS_TABLES_SQL,
            busyTimeoutMs,
          );
          closeQuietly(eventsDb);
          schemaCompleted += 1;
          emitProgress(onProgress, signal, {
            phase: 'schema',
            completed: schemaCompleted,
            total: totalSchemaFiles,
            detail: `agents/${pa.dirName}/pa-events.sqlite`,
          });
          await yieldToEventLoop();

          const memoryDb = await createBulkStagingTargetDb(
            pa.memoryPath,
            PA_MEMORY_TABLES_SQL,
            busyTimeoutMs,
          );
          closeQuietly(memoryDb);
          schemaCompleted += 1;
          emitProgress(onProgress, signal, {
            phase: 'schema',
            completed: schemaCompleted,
            total: totalSchemaFiles,
            detail: `agents/${pa.dirName}/pa-memory.sqlite`,
          });
          await yieldToEventLoop();
        }

        // ------------------------------------------------------------------
        // Phase 2: 'copy' — chunked ATTACH copy + deferred index build
        // ------------------------------------------------------------------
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

        // 2a. Copy shared.sqlite + write migration_quarantine entries
        {
          const sharedDb = openBulkStagingTargetDb(sharedPath, busyTimeoutMs);
          try {
            attachV1ReadOnly(sharedDb, attachSourcePath);
            for (const table of SHARED_AUTHORITATIVE_TABLES) {
              if (!sourceTables.has(table)) continue;
              const cols = commonTableColumns(src, sharedDb, table);
              if (table === 'records') {
                // Seek each discovered (tenant, account) with agent='' using the PK prefix.
                for (const [tenantId, accountId] of scan.sharedAccounts) {
                  await copyAttachedRecordsChunked({
                    targetDb: sharedDb,
                    columns: cols,
                    scope: [tenantId, accountId, ''],
                    batchSize,
                    progress: progressTracker,
                    detail: 'shared.sqlite:records',
                  });
                }
              } else {
                await copyAttachedTableChunked({
                  targetDb: sharedDb,
                  table,
                  columns: cols,
                  excludedRowids: scan.quarantinedRowidsByTable.get(table),
                  batchSize,
                  progress: progressTracker,
                  detail: `shared.sqlite:${table}`,
                });
              }
            }
            detachV1Quietly(sharedDb);

            if (scan.quarantinedEntries.length > 0) {
              const insertQuarantine = sharedDb.prepare(
                `INSERT INTO migration_quarantine (src_table, src_rowid, reason, row_json, quarantined_at)
               VALUES (?, ?, ?, ?, ?)`,
              );
              sharedDb.exec('BEGIN IMMEDIATE');
              try {
                for (const entry of scan.quarantinedEntries) {
                  insertQuarantine.run(
                    entry.srcTable,
                    entry.srcRowid,
                    entry.reason,
                    entry.rowJson,
                    entry.quarantinedAt,
                  );
                }
                sharedDb.exec('COMMIT');
              } catch (error) {
                if (sharedDb.isTransaction) sharedDb.exec('ROLLBACK');
                throw error;
              }
            }

            await buildDeferredIndexes({
              db: sharedDb,
              statements: SHARED_INDEX_STATEMENTS,
              label: 'shared.sqlite',
              progress: progressTracker,
            });
            finalizeBulkTargetDb(sharedDb, 'shared.sqlite');
          } catch (error) {
            detachV1Quietly(sharedDb);
            closeQuietly(sharedDb);
            throw error;
          }
          await yieldToEventLoop();
        }

        // 2b. Copy each PA's pa-main, pa-events, pa-memory
        for (const pa of agentPaths) {
          const scopeTuple: readonly [string, string, string] = [
            pa.scope.tenantId,
            pa.scope.accountId,
            pa.scope.agentId,
          ];

          // pa-main.sqlite
          {
            const mainLabel = `agents/${pa.dirName}/pa-main.sqlite`;
            const mainDb = openBulkStagingTargetDb(pa.mainPath, busyTimeoutMs);
            try {
              attachV1ReadOnly(mainDb, attachSourcePath);

              if (sourceTables.has('records')) {
                const cols = commonTableColumns(src, mainDb, 'records');
                await copyAttachedRecordsChunked({
                  targetDb: mainDb,
                  columns: cols,
                  scope: scopeTuple,
                  collectionFilterSql: `collection NOT IN (${eventPlaceholders})`,
                  collectionFilterParams: SORTED_EVENT_COLLECTIONS,
                  batchSize,
                  progress: progressTracker,
                  detail: `${mainLabel}:records`,
                });
              }

              if (sourceTables.has('goals')) {
                const cols = commonTableColumns(src, mainDb, 'goals');
                await copyAttachedTableChunked({
                  targetDb: mainDb,
                  table: 'goals',
                  columns: cols,
                  whereSql: 'tenant_id = ? AND account_id = ? AND agent_id = ?',
                  whereParams: scopeTuple,
                  excludedRowids: scan.quarantinedRowidsByTable.get('goals'),
                  batchSize,
                  progress: progressTracker,
                  detail: `${mainLabel}:goals`,
                });
              }

              if (sourceTables.has('goals') && sourceTables.has('goal_sessions')) {
                const cols = commonTableColumns(src, mainDb, 'goal_sessions');
                await copyAttachedTableChunked({
                  targetDb: mainDb,
                  table: 'goal_sessions',
                  columns: cols,
                  fromSql: 'v1.goal_sessions gs INNER JOIN v1.goals g ON g.goal_id = gs.goal_id',
                  rowidExpr: 'gs.rowid',
                  selectPrefix: 'gs.',
                  whereSql: 'g.tenant_id = ? AND g.account_id = ? AND g.agent_id = ?',
                  whereParams: scopeTuple,
                  excludedRowids: scan.quarantinedRowidsByTable.get('goal_sessions'),
                  batchSize,
                  progress: progressTracker,
                  detail: `${mainLabel}:goal_sessions`,
                });
              }

              for (const table of [
                'tasks',
                'task_confirmation_responses',
                'progress',
                'progress_legacy',
              ] as const) {
                if (!sourceTables.has(table)) continue;
                const cols = commonTableColumns(src, mainDb, table);
                await copyAttachedTableChunked({
                  targetDb: mainDb,
                  table,
                  columns: cols,
                  whereSql: 'tenant_id = ? AND account_id = ? AND agent_id = ?',
                  whereParams: scopeTuple,
                  excludedRowids: scan.quarantinedRowidsByTable.get(table),
                  batchSize,
                  progress: progressTracker,
                  detail: `${mainLabel}:${table}`,
                });
              }

              for (const table of [
                'model_usage',
                'prompt_capture_enabled',
                'prompt_captures',
              ] as const) {
                if (!sourceTables.has(table)) continue;
                const cols = commonTableColumns(src, mainDb, table);
                await copyAttachedTableChunked({
                  targetDb: mainDb,
                  table,
                  columns: cols,
                  whereSql: 'tenant = ? AND account = ? AND agent = ?',
                  whereParams: scopeTuple,
                  excludedRowids: scan.quarantinedRowidsByTable.get(table),
                  batchSize,
                  progress: progressTracker,
                  detail: `${mainLabel}:${table}`,
                });
              }

              detachV1Quietly(mainDb);

              rebuildPaMainOutputIndex(mainDb, pa.scope);
              const maxProgressRow = mainDb
                .prepare('SELECT COALESCE(MAX(seq), 0) AS m FROM progress')
                .get();
              const maxProgressSeq = Number(maxProgressRow?.['m'] ?? 0);
              advanceSqliteSequence(
                mainDb,
                'progress',
                Math.max(sourceProgressSeq, maxProgressSeq),
              );

              await buildDeferredIndexes({
                db: mainDb,
                statements: [...PA_MAIN_INDEX_STATEMENTS, ...PA_MAIN_RUNTIME_INDEX_STATEMENTS],
                label: mainLabel,
                progress: progressTracker,
              });
              finalizeBulkTargetDb(mainDb, mainLabel);
            } catch (error) {
              detachV1Quietly(mainDb);
              closeQuietly(mainDb);
              throw error;
            }
            await yieldToEventLoop();
          }

          // pa-events.sqlite
          {
            const eventsLabel = `agents/${pa.dirName}/pa-events.sqlite`;
            const eventsDb = openBulkStagingTargetDb(pa.eventsPath, busyTimeoutMs);
            try {
              attachV1ReadOnly(eventsDb, attachSourcePath);
              if (sourceTables.has('records')) {
                const cols = commonTableColumns(src, eventsDb, 'records');
                await copyAttachedRecordsChunked({
                  targetDb: eventsDb,
                  columns: cols,
                  scope: scopeTuple,
                  collectionFilterSql: `collection IN (${eventPlaceholders})`,
                  collectionFilterParams: SORTED_EVENT_COLLECTIONS,
                  batchSize,
                  progress: progressTracker,
                  detail: `${eventsLabel}:records`,
                });
              }
              detachV1Quietly(eventsDb);

              await buildDeferredIndexes({
                db: eventsDb,
                statements: PA_EVENTS_INDEX_STATEMENTS,
                label: eventsLabel,
                progress: progressTracker,
              });
              finalizeBulkTargetDb(eventsDb, eventsLabel);
            } catch (error) {
              detachV1Quietly(eventsDb);
              closeQuietly(eventsDb);
              throw error;
            }
            await yieldToEventLoop();
          }

          // pa-memory.sqlite
          {
            const memoryLabel = `agents/${pa.dirName}/pa-memory.sqlite`;
            const memoryDb = openBulkStagingTargetDb(pa.memoryPath, busyTimeoutMs);
            try {
              attachV1ReadOnly(memoryDb, attachSourcePath);

              const copyMemoryTable = async (table: string): Promise<void> => {
                if (!sourceTables.has(table)) return;
                const cols = commonTableColumns(src, memoryDb, table);
                await copyAttachedTableChunked({
                  targetDb: memoryDb,
                  table,
                  columns: cols,
                  whereSql: 'tenant = ? AND account = ? AND agent = ?',
                  whereParams: scopeTuple,
                  excludedRowids: scan.quarantinedRowidsByTable.get(table),
                  batchSize,
                  progress: progressTracker,
                  detail: `${memoryLabel}:${table}`,
                });
              };

              await copyMemoryTable('memory_documents');
              await copyMemoryTable('memory_operations');

              if (sourceTables.has('memory_chunks')) {
                await copyAttachedMemoryChunksAndFtsChunked({
                  targetDb: memoryDb,
                  scope: scopeTuple,
                  sourceHasFts: sourceTables.has('memory_fts'),
                  excludedRowids: scan.quarantinedRowidsByTable.get('memory_chunks'),
                  batchSize,
                  progress: progressTracker,
                  detail: `${memoryLabel}:memory_chunks`,
                });
              }

              await copyMemoryTable('memory_vectors');
              await copyMemoryTable('memory_graph');
              await copyMemoryTable('memory_graph_settings');
              await copyMemoryTable('memory_entity_links');
              await copyMemoryTable('memory_fact_links');
              await copyMemoryTable('memory_jobs');
              await copyMemoryTable('memory_extraction_windows');

              let maxRecentMessageId = 0;
              if (sourceTables.has('memory_recent_messages')) {
                const cols = commonTableColumns(src, memoryDb, 'memory_recent_messages');
                const res = await copyAttachedRecentWithFtsChunked({
                  targetDb: memoryDb,
                  baseTable: 'memory_recent_messages',
                  ftsTable: 'memory_recent_fts',
                  idColumn: 'id',
                  columns: cols,
                  scope: scopeTuple,
                  sourceHasFts: sourceTables.has('memory_recent_fts'),
                  excludedRowids: scan.quarantinedRowidsByTable.get('memory_recent_messages'),
                  batchSize,
                  progress: progressTracker,
                  detail: `${memoryLabel}:memory_recent_messages`,
                });
                maxRecentMessageId = res.maxId;
              }

              await copyMemoryTable('memory_recent_jsonl_imports');

              let maxJsonlRowId = 0;
              if (sourceTables.has('memory_recent_jsonl_chunks')) {
                const cols = commonTableColumns(src, memoryDb, 'memory_recent_jsonl_chunks');
                const res = await copyAttachedRecentWithFtsChunked({
                  targetDb: memoryDb,
                  baseTable: 'memory_recent_jsonl_chunks',
                  ftsTable: 'memory_recent_jsonl_fts',
                  idColumn: 'row_id',
                  columns: cols,
                  scope: scopeTuple,
                  sourceHasFts: sourceTables.has('memory_recent_jsonl_fts'),
                  excludedRowids: scan.quarantinedRowidsByTable.get('memory_recent_jsonl_chunks'),
                  batchSize,
                  progress: progressTracker,
                  detail: `${memoryLabel}:memory_recent_jsonl_chunks`,
                });
                maxJsonlRowId = res.maxId;
              }

              detachV1Quietly(memoryDb);

              advanceSqliteSequence(
                memoryDb,
                'memory_recent_messages',
                Math.max(sourceRecentMessageSeq, maxRecentMessageId),
              );
              advanceSqliteSequence(
                memoryDb,
                'memory_recent_jsonl_chunks',
                Math.max(sourceJsonlSeq, maxJsonlRowId),
              );

              await buildDeferredIndexes({
                db: memoryDb,
                statements: PA_MEMORY_INDEX_STATEMENTS,
                label: memoryLabel,
                progress: progressTracker,
              });
              finalizeBulkTargetDb(memoryDb, memoryLabel);
            } catch (error) {
              detachV1Quietly(memoryDb);
              closeQuietly(memoryDb);
              throw error;
            }
            await yieldToEventLoop();
          }
        }

        // ------------------------------------------------------------------
        // Phase 3: 'check' — PRAGMA quick_check on every target .sqlite file
        // ------------------------------------------------------------------
        await runQuickCheckOnFiles(targetFiles, busyTimeoutMs, signal, onProgress);

        // ------------------------------------------------------------------
        // Phase 4: 'verify' — exact COUNT(*) parity (target + quarantined === source)
        // ------------------------------------------------------------------
        const targetCounts: Record<string, number> = {};
        for (const table of ALL_AUTHORITATIVE_TABLES) {
          targetCounts[table] = 0;
        }
        for (const derived of DERIVED_CHECK_TABLES) {
          targetCounts[derived] = 0;
        }

        let storedQuarantineCount = 0;
        let verifyCompleted = 0;
        const verifyTotal = targetFiles.length;
        for (const entry of targetFiles) {
          signal?.throwIfAborted();
          const db = openReadOnlySqlite(entry.filePath, busyTimeoutMs);
          try {
            if (entry.kind === 'shared') {
              for (const table of SHARED_AUTHORITATIVE_TABLES) {
                targetCounts[table]! += countTableRows(db, table);
              }
              storedQuarantineCount = countTableRows(db, 'migration_quarantine');
            } else if (entry.kind === 'main') {
              for (const table of PA_MAIN_AUTHORITATIVE_TABLES) {
                targetCounts[table]! += countTableRows(db, table);
              }
              targetCounts['output_index']! += verifyPaMainOutputIndex(db, entry.label);
            } else if (entry.kind === 'events') {
              targetCounts['records']! += countTableRows(db, 'records');
            } else {
              for (const table of PA_MEMORY_AUTHORITATIVE_TABLES) {
                targetCounts[table]! += countTableRows(db, table);
              }
              targetCounts['memory_fts']! += verifyPaMemoryFts(db, entry.label);
              targetCounts['memory_recent_fts']! += countTableRows(db, 'memory_recent_fts');
              targetCounts['memory_recent_jsonl_fts']! += countTableRows(
                db,
                'memory_recent_jsonl_fts',
              );
            }
          } finally {
            closeQuietly(db);
          }
          verifyCompleted += 1;
          emitProgress(onProgress, signal, {
            phase: 'verify',
            completed: verifyCompleted,
            total: verifyTotal,
            detail: entry.label,
          });
          await yieldToEventLoop();
        }

        if (storedQuarantineCount !== scan.quarantinedEntries.length) {
          throw new ApplicationError(
            'unavailable',
            `storage_migration_verify_failed: migration_quarantine count (${storedQuarantineCount}) !== expected (${scan.quarantinedEntries.length})`,
          );
        }

        for (const table of ALL_AUTHORITATIVE_TABLES) {
          const quarantinedCount = scan.quarantinedByTable[table] ?? 0;
          if (targetCounts[table]! + quarantinedCount !== sourceCounts[table]) {
            throw new ApplicationError(
              'unavailable',
              `storage_migration_verify_failed: table ${table} target (${targetCounts[table]}) + quarantined (${quarantinedCount}) !== source (${sourceCounts[table]})`,
            );
          }
        }

        if (targetCounts['memory_fts'] !== targetCounts['memory_chunks']) {
          throw new ApplicationError(
            'unavailable',
            `storage_migration_verify_failed: memory_fts target count (${targetCounts['memory_fts']}) !== memory_chunks (${targetCounts['memory_chunks']})`,
          );
        }
        if (sourceTables.has('memory_recent_fts')) {
          const quarantinedRecentFts = scan.quarantinedByTable['memory_recent_fts'] ?? 0;
          if (
            targetCounts['memory_recent_fts']! + quarantinedRecentFts !==
            sourceFtsCounts.memory_recent_fts
          ) {
            throw new ApplicationError(
              'unavailable',
              `storage_migration_verify_failed: memory_recent_fts target (${targetCounts['memory_recent_fts']}) + quarantined (${quarantinedRecentFts}) !== source (${sourceFtsCounts.memory_recent_fts})`,
            );
          }
        }
        if (sourceTables.has('memory_recent_jsonl_fts')) {
          const quarantinedJsonlFts = scan.quarantinedByTable['memory_recent_jsonl_fts'] ?? 0;
          if (
            targetCounts['memory_recent_jsonl_fts']! + quarantinedJsonlFts !==
            sourceFtsCounts.memory_recent_jsonl_fts
          ) {
            throw new ApplicationError(
              'unavailable',
              `storage_migration_verify_failed: memory_recent_jsonl_fts target (${targetCounts['memory_recent_jsonl_fts']}) + quarantined (${quarantinedJsonlFts}) !== source (${sourceFtsCounts.memory_recent_jsonl_fts})`,
            );
          }
        }

        // Write v2-meta.json, release source snapshot, and remove any temp upgrade copy before fsync+publish.
        await writeSqliteV2Metadata(stagingDir, {
          schemaVersion: SQLITE_V2_SCHEMA_VERSION,
          createdAt: now(),
          migratedFrom: 'sqlite-v1',
          ...(options.migrationRunId ? { migrationRunId: options.migrationRunId } : {}),
          ...(options.sourceFileKey ? { sourceFileKey: options.sourceFileKey } : {}),
        });

        if (sourceDb) {
          if (sourceInReadTx) {
            try {
              sourceDb.exec('COMMIT;');
            } catch {
              // Ignore read-tx end failure on close.
            }
            sourceInReadTx = false;
          }
          closeQuietly(sourceDb);
          sourceDb = null;
        }

        if (upgradeCopyPath) {
          await removePrivateFile(upgradeCopyPath).catch(() => undefined);
          await removePrivateFile(`${upgradeCopyPath}-wal`).catch(() => undefined);
          await removePrivateFile(`${upgradeCopyPath}-shm`).catch(() => undefined);
        }

        const quarantined: SqliteV2MigrationQuarantineSummary = {
          total: scan.quarantinedEntries.length,
          byTable: { ...scan.quarantinedByTable },
        };

        return { agents, counts: targetCounts, quarantined };
      },
    );

    return {
      sourceKind: 'sqlite-v1',
      method: 'split-logical',
      targetDir: canonicalTarget,
      schemaVersion: SQLITE_V2_SCHEMA_VERSION,
      agents: outcome.agents,
      counts: outcome.counts,
      quarantined: outcome.quarantined,
    };
  } finally {
    if (sourceDb && sourceInReadTx) {
      try {
        sourceDb.exec('COMMIT;');
      } catch {
        // Ignore read-tx cleanup failure.
      }
    }
    closeQuietly(sourceDb);
  }
}
