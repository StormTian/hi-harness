import assert from 'node:assert/strict';
import { access, mkdir, readdir, readFile, stat, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { gzipSync } from 'node:zlib';
import { ApplicationError } from '@hi-harness/contracts';
import { identifyPrivatePath } from '@hi-harness/fs';
import { loadInstalledPlugins } from '@hi-harness/plugin-sdk';
import { closeRuntimeStorage, openRuntimeStorage } from '../../apps/runtime-service/dist/index.js';
import {
  createStorageInstancesController,
  createStorageRetirementManager,
  EVENT_COLLECTIONS,
  StorageManager,
  TopologyCoordinator,
} from '../../packages/storage/dist/index.js';
import { applySqliteV1Migrations as migrateLegacyV1 } from '../../plugins/storage/sqlite/dist/index.js';
import {
  computeAgentDirName,
  createSqliteV2Backend,
  sqliteStoragePlugin,
} from '../../plugins/storage/sqlite/dist/index.js';
import { testDirectory } from '../support/test-directory.mjs';

const repoRoot = path.resolve(fileURLToPath(new URL('../..', import.meta.url)));
const sqliteStoragePluginEntry = path.join(repoRoot, 'plugins/storage/sqlite/dist/index.js');

const TENANT_ID = 'local';
const ACCOUNT_ID = 'acct-e2e';
const PRINCIPAL_ID = 'principal-e2e';
const PA1 = { tenantId: TENANT_ID, accountId: ACCOUNT_ID, agentId: 'pa-alpha' };
const PA2 = { tenantId: TENANT_ID, accountId: ACCOUNT_ID, agentId: 'pa-beta' };

const FIXED_NOW_ISO = '2026-06-15T12:00:00.000Z';
const FIXED_NOW_MS = Date.parse(FIXED_NOW_ISO);
const HOUR_MS = 60 * 60 * 1000;

function makeRequestContext(scope, principalId = PRINCIPAL_ID) {
  return {
    scope,
    principalId,
    requestId: `req-${scope.agentId}`,
    traceId: `trace-${scope.agentId}`,
  };
}

function makeAccountContext(
  tenantId = TENANT_ID,
  accountId = ACCOUNT_ID,
  principalId = PRINCIPAL_ID,
) {
  return {
    scope: { tenantId, accountId },
    principalId,
    requestId: 'req-account-e2e',
    traceId: 'trace-account-e2e',
  };
}

async function pathExists(targetPath) {
  try {
    await access(targetPath);
    return true;
  } catch {
    return false;
  }
}

async function listFilesRecursive(dir) {
  if (!(await pathExists(dir))) return [];
  const entries = await readdir(dir, { withFileTypes: true });
  const files = [];
  for (const entry of entries) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      files.push(...(await listFilesRecursive(full)));
    } else {
      files.push(full);
    }
  }
  return files;
}

async function createStoragePluginCatalog(rootDir) {
  const catalogPath = path.join(rootDir, 'plugin-catalog.json');
  const catalog = {
    version: 1,
    plugins: [
      {
        manifest: {
          id: 'storage-sqlite',
          kind: 'storage',
          version: '0.1.0',
          contractVersion: 1,
          implementation: 'implemented',
          name: 'SQLite Storage',
          description:
            'SQLite v2 1+3N per-PA split storage backend with encapsulated offline migrator.',
        },
        module: sqliteStoragePluginEntry,
        export: 'sqliteStoragePlugin',
      },
    ],
  };
  await writeFile(catalogPath, JSON.stringify(catalog, null, 2) + '\n');
  return loadInstalledPlugins(catalogPath, (specifier) => import.meta.resolve(specifier));
}

function float32Blob(values) {
  return new Uint8Array(new Float32Array(values).buffer);
}

/**
 * Seeds a rich legacy SQLite v1 `pa.sqlite` across 2 PAs, shared account tables,
 * output-requests, all 14 EVENT_COLLECTIONS, arbitrary custom extension collections,
 * all 3 FTS5 tables (`memory_fts`, `memory_recent_fts`, `memory_recent_jsonl_fts`),
 * planning tables (`goals`, `tasks`, `progress`, `progress_legacy`), and stats tables
 * (`model_usage`, `prompt_captures`).
 */
function seedRichLegacyV1Database(filePath) {
  const db = new DatabaseSync(filePath);
  try {
    db.exec('PRAGMA foreign_keys = ON; PRAGMA journal_mode = WAL;');
    const info = migrateLegacyV1(db);
    assert.equal(info.schemaVersion, 38);

    db.exec('BEGIN IMMEDIATE');

    // 1. Account data
    db.prepare(
      `INSERT INTO accounts (tenant_id, account_id, username, password_hash, created_at, external_provider, external_subject)
       VALUES (?, ?, ?, ?, ?, ?, ?)`,
    ).run(TENANT_ID, ACCOUNT_ID, 'alice@example.com', 'hash-alice', FIXED_NOW_ISO, null, null);
    db.prepare(
      `INSERT INTO accounts (tenant_id, account_id, username, password_hash, created_at, external_provider, external_subject)
       VALUES (?, ?, ?, ?, ?, ?, ?)`,
    ).run(TENANT_ID, 'acct-oidc', 'bob@example.com', null, FIXED_NOW_ISO, 'oidc', 'sub-bob');

    db.prepare(
      `INSERT INTO account_sessions (token_hash, tenant_id, account_id, expires_at)
       VALUES (?, ?, ?, ?)`,
    ).run('tok-hash-e2e', TENANT_ID, ACCOUNT_ID, '2026-12-31T23:59:59.000Z');

    db.prepare(
      `INSERT INTO account_profiles (tenant_id, account_id, display_name) VALUES (?, ?, ?)`,
    ).run(TENANT_ID, ACCOUNT_ID, 'Alice E2E');

    const avatarDataUrl = `data:image/png;base64,${Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).toString('base64')}`;
    db.prepare(
      `INSERT INTO account_avatars (tenant_id, account_id, data_url) VALUES (?, ?, ?)`,
    ).run(TENANT_ID, ACCOUNT_ID, avatarDataUrl);

    db.prepare(`INSERT INTO local_guest_spaces (tenant_id, account_id) VALUES (?, ?)`).run(
      TENANT_ID,
      'guest-e2e-1',
    );

    // 2. Records: account-level, custom extensions, output-requests, and all 14 EVENT_COLLECTIONS
    const insertRecord = db.prepare(
      `INSERT INTO records (tenant, account, agent, collection, id, revision, value)
       VALUES (?, ?, ?, ?, ?, ?, ?)`,
    );
    insertRecord.run(
      TENANT_ID,
      ACCOUNT_ID,
      '',
      'agent_directory_v1',
      'dir-1',
      2,
      JSON.stringify({ agents: [PA1.agentId, PA2.agentId] }),
    );
    insertRecord.run(
      TENANT_ID,
      ACCOUNT_ID,
      PA1.agentId,
      'custom-plugin-state',
      'ext-alpha-1',
      3,
      JSON.stringify({ plugin: 'alpha-ext', counter: 7 }),
    );
    insertRecord.run(
      TENANT_ID,
      ACCOUNT_ID,
      PA2.agentId,
      'third-party-ext-notes',
      'ext-beta-1',
      1,
      JSON.stringify({ plugin: 'beta-ext', note: 'arbitrary-collection-preserved' }),
    );

    insertRecord.run(
      TENANT_ID,
      ACCOUNT_ID,
      PA1.agentId,
      'output-requests',
      'out-pa1-written',
      2,
      JSON.stringify({
        principalId: PRINCIPAL_ID,
        fingerprint: 'fp-pa1-written',
        origin: { runId: 'run-1', conversationId: 'conv-1' },
        mergedInto: null,
        status: 'written',
        input: {
          itemRef: { type: 'goal', id: 'goal-pa1-1' },
          content: { type: 'text', text: 'Done!' },
        },
        createdAt: '2026-06-15T10:00:00.000Z',
        reservedAt: '2026-06-15T09:59:00.000Z',
        version: 2,
        notifiedVersion: 2,
      }),
    );
    insertRecord.run(
      TENANT_ID,
      ACCOUNT_ID,
      PA2.agentId,
      'output-requests',
      'out-pa2-written',
      1,
      JSON.stringify({
        principalId: PRINCIPAL_ID,
        fingerprint: 'fp-pa2-written',
        origin: { runId: 'run-2', conversationId: 'conv-2' },
        mergedInto: null,
        status: 'written',
        input: { content: { type: 'text', text: 'Beta done' } },
        createdAt: '2026-06-15T10:30:00.000Z',
        reservedAt: null,
        version: 1,
        notifiedVersion: 1,
      }),
    );
    // Clear v1 output_index so v1->v2 migration proves it rebuilds output_index cleanly.
    db.exec('DELETE FROM output_index; DELETE FROM output_index_scopes;');

    for (const collection of EVENT_COLLECTIONS) {
      const value =
        collection === 'events'
          ? {
              received: {
                event: {
                  timestamp: '2026-06-15T08:00:00.000Z',
                  body: { text: 'pa1 event body' },
                  client: { app: 'cli', detail: { plugin_id: 'plug-1', connection_id: 'conn-1' } },
                },
              },
            }
          : collection === 'channel_checkpoints'
            ? { cursor: 'chk-pa1-100', updatedAt: FIXED_NOW_ISO }
            : { collection, owner: PA1.agentId };
      insertRecord.run(
        TENANT_ID,
        ACCOUNT_ID,
        PA1.agentId,
        collection,
        `id-${collection}-1`,
        1,
        JSON.stringify(value),
      );
    }
    insertRecord.run(
      TENANT_ID,
      ACCOUNT_ID,
      PA2.agentId,
      'channel_checkpoints',
      'chk-pa2-1',
      4,
      JSON.stringify({ cursor: 'chk-pa2-400', updatedAt: FIXED_NOW_ISO }),
    );
    insertRecord.run(
      TENANT_ID,
      ACCOUNT_ID,
      PA2.agentId,
      'events',
      'evt-pa2-1',
      1,
      JSON.stringify({
        received: {
          event: { timestamp: '2026-06-15T09:00:00.000Z', body: { text: 'pa2 event body' } },
        },
      }),
    );

    // 3. Planning: goals, goal_sessions, tasks, task_confirmation_responses, progress, progress_legacy
    const insertGoal = db.prepare(
      `INSERT INTO goals (
         goal_id, tenant_id, owner_principal_id, title, description, domain, kind,
         home_conversation_id, done_when, rules_json, state, revision, generation,
         created_at, updated_at, account_id, agent_id
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    );
    insertGoal.run(
      'goal-pa1-1',
      TENANT_ID,
      PRINCIPAL_ID,
      'Alpha Migration Goal',
      'Verify full v1->v2 runtime fidelity',
      'engineering',
      'outcome',
      'conv-1',
      JSON.stringify(['All stores pass']),
      JSON.stringify([]),
      'active',
      2,
      1,
      FIXED_NOW_ISO,
      FIXED_NOW_ISO,
      ACCOUNT_ID,
      PA1.agentId,
    );
    insertGoal.run(
      'goal-pa2-1',
      TENANT_ID,
      PRINCIPAL_ID,
      'Beta Ongoing Goal',
      'Keep secondary PA isolated',
      null,
      'ongoing',
      'conv-2',
      JSON.stringify([]),
      JSON.stringify([]),
      'active',
      1,
      1,
      FIXED_NOW_ISO,
      FIXED_NOW_ISO,
      ACCOUNT_ID,
      PA2.agentId,
    );
    db.prepare(
      `INSERT INTO goal_sessions (goal_id, goal_session_id, plan_version, checkpoint_version, current_round_id, pending_event_ids, state)
       VALUES (?, ?, ?, ?, ?, ?, ?)`,
    ).run('goal-pa1-1', 'gs-pa1-1', 2, 1, 'round-1', JSON.stringify([]), 'idle');
    db.prepare(
      `INSERT INTO goal_sessions (goal_id, goal_session_id, plan_version, checkpoint_version, current_round_id, pending_event_ids, state)
       VALUES (?, ?, ?, ?, ?, ?, ?)`,
    ).run('goal-pa2-1', 'gs-pa2-1', 1, 0, null, JSON.stringify([]), 'idle');

    const insertTask = db.prepare(
      `INSERT INTO tasks (
         task_id, tenant_id, account_id, agent_id, goal_id, conversation_id,
         worker, title, description, done_when, depends_on, state,
         revision, created_at, updated_at, check_at, due_at, confirmation
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    );
    insertTask.run(
      'task-pa1-1',
      TENANT_ID,
      ACCOUNT_ID,
      PA1.agentId,
      'goal-pa1-1',
      null,
      'agent',
      'Check FTS tables',
      'Ensure all 3 FTS5 tables work',
      JSON.stringify(['Hits returned']),
      JSON.stringify([]),
      'open',
      1,
      FIXED_NOW_ISO,
      FIXED_NOW_ISO,
      null,
      null,
      null,
    );
    insertTask.run(
      'task-pa2-1',
      TENANT_ID,
      ACCOUNT_ID,
      PA2.agentId,
      'goal-pa2-1',
      null,
      'human',
      'Check PA2 isolation',
      'Verify PA2 data stays isolated',
      JSON.stringify([]),
      JSON.stringify([]),
      'open',
      1,
      FIXED_NOW_ISO,
      FIXED_NOW_ISO,
      null,
      null,
      null,
    );

    const insertProgress = db.prepare(
      `INSERT INTO progress (
         seq, progress_id, tenant_id, account_id, agent_id, owner_id,
         subject_type, subject_id, operation_id, summary, content,
         card_json, evidence_refs, actor_type, actor_id, run_id, recorded_at
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    );
    insertProgress.run(
      10,
      'prog-pa1-10',
      TENANT_ID,
      ACCOUNT_ID,
      PA1.agentId,
      PRINCIPAL_ID,
      'goal',
      'goal-pa1-1',
      'op-prog-10',
      'Initial milestone',
      'Completed phase 1',
      null,
      JSON.stringify([]),
      'agent',
      PA1.agentId,
      'run-1',
      '2026-06-15T10:00:00.000Z',
    );
    insertProgress.run(
      42,
      'prog-pa2-42',
      TENANT_ID,
      ACCOUNT_ID,
      PA2.agentId,
      PRINCIPAL_ID,
      'goal',
      'goal-pa2-1',
      'op-prog-42',
      'Beta high-water milestone',
      'Sets global maxSeq=42',
      null,
      JSON.stringify([]),
      'agent',
      PA2.agentId,
      'run-2',
      '2026-06-15T11:00:00.000Z',
    );

    db.prepare(
      `INSERT INTO progress_legacy (
         seq, progress_id, tenant_id, account_id, agent_id, owner_id,
         subject_type, subject_id, operation_id, summary, content,
         card_json, evidence_refs, actor_type, actor_id, run_id, conversation_id, recorded_at, published
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(
      1,
      'legacy-prog-1',
      TENANT_ID,
      ACCOUNT_ID,
      PA1.agentId,
      PRINCIPAL_ID,
      'goal',
      'goal-pa1-1',
      'op-legacy-1',
      'Legacy report',
      'Historical published entry',
      null,
      '[]',
      'system',
      'sys',
      null,
      'conv-1',
      '2026-06-10T00:00:00.000Z',
      1,
    );

    // 4. Stats: model_usage, prompt_capture_enabled, prompt_captures
    const insertUsage = db.prepare(
      `INSERT INTO model_usage (
         tenant, account, agent, id, occurred_at, sequence, scenario, session_id,
         title, model, provider, input_tokens, output_tokens, cache_read_tokens,
         cache_write_tokens, reasoning_tokens, source
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    );
    insertUsage.run(
      TENANT_ID,
      ACCOUNT_ID,
      PA1.agentId,
      'usage-pa1-1',
      '2026-06-15T10:00:00.000Z',
      1,
      'chat',
      'sess-1',
      'Alpha chat',
      'gpt-test',
      'openai',
      120,
      80,
      10,
      5,
      0,
      'user',
    );
    insertUsage.run(
      TENANT_ID,
      ACCOUNT_ID,
      PA2.agentId,
      'usage-pa2-1',
      '2026-06-15T11:00:00.000Z',
      1,
      'memory',
      'sess-2',
      'Beta background',
      'gpt-test',
      'openai',
      300,
      100,
      0,
      0,
      0,
      'background',
    );
    db.prepare(
      `INSERT INTO prompt_capture_enabled (tenant, account, agent, principal, enabled_at)
       VALUES (?, ?, ?, ?, ?)`,
    ).run(TENANT_ID, ACCOUNT_ID, PA1.agentId, PRINCIPAL_ID, FIXED_NOW_ISO);
    const compressedPromptBody = gzipSync(
      Buffer.from(JSON.stringify({ system: 'v1 migrated system prompt', user: 'v1 user' }), 'utf8'),
    );
    db.prepare(
      `INSERT INTO prompt_captures (tenant, account, agent, principal, id, observation_id, captured_at, source, sections, body)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(
      TENANT_ID,
      ACCOUNT_ID,
      PA1.agentId,
      PRINCIPAL_ID,
      'cap-pa1-1',
      'obs-pa1-1',
      FIXED_NOW_ISO,
      'provider_request',
      JSON.stringify(['system', 'user']),
      compressedPromptBody,
    );

    // 5. Memory + all 3 FTS5 tables (`memory_fts`, `memory_recent_fts`, `memory_recent_jsonl_fts`)
    const pa1Context = makeRequestContext(PA1);
    const pa2Context = makeRequestContext(PA2);
    const insertMemDoc = db.prepare(
      `INSERT INTO memory_documents (
         tenant, account, agent, id, revision, status, document, content_hash, context,
         keyword_version, vector_profile, graph_profile, vector_state, graph_state,
         vector_reason, graph_reason, created_at, updated_at
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    );
    insertMemDoc.run(
      TENANT_ID,
      ACCOUNT_ID,
      PA1.agentId,
      'mem-pa1-1',
      1,
      'active',
      JSON.stringify({
        type: 'note',
        title: 'Quasar Architecture Note',
        content: 'Detailed note about quasar storage topology.',
        tags: ['storage'],
        source: { kind: 'conversation' },
      }),
      'hash-mem-pa1-1',
      JSON.stringify(pa1Context),
      'kw-v1',
      'vec-v1',
      'graph-v1',
      'ready',
      'ready',
      null,
      null,
      FIXED_NOW_ISO,
      FIXED_NOW_ISO,
    );
    insertMemDoc.run(
      TENANT_ID,
      ACCOUNT_ID,
      PA2.agentId,
      'mem-pa2-1',
      1,
      'active',
      JSON.stringify({
        type: 'note',
        title: 'Nebula Isolated Note',
        content: 'Beta isolated memory note about nebula.',
        tags: ['beta'],
        source: { kind: 'conversation' },
      }),
      'hash-mem-pa2-1',
      JSON.stringify(pa2Context),
      'kw-v1',
      null,
      null,
      'disabled',
      'disabled',
      null,
      null,
      FIXED_NOW_ISO,
      FIXED_NOW_ISO,
    );

    const insertChunk = db.prepare(
      `INSERT INTO memory_chunks (tenant, account, agent, memory_id, revision, chunk_id, value)
       VALUES (?, ?, ?, ?, ?, ?, ?)`,
    );
    const insertMemFts = db.prepare(
      `INSERT INTO memory_fts (rowid, title_tokens, search_text) VALUES (?, ?, ?)`,
    );
    const c1 = insertChunk.run(
      TENANT_ID,
      ACCOUNT_ID,
      PA1.agentId,
      'mem-pa1-1',
      1,
      'chk-pa1-1',
      JSON.stringify({
        chunkId: 'chk-pa1-1',
        text: 'Detailed note about quasar storage topology.',
        searchTitle: 'Quasar Architecture Note',
        searchText: 'quasar storage topology',
        start: 0,
        end: 44,
      }),
    );
    insertMemFts.run(c1.lastInsertRowid, 'Quasar Architecture Note', 'quasar storage topology');

    const c2 = insertChunk.run(
      TENANT_ID,
      ACCOUNT_ID,
      PA2.agentId,
      'mem-pa2-1',
      1,
      'chk-pa2-1',
      JSON.stringify({
        chunkId: 'chk-pa2-1',
        text: 'Beta isolated memory note about nebula.',
        searchTitle: 'Nebula Isolated Note',
        searchText: 'nebula isolated memory',
        start: 0,
        end: 39,
      }),
    );
    insertMemFts.run(c2.lastInsertRowid, 'Nebula Isolated Note', 'nebula isolated memory');

    db.prepare(
      `INSERT INTO memory_vectors (tenant, account, agent, memory_id, revision, profile, chunk_id, segment_id, source_span, vector)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(
      TENANT_ID,
      ACCOUNT_ID,
      PA1.agentId,
      'mem-pa1-1',
      1,
      'vec-v1',
      'chk-pa1-1',
      'seg-0',
      JSON.stringify({ start: 0, end: 44 }),
      JSON.stringify([0.5, 0.25, 0.75, 0.125]),
    );
    db.prepare(
      `INSERT INTO memory_graph (tenant, account, agent, memory_id, revision, profile, fact_id, chunk_id, fact, vector)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(
      TENANT_ID,
      ACCOUNT_ID,
      PA1.agentId,
      'mem-pa1-1',
      1,
      'graph-v1',
      'fact-1',
      'chk-pa1-1',
      JSON.stringify({
        factId: 'fact-1',
        subject: 'Quasar',
        predicate: 'uses',
        object: 'SplitStorage',
        quotes: [{ text: 'Quasar uses SplitStorage' }],
      }),
      float32Blob([0.25, 0.5, 0.75, 1.0]),
    );

    db.prepare(
      `INSERT INTO memory_extraction_windows (
         window_id, tenant, account, agent, source_kind, connection_id, conversation_id,
         thread_key, revision, state, opened_at, last_received_at, sealed_at, claim_token, lease_until
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(
      'win-pa1-1',
      TENANT_ID,
      ACCOUNT_ID,
      PA1.agentId,
      'agent-main',
      'conn-1',
      'conv-1',
      '',
      1,
      'open',
      FIXED_NOW_MS - 10_000,
      FIXED_NOW_MS - 1_000,
      null,
      null,
      null,
    );
    db.prepare(
      `INSERT INTO memory_recent_messages (
         id, tenant, account, agent, source_kind, connection_id, conversation_id,
         thread_key, source_message_id, source_revision, sent_at, expires_at,
         author_id, author_role, reply_to_message_id, window_id, state, body
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(
      150,
      TENANT_ID,
      ACCOUNT_ID,
      PA1.agentId,
      'agent-main',
      'conn-1',
      'conv-1',
      '',
      'src-msg-150',
      1,
      FIXED_NOW_MS - 5_000,
      FIXED_NOW_MS + 86_400_000,
      'user-1',
      'user',
      null,
      'win-pa1-1',
      'active',
      'Discussing comet telemetry rollout',
    );
    db.prepare(`INSERT INTO memory_recent_fts (rowid, search_text) VALUES (?, ?)`).run(
      150,
      'comet telemetry rollout',
    );

    db.prepare(
      `INSERT INTO memory_recent_jsonl_imports (
         id, tenant, account, agent, import_key_hash, deleted, format,
         last_start_line, next_line, last_hash, last_added_chunks, last_skipped_records
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(
      'imp-pa1-1',
      TENANT_ID,
      ACCOUNT_ID,
      PA1.agentId,
      'keyhash-e2e-1',
      0,
      'codex',
      1,
      5,
      'lasthash-e2e-1',
      1,
      0,
    );
    db.prepare(
      `INSERT INTO memory_recent_jsonl_chunks (
         row_id, import_id, tenant, account, agent, line, part, body, role, occurred_at, indexed_at
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(
      250,
      'imp-pa1-1',
      TENANT_ID,
      ACCOUNT_ID,
      PA1.agentId,
      1,
      0,
      'Transcript mentions aurora deployment steps',
      'user',
      FIXED_NOW_ISO,
      FIXED_NOW_MS - 3_000,
    );
    db.prepare(`INSERT INTO memory_recent_jsonl_fts (rowid, search_text) VALUES (?, ?)`).run(
      250,
      'aurora deployment steps',
    );

    db.exec('COMMIT');
  } catch (error) {
    try {
      db.exec('ROLLBACK');
    } catch {
      // Ignore rollback failure.
    }
    throw error;
  } finally {
    db.close();
  }
}

test('E2E 1: legacy v1 -> v2 1+3N startup migration, all 9 stores, RecordCache, MonotonicIdAllocator, and cross-stream guard', async (t) => {
  const root = await testDirectory('hh-e2e-v1-to-v2-');
  const dataRoot = path.join(root, 'data');
  const dbDir = path.join(dataRoot, 'db');
  await mkdir(dbDir, { recursive: true });

  const legacyPath = path.join(dbDir, 'pa.sqlite');
  seedRichLegacyV1Database(legacyPath);

  const installedPlugins = await createStoragePluginCatalog(root);
  const progressEvents = [];

  const handle = await openRuntimeStorage({
    dataRoot,
    databasePath: legacyPath,
    exclusive: true,
    legacyV1Policy: 'migrate',
    installedPlugins,
    reportStartupMigration: (progress) => {
      progressEvents.push(progress);
    },
    now: () => FIXED_NOW_ISO,
    nowMs: () => FIXED_NOW_MS,
  });
  t.after(() => closeRuntimeStorage(handle));

  assert.equal(handle.startup, 'migrated');
  assert.equal(handle.schemaVersion, 2);

  // 1. Verify all 4 migration progress phases
  const phases = new Set(progressEvents.map((ev) => ev.phase));
  assert.ok(phases.has('schema'), 'expected schema phase');
  assert.ok(phases.has('copy'), 'expected copy phase');
  assert.ok(phases.has('check'), 'expected check phase');
  assert.ok(phases.has('verify'), 'expected verify phase');

  // 2. Verify physical 1+3N files exist on disk
  const instanceRoot = path.join(dbDir, 'instances', 'standard-sqlite-v2-001');
  assert.equal(await pathExists(path.join(dbDir, 'db.json')), true);
  assert.equal(await pathExists(path.join(instanceRoot, 'shared.sqlite')), true);
  for (const scope of [PA1, PA2]) {
    const agentDir = path.join(instanceRoot, 'agents', computeAgentDirName(scope));
    assert.equal(await pathExists(path.join(agentDir, 'scope.json')), true);
    assert.equal(await pathExists(path.join(agentDir, 'pa-main.sqlite')), true);
    assert.equal(await pathExists(path.join(agentDir, 'pa-events.sqlite')), true);
    assert.equal(await pathExists(path.join(agentDir, 'pa-memory.sqlite')), true);
  }

  const { storage } = handle;
  const ctxPa1 = makeRequestContext(PA1);
  const ctxPa2 = makeRequestContext(PA2);
  const ctxAcct = makeAccountContext();

  // 3. StorageService: account records, custom extension records, output-requests, all 14 EVENT_COLLECTIONS
  const acctDirRecord = await storage.accountTransaction(ctxAcct, (tx) =>
    tx.get('agent_directory_v1', 'dir-1'),
  );
  assert.deepEqual(acctDirRecord?.value, { agents: [PA1.agentId, PA2.agentId] });

  const extAlpha = await storage.transaction(ctxPa1, (tx) =>
    tx.get('custom-plugin-state', 'ext-alpha-1'),
  );
  assert.deepEqual(extAlpha?.value, { plugin: 'alpha-ext', counter: 7 });

  const extBeta = await storage.transaction(ctxPa2, (tx) =>
    tx.get('third-party-ext-notes', 'ext-beta-1'),
  );
  assert.deepEqual(extBeta?.value, {
    plugin: 'beta-ext',
    note: 'arbitrary-collection-preserved',
  });

  const outPa1 = await storage.transaction(ctxPa1, (tx) =>
    tx.get('output-requests', 'out-pa1-written'),
  );
  assert.equal(outPa1?.value?.status, 'written');

  for (const collection of EVENT_COLLECTIONS) {
    const rec = await storage.transaction(ctxPa1, (tx) => tx.get(collection, `id-${collection}-1`));
    assert.ok(rec, `expected migrated record in event collection ${collection}`);
  }
  const pa2Checkpoint = await storage.transaction(ctxPa2, (tx) =>
    tx.get('channel_checkpoints', 'chk-pa2-1'),
  );
  assert.equal(pa2Checkpoint?.value?.cursor, 'chk-pa2-400');

  // Verify RecordCache hits cleanly on repeated reads
  const cacheBefore = storage.cacheStats();
  await storage.transaction(ctxPa1, (tx) => tx.get('custom-plugin-state', 'ext-alpha-1'));
  const cacheAfter = storage.cacheStats();
  assert.ok(
    cacheAfter.hits > cacheBefore.hits,
    `expected RecordCache hit count to increase (${cacheBefore.hits} -> ${cacheAfter.hits})`,
  );

  // Verify live writes via StorageService to both main and events (in separate transactions)
  await storage.transaction(ctxPa1, async (tx) => {
    await tx.put('custom-plugin-state', {
      id: 'ext-alpha-live',
      expectedRevision: null,
      value: { live: true },
    });
  });
  await storage.transaction(
    ctxPa1,
    async (tx) => {
      await tx.put('channel_checkpoints', {
        id: 'chk-pa1-live',
        expectedRevision: null,
        value: { cursor: 'live-200' },
      });
    },
    { stream: 'events' },
  );
  assert.deepEqual(
    (await storage.transaction(ctxPa1, (tx) => tx.get('custom-plugin-state', 'ext-alpha-live')))
      ?.value,
    { live: true },
  );
  assert.deepEqual(
    (await storage.transaction(ctxPa1, (tx) => tx.get('channel_checkpoints', 'chk-pa1-live')))
      ?.value,
    { cursor: 'live-200' },
  );

  // 4. Cross-stream write rejection (`events` + `main` in one tx)
  await assert.rejects(
    () =>
      storage.transaction(
        ctxPa1,
        async (tx) => {
          await tx.put('events', {
            id: 'cross-evt-1',
            expectedRevision: null,
            value: { bad: true },
          });
          await tx.put('custom-plugin-state', {
            id: 'cross-main-1',
            expectedRevision: null,
            value: { bad: true },
          });
        },
        { stream: 'events' },
      ),
    (error) =>
      error instanceof ApplicationError &&
      error.code === 'invalid_request' &&
      error.message === 'cross_stream_write_unsupported',
  );
  assert.equal(await storage.transaction(ctxPa1, (tx) => tx.get('events', 'cross-evt-1')), null);
  assert.equal(
    await storage.transaction(ctxPa1, (tx) => tx.get('custom-plugin-state', 'cross-main-1')),
    null,
  );

  // 5. Store 1: accounts
  assert.equal((await storage.accounts.find('alice@example.com'))?.accountId, ACCOUNT_ID);
  assert.equal((await storage.accounts.findExternal('oidc', 'sub-bob'))?.accountId, 'acct-oidc');
  assert.equal(await storage.accounts.displayName(TENANT_ID, ACCOUNT_ID), 'Alice E2E');
  assert.ok(
    (await storage.accounts.avatarDataUrl(TENANT_ID, ACCOUNT_ID))?.startsWith(
      'data:image/png;base64,',
    ),
  );
  assert.equal(
    (await storage.accounts.session('tok-hash-e2e', FIXED_NOW_ISO))?.accountId,
    ACCOUNT_ID,
  );
  assert.equal(await storage.accounts.currentGuestId(TENANT_ID), 'guest-e2e-1');
  await storage.accounts.setDisplayName(TENANT_ID, ACCOUNT_ID, 'Alice Updated');
  assert.equal(await storage.accounts.displayName(TENANT_ID, ACCOUNT_ID), 'Alice Updated');

  // 6. Store 2 & 3: goals + tasks
  assert.equal((await storage.goals.get(PA1, 'goal-pa1-1'))?.title, 'Alpha Migration Goal');
  assert.equal((await storage.goals.get(PA2, 'goal-pa2-1'))?.title, 'Beta Ongoing Goal');
  const createdGoal = await storage.goals.create(PA2, {
    ownerPrincipalId: PRINCIPAL_ID,
    title: 'Post-Migration Goal',
    description: 'Created in v2',
    kind: 'outcome',
    homeConversationId: 'conv-2',
  });
  assert.equal((await storage.goals.get(PA2, createdGoal.goalId))?.title, 'Post-Migration Goal');

  assert.equal((await storage.tasks.get(PA1, 'task-pa1-1'))?.title, 'Check FTS tables');
  assert.equal((await storage.tasks.get(PA2, 'task-pa2-1'))?.title, 'Check PA2 isolation');
  const createdTask = await storage.tasks.create(PA1, {
    owner: { goalId: 'goal-pa1-1' },
    worker: 'agent',
    title: 'Post-Migration Task',
    description: 'Created in v2',
  });
  assert.equal(createdTask.status, 'created');
  assert.equal(createdTask.task.title, 'Post-Migration Task');

  // 7. Store 4: goalProgress + MonotonicIdAllocator cross-PA monotonicity (seeded maxSeq=42)
  const timelinePa1 = await storage.goalProgress.timeline(
    PA1,
    { type: 'goal', id: 'goal-pa1-1' },
    { limit: 10 },
  );
  assert.ok(timelinePa1.items.some((item) => item.progressId === 'prog-pa1-10'));
  assert.ok(timelinePa1.items.some((item) => item.progressId === 'legacy-prog-1'));

  const appendedPa1 = await storage.goalProgress.append(PA1, {
    subject: { type: 'goal', id: 'goal-pa1-1' },
    operationId: 'op-live-pa1',
    summary: 'Live PA1 progress',
    content: 'Must allocate seq 43',
    actor: { type: 'agent', id: PA1.agentId },
  });
  assert.equal(appendedPa1.status, 'created');
  const appendedPa2 = await storage.goalProgress.append(PA2, {
    subject: { type: 'goal', id: 'goal-pa2-1' },
    operationId: 'op-live-pa2',
    summary: 'Live PA2 progress',
    content: 'Must allocate seq 44 without colliding with PA1',
    actor: { type: 'agent', id: PA2.agentId },
  });
  assert.equal(appendedPa2.status, 'created');
  assert.equal(storage.monotonicIds.peek('goal_progress'), 44);

  // Verify the physical seqs persisted in each PA's pa-main.sqlite are 43 and 44 (strictly monotonic, no collision)
  const pa1MainMax = await storage.topology.getPrimary().reader.maxSeq('goal_progress');
  assert.equal(pa1MainMax, 44);

  // 8. Store 5: memory.documents + memory_fts
  const memDocPa1 = await storage.memory.documents.get(PA1, 'mem-pa1-1');
  assert.equal(memDocPa1?.status, 'active');
  const ftsHitsPa1 = await storage.memory.documents.keywordSearch(PA1, ['quasar'], {}, 10);
  assert.equal(ftsHitsPa1.length, 1);
  assert.equal(ftsHitsPa1[0].memoryId, 'mem-pa1-1');
  const ftsHitsPa2 = await storage.memory.documents.keywordSearch(PA2, ['nebula'], {}, 10);
  assert.equal(ftsHitsPa2.length, 1);
  assert.equal(ftsHitsPa2[0].memoryId, 'mem-pa2-1');
  // PA isolation check
  assert.equal((await storage.memory.documents.keywordSearch(PA1, ['nebula'], {}, 10)).length, 0);

  const vecHits = await storage.memory.documents.vectorCandidates(PA1, 'vec-v1', {}, 10);
  assert.equal(vecHits.length, 1);
  const graphHits = await storage.memory.documents.graphCandidates(PA1, 'graph-v1', {}, 10);
  assert.equal(graphHits.length, 1);

  await storage.memory.documents.upsert(ctxPa1, {
    memoryId: 'mem-pa1-live',
    operationId: 'op-mem-live',
    expectedRevision: null,
    requestHash: 'req-hash-live',
    contentHash: 'content-hash-live',
    document: {
      memoryId: 'mem-pa1-live',
      type: 'fact',
      title: 'Pulsar Live Note',
      content: 'Live pulsar verification document.',
      tags: ['live'],
      source: { kind: 'conversation', occurredAt: FIXED_NOW_ISO },
    },
    chunks: [
      {
        chunkId: 'chk-live-1',
        content: 'Live pulsar verification document.',
        sourceSpan: { start: 0, end: 34 },
        headingPath: ['Pulsar Live Note'],
        searchText: 'pulsar verification document',
        searchTitle: 'Pulsar Live Note',
      },
    ],
    keywordVersion: 'kw-v1',
    vectorProfile: null,
    graphProfile: null,
    graphNotRequested: true,
  });
  const liveFtsHits = await storage.memory.documents.keywordSearch(PA1, ['pulsar'], {}, 10);
  assert.equal(liveFtsHits.length, 1);
  assert.equal(liveFtsHits[0].memoryId, 'mem-pa1-live');

  // 9. Store 6: memory.recent + memory_recent_fts + MonotonicIdAllocator (seeded maxSeq=150)
  const recentHits = await storage.memory.recent.recall(
    PA1,
    {
      conversations: [
        { sourceKind: 'agent-main', connectionId: 'conn-1', conversationId: 'conv-1' },
      ],
      terms: ['comet'],
      from: FIXED_NOW_MS - 60_000,
      to: FIXED_NOW_MS + 60_000,
      limit: 10,
    },
    FIXED_NOW_MS,
  );
  assert.equal(recentHits.length, 1);
  assert.match(recentHits[0].text, /comet telemetry/);

  await storage.memory.recent.ingest(
    PA1,
    {
      conversation: { sourceKind: 'agent-main', connectionId: 'conn-1', conversationId: 'conv-1' },
      messages: [
        {
          op: 'upsert',
          messageId: 'live-msg-pa1',
          sourceRevision: 1,
          sentAt: FIXED_NOW_ISO,
          text: 'Live meteor signal',
          searchText: 'meteor signal',
        },
      ],
    },
    FIXED_NOW_MS,
  );
  await storage.memory.recent.ingest(
    PA2,
    {
      conversation: { sourceKind: 'agent-main', connectionId: 'conn-2', conversationId: 'conv-2' },
      messages: [
        {
          op: 'upsert',
          messageId: 'live-msg-pa2',
          sourceRevision: 1,
          sentAt: FIXED_NOW_ISO,
          text: 'Live eclipse signal',
          searchText: 'eclipse signal',
        },
      ],
    },
    FIXED_NOW_MS,
  );
  assert.equal(storage.monotonicIds.peek('recent_message'), 152);
  assert.equal(await storage.topology.getPrimary().reader.maxSeq('recent_message'), 152);

  // 10. Store 7: memory.recentJsonl + memory_recent_jsonl_fts + MonotonicIdAllocator (seeded maxSeq=250)
  const jsonlHits = await storage.memory.recentJsonl.recall(PA1, {
    terms: ['aurora'],
    limit: 10,
  });
  assert.equal(jsonlHits.length, 1);
  assert.match(jsonlHits[0].text, /aurora deployment/);

  await storage.memory.recentJsonl.importBatch(
    PA1,
    {
      importKey: 'file:///logs/live-pa1.jsonl',
      format: 'codex',
      startLine: 1,
      nextLine: 2,
      hash: 'hash-live-pa1',
      skippedRecords: 0,
      chunks: [
        { line: 1, part: 0, text: 'zenith alpha chunk', role: 'user', searchText: 'zenith alpha' },
      ],
    },
    FIXED_NOW_MS,
  );
  await storage.memory.recentJsonl.importBatch(
    PA2,
    {
      importKey: 'file:///logs/live-pa2.jsonl',
      format: 'codex',
      startLine: 1,
      nextLine: 2,
      hash: 'hash-live-pa2',
      skippedRecords: 0,
      chunks: [
        {
          line: 1,
          part: 0,
          text: 'solstice beta chunk',
          role: 'user',
          searchText: 'solstice beta',
        },
      ],
    },
    FIXED_NOW_MS,
  );
  assert.equal(storage.monotonicIds.peek('recent_jsonl_chunk'), 252);
  assert.equal(await storage.topology.getPrimary().reader.maxSeq('recent_jsonl_chunk'), 252);

  // 11. Store 8 & 9: stats.usage + stats.prompts
  const totalsBefore = await storage.stats.usage.accountTotals(
    ctxPa1,
    '2026-01-01T00:00:00.000Z',
    '2027-01-01T00:00:00.000Z',
  );
  assert.equal(totalsBefore.user.calls, 1);
  assert.equal(totalsBefore.user.totalTokens, 200);
  assert.equal(totalsBefore.background.calls, 1);
  assert.equal(totalsBefore.background.totalTokens, 400);

  await storage.stats.usage.upsert(ctxPa1, {
    id: 'usage-pa1-live',
    occurredAt: FIXED_NOW_ISO,
    sequence: 2,
    scenario: 'chat',
    sessionId: 'sess-live',
    title: 'Live usage',
    model: 'gpt-test',
    provider: 'openai',
    source: 'user',
    usage: { inputTokens: 60, outputTokens: 40 },
  });
  const totalsAfter = await storage.stats.usage.accountTotals(
    ctxPa1,
    '2026-01-01T00:00:00.000Z',
    '2027-01-01T00:00:00.000Z',
  );
  assert.equal(totalsAfter.user.calls, 2);
  assert.equal(totalsAfter.user.totalTokens, 300);

  const migratedPrompt = await storage.stats.prompts.prompt(ctxPa1, 'cap-pa1-1');
  assert.equal(migratedPrompt.content.system, 'v1 migrated system prompt');
  await storage.stats.prompts.record(
    ctxPa1,
    'usage-pa1-live',
    'model_request',
    () => ({ system: 'v2 live system prompt' }),
    FIXED_NOW_ISO,
    'cap-pa1-live',
  );
  assert.equal(
    (await storage.stats.prompts.prompt(ctxPa1, 'cap-pa1-live')).content.system,
    'v2 live system prompt',
  );
});

test('E2E 2: 2-instance v2->v2 VACUUM INTO init, HybridPeerQueue spill/GC, online switchPrimary, retire, and proof-based cleanup', async (t) => {
  const root = await testDirectory('hh-e2e-multiwrite-');
  const dataRoot = path.join(root, 'data');
  const dbDir = path.join(dataRoot, 'db');
  const instancesRoot = path.join(dbDir, 'instances');
  const layoutPath = path.join(dbDir, 'db.json');
  const queueDir = path.join(dbDir, '.queue');
  const peerDir = path.join(instancesRoot, 'sqlite-v2-peer');

  const installedPlugins = await createStoragePluginCatalog(root);
  let clockMs = FIXED_NOW_MS;
  const nowMs = () => clockMs;
  const nowIso = () => new Date(clockMs).toISOString();

  const ctxPa1 = makeRequestContext(PA1);
  const ctxPa2 = makeRequestContext(PA2);

  // 1. Cold start via openRuntimeStorage -> seed initial data -> create second v2 peer via controller
  const initialHandle = await openRuntimeStorage({
    dataRoot,
    exclusive: true,
    installedPlugins,
    now: nowIso,
    nowMs,
  });
  let peerId;
  try {
    assert.equal(initialHandle.startup, 'initialized');
    await initialHandle.storage.transaction(ctxPa1, async (tx) => {
      await tx.put('notes', {
        id: 'seed-pa1',
        expectedRevision: null,
        value: { text: 'seeded before v2->v2 VACUUM INTO' },
      });
    });
    await initialHandle.storage.goals.create(PA2, {
      ownerPrincipalId: PRINCIPAL_ID,
      title: 'Seeded Goal PA2',
      description: 'Copied by VACUUM INTO',
      kind: 'ongoing',
      homeConversationId: 'conv-2',
    });

    const listBefore = (await initialHandle.controller.execute({ action: 'list' })).snapshot;
    const createRes = await initialHandle.controller.execute({
      action: 'create',
      operationId: 'op-create-peer-v2',
      expectedRevision: listBefore.configRevision,
      format: { format: 'sqlite', formatVersion: 2 },
      config: { rootDir: peerDir },
      makePrimary: false,
    });
    assert.equal(createRes.restartRequired, true);
    const createdInstance = createRes.snapshot.instances.find(
      (i) => i.id !== 'standard-sqlite-v2-001',
    );
    assert.ok(createdInstance);
    assert.equal(createdInstance.state, 'provisioning');
    peerId = createdInstance.id;
  } finally {
    await closeRuntimeStorage(initialHandle);
  }

  // 2. Restart openRuntimeStorage -> runs offline v2->v2 VACUUM INTO initialization for peer
  const migratedHandle = await openRuntimeStorage({
    dataRoot,
    exclusive: true,
    installedPlugins,
    now: nowIso,
    nowMs,
  });
  try {
    assert.equal(migratedHandle.startup, 'migrated');
    const snap = (await migratedHandle.controller.execute({ action: 'list' })).snapshot;
    assert.equal(snap.primaryStorageId, 'standard-sqlite-v2-001');
    const peerView = snap.instances.find((i) => i.id === peerId);
    assert.equal(peerView?.state, 'active');
    assert.equal(peerView?.onlinePrimaryAvailable, true);
  } finally {
    await closeRuntimeStorage(migratedHandle);
  }

  // 3. Reopen the 2-instance topology with a low maxMemoryBytes HybridPeerQueue and controllable peer gate
  //    to deterministically trigger RAM -> disk spill -> drain -> auto-revert to memory mode with 0 segments.
  const topology = await TopologyCoordinator.load({ layoutPath, now: nowIso });
  const primaryDir = path.join(instancesRoot, 'standard-sqlite-v2-001');
  const primaryBackend = await createSqliteV2Backend({
    id: 'standard-sqlite-v2-001',
    rootDir: primaryDir,
    exclusive: true,
  });
  const realPeerBackend = await createSqliteV2Backend({
    id: peerId,
    rootDir: peerDir,
    exclusive: true,
  });

  // Verify v2 -> v2 VACUUM INTO copied seeded data into the peer
  const peerSeedRecord = await realPeerBackend.reader.records.get(PA1, 'notes', 'seed-pa1');
  assert.deepEqual(peerSeedRecord?.value, { text: 'seeded before v2->v2 VACUUM INTO' });

  let gatePromise = Promise.resolve();
  let releaseGate = null;
  function pausePeer() {
    gatePromise = new Promise((resolve) => {
      releaseGate = resolve;
    });
  }
  function resumePeer() {
    const fn = releaseGate;
    releaseGate = null;
    gatePromise = Promise.resolve();
    fn?.();
  }

  const gatedPeerBackend = {
    get id() {
      return realPeerBackend.id;
    },
    get format() {
      return realPeerBackend.format;
    },
    get formatVersion() {
      return realPeerBackend.formatVersion;
    },
    get capabilities() {
      return realPeerBackend.capabilities;
    },
    get reader() {
      return realPeerBackend.reader;
    },
    writer: {
      async apply(batch, options) {
        await gatePromise;
        return realPeerBackend.writer.apply(batch, options);
      },
      async applyBatch(batches, options) {
        await gatePromise;
        return realPeerBackend.writer.applyBatch(batches, options);
      },
    },
    close() {
      return realPeerBackend.close();
    },
  };

  topology.registerBackend(primaryBackend);
  topology.registerBackend(gatedPeerBackend);

  const manager = new StorageManager({
    topology,
    exclusive: true,
    peerQueueOptions: {
      queueDir,
      maxMemoryBytes: 512,
      hardMemoryCapBytes: 32_768,
      segmentTargetBytes: 1024,
      revertMemoryRatio: 0.5,
    },
    now: nowIso,
    nowMs,
  });
  t.after(async () => {
    resumePeer();
    await manager.close({ localTimeoutMs: 5_000, remoteTimeoutMs: 2_000 }).catch(() => undefined);
  });

  const resolveInstancePath = (instance) =>
    instance.isRemote
      ? undefined
      : (instance.config?.rootDir ?? path.join(instancesRoot, instance.id));

  const retirement = createStorageRetirementManager({
    topology: manager.topology,
    peerQueue: manager.peerQueue,
    resolveInstancePath,
    nowMs,
    nowIso,
  });
  const controller = createStorageInstancesController({
    manager,
    formats: [sqliteStoragePlugin.storageFormat],
    retirement,
    resolveInstancePath,
    nowMs,
    nowIso,
  });

  // Pause peer apply so concurrent writes across PA1 & PA2 overflow maxMemoryBytes (512B) into disk spill segments
  pausePeer();
  const payload = 'x'.repeat(300);
  await Promise.all([
    ...Array.from({ length: 6 }, (_, idx) =>
      manager.transaction(ctxPa1, async (tx) => {
        await tx.put('notes', {
          id: `spill-pa1-${idx}`,
          expectedRevision: null,
          value: { idx, payload },
        });
      }),
    ),
    ...Array.from({ length: 6 }, (_, idx) =>
      manager.transaction(
        ctxPa2,
        async (tx) => {
          await tx.put('channel_checkpoints', {
            id: `spill-pa2-chk-${idx}`,
            expectedRevision: null,
            value: { idx, cursor: `cur-${idx}-${payload}` },
          });
        },
        { stream: 'events' },
      ),
    ),
    manager.goals.create(PA1, {
      ownerPrincipalId: PRINCIPAL_ID,
      title: 'Concurrent Spill Goal',
      description: payload,
      kind: 'outcome',
      homeConversationId: 'conv-1',
    }),
  ]);

  // Background spill flusher runs asynchronously off the commit critical path; wait briefly for segments.
  const spillDeadline = Date.now() + 5_000;
  while (
    Date.now() < spillDeadline &&
    (manager.peerQueueStats().diskSegments === 0 || manager.peerQueueStats().diskBytes === 0)
  ) {
    await new Promise((resolve) => setTimeout(resolve, 15));
  }

  const spilledStats = manager.peerQueueStats();
  assert.equal(spilledStats.mode, 'spill', 'expected HybridPeerQueue to enter spill mode');
  assert.ok(spilledStats.diskSegments > 0, 'expected >0 spill disk segments');
  assert.ok(spilledStats.diskBytes > 0, 'expected >0 spill disk bytes');
  const queueFilesWhileSpilled = await listFilesRecursive(queueDir);
  assert.ok(
    queueFilesWhileSpilled.length > 0,
    'expected physical spill segment files in .queue/run-*',
  );

  // Release peer gate and drain -> must auto-revert to pure memory mode with 0 leftover disk segments
  resumePeer();
  const drainResult = await manager.flushPeers({ localTimeoutMs: 10_000 });
  assert.equal(drainResult.ok, true);

  const drainedStats = manager.peerQueueStats();
  assert.equal(drainedStats.mode, 'memory', 'expected auto-revert to memory mode after drain');
  assert.equal(drainedStats.diskSegments, 0);
  assert.equal(drainedStats.diskBytes, 0);
  assert.equal(drainedStats.memoryEntries, 0);
  assert.equal(drainedStats.minAckedSeq, drainedStats.headSeq);

  const leftoverSegments = await listFilesRecursive(queueDir);
  assert.equal(
    leftoverSegments.length,
    0,
    `expected zero leftover spill segment files on disk, found: ${leftoverSegments.join(', ')}`,
  );

  // Confirm all concurrent writes arrived on the real SQLite v2 peer
  for (let idx = 0; idx < 6; idx++) {
    assert.equal(
      (await realPeerBackend.reader.records.get(PA1, 'notes', `spill-pa1-${idx}`))?.value?.idx,
      idx,
    );
    assert.equal(
      (await realPeerBackend.reader.records.get(PA2, 'channel_checkpoints', `spill-pa2-chk-${idx}`))
        ?.value?.idx,
      idx,
    );
  }

  // 4. Online switchPrimary via StorageInstancesController + verify RecordCache clears and reads/writes flip
  await manager.transaction(ctxPa1, (tx) => tx.get('notes', 'spill-pa1-0'));
  assert.ok(
    manager.cacheStats().entries > 0,
    'expected RecordCache to hold cached entry before switch',
  );

  const preSwitchSnap = (await controller.execute({ action: 'list' })).snapshot;
  const switchRes = await controller.execute({
    action: 'requestPrimary',
    operationId: 'op-online-switch',
    expectedRevision: preSwitchSnap.configRevision,
    targetId: peerId,
    online: true,
  });
  assert.equal(switchRes.restartRequired, undefined);
  assert.equal(switchRes.snapshot.primaryStorageId, peerId);
  assert.equal(manager.topology.getPrimaryId(), peerId);
  assert.equal(
    manager.cacheStats().entries,
    0,
    'expected RecordCache to clear completely on switchPrimary',
  );

  // Reads come from the new primary and new writes replicate back to the old primary (now peer)
  assert.equal(
    (await manager.transaction(ctxPa1, (tx) => tx.get('notes', 'spill-pa1-5')))?.value?.idx,
    5,
  );
  await manager.transaction(ctxPa1, async (tx) => {
    await tx.put('notes', {
      id: 'post-switch-write',
      expectedRevision: null,
      value: { writtenOn: peerId },
    });
  });
  assert.equal((await manager.flushPeers({ localTimeoutMs: 5_000 })).ok, true);
  assert.deepEqual(
    (await primaryBackend.reader.records.get(PA1, 'notes', 'post-switch-write'))?.value,
    { writtenOn: peerId },
  );

  // 5. Retire old primary + verify retention guard + active primary fileKey proof protection + cleanup
  // Active primary cannot be retired
  await assert.rejects(
    () =>
      controller.execute({
        action: 'retire',
        operationId: 'op-retire-active-primary-fail',
        expectedRevision: switchRes.snapshot.configRevision,
        targetId: peerId,
        delayed: false,
      }),
    (error) => error instanceof ApplicationError && error.code === 'conflict',
  );

  // Retire old primary immediately with 24h retention
  const retireRes = await controller.execute({
    action: 'retire',
    operationId: 'op-retire-old-primary',
    expectedRevision: switchRes.snapshot.configRevision,
    targetId: 'standard-sqlite-v2-001',
    delayed: false,
    schedule: { delayHours: 0, retainHours: 24 },
  });
  const retiredView = retireRes.snapshot.instances.find((i) => i.id === 'standard-sqlite-v2-001');
  assert.equal(retiredView?.state, 'retired');
  assert.equal(retiredView?.cleanupAt, clockMs + 24 * HOUR_MS);

  // Retention guard: cleanup before cleanupAt MUST be rejected and keep directory intact
  await assert.rejects(
    () =>
      controller.execute({
        action: 'cleanup',
        operationId: 'op-cleanup-too-early',
        expectedRevision: retireRes.snapshot.configRevision,
        targetId: 'standard-sqlite-v2-001',
      }),
    (error) =>
      error instanceof ApplicationError &&
      error.code === 'conflict' &&
      /retention period/i.test(error.message),
  );
  assert.equal(await pathExists(primaryDir), true);

  // Advance clock past retention window
  clockMs += 25 * HOUR_MS;

  // Proof protection of active primary:
  // Even if a retired record's cleanupProof is tampered to point at the active primary's path/fileKey,
  // proof-based cleanup MUST block and leave the active primary completely untouched!
  const activePrimaryIdentity = await identifyPrivatePath(peerDir);
  const originalRetiredLayout = manager.topology
    .getLayout()
    .instances.find((i) => i.id === 'standard-sqlite-v2-001');
  assert.ok(originalRetiredLayout?.cleanupProof?.fileKey, 'expected captured cleanupProof.fileKey');

  await manager.topology.mutateLayout(null, (current, mutatedAt) => ({
    layout: {
      ...current,
      instances: [
        ...current.instances,
        {
          id: 'tampered-retired-pointing-at-primary',
          format: 'sqlite',
          formatVersion: 2,
          config: { rootDir: peerDir },
          state: 'retired',
          owned: true,
          retireAt: clockMs - 25 * HOUR_MS,
          cleanupAt: clockMs - HOUR_MS,
          retainHours: 24,
          cleanupProof: {
            targetPath: activePrimaryIdentity.location,
            fileKey: activePrimaryIdentity.cleanupFileKey,
            capturedAt: new Date().toISOString(),
          },
          updatedAt: mutatedAt,
        },
      ],
    },
    result: undefined,
  }));

  const tamperedSnap = (await controller.execute({ action: 'list' })).snapshot;
  await assert.rejects(
    () =>
      controller.execute({
        action: 'cleanup',
        operationId: 'op-cleanup-tampered-primary',
        expectedRevision: tamperedSnap.configRevision,
        targetId: 'tampered-retired-pointing-at-primary',
      }),
    (error) =>
      error instanceof ApplicationError &&
      error.code === 'conflict' &&
      /cleanup blocked/i.test(error.message),
  );
  // Active primary files must remain completely intact and readable!
  assert.equal(await pathExists(path.join(peerDir, 'shared.sqlite')), true);
  assert.deepEqual(
    (await manager.transaction(ctxPa1, (tx) => tx.get('notes', 'post-switch-write')))?.value,
    { writtenOn: peerId },
  );

  // Remove the synthetic tampered entry so only real instances remain before genuine cleanup
  await manager.topology.mutateLayout(null, (current) => ({
    layout: {
      ...current,
      instances: current.instances.filter((i) => i.id !== 'tampered-retired-pointing-at-primary'),
    },
    result: undefined,
  }));

  // Genuine cleanup of the retired old primary succeeds and removes its directory
  const readyCleanupSnap = (await controller.execute({ action: 'list' })).snapshot;
  const cleanupRes = await controller.execute({
    action: 'cleanup',
    operationId: 'op-cleanup-old-primary',
    expectedRevision: readyCleanupSnap.configRevision,
    targetId: 'standard-sqlite-v2-001',
  });
  assert.equal(
    cleanupRes.snapshot.instances.find((i) => i.id === 'standard-sqlite-v2-001')?.state,
    'cleaned',
  );
  await assert.rejects(() => stat(primaryDir), { code: 'ENOENT' });

  // Dismiss cleaned record
  const dismissRes = await controller.execute({
    action: 'dismissCleaned',
    operationId: 'op-dismiss-old-primary',
    expectedRevision: cleanupRes.snapshot.configRevision,
    targetId: 'standard-sqlite-v2-001',
  });
  assert.equal(dismissRes.snapshot.instances.length, 1);
  assert.equal(dismissRes.snapshot.instances[0].id, peerId);

  // 6. Bounded drain close (also removes run-* spill directory)
  const closeDrain = await manager.close({ localTimeoutMs: 5_000, remoteTimeoutMs: 2_000 });
  assert.equal(closeDrain.ok, true);
  const leftoverRunDirs = (await pathExists(queueDir)) ? await readdir(queueDir) : [];
  assert.equal(
    leftoverRunDirs.length,
    0,
    `expected close() to remove run-* spill directory, found: ${leftoverRunDirs.join(', ')}`,
  );
});

test('E2E 3: permanent peer error persists needs_rebuild, advances minAckedSeq, and auto-rebuilds offline on restart', async (t) => {
  const root = await testDirectory('hh-e2e-needs-rebuild-');
  const dataRoot = path.join(root, 'data');
  const dbDir = path.join(dataRoot, 'db');
  const instancesRoot = path.join(dbDir, 'instances');
  const layoutPath = path.join(dbDir, 'db.json');
  const peerDir = path.join(instancesRoot, 'sqlite-v2-peer-rebuild');

  const installedPlugins = await createStoragePluginCatalog(root);
  const ctxPa1 = makeRequestContext(PA1);
  const ctxPa2 = makeRequestContext(PA2);

  // 1. Initialize Primary + create Peer + restart so both instances are active SQLite v2
  const first = await openRuntimeStorage({
    dataRoot,
    exclusive: true,
    installedPlugins,
  });
  let peerId;
  try {
    await first.storage.transaction(ctxPa1, async (tx) => {
      await tx.put('notes', {
        id: 'before-failure',
        expectedRevision: null,
        value: { phase: 'initial' },
      });
    });
    const list = (await first.controller.execute({ action: 'list' })).snapshot;
    const createRes = await first.controller.execute({
      action: 'create',
      operationId: 'op-create-rebuild-peer',
      expectedRevision: list.configRevision,
      format: { format: 'sqlite', formatVersion: 2 },
      config: { rootDir: peerDir },
      makePrimary: false,
    });
    peerId = createRes.snapshot.instances.find((i) => i.id !== 'standard-sqlite-v2-001').id;
  } finally {
    await closeRuntimeStorage(first);
  }

  // 2. Reopen -> v2->v2 initializes peer; both active
  const running = await openRuntimeStorage({
    dataRoot,
    exclusive: true,
    installedPlugins,
  });
  try {
    assert.equal(running.startup, 'migrated');
    assert.equal(running.storage.topology.getActivePeers().length, 1);
    assert.equal(running.storage.topology.getActivePeers()[0].id, peerId);

    // 3. Induce a REAL permanent SQLite error on the peer by adding a failing BEFORE INSERT trigger
    //    on peer's PA1 pa-main.sqlite (survives CREATE TABLE IF NOT EXISTS, fires SQLITE_CONSTRAINT).
    const peerPa1MainPath = path.join(
      peerDir,
      'agents',
      computeAgentDirName(PA1),
      'pa-main.sqlite',
    );
    const saboteur = new DatabaseSync(peerPa1MainPath);
    try {
      saboteur.exec(`
        PRAGMA busy_timeout = 5000;
        CREATE TRIGGER sabotage_records_insert
        BEFORE INSERT ON records
        BEGIN
          SELECT RAISE(ABORT, 'SQLITE_CONSTRAINT: simulated permanent peer corruption');
        END;
      `);
    } finally {
      saboteur.close();
    }

    // Write to Primary -> commits locally, async peer apply hits SQLITE_CONSTRAINT (permanent error, 0 retries)
    await running.storage.transaction(ctxPa1, async (tx) => {
      await tx.put('notes', {
        id: 'triggers-permanent-error',
        expectedRevision: null,
        value: { phase: 'triggered-rebuild' },
      });
    });

    // Wait for flushPeers() -> peer transitions to degraded / needs_rebuild immediately
    const drainAfterFailure = await running.storage.flushPeers({ localTimeoutMs: 5_000 });
    assert.equal(drainAfterFailure.peers[peerId]?.status, 'degraded');

    // Give the async topology.markNeedsRebuild callback a tick to persist db.json if still settling
    const deadline = Date.now() + 3_000;
    let persistedLayout = JSON.parse(await readFile(layoutPath, 'utf8'));
    while (
      persistedLayout.instances.find((i) => i.id === peerId)?.state !== 'needs_rebuild' &&
      Date.now() < deadline
    ) {
      await new Promise((resolve) => setTimeout(resolve, 25));
      persistedLayout = JSON.parse(await readFile(layoutPath, 'utf8'));
    }

    const persistedPeer = persistedLayout.instances.find((i) => i.id === peerId);
    assert.equal(persistedPeer?.state, 'needs_rebuild');
    assert.match(persistedPeer?.error ?? '', /SQLITE_CONSTRAINT/i);

    // Peer is dropped from activePeers and minAckedSeq advances without stalling on the failed peer
    assert.equal(running.storage.topology.getActivePeers().length, 0);
    const statsAfterDrop = running.storage.peerQueueStats();
    assert.equal(statsAfterDrop.minAckedSeq, statsAfterDrop.headSeq);

    // Primary continues accepting writes across PA1 & PA2 while peer is in needs_rebuild
    await running.storage.transaction(ctxPa1, async (tx) => {
      await tx.put('notes', {
        id: 'written-while-peer-degraded',
        expectedRevision: null,
        value: { phase: 'after-degrade', ok: true },
      });
    });
    await running.storage.goals.create(PA2, {
      ownerPrincipalId: PRINCIPAL_ID,
      title: 'Goal Created During Degraded Peer',
      description: 'Must be present on peer after offline v2->v2 rebuild',
      kind: 'outcome',
      homeConversationId: 'conv-2',
    });

    const statsAfterMoreWrites = running.storage.peerQueueStats();
    assert.equal(statsAfterMoreWrites.minAckedSeq, statsAfterMoreWrites.headSeq);
  } finally {
    await closeRuntimeStorage(running);
  }

  // 4. Reopen via openRuntimeStorage -> startup automatically runs offline v2->v2 rebuild (mode: 'replace')
  const rebuildProgress = [];
  const recovered = await openRuntimeStorage({
    dataRoot,
    exclusive: true,
    installedPlugins,
    reportStartupMigration: (progress) => {
      rebuildProgress.push(progress);
    },
  });
  t.after(() => closeRuntimeStorage(recovered));

  assert.equal(recovered.startup, 'migrated');
  assert.ok(rebuildProgress.length > 0, 'expected startup migration progress during peer rebuild');

  const recoveredLayout = JSON.parse(await readFile(layoutPath, 'utf8'));
  const recoveredPeerEntry = recoveredLayout.instances.find((i) => i.id === peerId);
  assert.equal(recoveredPeerEntry?.state, 'active');
  assert.equal(recoveredPeerEntry?.error, undefined);

  const activePeers = recovered.storage.topology.getActivePeers();
  assert.equal(activePeers.length, 1);
  assert.equal(activePeers[0].id, peerId);

  // Verify 100% matching data on the rebuilt peer backend directly (before + trigger + after-degrade rows)
  const rebuiltPeer = activePeers[0];
  assert.deepEqual((await rebuiltPeer.reader.records.get(PA1, 'notes', 'before-failure'))?.value, {
    phase: 'initial',
  });
  assert.deepEqual(
    (await rebuiltPeer.reader.records.get(PA1, 'notes', 'triggers-permanent-error'))?.value,
    { phase: 'triggered-rebuild' },
  );
  assert.deepEqual(
    (await rebuiltPeer.reader.records.get(PA1, 'notes', 'written-while-peer-degraded'))?.value,
    { phase: 'after-degrade', ok: true },
  );
  const peerGoals = await rebuiltPeer.reader.planning.listGoals(PA2, { limit: 10 });
  assert.equal(peerGoals.items.length, 1);
  assert.equal(peerGoals.items[0].title, 'Goal Created During Degraded Peer');

  // Verify live replication to the recovered peer works again
  await recovered.storage.transaction(ctxPa1, async (tx) => {
    await tx.put('notes', {
      id: 'post-recovery-live',
      expectedRevision: null,
      value: { recovered: true },
    });
  });
  const liveDrain = await recovered.storage.flushPeers({ localTimeoutMs: 5_000 });
  assert.equal(liveDrain.ok, true);
  assert.deepEqual(
    (await rebuiltPeer.reader.records.get(PA1, 'notes', 'post-recovery-live'))?.value,
    { recovered: true },
  );
});
