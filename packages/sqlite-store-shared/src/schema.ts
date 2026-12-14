const IDENTIFIER_RE = /^[A-Za-z_][A-Za-z0-9_]*$/;

export function assertSqlIdentifier(name: string, label = 'SQL identifier'): string {
  if (!IDENTIFIER_RE.test(name)) {
    throw new Error(`Invalid ${label}: "${name}"`);
  }
  return name;
}

export const SQLITE_V2_SCHEMA_VERSION = 1;

const OUTPUT_INDEX_COLUMNS =
  'tenant,account,agent,id,principal,fingerprint,run,merged,status,item,created,reserved,text,outstanding';

function outputIndexProjection(prefix: string): string {
  const field = (path: string) => `json_extract(${prefix}value,'$.${path}')`;
  return [
    `${prefix}tenant`,
    `${prefix}account`,
    `${prefix}agent`,
    `${prefix}id`,
    ...['principalId', 'fingerprint', 'origin.runId', 'mergedInto', 'status'].map(field),
    `coalesce(${field('input.itemRef.type')} || ':' || ${field('input.itemRef.id')}, 'conversation:' || ${field('origin.conversationId')})`,
    field('createdAt'),
    field('reservedAt'),
    `${field('input.content.type')}='text'`,
    `(${field('notifiedVersion')}<${field('version')} OR (${field('mergedInto')} IS NULL AND ${field('status')} IN ('accepted','reviewing','deferred','unknown_outcome')))`,
  ].join(',');
}

/** Returns the `INSERT OR IGNORE INTO output_index ... SELECT ...` SQL for a scope. */
export function seedOutputIndexSql(recordTable = 'records'): string {
  const table = assertSqlIdentifier(recordTable, 'record table');
  return `INSERT OR IGNORE INTO output_index (${OUTPUT_INDEX_COLUMNS}) SELECT ${outputIndexProjection('')}
  FROM ${table} WHERE tenant=? AND account=? AND agent=? AND collection='output-requests'`;
}

/** Returns DDL for the three `output_index` triggers attached to `recordTable`. */
export function outputIndexTriggersSql(recordTable = 'records'): string {
  const table = assertSqlIdentifier(recordTable, 'record table');
  const updateAssignments = OUTPUT_INDEX_COLUMNS.split(',')
    .slice(4)
    .map((name) => `${name}=excluded.${name}`)
    .join(',');
  const putTriggers = ['INSERT', 'UPDATE OF value']
    .map(
      (op, index) =>
        `CREATE TRIGGER IF NOT EXISTS output_put_${index} AFTER ${op} ON ${table} WHEN NEW.collection='output-requests'
BEGIN INSERT INTO output_index (${OUTPUT_INDEX_COLUMNS}) VALUES (${outputIndexProjection('NEW.')}) ON CONFLICT(tenant,account,agent,id) DO UPDATE SET ${updateAssignments}; END;`,
    )
    .join('\n');
  return `${putTriggers}
CREATE TRIGGER IF NOT EXISTS output_remove AFTER DELETE ON ${table} WHEN OLD.collection='output-requests'
BEGIN DELETE FROM output_index WHERE tenant=OLD.tenant AND account=OLD.account AND agent=OLD.agent AND id=OLD.id; END;`;
}

/** Returns DDL to drop `output_index` triggers (e.g. during offline bulk migration). */
export function dropOutputIndexTriggersSql(): string {
  return `DROP TRIGGER IF EXISTS output_put_0;
DROP TRIGGER IF EXISTS output_put_1;
DROP TRIGGER IF EXISTS output_remove;`;
}

const RECORDS_TABLE_DDL = `CREATE TABLE IF NOT EXISTS records (
  tenant TEXT NOT NULL, account TEXT NOT NULL, agent TEXT NOT NULL,
  collection TEXT NOT NULL, id TEXT NOT NULL, revision INTEGER NOT NULL, value TEXT NOT NULL,
  PRIMARY KEY(tenant,account,agent,collection,id)
) STRICT;`;

const DIAGNOSTIC_TIME_EXPR = (field: string) =>
  `julianday(CASE WHEN ${field} GLOB '[0-9]*' THEN ${field} END)`;
const DIAGNOSTIC_DECISION_POINT = DIAGNOSTIC_TIME_EXPR(
  `coalesce(value->>'$.evaluatedAt',value->>'$.createdAt',
  value->>'$.batch.events[0].receive_timestamp',value->>'$.input.events[0].event.timestamp',
  value->>'$.result.events[0].event.timestamp')`,
);
const DIAGNOSTIC_RUN_STARTED = DIAGNOSTIC_TIME_EXPR("value->>'$.run.startedAt'");
const DIAGNOSTIC_RUN_ENDED = `coalesce(${DIAGNOSTIC_TIME_EXPR("value->>'$.run.endedAt'")},1e99)`;
const DIAGNOSTIC_DECISIONS_WHERE =
  "collection IN ('event_batches','event_deliveries') AND json_valid(value)";
const DIAGNOSTIC_RUNS_WHERE =
  "collection='conversation-run-details' AND json_valid(value) AND value->>'$.run.startedAt' IS NOT NULL";

const DIAGNOSTIC_DECISION_RANGE = `${DIAGNOSTIC_DECISIONS_WHERE} AND ${DIAGNOSTIC_DECISION_POINT} BETWEEN julianday(?) AND julianday(?)`;

export function diagnosticPredicatesFor(
  recordTable = 'records',
): Readonly<
  Record<'events' | 'event_batches' | 'event_deliveries' | 'conversation-run-details', string>
> {
  const table = assertSqlIdentifier(recordTable, 'record table');
  return {
    events:
      "collection='events' AND julianday(json_extract(value,'$.received.event.timestamp')) BETWEEN julianday(?) AND julianday(?)",
    event_batches: DIAGNOSTIC_DECISION_RANGE,
    event_deliveries: DIAGNOSTIC_DECISION_RANGE,
    'conversation-run-details': `${DIAGNOSTIC_RUNS_WHERE} AND ${DIAGNOSTIC_RUN_ENDED}>=julianday(?) AND ${DIAGNOSTIC_RUN_STARTED}<=julianday(?)
  AND EXISTS (SELECT 1 FROM ${table} AS view WHERE view.tenant=${table}.tenant AND view.account=${table}.account
    AND view.agent=${table}.agent AND view.collection='conversation-views' AND view.id=${table}.value->>'$.run.conversationId')`,
  };
}

/** Quarantine table stored in `shared.sqlite` for anomalous legacy rows isolated during migration. */
export const MIGRATION_QUARANTINE_TABLE_SQL = `CREATE TABLE IF NOT EXISTS migration_quarantine (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  src_table TEXT NOT NULL,
  src_rowid INTEGER,
  reason TEXT NOT NULL,
  row_json TEXT NOT NULL,
  quarantined_at TEXT NOT NULL
) STRICT;`;

/**
 * Table-only DDL for `shared.sqlite` (global singleton file, `agentId === ''`).
 */
export const SHARED_TABLES_SQL = `${RECORDS_TABLE_DDL}
CREATE TABLE IF NOT EXISTS accounts (
  tenant_id TEXT NOT NULL, account_id TEXT NOT NULL,
  username TEXT NOT NULL UNIQUE, password_hash TEXT, created_at TEXT NOT NULL,
  external_provider TEXT, external_subject TEXT,
  PRIMARY KEY (tenant_id, account_id),
  UNIQUE (external_provider, external_subject),
  CHECK ((password_hash IS NOT NULL AND external_provider IS NULL AND external_subject IS NULL)
    OR (password_hash IS NULL AND external_provider IS NOT NULL AND external_subject IS NOT NULL))
) STRICT;
CREATE TABLE IF NOT EXISTS account_sessions (
  token_hash TEXT PRIMARY KEY, tenant_id TEXT NOT NULL, account_id TEXT NOT NULL,
  expires_at TEXT NOT NULL,
  FOREIGN KEY (tenant_id, account_id) REFERENCES accounts(tenant_id, account_id)
) STRICT;
CREATE TABLE IF NOT EXISTS account_profiles (
  tenant_id TEXT NOT NULL, account_id TEXT NOT NULL, display_name TEXT NOT NULL,
  PRIMARY KEY (tenant_id, account_id)
) STRICT;
CREATE TABLE IF NOT EXISTS account_avatars (
  tenant_id TEXT NOT NULL, account_id TEXT NOT NULL, data_url TEXT NOT NULL,
  PRIMARY KEY (tenant_id, account_id)
) STRICT;
CREATE TABLE IF NOT EXISTS local_guest_spaces (
  tenant_id TEXT PRIMARY KEY, account_id TEXT NOT NULL
) STRICT;
${MIGRATION_QUARANTINE_TABLE_SQL}`;

export const SHARED_INDEX_STATEMENTS: readonly string[] = [
  'CREATE INDEX IF NOT EXISTS account_sessions_expiry ON account_sessions(expires_at);',
];

export const SHARED_INDEXES_SQL = SHARED_INDEX_STATEMENTS.join('\n');

/**
 * Full DDL for `shared.sqlite` (global singleton file, `agentId === ''`).
 * Matches migrations 0001–0036 plus `migration_quarantine`.
 */
export const SHARED_SCHEMA_SQL = `${SHARED_TABLES_SQL}
${SHARED_INDEXES_SQL}`;

/**
 * Table-only DDL for per-PA `pa-main.sqlite` (no secondary/expression indexes or triggers).
 */
export const PA_MAIN_TABLES_SQL = `${RECORDS_TABLE_DDL}
CREATE TABLE IF NOT EXISTS output_index(tenant TEXT,account TEXT,agent TEXT,id TEXT,principal TEXT,fingerprint TEXT,run TEXT,merged TEXT,status TEXT,item TEXT,created TEXT,reserved TEXT,text INTEGER,outstanding INTEGER, PRIMARY KEY(tenant,account,agent,id)) WITHOUT ROWID;
CREATE TABLE IF NOT EXISTS output_index_scopes(tenant TEXT,account TEXT,agent TEXT,PRIMARY KEY(tenant,account,agent)) WITHOUT ROWID;
CREATE TABLE IF NOT EXISTS goals (
  goal_id TEXT PRIMARY KEY,
  tenant_id TEXT NOT NULL DEFAULT 'default',
  owner_principal_id TEXT NOT NULL,
  title TEXT NOT NULL,
  description TEXT NOT NULL,
  domain TEXT DEFAULT NULL,
  kind TEXT NOT NULL CHECK (kind IN ('outcome', 'ongoing')),
  home_conversation_id TEXT NOT NULL,
  done_when TEXT NOT NULL,
  rules_json TEXT NOT NULL,
  state TEXT NOT NULL CHECK (state IN ('active', 'paused', 'achieved', 'cancelled')),
  revision INTEGER NOT NULL,
  generation INTEGER NOT NULL,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  account_id TEXT NOT NULL DEFAULT '',
  agent_id TEXT NOT NULL DEFAULT ''
) STRICT;
CREATE TABLE IF NOT EXISTS goal_sessions (
  goal_id TEXT PRIMARY KEY REFERENCES goals(goal_id),
  goal_session_id TEXT NOT NULL UNIQUE,
  plan_version INTEGER NOT NULL,
  checkpoint_version INTEGER NOT NULL,
  current_round_id TEXT,
  pending_event_ids TEXT NOT NULL,
  state TEXT NOT NULL CHECK (state IN ('idle', 'planning', 'running', 'waiting', 'paused'))
) STRICT;
CREATE TABLE IF NOT EXISTS tasks (
  task_id TEXT PRIMARY KEY, tenant_id TEXT NOT NULL, account_id TEXT NOT NULL, agent_id TEXT NOT NULL,
  goal_id TEXT REFERENCES goals(goal_id), conversation_id TEXT,
  worker TEXT NOT NULL CHECK(worker IN ('human','agent')),
  title TEXT NOT NULL, description TEXT NOT NULL, done_when TEXT NOT NULL, depends_on TEXT NOT NULL,
  state TEXT NOT NULL CHECK(state IN ('open','in_progress','awaiting_confirmation','done','closed')),
  revision INTEGER NOT NULL, created_at TEXT NOT NULL, updated_at TEXT NOT NULL,
  check_at TEXT, due_at TEXT, confirmation TEXT,
  CHECK ((goal_id IS NULL) <> (conversation_id IS NULL)),
  CHECK ((state = 'awaiting_confirmation') = (confirmation IS NOT NULL)),
  CHECK (state <> 'awaiting_confirmation' OR worker = 'agent')
) STRICT;
CREATE TABLE IF NOT EXISTS task_confirmation_responses (
  confirmation_id TEXT PRIMARY KEY, task_id TEXT NOT NULL,
  tenant_id TEXT NOT NULL, account_id TEXT NOT NULL, agent_id TEXT NOT NULL,
  principal_id TEXT NOT NULL, receipt TEXT NOT NULL, delivered INTEGER NOT NULL DEFAULT 0
) STRICT;
CREATE TABLE IF NOT EXISTS progress (
  -- AUTOINCREMENT keeps a durable sqlite_sequence high-water mark so deleting the latest row never reuses seq.
  seq INTEGER PRIMARY KEY AUTOINCREMENT,
  progress_id TEXT NOT NULL UNIQUE,
  tenant_id TEXT NOT NULL,
  account_id TEXT NOT NULL,
  agent_id TEXT NOT NULL,
  owner_id TEXT NOT NULL,
  subject_type TEXT NOT NULL,
  subject_id TEXT NOT NULL,
  operation_id TEXT NOT NULL,
  summary TEXT NOT NULL,
  content TEXT NOT NULL,
  card_json TEXT,
  evidence_refs TEXT NOT NULL,
  actor_type TEXT NOT NULL CHECK (actor_type IN ('user', 'agent', 'system')),
  actor_id TEXT NOT NULL,
  run_id TEXT,
  recorded_at TEXT NOT NULL
) STRICT;
CREATE TABLE IF NOT EXISTS progress_legacy (
  seq INT,
  progress_id TEXT,
  tenant_id TEXT,
  account_id TEXT,
  agent_id TEXT,
  owner_id TEXT,
  subject_type TEXT,
  subject_id TEXT,
  operation_id TEXT,
  summary TEXT,
  content TEXT,
  card_json TEXT,
  evidence_refs TEXT,
  actor_type TEXT,
  actor_id TEXT,
  run_id TEXT,
  conversation_id TEXT,
  recorded_at TEXT,
  published INT
);
CREATE TABLE IF NOT EXISTS sequence_high_water_marks (
  table_name TEXT PRIMARY KEY,
  max_seq INTEGER NOT NULL CHECK (max_seq >= 0)
) STRICT;
CREATE TABLE IF NOT EXISTS model_usage (
  tenant TEXT NOT NULL, account TEXT NOT NULL, agent TEXT NOT NULL,
  id TEXT NOT NULL, occurred_at TEXT NOT NULL, sequence INTEGER NOT NULL,
  scenario TEXT NOT NULL, session_id TEXT NOT NULL, title TEXT NOT NULL,
  model TEXT, provider TEXT,
  input_tokens INTEGER CHECK(input_tokens >= 0),
  output_tokens INTEGER CHECK(output_tokens >= 0),
  cache_read_tokens INTEGER CHECK(cache_read_tokens >= 0),
  cache_write_tokens INTEGER CHECK(cache_write_tokens >= 0),
  reasoning_tokens INTEGER CHECK(reasoning_tokens >= 0),
  source TEXT NOT NULL DEFAULT 'unknown' CHECK(source IN ('user', 'background', 'unknown')),
  PRIMARY KEY(tenant, account, agent, id)
) STRICT;
CREATE TABLE IF NOT EXISTS prompt_capture_enabled (
  tenant TEXT NOT NULL, account TEXT NOT NULL, agent TEXT NOT NULL, principal TEXT NOT NULL,
  enabled_at TEXT NOT NULL,
  PRIMARY KEY(tenant, account, agent, principal)
) STRICT;
CREATE TABLE IF NOT EXISTS prompt_captures (
  tenant TEXT NOT NULL, account TEXT NOT NULL, agent TEXT NOT NULL, principal TEXT NOT NULL,
  id TEXT NOT NULL PRIMARY KEY, observation_id TEXT NOT NULL,
  captured_at TEXT NOT NULL, source TEXT NOT NULL, sections TEXT NOT NULL,
  body BLOB NOT NULL
) STRICT;`;

export const WIKI_VISIBLE = `collection='memory-documents' AND
  (json_extract(value,'$.origin') = 'user' OR json_array_length(value,'$.evidence') > 0)`;
export const WIKI_INDEX_STATEMENTS = [
  `CREATE INDEX IF NOT EXISTS records_wiki_evidence_date ON records
    (tenant,account,agent,json_extract(value,'$.createdAt') DESC,id) WHERE ${WIKI_VISIBLE};`,
  `CREATE INDEX IF NOT EXISTS records_wiki_evidence_type_date ON records
    (tenant,account,agent,json_extract(value,'$.type'),json_extract(value,'$.createdAt') DESC,id)
    WHERE ${WIKI_VISIBLE};`,
];

export const PROGRESS_FEED_TIME_INDEX_SQL =
  'CREATE INDEX IF NOT EXISTS progress_feed_time ON progress(tenant_id, account_id, agent_id, owner_id, recorded_at DESC, seq DESC);';

export const PROGRESS_META_TASK_INDEX_SQL = `CREATE INDEX IF NOT EXISTS records_progress_meta_task ON records (
  tenant, account, agent,
  CASE WHEN json_valid(value) THEN json_extract(value, '$.taskId') END,
  id
) WHERE collection = 'progress-meta' AND json_valid(value) AND (CASE WHEN json_valid(value) THEN json_extract(value, '$.taskId') END) IS NOT NULL;`;

/**
 * Rebuildable v2-only runtime query optimization indexes for `pa-main.sqlite`.
 * Maintained idempotently on writable v2 open, v1->v2 migration, and v2->v2 logical rebuild;
 * kept separate from `PA_MAIN_INDEX_STATEMENTS` so base schema DDL remains strictly v1 (38) compatible.
 */
export const PA_MAIN_RUNTIME_INDEX_STATEMENTS: readonly string[] = [
  PROGRESS_FEED_TIME_INDEX_SQL,
  PROGRESS_META_TASK_INDEX_SQL,
];

export const PA_MAIN_INDEX_STATEMENTS: readonly string[] = [
  'CREATE INDEX IF NOT EXISTS output_duplicate ON output_index(tenant,account,agent,principal,fingerprint,run) WHERE merged IS NULL;',
  'CREATE INDEX IF NOT EXISTS output_resume ON output_index(tenant,account,agent,principal,id) WHERE outstanding=1;',
  'CREATE INDEX IF NOT EXISTS output_children ON output_index(tenant,account,agent,principal,merged) WHERE merged IS NOT NULL;',
  "CREATE INDEX IF NOT EXISTS output_history ON output_index(tenant,account,agent,principal,item,created DESC) WHERE status='written' AND merged IS NULL;",
  "CREATE INDEX IF NOT EXISTS output_attention ON output_index(tenant,account,agent,principal,created DESC) WHERE status='written' AND text=1 AND merged IS NULL;",
  'CREATE INDEX IF NOT EXISTS output_reservations ON output_index(tenant,account,agent,principal,reserved DESC) WHERE reserved IS NOT NULL;',
  'CREATE INDEX IF NOT EXISTS goals_scope_id ON goals(tenant_id,account_id,agent_id,goal_id);',
  'CREATE INDEX IF NOT EXISTS tasks_goal_id ON tasks(goal_id,task_id);',
  'CREATE INDEX IF NOT EXISTS tasks_conversation_id ON tasks(conversation_id,task_id);',
  'CREATE INDEX IF NOT EXISTS tasks_scope_state ON tasks(tenant_id,account_id,agent_id,state,worker);',
  'CREATE INDEX IF NOT EXISTS tasks_timing_page ON tasks (tenant_id, account_id, agent_id, task_id, state);',
  'CREATE INDEX IF NOT EXISTS task_confirmation_pending ON task_confirmation_responses(tenant_id,account_id,agent_id,principal_id,delivered);',
  'CREATE UNIQUE INDEX IF NOT EXISTS progress_op ON progress(tenant_id, account_id, agent_id, operation_id);',
  'CREATE INDEX IF NOT EXISTS progress_subject ON progress(subject_type, subject_id, seq DESC);',
  'CREATE INDEX IF NOT EXISTS progress_feed ON progress(tenant_id, account_id, agent_id, owner_id, seq DESC);',
  'CREATE INDEX IF NOT EXISTS progress_window ON progress(subject_type, subject_id, recorded_at DESC, progress_id DESC);',
  'CREATE INDEX IF NOT EXISTS progress_legacy_subject ON progress_legacy(subject_type, subject_id, recorded_at DESC, progress_id DESC);',
  'CREATE INDEX IF NOT EXISTS model_usage_scope_time ON model_usage(tenant, account, agent, occurred_at);',
  'CREATE INDEX IF NOT EXISTS model_usage_account_source_time ON model_usage(tenant, account, source, occurred_at);',
  'CREATE INDEX IF NOT EXISTS prompt_captures_scope ON prompt_captures(tenant, account, agent, principal, observation_id);',
  'CREATE INDEX IF NOT EXISTS prompt_captures_time ON prompt_captures(captured_at);',
  `CREATE INDEX IF NOT EXISTS records_schedule_timing ON records (
  tenant, account, agent, json_extract(value, '$.ownerPrincipalId'), id,
  json_extract(value, '$.state'), json_extract(value, '$.nextFireAt'),
  json_extract(value, '$.pending.retryAt'), json_extract(value, '$.pending.parked'),
  json_extract(value, '$.pending.delivery.target'),
  json_extract(value, '$.source.goalId'), coalesce(json_extract(value, '$.deleted'), 0)
) WHERE collection = 'schedules';`,
  ...WIKI_INDEX_STATEMENTS,
  `CREATE INDEX IF NOT EXISTS records_followup_conversation ON records (
  tenant, account, agent, json_extract(value,'$.owner'), json_extract(value,'$.conversationId'), json_extract(value,'$.state'), id
) WHERE collection='goal-followups';`,
  `CREATE INDEX IF NOT EXISTS records_followup_status ON records (
  tenant, account, agent, id, json_extract(value,'$.owner'), json_extract(value,'$.pluginId'),
  json_extract(value,'$.ideaId'), json_extract(value,'$.state'), json_extract(value,'$.goalId')
) WHERE collection='goal-followups';`,
  `CREATE INDEX IF NOT EXISTS records_diagnostic_run_time ON records (tenant,account,agent,collection,${DIAGNOSTIC_RUN_ENDED},${DIAGNOSTIC_RUN_STARTED}) WHERE ${DIAGNOSTIC_RUNS_WHERE};`,
  `CREATE INDEX IF NOT EXISTS records_chat_delivery_message ON records (tenant,account,agent,json_extract(value,'$.messageId')) WHERE collection='conversation-deliveries';`,
  `CREATE INDEX IF NOT EXISTS records_chat_goal_view ON records (tenant,account,agent,json_extract(value,'$.goalId'))
  WHERE collection='conversation-views' AND json_extract(value,'$.goalId') IS NOT NULL;`,
  `CREATE INDEX IF NOT EXISTS records_chat_history_view ON records (tenant,account,agent,json_extract(value,'$.historySession.profileId'),json_extract(value,'$.historySession.nativeSessionId'))
  WHERE collection='conversation-views' AND json_extract(value,'$.purpose')='history';`,
  `CREATE INDEX IF NOT EXISTS records_chat_main_view ON records (tenant,account,agent)
  WHERE collection='conversation-views' AND coalesce(json_extract(value,'$.purpose'),'main') NOT IN ('goal','history');`,
  `CREATE INDEX IF NOT EXISTS records_chat_message_card_response ON records (tenant,account,agent,json_extract(value,'$.conversationId'))
  WHERE collection='conversation-messages' AND json_extract(value,'$.cardResponse') IS NOT NULL;`,
  `CREATE INDEX IF NOT EXISTS records_chat_message_decision ON records (tenant,account,agent,json_extract(value,'$.conversationId'),json_extract(value,'$.seq'))
  WHERE collection='conversation-messages' AND (json_extract(value,'$.role')<>'system'
    OR json_extract(value,'$.sourceRef') GLOB 'goal:*' OR json_extract(value,'$.sourceRef') GLOB 'speak:*');`,
  `CREATE INDEX IF NOT EXISTS records_chat_message_human_time ON records (tenant,account,agent,json_extract(value,'$.createdAt'))
  WHERE collection='conversation-messages' AND json_extract(value,'$.role')='user' AND json_extract(value,'$.origin') IS NULL;`,
  `CREATE INDEX IF NOT EXISTS records_chat_message_id ON records (tenant,account,agent,json_extract(value,'$.messageId'),json_extract(value,'$.conversationId'),json_extract(value,'$.seq'))
  WHERE collection='conversation-messages';`,
  `CREATE INDEX IF NOT EXISTS records_chat_message_order ON records (tenant,account,agent)
  WHERE collection='conversation-messages';`,
  `CREATE INDEX IF NOT EXISTS records_chat_message_reply ON records (tenant,account,agent,json_extract(value,'$.userInputReply.runId'),json_extract(value,'$.userInputReply.requestId'))
  WHERE collection='conversation-messages' AND json_extract(value,'$.userInputReply.runId') IS NOT NULL;`,
  `CREATE INDEX IF NOT EXISTS records_chat_message_request ON records (tenant,account,agent,json_extract(value,'$.userInputRequest.runId'),json_extract(value,'$.userInputRequest.requestId'))
  WHERE collection='conversation-messages' AND json_extract(value,'$.userInputRequest.runId') IS NOT NULL;`,
  `CREATE INDEX IF NOT EXISTS records_chat_message_seq ON records (tenant,account,agent,json_extract(value,'$.conversationId'),json_extract(value,'$.seq'),json_extract(value,'$.messageId'))
  WHERE collection='conversation-messages';`,
  `CREATE INDEX IF NOT EXISTS records_chat_message_source ON records (tenant,account,agent,json_extract(value,'$.sourceRef'))
  WHERE collection='conversation-messages' AND json_extract(value,'$.sourceRef') IS NOT NULL;`,
  `CREATE INDEX IF NOT EXISTS records_chat_message_steering ON records (tenant,account,agent,json_extract(value,'$.steering.runId'))
  WHERE collection='conversation-messages' AND json_extract(value,'$.steering.runId') IS NOT NULL;`,
  `CREATE INDEX IF NOT EXISTS records_chat_message_time ON records (tenant,account,agent,CASE WHEN json_extract(value,'$.createdAt') GLOB '[0-9]*' THEN julianday(json_extract(value,'$.createdAt')) END)
  WHERE collection='conversation-messages';`,
  `CREATE INDEX IF NOT EXISTS records_chat_runs_conversation ON records (tenant,account,agent,json_extract(value,'$'),id) WHERE collection='conversation-run-index';`,
  `CREATE INDEX IF NOT EXISTS records_chat_work_client ON records (tenant,account,agent,json_extract(value,'$.view.conversationId'),json_extract(value,'$.clientMessageId'))
  WHERE collection='conversation-work';`,
  `CREATE INDEX IF NOT EXISTS records_chat_work_conversation ON records (tenant,account,agent,json_extract(value,'$.view.conversationId')) WHERE collection='conversation-work';`,
  `CREATE INDEX IF NOT EXISTS records_chat_work_history_exceptions ON records (tenant,account,agent,json_extract(value,'$.view.conversationId'))
  WHERE collection='conversation-work' AND (json_extract(value,'$.background') IS NOT NULL
    OR json_extract(value,'$.outcomeUnconfirmed')=1 OR json_extract(value,'$.phase')<>'settled'
    OR json_extract(value,'$.view.state')='cancelled');`,
  `CREATE INDEX IF NOT EXISTS records_chat_work_message ON records (tenant,account,agent,json_extract(value,'$.view.messageId')) WHERE collection='conversation-work';`,
  `CREATE INDEX IF NOT EXISTS records_chat_work_nonterminal ON records (tenant,account,agent,json_extract(value,'$.view.conversationId')) WHERE collection='conversation-work'
  AND json_extract(value,'$.view.state') NOT IN ('succeeded','failed','cancelled');`,
  `CREATE INDEX IF NOT EXISTS records_chat_work_run ON records (tenant,account,agent,json_extract(value,'$.view.runId'),json_extract(value,'$.view.conversationId'))
  WHERE collection='conversation-work' AND json_extract(value,'$.view.runId') IS NOT NULL;`,
  `CREATE INDEX IF NOT EXISTS records_chat_work_time ON records (tenant,account,agent,CASE WHEN json_extract(value,'$.view.updatedAt') GLOB '[0-9]*' THEN julianday(json_extract(value,'$.view.updatedAt')) END) WHERE collection='conversation-work';`,
  `CREATE INDEX IF NOT EXISTS records_chat_work_unfinished ON records (tenant,account,agent,json_extract(value,'$.view.conversationId'))
  WHERE collection='conversation-work' AND json_extract(value,'$.phase')<>'settled';`,
];

export const PA_MAIN_INDEXES_SQL = PA_MAIN_INDEX_STATEMENTS.join('\n');

/**
 * Full DDL for per-PA `pa-main.sqlite`.
 * Contains default agent `records` (including `collection='outbox'` and all extensions),
 * `output_index` + triggers, planning tables (`goals`, `goal_sessions`, `tasks`,
 * `task_confirmation_responses`, `progress`, `progress_legacy`), and stats tables
 * (`model_usage`, `prompt_capture_enabled`, `prompt_captures`), plus all indexes from 0001–0036.
 */
export const PA_MAIN_SCHEMA_SQL = `${PA_MAIN_TABLES_SQL}
${PA_MAIN_INDEXES_SQL}
${outputIndexTriggersSql('records')}`;

/**
 * Table-only DDL for per-PA `pa-events.sqlite` (14 fixed `EVENT_COLLECTIONS`).
 */
export const PA_EVENTS_TABLES_SQL = RECORDS_TABLE_DDL;

export const PA_EVENTS_INDEX_STATEMENTS: readonly string[] = [
  `CREATE INDEX IF NOT EXISTS records_event_time ON records (
  tenant, account, agent,
  julianday(json_extract(value, '$.received.event.timestamp')) DESC,
  id DESC
) WHERE collection = 'events';`,
  `CREATE INDEX IF NOT EXISTS records_event_source_time ON records (
  tenant, account, agent,
  json_extract(value, '$.received.event.client.detail.plugin_id'),
  json_extract(value, '$.received.event.client.detail.connection_id'),
  json_extract(value, '$.received.event.client.app'),
  julianday(json_extract(value, '$.received.event.timestamp')) DESC,
  id DESC
) WHERE collection = 'events';`,
  `CREATE INDEX IF NOT EXISTS records_inbox_target_time ON records (
  tenant, account, agent, json_array(json_extract(value,'$.target.type'),json_extract(value,'$.target.id')),
  json_extract(value,'$.enqueuedAt'), id, json_extract(value,'$.tag'), json_extract(value,'$.eventId')
) WHERE collection='event_inbox';`,
  `CREATE INDEX IF NOT EXISTS records_inbox_event ON records (tenant,account,agent,json_extract(value,'$.eventId'))
  WHERE collection='event_inbox';`,
  `CREATE INDEX IF NOT EXISTS records_delivery_target ON records (
  tenant,account,agent,json_array(json_extract(value,'$.delivery.target.type'),json_extract(value,'$.delivery.target.id')),
  id,json_extract(value,'$.state')
) WHERE collection='event_delivery_queue';`,
  `CREATE INDEX IF NOT EXISTS records_diagnostic_decision_time ON records (tenant,account,agent,collection,${DIAGNOSTIC_DECISION_POINT}) WHERE ${DIAGNOSTIC_DECISIONS_WHERE};`,
];

export const PA_EVENTS_INDEXES_SQL = PA_EVENTS_INDEX_STATEMENTS.join('\n');

/**
 * Full DDL for per-PA `pa-events.sqlite` (14 fixed `EVENT_COLLECTIONS`).
 */
export const PA_EVENTS_SCHEMA_SQL = `${PA_EVENTS_TABLES_SQL}
${PA_EVENTS_INDEXES_SQL}`;

/**
 * Table-only DDL for per-PA `pa-memory.sqlite` (long-term memory, recent memory, recent JSONL,
 * FTS5 virtual tables, and delete triggers — excluding secondary indexes for deferred build).
 */
export const PA_MEMORY_TABLES_SQL = `CREATE TABLE IF NOT EXISTS memory_documents (
  tenant TEXT NOT NULL, account TEXT NOT NULL, agent TEXT NOT NULL, id TEXT NOT NULL,
  revision INTEGER NOT NULL, status TEXT NOT NULL CHECK(status IN ('active','deleted')),
  document TEXT, content_hash TEXT, context TEXT NOT NULL,
  keyword_version TEXT NOT NULL, vector_profile TEXT, graph_profile TEXT,
  vector_state TEXT NOT NULL, graph_state TEXT NOT NULL,
  vector_reason TEXT, graph_reason TEXT,
  created_at TEXT NOT NULL, updated_at TEXT NOT NULL,
  PRIMARY KEY(tenant,account,agent,id)
);
CREATE TABLE IF NOT EXISTS memory_operations (
  tenant TEXT NOT NULL, account TEXT NOT NULL, agent TEXT NOT NULL, principal TEXT NOT NULL,
  operation_id TEXT NOT NULL, request_hash TEXT NOT NULL, receipt TEXT NOT NULL,
  PRIMARY KEY(tenant,account,agent,principal,operation_id)
);
CREATE TABLE IF NOT EXISTS memory_chunks (
  rowid INTEGER PRIMARY KEY,
  tenant TEXT NOT NULL, account TEXT NOT NULL, agent TEXT NOT NULL,
  memory_id TEXT NOT NULL, revision INTEGER NOT NULL, chunk_id TEXT NOT NULL,
  value TEXT NOT NULL,
  UNIQUE(tenant,account,agent,memory_id,chunk_id),
  FOREIGN KEY(tenant,account,agent,memory_id) REFERENCES memory_documents(tenant,account,agent,id)
);
CREATE TABLE IF NOT EXISTS memory_vectors (
  tenant TEXT NOT NULL, account TEXT NOT NULL, agent TEXT NOT NULL,
  memory_id TEXT NOT NULL, revision INTEGER NOT NULL, profile TEXT NOT NULL,
  chunk_id TEXT NOT NULL, segment_id TEXT NOT NULL, source_span TEXT, vector TEXT NOT NULL,
  PRIMARY KEY(tenant,account,agent,memory_id,profile,chunk_id,segment_id)
);
CREATE TABLE IF NOT EXISTS memory_graph (
  tenant TEXT NOT NULL, account TEXT NOT NULL, agent TEXT NOT NULL,
  memory_id TEXT NOT NULL, revision INTEGER NOT NULL, profile TEXT NOT NULL,
  fact_id TEXT NOT NULL, chunk_id TEXT NOT NULL, fact TEXT NOT NULL, vector BLOB,
  PRIMARY KEY(tenant,account,agent,memory_id,profile,fact_id)
);
CREATE TABLE IF NOT EXISTS memory_graph_settings (
  tenant TEXT NOT NULL,
  account TEXT NOT NULL,
  agent TEXT NOT NULL,
  enabled INTEGER NOT NULL CHECK (enabled IN (0, 1)),
  PRIMARY KEY (tenant, account, agent)
) STRICT;
CREATE TABLE IF NOT EXISTS memory_entity_links (
  tenant TEXT NOT NULL, account TEXT NOT NULL, agent TEXT NOT NULL, profile TEXT NOT NULL,
  left_key TEXT NOT NULL, right_key TEXT NOT NULL,
  verdict TEXT NOT NULL CHECK(verdict IN ('same','different')),
  decided_at TEXT NOT NULL,
  PRIMARY KEY(tenant,account,agent,profile,left_key,right_key),
  CHECK(left_key < right_key)
);
CREATE TABLE IF NOT EXISTS memory_fact_links (
  tenant TEXT NOT NULL, account TEXT NOT NULL, agent TEXT NOT NULL, profile TEXT NOT NULL,
  effect_fact TEXT NOT NULL, cause_fact TEXT NOT NULL,
  verdict TEXT NOT NULL CHECK(verdict IN ('causal','not_causal')),
  decided_at TEXT NOT NULL,
  PRIMARY KEY(tenant,account,agent,profile,effect_fact,cause_fact)
);
CREATE TABLE IF NOT EXISTS memory_jobs (
  id TEXT PRIMARY KEY, tenant TEXT NOT NULL, account TEXT NOT NULL, agent TEXT NOT NULL,
  memory_id TEXT NOT NULL, revision INTEGER NOT NULL, kind TEXT NOT NULL,
  profile TEXT NOT NULL, state TEXT NOT NULL, claim_token TEXT, context TEXT NOT NULL,
  reason TEXT, created_at TEXT NOT NULL, updated_at TEXT NOT NULL,
  UNIQUE(tenant,account,agent,memory_id,revision,kind,profile)
);
CREATE TABLE IF NOT EXISTS memory_extraction_windows (
  window_id TEXT PRIMARY KEY NOT NULL,
  tenant TEXT NOT NULL, account TEXT NOT NULL, agent TEXT NOT NULL,
  source_kind TEXT NOT NULL CHECK (source_kind IN ('hi', 'agent-main')),
  connection_id TEXT NOT NULL, conversation_id TEXT NOT NULL, thread_key TEXT NOT NULL,
  revision INTEGER NOT NULL DEFAULT 1 CHECK (revision >= 1),
  state TEXT NOT NULL CHECK (state IN ('open','sealed','processing','processed','skipped','failed')),
  opened_at INTEGER NOT NULL,
  last_received_at INTEGER NOT NULL,
  sealed_at INTEGER,
  claim_token TEXT,
  lease_until INTEGER
) STRICT;
CREATE TABLE IF NOT EXISTS memory_recent_messages (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  tenant TEXT NOT NULL, account TEXT NOT NULL, agent TEXT NOT NULL,
  source_kind TEXT NOT NULL CHECK (source_kind IN ('hi', 'agent-main')),
  connection_id TEXT NOT NULL, conversation_id TEXT NOT NULL, thread_key TEXT NOT NULL,
  source_message_id TEXT NOT NULL,
  source_revision INTEGER NOT NULL CHECK (source_revision >= 1),
  sent_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL,
  author_id TEXT,
  author_role TEXT,
  reply_to_message_id TEXT,
  window_id TEXT REFERENCES memory_extraction_windows(window_id),
  state TEXT NOT NULL CHECK (state IN ('active','retracted')),
  body TEXT NOT NULL,
  UNIQUE (tenant, account, agent, source_kind, connection_id, conversation_id, source_message_id),
  CHECK ((state = 'active' AND window_id IS NOT NULL) OR
    (state = 'retracted' AND window_id IS NULL AND body = ''))
) STRICT;
CREATE TABLE IF NOT EXISTS memory_recent_jsonl_imports (
  id TEXT PRIMARY KEY NOT NULL,
  tenant TEXT NOT NULL,
  account TEXT NOT NULL,
  agent TEXT NOT NULL,
  import_key_hash TEXT NOT NULL,
  deleted INTEGER NOT NULL DEFAULT 0 CHECK (deleted IN (0, 1)),
  format TEXT CHECK (format IN ('codex', 'hh-transcript', 'hh-diagnostics')),
  last_start_line INTEGER,
  next_line INTEGER,
  last_hash TEXT,
  last_added_chunks INTEGER,
  last_skipped_records INTEGER,
  UNIQUE (tenant, account, agent, import_key_hash)
) STRICT;
CREATE TABLE IF NOT EXISTS memory_recent_jsonl_chunks (
  row_id INTEGER PRIMARY KEY AUTOINCREMENT,
  import_id TEXT NOT NULL REFERENCES memory_recent_jsonl_imports(id),
  tenant TEXT NOT NULL,
  account TEXT NOT NULL,
  agent TEXT NOT NULL,
  line INTEGER NOT NULL,
  part INTEGER NOT NULL,
  body TEXT NOT NULL,
  role TEXT NOT NULL CHECK (role IN ('user', 'assistant')),
  occurred_at TEXT,
  indexed_at INTEGER NOT NULL,
  UNIQUE (import_id, line, part)
) STRICT;
CREATE TABLE IF NOT EXISTS sequence_high_water_marks (
  table_name TEXT PRIMARY KEY,
  max_seq INTEGER NOT NULL CHECK (max_seq >= 0)
) STRICT;
CREATE VIRTUAL TABLE IF NOT EXISTS memory_fts USING fts5(title_tokens, search_text, tokenize='unicode61');
CREATE VIRTUAL TABLE IF NOT EXISTS memory_recent_fts USING fts5(search_text, tokenize='unicode61');
CREATE VIRTUAL TABLE IF NOT EXISTS memory_recent_jsonl_fts USING fts5(search_text, tokenize='unicode61');
CREATE TRIGGER IF NOT EXISTS memory_recent_delete_fts AFTER DELETE ON memory_recent_messages
BEGIN DELETE FROM memory_recent_fts WHERE rowid = OLD.id; END;
CREATE TRIGGER IF NOT EXISTS memory_recent_jsonl_delete_fts AFTER DELETE ON memory_recent_jsonl_chunks
BEGIN DELETE FROM memory_recent_jsonl_fts WHERE rowid = OLD.row_id; END;`;

export const ORIGINAL_CONVERSATION_INDEX_SQL = `CREATE INDEX IF NOT EXISTS memory_original_conversation_time ON memory_documents (
    tenant, account, agent, json_extract(document,'$.source.conversationId'),
    (substr(json_extract(document,'$.source.id'),1,6)='event:'),
    julianday(json_extract(document,'$.source.occurredAt')), id
  ) WHERE status='active' AND json_extract(document,'$.source.kind')='original'
    AND json_extract(document,'$.goalId') IS NULL;`;

export const PA_MEMORY_INDEX_STATEMENTS: readonly string[] = [
  ORIGINAL_CONVERSATION_INDEX_SQL,
  `CREATE INDEX IF NOT EXISTS memory_documents_type ON memory_documents (
  tenant, account, agent, json_extract(document, '$.type')
) WHERE status = 'active';`,
  'CREATE INDEX IF NOT EXISTS memory_chunks_resource ON memory_chunks(tenant,account,agent,memory_id,revision);',
  'CREATE INDEX IF NOT EXISTS memory_vectors_scope ON memory_vectors(tenant,account,agent,profile);',
  'CREATE INDEX IF NOT EXISTS memory_graph_scope ON memory_graph(tenant,account,agent,profile);',
  'CREATE INDEX IF NOT EXISTS memory_jobs_queue ON memory_jobs(state,kind,profile,created_at,id);',
  `CREATE UNIQUE INDEX IF NOT EXISTS memory_recent_one_open_window
  ON memory_extraction_windows
    (tenant, account, agent, source_kind, connection_id, conversation_id, thread_key)
  WHERE state = 'open';`,
  `CREATE INDEX IF NOT EXISTS memory_recent_windows_by_scope
  ON memory_extraction_windows (tenant, account, agent, state, sealed_at, window_id);`,
  `CREATE INDEX IF NOT EXISTS memory_recent_messages_by_window
  ON memory_recent_messages (window_id, sent_at, id);`,
  `CREATE INDEX IF NOT EXISTS memory_recent_messages_by_scope_time
  ON memory_recent_messages
    (tenant, account, agent, source_kind, connection_id, conversation_id, sent_at DESC, id DESC)
  WHERE state = 'active';`,
  `CREATE INDEX IF NOT EXISTS memory_recent_messages_all_scope_time
  ON memory_recent_messages (tenant, account, agent, sent_at DESC, id DESC)
  WHERE state = 'active';`,
  `CREATE INDEX IF NOT EXISTS memory_recent_messages_by_expiry
  ON memory_recent_messages (expires_at, id);`,
  `CREATE INDEX IF NOT EXISTS memory_recent_jsonl_scope_time
  ON memory_recent_jsonl_chunks (tenant, account, agent, indexed_at DESC, row_id DESC);`,
];

export const PA_MEMORY_INDEXES_SQL = PA_MEMORY_INDEX_STATEMENTS.join('\n');

/**
 * Full DDL for per-PA `pa-memory.sqlite` (long-term memory, recent memory, recent JSONL, and local FTS5).
 */
export const PA_MEMORY_SCHEMA_SQL = `${PA_MEMORY_TABLES_SQL}
${PA_MEMORY_INDEXES_SQL}`;

/** Unified single-file SQLite schema (combining all 4 domain schemas for v1-style databases). */
export const UNIFIED_SCHEMA_SQL = [
  SHARED_SCHEMA_SQL,
  PA_MAIN_SCHEMA_SQL,
  PA_EVENTS_SCHEMA_SQL,
  PA_MEMORY_SCHEMA_SQL,
].join('\n');
