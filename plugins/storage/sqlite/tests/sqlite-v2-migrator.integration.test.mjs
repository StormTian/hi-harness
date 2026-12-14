import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import {
  access,
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  rm,
  symlink,
  realpath,
  writeFile,
} from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { gzipSync } from 'node:zlib';
import {
  acquireDirectoryMigrationLock,
  directorySwapJournalPath,
  recoverInterruptedDirectorySwap,
} from '@hi-harness/fs';
import { EVENT_COLLECTIONS, StorageManager, TopologyCoordinator } from '@hi-harness/storage';
import { applySqliteV1Migrations as migrateLegacyV1 } from '../dist/index.js';
import {
  cleanupAbandonedStagingDirectories,
  computeAgentDirName,
  createSqliteV2Backend,
  migrateSqliteV1ToV2,
  migrateSqliteV2ToV2,
  readSqliteV2Metadata,
  SQLITE_V2_SCHEMA_VERSION,
} from '../dist/index.js';

const TENANT_ID = 'local';
const ACCOUNT_ID = 'acct-1';
const PRINCIPAL_ID = 'principal-1';

const PA1 = { tenantId: TENANT_ID, accountId: ACCOUNT_ID, agentId: 'pa-alpha' };
const PA2 = { tenantId: TENANT_ID, accountId: ACCOUNT_ID, agentId: 'pa-beta' };

const FIXED_NOW_ISO = '2026-06-15T12:00:00.000Z';
const FIXED_NOW_MS = Date.parse(FIXED_NOW_ISO);

function makeRequestContext(scope, principalId = PRINCIPAL_ID) {
  return {
    requestId: 'req-mig-1',
    tenantId: scope.tenantId,
    principalId,
    scope,
  };
}

function makeAccountContext(
  tenantId = TENANT_ID,
  accountId = ACCOUNT_ID,
  principalId = PRINCIPAL_ID,
) {
  return {
    requestId: 'req-acct-mig-1',
    principalId,
    scope: { tenantId, accountId },
  };
}

async function pathExists(target) {
  try {
    await access(target);
    return true;
  } catch {
    return false;
  }
}

async function sha256File(filePath) {
  const bytes = await readFile(filePath);
  return createHash('sha256').update(bytes).digest('hex');
}

function makeManager(backend) {
  const topology = new TopologyCoordinator({
    configRevision: 1,
    primaryStorageId: backend.id,
    instances: [
      {
        id: backend.id,
        format: 'sqlite',
        formatVersion: 2,
        state: 'active',
        updatedAt: FIXED_NOW_ISO,
      },
    ],
  });
  topology.registerBackend(backend);
  return new StorageManager({
    topology,
    exclusive: true,
    now: () => FIXED_NOW_ISO,
    nowMs: () => FIXED_NOW_MS,
  });
}

function float32Blob(values) {
  return new Uint8Array(new Float32Array(values).buffer);
}

/**
 * Seeds a rich legacy SQLite v1 `pa.sqlite` using migrations 0001–0035 across
 * all authoritative tables, 2 PAs, account-level data, all 14 EVENT_COLLECTIONS,
 * custom extension collections, output-requests, all 3 FTS5 tables, and binary BLOBs.
 */
function seedRichLegacyV1Database(filePath) {
  const db = new DatabaseSync(filePath);
  try {
    db.exec('PRAGMA foreign_keys = ON; PRAGMA journal_mode = WAL;');
    const migrationInfo = migrateLegacyV1(db);
    assert.equal(migrationInfo.schemaVersion, 38);

    db.exec('BEGIN IMMEDIATE');

    // 1. Shared account-level tables
    db.prepare(
      `INSERT INTO accounts (tenant_id, account_id, username, password_hash, created_at, external_provider, external_subject)
       VALUES (?, ?, ?, ?, ?, ?, ?)`,
    ).run(TENANT_ID, ACCOUNT_ID, 'alice@example.com', 'hash-alice', FIXED_NOW_ISO, null, null);
    db.prepare(
      `INSERT INTO accounts (tenant_id, account_id, username, password_hash, created_at, external_provider, external_subject)
       VALUES (?, ?, ?, ?, ?, ?, ?)`,
    ).run(TENANT_ID, 'acct-ext', 'bob@example.com', null, FIXED_NOW_ISO, 'oidc', 'sub-bob');

    db.prepare(
      `INSERT INTO account_sessions (token_hash, tenant_id, account_id, expires_at)
       VALUES (?, ?, ?, ?)`,
    ).run('tok-hash-1', TENANT_ID, ACCOUNT_ID, '2026-12-31T23:59:59.000Z');

    db.prepare(
      `INSERT INTO account_profiles (tenant_id, account_id, display_name) VALUES (?, ?, ?)`,
    ).run(TENANT_ID, ACCOUNT_ID, 'Alice Display');

    const avatarDataUrl = `data:image/png;base64,${Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).toString('base64')}`;
    db.prepare(
      `INSERT INTO account_avatars (tenant_id, account_id, data_url) VALUES (?, ?, ?)`,
    ).run(TENANT_ID, ACCOUNT_ID, avatarDataUrl);

    db.prepare(`INSERT INTO local_guest_spaces (tenant_id, account_id) VALUES (?, ?)`).run(
      TENANT_ID,
      'guest-local-1',
    );

    // Account-level records (agent = '')
    const insertRecord = db.prepare(
      `INSERT INTO records (tenant, account, agent, collection, id, revision, value)
       VALUES (?, ?, ?, ?, ?, ?, ?)`,
    );
    insertRecord.run(
      TENANT_ID,
      ACCOUNT_ID,
      '',
      'agent_directory_v1',
      'dir-entry-1',
      2,
      JSON.stringify({ agents: ['pa-alpha', 'pa-beta'] }),
    );
    insertRecord.run(
      TENANT_ID,
      ACCOUNT_ID,
      '',
      'background-budget',
      'budget-1',
      1,
      JSON.stringify({ dailyLimit: 50000 }),
    );

    // 2. Agent records: custom extension collections + outbox + output-requests
    insertRecord.run(
      TENANT_ID,
      ACCOUNT_ID,
      PA1.agentId,
      'custom-plugin-state',
      'ext-k1',
      3,
      JSON.stringify({ plugin: 'custom-alpha', counter: 7 }),
    );
    insertRecord.run(
      TENANT_ID,
      ACCOUNT_ID,
      PA2.agentId,
      'third-party-ext-notes',
      'ext-k2',
      1,
      JSON.stringify({ plugin: 'custom-beta', note: 'preserved-without-allowlist' }),
    );
    insertRecord.run(
      TENANT_ID,
      ACCOUNT_ID,
      PA1.agentId,
      'outbox',
      'outbox-1',
      1,
      JSON.stringify({ destination: 'webhook', payload: { ok: true } }),
    );

    // Output-requests (PA1: 3 rows including outstanding/reserved/written text/merged child; PA2: 1 row)
    insertRecord.run(
      TENANT_ID,
      ACCOUNT_ID,
      PA1.agentId,
      'output-requests',
      'out-pa1-written',
      2,
      JSON.stringify({
        principalId: PRINCIPAL_ID,
        fingerprint: 'fp-written',
        origin: { runId: 'run-1', conversationId: 'conv-1' },
        mergedInto: null,
        status: 'written',
        input: { itemRef: { type: 'goal', id: 'g-1' }, content: { type: 'text', text: 'Done!' } },
        createdAt: '2026-06-15T10:00:00.000Z',
        reservedAt: '2026-06-15T09:59:00.000Z',
        version: 2,
        notifiedVersion: 2,
      }),
    );
    insertRecord.run(
      TENANT_ID,
      ACCOUNT_ID,
      PA1.agentId,
      'output-requests',
      'out-pa1-outstanding',
      1,
      JSON.stringify({
        principalId: PRINCIPAL_ID,
        fingerprint: 'fp-outstanding',
        origin: { runId: 'run-2', conversationId: 'conv-1' },
        mergedInto: null,
        status: 'reviewing',
        input: { content: { type: 'text', text: 'Pending' } },
        createdAt: '2026-06-15T11:00:00.000Z',
        reservedAt: '2026-06-15T10:59:00.000Z',
        version: 1,
        notifiedVersion: 0,
      }),
    );
    insertRecord.run(
      TENANT_ID,
      ACCOUNT_ID,
      PA1.agentId,
      'output-requests',
      'out-pa1-child',
      1,
      JSON.stringify({
        principalId: PRINCIPAL_ID,
        fingerprint: 'fp-child',
        origin: { runId: 'run-1', conversationId: 'conv-1' },
        mergedInto: 'out-pa1-written',
        status: 'written',
        input: { content: { type: 'text', text: 'Child' } },
        createdAt: '2026-06-15T10:01:00.000Z',
        reservedAt: null,
        version: 1,
        notifiedVersion: 1,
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
        fingerprint: 'fp-pa2',
        origin: { runId: 'run-p2', conversationId: 'conv-p2' },
        mergedInto: null,
        status: 'written',
        input: { content: { type: 'text', text: 'Beta output' } },
        createdAt: '2026-06-15T10:30:00.000Z',
        reservedAt: null,
        version: 1,
        notifiedVersion: 1,
      }),
    );

    // Clear v1 output_index explicitly to prove v1->v2 rebuilds it from scratch even when v1 was lazy.
    db.exec('DELETE FROM output_index; DELETE FROM output_index_scopes;');

    // 3. All 14 EVENT_COLLECTIONS (PA1 gets all 14, PA2 gets events + channel_checkpoints)
    for (const collection of EVENT_COLLECTIONS) {
      const value =
        collection === 'events'
          ? {
              received: {
                event: {
                  timestamp: '2026-06-15T08:00:00.000Z',
                  body: { text: 'event payload pa1' },
                  client: { app: 'cli', detail: { plugin_id: 'plug-1', connection_id: 'conn-1' } },
                },
              },
            }
          : collection === 'channel_checkpoints'
            ? { cursor: 'chk-100', updatedAt: FIXED_NOW_ISO }
            : { collection, tag: 'pa1' };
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
      'custom:checkpoint:pa2',
      4,
      JSON.stringify({ cursor: 'chk-pa2', updatedAt: FIXED_NOW_ISO }),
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
          event: { timestamp: '2026-06-15T09:00:00.000Z', body: { text: 'pa2 event' } },
        },
      }),
    );

    // 4. Planning tables: goals, goal_sessions, tasks, task_confirmation_responses, progress, progress_legacy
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
      'Ship migrator',
      'Migrate v1 to v2 cleanly',
      'engineering',
      'outcome',
      'conv-1',
      JSON.stringify(['All tests green']),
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
      'Beta ongoing',
      'Keep monitoring',
      null,
      'ongoing',
      'conv-p2',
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
    ).run('goal-pa1-1', 'gs-pa1-1', 3, 2, 'round-1', JSON.stringify(['ev-1']), 'running');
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
      'Run verification',
      'Verify counts',
      JSON.stringify(['Counts equal']),
      JSON.stringify([]),
      'awaiting_confirmation',
      1,
      FIXED_NOW_ISO,
      FIXED_NOW_ISO,
      '2026-06-15T13:00:00.000Z',
      null,
      JSON.stringify({
        confirmationId: 'conf-1',
        requestedAt: FIXED_NOW_ISO,
        prompt: 'Confirm?',
      }),
    );
    insertTask.run(
      'task-pa2-conv',
      TENANT_ID,
      ACCOUNT_ID,
      PA2.agentId,
      null,
      'conv-p2',
      'human',
      'Review report',
      'Check summary',
      JSON.stringify([]),
      JSON.stringify([]),
      'open',
      1,
      FIXED_NOW_ISO,
      FIXED_NOW_ISO,
      null,
      '2026-06-16T00:00:00.000Z',
      null,
    );

    db.prepare(
      `INSERT INTO task_confirmation_responses (confirmation_id, task_id, tenant_id, account_id, agent_id, principal_id, receipt, delivered)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(
      'conf-1',
      'task-pa1-1',
      TENANT_ID,
      ACCOUNT_ID,
      PA1.agentId,
      PRINCIPAL_ID,
      JSON.stringify({ approved: true }),
      0,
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
      'First step',
      'Completed schema',
      null,
      JSON.stringify([]),
      'agent',
      PA1.agentId,
      'run-1',
      '2026-06-15T10:00:00.000Z',
    );
    insertProgress.run(
      42,
      'prog-pa1-42',
      TENANT_ID,
      ACCOUNT_ID,
      PA1.agentId,
      PRINCIPAL_ID,
      'goal',
      'goal-pa1-1',
      'op-prog-42',
      'Second step',
      'Completed copy',
      JSON.stringify({ title: 'Card' }),
      JSON.stringify(['ev-1']),
      'agent',
      PA1.agentId,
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
      'Legacy unpublished',
      'Draft',
      null,
      '[]',
      'system',
      'sys',
      null,
      'conv-1',
      '2026-06-10T00:00:00.000Z',
      0,
    );

    // 5. Stats tables: model_usage, prompt_capture_enabled, prompt_captures (gzipped BLOB)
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
      100,
      50,
      20,
      10,
      5,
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
      200,
      80,
      0,
      0,
      0,
      'background',
    );

    db.prepare(
      `INSERT INTO prompt_capture_enabled (tenant, account, agent, principal, enabled_at)
       VALUES (?, ?, ?, ?, ?)`,
    ).run(TENANT_ID, ACCOUNT_ID, PA1.agentId, PRINCIPAL_ID, FIXED_NOW_ISO);

    const promptBodyPayload = { system: 'Migrated system prompt', user: 'Binary gzip check' };
    const compressedPromptBody = gzipSync(Buffer.from(JSON.stringify(promptBodyPayload), 'utf8'));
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

    // 6. Memory tables + all 3 FTS5 tables + binary graph vector BLOB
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
        title: 'Quantum Migration Note',
        content: 'Detailed note about quasar migration fidelity.',
        tags: ['migration'],
        source: { kind: 'conversation' },
      }),
      'hash-mem-1',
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
        title: 'Nebula Beta Note',
        content: 'Beta isolated memory content.',
        tags: ['beta'],
        source: { kind: 'conversation' },
      }),
      'hash-mem-2',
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

    db.prepare(
      `INSERT INTO memory_operations (tenant, account, agent, principal, operation_id, request_hash, receipt)
       VALUES (?, ?, ?, ?, ?, ?, ?)`,
    ).run(
      TENANT_ID,
      ACCOUNT_ID,
      PA1.agentId,
      PRINCIPAL_ID,
      'mem-op-1',
      'req-hash-1',
      JSON.stringify({ memoryId: 'mem-pa1-1', revision: 1, status: 'accepted' }),
    );

    const chunk1 = {
      chunkId: 'chk-1',
      text: 'Detailed note about quasar migration fidelity.',
      searchTitle: 'Quantum Migration Note',
      searchText: 'quasar migration fidelity',
      start: 0,
      end: 46,
    };
    const chunk2 = {
      chunkId: 'chk-b1',
      text: 'Beta isolated memory content.',
      searchTitle: 'Nebula Beta Note',
      searchText: 'nebula beta isolated',
      start: 0,
      end: 29,
    };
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
      'chk-1',
      JSON.stringify(chunk1),
    );
    insertMemFts.run(c1.lastInsertRowid, chunk1.searchTitle, chunk1.searchText);
    const c2 = insertChunk.run(
      TENANT_ID,
      ACCOUNT_ID,
      PA2.agentId,
      'mem-pa2-1',
      1,
      'chk-b1',
      JSON.stringify(chunk2),
    );
    insertMemFts.run(c2.lastInsertRowid, chunk2.searchTitle, chunk2.searchText);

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
      'chk-1',
      'seg-0',
      JSON.stringify({ start: 0, end: 46 }),
      JSON.stringify([0.5, 0.25, 0.75, 0.125]),
    );

    const graphVecBytes = float32Blob([0.25, 0.5, 0.75, 1.0]);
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
      'chk-1',
      JSON.stringify({
        factId: 'fact-1',
        subject: 'Migrator',
        predicate: 'preserves',
        object: 'GraphBlobs',
        quotes: [{ text: 'Migrator preserves GraphBlobs' }],
      }),
      graphVecBytes,
    );

    db.prepare(
      `INSERT INTO memory_graph_settings (tenant, account, agent, enabled) VALUES (?, ?, ?, ?)`,
    ).run(TENANT_ID, ACCOUNT_ID, PA1.agentId, 1);

    db.prepare(
      `INSERT INTO memory_entity_links (tenant, account, agent, profile, left_key, right_key, verdict, decided_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(TENANT_ID, ACCOUNT_ID, PA1.agentId, 'graph-v1', 'alpha', 'beta', 'same', FIXED_NOW_ISO);

    db.prepare(
      `INSERT INTO memory_fact_links (tenant, account, agent, profile, effect_fact, cause_fact, verdict, decided_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(
      TENANT_ID,
      ACCOUNT_ID,
      PA1.agentId,
      'graph-v1',
      'fact-effect',
      'fact-cause',
      'causal',
      FIXED_NOW_ISO,
    );

    db.prepare(
      `INSERT INTO memory_jobs (id, tenant, account, agent, memory_id, revision, kind, profile, state, claim_token, context, reason, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(
      'job-pa1-1',
      TENANT_ID,
      ACCOUNT_ID,
      PA1.agentId,
      'mem-pa1-1',
      1,
      'vector',
      'vec-v1',
      'ready',
      null,
      JSON.stringify(pa1Context),
      null,
      FIXED_NOW_ISO,
      FIXED_NOW_ISO,
    );

    // Recent memory: windows + active & retracted messages + memory_recent_fts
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

    const insertRecentMsg = db.prepare(
      `INSERT INTO memory_recent_messages (
         id, tenant, account, agent, source_kind, connection_id, conversation_id,
         thread_key, source_message_id, source_revision, sent_at, expires_at,
         author_id, author_role, reply_to_message_id, window_id, state, body
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    );
    insertRecentMsg.run(
      100,
      TENANT_ID,
      ACCOUNT_ID,
      PA1.agentId,
      'agent-main',
      'conn-1',
      'conv-1',
      '',
      'src-msg-100',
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
      100,
      'comet telemetry rollout',
    );
    // Retracted message has NO memory_recent_fts row (tests LEFT JOIN NULL handling!).
    insertRecentMsg.run(
      150,
      TENANT_ID,
      ACCOUNT_ID,
      PA1.agentId,
      'agent-main',
      'conn-1',
      'conv-1',
      '',
      'src-msg-150',
      2,
      FIXED_NOW_MS - 2_000,
      FIXED_NOW_MS + 86_400_000,
      'user-1',
      'user',
      null,
      null,
      'retracted',
      '',
    );

    // Recent JSONL imports + chunks + memory_recent_jsonl_fts + higher sqlite_sequence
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
      'keyhash-1',
      0,
      'codex',
      1,
      10,
      'lasthash-1',
      2,
      0,
    );

    const insertJsonlChunk = db.prepare(
      `INSERT INTO memory_recent_jsonl_chunks (
         row_id, import_id, tenant, account, agent, line, part, body, role, occurred_at, indexed_at
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    );
    insertJsonlChunk.run(
      200,
      'imp-pa1-1',
      TENANT_ID,
      ACCOUNT_ID,
      PA1.agentId,
      1,
      0,
      'Transcript mentions aurora deployment steps',
      'user',
      FIXED_NOW_ISO,
      FIXED_NOW_MS - 4_000,
    );
    insertJsonlChunk.run(
      250,
      'imp-pa1-1',
      TENANT_ID,
      ACCOUNT_ID,
      PA1.agentId,
      2,
      0,
      'Confirmed aurora rollout complete',
      'assistant',
      FIXED_NOW_ISO,
      FIXED_NOW_MS - 3_000,
    );
    db.prepare(`INSERT INTO memory_recent_jsonl_fts (rowid, search_text) VALUES (?, ?)`).run(
      200,
      'aurora deployment steps',
    );
    db.prepare(`INSERT INTO memory_recent_jsonl_fts (rowid, search_text) VALUES (?, ?)`).run(
      250,
      'aurora rollout complete',
    );

    // Advance v1 sqlite_sequence beyond max row_id (simulating deleted tail rows in v1)
    db.prepare(
      `UPDATE sqlite_sequence SET seq = 300 WHERE name = 'memory_recent_jsonl_chunks'`,
    ).run();

    db.exec('COMMIT');
    db.exec('PRAGMA wal_checkpoint(TRUNCATE);');

    return { avatarDataUrl, graphVecBytes, promptBodyPayload };
  } finally {
    db.close();
  }
}

/**
 * Verifies every migrated dataset via `createSqliteV2Backend` + `StorageManager`,
 * including reads, outputIds, all 3 FTS5 searches, binary BLOBs, multi-PA accountTotals,
 * custom extension collections, all 14 EVENT_COLLECTIONS, and MonotonicIdAllocator continuity.
 */
async function assertFullMigratedDataViaStorageManager(
  targetDir,
  seeded,
  options = { testMonotonicAllocations: false },
) {
  const backend = await createSqliteV2Backend({
    id: 'v2-migrated',
    rootDir: targetDir,
    exclusive: true,
  });
  const manager = makeManager(backend);
  try {
    assert.deepEqual(await backend.health(), { ok: true });

    // Accounts, sessions, profiles, avatars, guest spaces, account records
    const acct = await manager.accounts.find('alice@example.com');
    assert.ok(acct);
    assert.equal(acct.accountId, ACCOUNT_ID);
    const extAcct = await manager.accounts.findExternal('oidc', 'sub-bob');
    assert.ok(extAcct);
    assert.equal(extAcct.accountId, 'acct-ext');
    assert.equal(await manager.accounts.displayName(TENANT_ID, ACCOUNT_ID), 'Alice Display');
    assert.equal(await manager.accounts.avatarDataUrl(TENANT_ID, ACCOUNT_ID), seeded.avatarDataUrl);
    const sessionAcct = await manager.accounts.session('tok-hash-1', FIXED_NOW_ISO);
    assert.ok(sessionAcct);
    assert.equal(sessionAcct.accountId, ACCOUNT_ID);
    assert.equal(await manager.accounts.currentGuestId(TENANT_ID), 'guest-local-1');

    const acctCtx = makeAccountContext();
    const acctRecs = await manager.accountTransaction(acctCtx, async (tx) => ({
      dir: await tx.get('agent_directory_v1', 'dir-entry-1'),
      budget: await tx.get('background-budget', 'budget-1'),
    }));
    assert.deepEqual(acctRecs.dir?.value, { agents: ['pa-alpha', 'pa-beta'] });
    assert.deepEqual(acctRecs.budget?.value, { dailyLimit: 50000 });

    // Custom extension collections + outbox + all 14 EVENT_COLLECTIONS (including channel_checkpoints)
    const pa1Ctx = makeRequestContext(PA1);
    const pa2Ctx = makeRequestContext(PA2);
    const pa1MainCheck = await manager.transaction(pa1Ctx, async (tx) => ({
      ext: await tx.get('custom-plugin-state', 'ext-k1'),
      outbox: await tx.get('outbox', 'outbox-1'),
    }));
    assert.deepEqual(pa1MainCheck.ext?.value, { plugin: 'custom-alpha', counter: 7 });
    assert.equal(pa1MainCheck.ext?.revision, 3);
    assert.deepEqual(pa1MainCheck.outbox?.value, { destination: 'webhook', payload: { ok: true } });

    const pa2Ext = await manager.transaction(pa2Ctx, async (tx) =>
      tx.get('third-party-ext-notes', 'ext-k2'),
    );
    assert.deepEqual(pa2Ext?.value, {
      plugin: 'custom-beta',
      note: 'preserved-without-allowlist',
    });

    for (const collection of EVENT_COLLECTIONS) {
      const rec = await manager.transaction(pa1Ctx, async (tx) =>
        tx.get(collection, `id-${collection}-1`),
      );
      assert.ok(rec, `Missing migrated event collection ${collection}`);
    }
    const pa2Chk = await manager.transaction(pa2Ctx, async (tx) =>
      tx.get('channel_checkpoints', 'custom:checkpoint:pa2'),
    );
    assert.equal(pa2Chk?.value?.cursor, 'chk-pa2');
    assert.equal(pa2Chk?.revision, 4);

    // outputIds & outputReservations (backed by rebuilt output_index)
    const outChecks = await manager.transaction(pa1Ctx, async (tx) => ({
      resume: await tx.outputIds(PRINCIPAL_ID, { kind: 'resume', after: '' }),
      attention: await tx.outputIds(PRINCIPAL_ID, { kind: 'attention' }),
      history: await tx.outputIds(PRINCIPAL_ID, { kind: 'history', item: 'goal:g-1' }),
      duplicate: await tx.outputIds(PRINCIPAL_ID, {
        kind: 'duplicate',
        fingerprint: 'fp-written',
        runId: 'run-1',
      }),
      children: await tx.outputIds(PRINCIPAL_ID, {
        kind: 'children',
        parent: 'out-pa1-written',
        after: '',
      }),
      reservations: await tx.outputReservations(PRINCIPAL_ID, '2026-06-15T09:00:00.000Z', ''),
    }));
    assert.deepEqual(outChecks.resume, ['out-pa1-outstanding']);
    assert.deepEqual(outChecks.attention, ['out-pa1-written']);
    assert.deepEqual(outChecks.history, ['out-pa1-written']);
    assert.deepEqual(outChecks.duplicate, ['out-pa1-written']);
    assert.deepEqual(outChecks.children, ['out-pa1-child']);
    assert.equal(outChecks.reservations.length, 2);

    const pa2Attention = await manager.transaction(pa2Ctx, async (tx) =>
      tx.outputIds(PRINCIPAL_ID, { kind: 'attention' }),
    );
    assert.deepEqual(pa2Attention, ['out-pa2-written']);

    // Goals, goal_sessions, tasks, confirmations, progress
    const g1 = await manager.goals.get(PA1, 'goal-pa1-1');
    assert.equal(g1?.title, 'Ship migrator');
    const gs1 = await manager.goals.getSession(PA1, 'goal-pa1-1');
    assert.equal(gs1?.goalSessionId, 'gs-pa1-1');
    assert.equal(gs1?.planVersion, 3);
    const t1 = await manager.tasks.get(PA1, 'task-pa1-1');
    assert.equal(t1?.state, 'awaiting_confirmation');
    const t2 = await manager.tasks.get(PA2, 'task-pa2-conv');
    assert.equal(t2?.conversationId, 'conv-p2');
    const progPage = await manager.goalProgress.list(
      PA1,
      { type: 'goal', id: 'goal-pa1-1' },
      { limit: 10 },
    );
    assert.equal(progPage.items.length, 2);

    // All 3 FTS5 searches + vectorCandidates + graphCandidates (binary BLOB)
    const kwPa1 = await manager.memory.documents.keywordSearch(PA1, ['quasar'], {}, 10);
    assert.equal(kwPa1.length, 1);
    assert.equal(kwPa1[0]?.memoryId, 'mem-pa1-1');
    const kwPa2 = await manager.memory.documents.keywordSearch(PA2, ['nebula'], {}, 10);
    assert.equal(kwPa2.length, 1);
    assert.equal(kwPa2[0]?.memoryId, 'mem-pa2-1');
    const kwCrossMiss = await manager.memory.documents.keywordSearch(PA2, ['quasar'], {}, 10);
    assert.equal(kwCrossMiss.length, 0);

    const vecHits = await manager.memory.documents.vectorCandidates(PA1, 'vec-v1', {}, 10);
    assert.equal(vecHits.length, 1);
    assert.deepEqual(vecHits[0]?.vector, [0.5, 0.25, 0.75, 0.125]);

    const graphHits = await manager.memory.documents.graphCandidates(PA1, 'graph-v1', {}, 10);
    assert.equal(graphHits.length, 1);
    assert.deepEqual(
      graphHits[0]?.fact?.vector,
      Array.from(new Float32Array(seeded.graphVecBytes.buffer)),
    );
    assert.equal(await manager.memory.documents.graphEnabled(PA1, false), true);

    const recentHits = await manager.memory.recent.recall(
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
    assert.equal(recentHits[0]?.messageId, 'src-msg-100');

    const jsonlHits = await manager.memory.recentJsonl.recall(PA1, {
      terms: ['aurora'],
      limit: 10,
    });
    assert.equal(jsonlHits.length, 2);

    // Multi-PA stats.usage.accountTotals + prompt_captures gzip BLOB
    const totals = await manager.stats.usage.accountTotals(
      pa1Ctx,
      '2026-06-15T00:00:00.000Z',
      '2026-06-16T00:00:00.000Z',
    );
    assert.equal(totals.user.calls, 1);
    assert.equal(totals.user.usageCalls, 1);
    assert.equal(totals.user.totalTokens, 150);
    assert.equal(totals.background.calls, 1);
    assert.equal(totals.background.usageCalls, 1);
    assert.equal(totals.background.totalTokens, 280);

    const captured = await manager.stats.prompts.prompt(pa1Ctx, 'cap-pa1-1');
    assert.ok(captured);
    assert.deepEqual(captured.content, seeded.promptBodyPayload);

    // MonotonicIdAllocator continuity above migrated MAX(seq) / MAX(id) / MAX(row_id)
    if (options.testMonotonicAllocations) {
      const appendedProg = await manager.goalProgress.append(PA1, {
        subject: { type: 'goal', id: 'goal-pa1-1' },
        operationId: 'op-post-mig-1',
        summary: 'Post-migration progress',
        content: 'Sequence continues cleanly',
        actor: { type: 'agent', id: PA1.agentId },
        evidenceRefs: [],
      });
      assert.equal(appendedProg.status, 'created');
      const mainDb = backend.layout.getReadOnlyDb(PA1, 'main');
      const maxProgressSeq = Number(
        mainDb.prepare('SELECT MAX(seq) AS n FROM progress').get()['n'],
      );
      assert.ok(maxProgressSeq > 42, `Expected new progress seq > 42, got ${maxProgressSeq}`);

      await manager.memory.recent.ingest(
        PA1,
        {
          conversation: {
            sourceKind: 'agent-main',
            connectionId: 'conn-1',
            conversationId: 'conv-1',
          },
          messages: [
            {
              op: 'upsert',
              messageId: 'src-msg-post-mig',
              sourceRevision: 1,
              sentAt: new Date(FIXED_NOW_MS + 1000).toISOString(),
              text: 'Post-migration recent message',
              searchText: 'post migration recent message',
            },
          ],
        },
        FIXED_NOW_MS + 1000,
      );
      const memDb = backend.layout.getReadOnlyDb(PA1, 'memory');
      const maxRecentId = Number(
        memDb.prepare('SELECT MAX(id) AS n FROM memory_recent_messages').get()['n'],
      );
      assert.ok(maxRecentId > 150, `Expected new recent message id > 150, got ${maxRecentId}`);

      await manager.memory.recentJsonl.importBatch(
        PA1,
        {
          importKey: 'file:///tmp/post-mig-jsonl.jsonl',
          format: 'codex',
          startLine: 1,
          nextLine: 2,
          hash: 'hash-post',
          skippedRecords: 0,
          chunks: [
            {
              line: 1,
              part: 0,
              text: 'Post-migration jsonl chunk',
              role: 'user',
              searchText: 'post migration jsonl chunk',
            },
          ],
        },
        FIXED_NOW_MS + 2000,
      );
      const maxJsonlRowId = Number(
        memDb.prepare('SELECT MAX(row_id) AS n FROM memory_recent_jsonl_chunks').get()['n'],
      );
      assert.ok(maxJsonlRowId > 250, `Expected new jsonl row_id > 250, got ${maxJsonlRowId}`);
    }
  } finally {
    await manager.close();
  }
}

test('v1 -> v2 offline migration preserves all tables, FTS5, output_index, blobs, and MonotonicIdAllocator continuity', async () => {
  const workDir = await mkdtemp(path.join(os.tmpdir(), 'hh-mig-v1-v2-'));
  try {
    const v1Path = path.join(workDir, 'pa.sqlite');
    const v2Dir = path.join(workDir, 'v2-data');
    const seeded = seedRichLegacyV1Database(v1Path);
    const v1HashBefore = await sha256File(v1Path);

    const phases = [];
    const result = await migrateSqliteV1ToV2({
      sourceFilePath: v1Path,
      targetDir: v2Dir,
      mode: 'initialize',
      batchSize: 2,
      now: () => FIXED_NOW_ISO,
      onProgress: (p) => phases.push(p),
    });

    assert.equal(result.sourceKind, 'sqlite-v1');
    assert.equal(result.method, 'split-logical');
    assert.equal(result.schemaVersion, SQLITE_V2_SCHEMA_VERSION);
    assert.equal(result.agents.length, 2);

    // All 4 phases emitted in order
    const distinctPhases = [...new Set(phases.map((p) => p.phase))];
    assert.deepEqual(distinctPhases, ['schema', 'copy', 'check', 'verify']);

    // Source v1 untouched byte-for-byte
    assert.equal(await sha256File(v1Path), v1HashBefore);

    // Exact counts verified
    assert.equal(result.counts['accounts'], 2);
    assert.equal(result.counts['account_sessions'], 1);
    assert.equal(result.counts['account_profiles'], 1);
    assert.equal(result.counts['account_avatars'], 1);
    assert.equal(result.counts['local_guest_spaces'], 1);
    assert.equal(result.counts['records'], 2 + 3 + 4 + EVENT_COLLECTIONS.size + 2);
    assert.equal(result.counts['output_index'], 4);
    assert.equal(result.counts['goals'], 2);
    assert.equal(result.counts['goal_sessions'], 2);
    assert.equal(result.counts['tasks'], 2);
    assert.equal(result.counts['task_confirmation_responses'], 1);
    assert.equal(result.counts['progress'], 2);
    assert.equal(result.counts['progress_legacy'], 1);
    assert.equal(result.counts['model_usage'], 2);
    assert.equal(result.counts['prompt_capture_enabled'], 1);
    assert.equal(result.counts['prompt_captures'], 1);
    assert.equal(result.counts['memory_documents'], 2);
    assert.equal(result.counts['memory_operations'], 1);
    assert.equal(result.counts['memory_chunks'], 2);
    assert.equal(result.counts['memory_fts'], 2);
    assert.equal(result.counts['memory_vectors'], 1);
    assert.equal(result.counts['memory_graph'], 1);
    assert.equal(result.counts['memory_graph_settings'], 1);
    assert.equal(result.counts['memory_entity_links'], 1);
    assert.equal(result.counts['memory_fact_links'], 1);
    assert.equal(result.counts['memory_jobs'], 1);
    assert.equal(result.counts['memory_extraction_windows'], 1);
    assert.equal(result.counts['memory_recent_messages'], 2);
    assert.equal(result.counts['memory_recent_fts'], 1);
    assert.equal(result.counts['memory_recent_jsonl_imports'], 1);
    assert.equal(result.counts['memory_recent_jsonl_chunks'], 2);
    assert.equal(result.counts['memory_recent_jsonl_fts'], 2);

    // v2-meta.json written cleanly
    const meta = await readSqliteV2Metadata(v2Dir);
    assert.deepEqual(meta, {
      schemaVersion: SQLITE_V2_SCHEMA_VERSION,
      createdAt: FIXED_NOW_ISO,
      migratedFrom: 'sqlite-v1',
    });

    // Verify physical routing: all 14 EVENT_COLLECTIONS in pa-events.sqlite, none in pa-main.sqlite
    const pa1Dir = path.join(v2Dir, 'agents', computeAgentDirName(PA1));
    const pa1EventsDb = new DatabaseSync(path.join(pa1Dir, 'pa-events.sqlite'), { readOnly: true });
    const pa1MainDb = new DatabaseSync(path.join(pa1Dir, 'pa-main.sqlite'), { readOnly: true });
    const pa1MemDb = new DatabaseSync(path.join(pa1Dir, 'pa-memory.sqlite'), { readOnly: true });
    try {
      const eventColRows = pa1EventsDb
        .prepare('SELECT DISTINCT collection FROM records ORDER BY collection')
        .all()
        .map((r) => String(r['collection']));
      assert.deepEqual(eventColRows, [...EVENT_COLLECTIONS].sort());

      const mainColRows = pa1MainDb
        .prepare('SELECT DISTINCT collection FROM records ORDER BY collection')
        .all()
        .map((r) => String(r['collection']));
      for (const col of mainColRows) {
        assert.equal(EVENT_COLLECTIONS.has(col), false);
      }
      assert.ok(mainColRows.includes('custom-plugin-state'));
      assert.ok(mainColRows.includes('output-requests'));
      assert.ok(mainColRows.includes('outbox'));

      // Verify sqlite_sequence preserved >= 300 on pa-memory.sqlite
      const seqRow = pa1MemDb
        .prepare("SELECT seq FROM sqlite_sequence WHERE name = 'memory_recent_jsonl_chunks'")
        .get();
      assert.equal(Number(seqRow['seq']), 300);
    } finally {
      pa1EventsDb.close();
      pa1MainDb.close();
      pa1MemDb.close();
    }

    // No leftover .staging-* directories
    const workEntries = await readdir(workDir);
    assert.equal(
      workEntries.some((name) => name.startsWith('.staging-')),
      false,
    );

    // End-to-end read & MonotonicIdAllocator verification via StorageManager
    await assertFullMigratedDataViaStorageManager(v2Dir, seeded, {
      testMonotonicAllocations: true,
    });
  } finally {
    await rm(workDir, { recursive: true, force: true });
  }
});

test('v2 -> v2 offline migration: fast VACUUM INTO path and cross-schema/forceLogical path', async () => {
  const workDir = await mkdtemp(path.join(os.tmpdir(), 'hh-mig-v2-v2-'));
  try {
    const v1Path = path.join(workDir, 'pa.sqlite');
    const sourceV2Dir = path.join(workDir, 'v2-source');
    const vacuumTargetDir = path.join(workDir, 'v2-vacuum-clone');
    const logicalTargetDir = path.join(workDir, 'v2-logical-clone');
    const upgradeTargetDir = path.join(workDir, 'v2-schema-upgrade');

    const seeded = seedRichLegacyV1Database(v1Path);
    const v1Res = await migrateSqliteV1ToV2({
      sourceFilePath: v1Path,
      targetDir: sourceV2Dir,
      now: () => FIXED_NOW_ISO,
    });

    // 1. Same-schema fast path (default: async SQLite backup API)
    const vacuumPhases = [];
    const vacuumRes = await migrateSqliteV2ToV2({
      sourceDir: sourceV2Dir,
      targetDir: vacuumTargetDir,
      mode: 'initialize',
      now: () => FIXED_NOW_ISO,
      onProgress: (p) => vacuumPhases.push(p),
    });
    assert.equal(vacuumRes.sourceKind, 'sqlite-v2');
    assert.equal(vacuumRes.method, 'backup');
    assert.equal(vacuumRes.schemaVersion, SQLITE_V2_SCHEMA_VERSION);
    assert.deepEqual(vacuumRes.counts, v1Res.counts);
    assert.deepEqual(
      [...new Set(vacuumPhases.map((p) => p.phase))],
      ['schema', 'copy', 'check', 'verify'],
    );
    assert.ok(vacuumPhases.every((p) => typeof p.atMs === 'number' && Number.isFinite(p.atMs)));
    assert.deepEqual(await readSqliteV2Metadata(vacuumTargetDir), {
      schemaVersion: SQLITE_V2_SCHEMA_VERSION,
      createdAt: FIXED_NOW_ISO,
      migratedFrom: 'sqlite-v2',
    });
    await assertFullMigratedDataViaStorageManager(vacuumTargetDir, seeded, {
      testMonotonicAllocations: true,
    });

    // 1b. Explicit method: 'vacuum-into' defragment path also works cleanly
    const explicitVacuumTargetDir = path.join(workDir, 'v2-explicit-vacuum');
    const explicitVacuumRes = await migrateSqliteV2ToV2({
      sourceDir: sourceV2Dir,
      targetDir: explicitVacuumTargetDir,
      mode: 'initialize',
      method: 'vacuum-into',
      now: () => FIXED_NOW_ISO,
    });
    assert.equal(explicitVacuumRes.method, 'vacuum-into');
    assert.deepEqual(explicitVacuumRes.counts, v1Res.counts);

    // 2. Logical path via forceLogical: true
    const logicalPhases = [];
    const logicalRes = await migrateSqliteV2ToV2({
      sourceDir: sourceV2Dir,
      targetDir: logicalTargetDir,
      mode: 'initialize',
      forceLogical: true,
      batchSize: 2,
      now: () => FIXED_NOW_ISO,
      onProgress: (p) => logicalPhases.push(p),
    });
    assert.equal(logicalRes.sourceKind, 'sqlite-v2');
    assert.equal(logicalRes.method, 'v2-logical');
    assert.equal(logicalRes.schemaVersion, SQLITE_V2_SCHEMA_VERSION);
    assert.deepEqual(logicalRes.counts, v1Res.counts);
    assert.deepEqual(
      [...new Set(logicalPhases.map((p) => p.phase))],
      ['schema', 'copy', 'check', 'verify'],
    );
    await assertFullMigratedDataViaStorageManager(logicalTargetDir, seeded, {
      testMonotonicAllocations: true,
    });

    // 3. Unsupported schema versions in v2 -> v2 are strictly rejected fail-closed
    await assert.rejects(
      migrateSqliteV2ToV2({
        sourceDir: sourceV2Dir,
        targetDir: upgradeTargetDir,
        targetSchemaVersion: SQLITE_V2_SCHEMA_VERSION + 1,
        now: () => FIXED_NOW_ISO,
      }),
      /storage_v2_unsupported_schema_version/,
    );
    assert.equal(await pathExists(upgradeTargetDir), false);

    // Source directory with unsupported schemaVersion in v2-meta.json is also rejected
    const futureSourceDir = path.join(workDir, 'v2-future-src');
    await migrateSqliteV2ToV2({ sourceDir: sourceV2Dir, targetDir: futureSourceDir });
    await writeFile(
      path.join(futureSourceDir, 'v2-meta.json'),
      JSON.stringify({ schemaVersion: 99, createdAt: FIXED_NOW_ISO }),
      'utf8',
    );
    await assert.rejects(
      migrateSqliteV2ToV2({
        sourceDir: futureSourceDir,
        targetDir: path.join(workDir, 'v2-future-out'),
      }),
      /storage_v2_unsupported_schema_version/,
    );
  } finally {
    await rm(workDir, { recursive: true, force: true });
  }
});

test('migrator safety guardrails: alias, nesting, initialize vs replace, AbortSignal, and staging cleanup', async () => {
  const workDir = await mkdtemp(path.join(os.tmpdir(), 'hh-mig-safety-'));
  try {
    const v1Path = path.join(workDir, 'pa.sqlite');
    const v2SourceDir = path.join(workDir, 'v2-src');
    seedRichLegacyV1Database(v1Path);
    const v1HashBefore = await sha256File(v1Path);

    // 1. Alias & nesting guards for v1 -> v2
    await assert.rejects(
      migrateSqliteV1ToV2({ sourceFilePath: v1Path, targetDir: v1Path }),
      /storage_migration_alias/,
    );
    await assert.rejects(
      migrateSqliteV1ToV2({ sourceFilePath: v1Path, targetDir: workDir }),
      /storage_migration_alias/,
    );
    assert.equal(await sha256File(v1Path), v1HashBefore);

    // Create valid v2 source
    await migrateSqliteV1ToV2({ sourceFilePath: v1Path, targetDir: v2SourceDir });

    // Symlink alias guard for v2 -> v2
    const symlinkAlias = path.join(workDir, 'v2-src-link');
    await symlink(v2SourceDir, symlinkAlias);
    await assert.rejects(
      migrateSqliteV2ToV2({ sourceDir: v2SourceDir, targetDir: v2SourceDir }),
      /storage_migration_alias/,
    );
    await assert.rejects(
      migrateSqliteV2ToV2({ sourceDir: v2SourceDir, targetDir: symlinkAlias }),
      /storage_migration_alias/,
    );
    await assert.rejects(
      migrateSqliteV2ToV2({
        sourceDir: v2SourceDir,
        targetDir: path.join(v2SourceDir, 'nested-child'),
      }),
      /storage_migration_alias/,
    );
    await assert.rejects(
      migrateSqliteV2ToV2({ sourceDir: v2SourceDir, targetDir: workDir }),
      /storage_migration_alias/,
    );

    // 2. mode: 'initialize' rejects non-empty target (with shared.sqlite or non-empty agents/)
    const existingTarget = path.join(workDir, 'v2-existing');
    await migrateSqliteV2ToV2({ sourceDir: v2SourceDir, targetDir: existingTarget });
    const sentinelPath = path.join(existingTarget, 'keep-sentinel.txt');
    await writeFile(sentinelPath, 'original-target', 'utf8');

    await assert.rejects(
      migrateSqliteV2ToV2({
        sourceDir: v2SourceDir,
        targetDir: existingTarget,
        mode: 'initialize',
      }),
      /storage_migration_target_not_empty/,
    );
    assert.equal(await readFile(sentinelPath, 'utf8'), 'original-target');

    // Target with only non-empty agents/ is also rejected in initialize mode
    const agentsOnlyTarget = path.join(workDir, 'v2-agents-only');
    await mkdir(path.join(agentsOnlyTarget, 'agents', 'stale-agent'), { recursive: true });
    await assert.rejects(
      migrateSqliteV1ToV2({
        sourceFilePath: v1Path,
        targetDir: agentsOnlyTarget,
        mode: 'initialize',
      }),
      /storage_migration_target_not_empty/,
    );

    // 3. mode: 'replace' atomically replaces existing target
    const replaceRes = await migrateSqliteV2ToV2({
      sourceDir: v2SourceDir,
      targetDir: existingTarget,
      mode: 'replace',
    });
    assert.equal(replaceRes.method, 'backup');
    assert.equal(await pathExists(sentinelPath), false);
    assert.equal(await pathExists(path.join(existingTarget, 'shared.sqlite')), true);

    // 4. AbortSignal mid-migration aborts cleanly and deletes .staging-* without touching source/target
    const abortTargetV1 = path.join(workDir, 'v2-abort-v1');
    const ac1 = new AbortController();
    await assert.rejects(
      migrateSqliteV1ToV2({
        sourceFilePath: v1Path,
        targetDir: abortTargetV1,
        batchSize: 1,
        signal: ac1.signal,
        onProgress: (p) => {
          if (p.phase === 'copy' && p.completed >= 2) {
            ac1.abort(new Error('mid_migration_cancel'));
          }
        },
      }),
      /mid_migration_cancel/,
    );
    assert.equal(await pathExists(abortTargetV1), false);
    assert.equal(await sha256File(v1Path), v1HashBefore);
    assert.equal(
      (await readdir(workDir)).some((name) => name.startsWith('.staging-')),
      false,
    );

    // AbortSignal during v2 -> v2 replace leaves existingTarget completely untouched!
    await writeFile(sentinelPath, 'survives-abort', 'utf8');
    const ac2 = new AbortController();
    await assert.rejects(
      migrateSqliteV2ToV2({
        sourceDir: v2SourceDir,
        targetDir: existingTarget,
        mode: 'replace',
        forceLogical: true,
        batchSize: 1,
        signal: ac2.signal,
        onProgress: (p) => {
          if (p.phase === 'copy' && p.completed >= 2) {
            ac2.abort(new Error('v2_abort'));
          }
        },
      }),
      /v2_abort/,
    );
    assert.equal(await readFile(sentinelPath, 'utf8'), 'survives-abort');
    assert.equal(
      (await readdir(workDir)).some((name) => name.startsWith('.staging-')),
      false,
    );

    // 5. cleanupAbandonedStagingDirectories removes ONLY .staging-* directories
    const cleanupParent = path.join(workDir, 'cleanup-parent');
    const stale1 = path.join(cleanupParent, '.staging-crash-1');
    const stale2 = path.join(cleanupParent, '.staging-crash-2');
    const keepDir = path.join(cleanupParent, 'active-instance');
    const keepFile = path.join(cleanupParent, '.staging-not-a-dir');
    await mkdir(stale1, { recursive: true });
    await writeFile(path.join(stale1, 'partial.sqlite'), 'partial', 'utf8');
    await mkdir(stale2, { recursive: true });
    await mkdir(keepDir, { recursive: true });
    await writeFile(keepFile, 'keep-file', 'utf8');

    const removed = await cleanupAbandonedStagingDirectories(cleanupParent);
    const canonicalCleanupParent = await realpath(cleanupParent);
    assert.deepEqual(
      [...removed].sort(),
      [stale1, stale2].map((d) => path.join(canonicalCleanupParent, path.basename(d))).sort(),
    );
    assert.equal(await pathExists(stale1), false);
    assert.equal(await pathExists(stale2), false);
    assert.equal(await pathExists(keepDir), true);
    assert.equal(await pathExists(keepFile), true);
  } finally {
    await rm(workDir, { recursive: true, force: true });
  }
});

test('v1 -> v2 handles older minimal v1 schemas (missing optional tables) and rejects invalid/missing sources', async () => {
  const workDir = await mkdtemp(path.join(os.tmpdir(), 'hh-mig-minimal-'));
  try {
    // Missing source file
    await assert.rejects(
      migrateSqliteV1ToV2({
        sourceFilePath: path.join(workDir, 'does-not-exist.sqlite'),
        targetDir: path.join(workDir, 'out-missing'),
      }),
      /storage_migration_source_not_found/,
    );

    // Invalid SQLite file missing core records table
    const invalidV1 = path.join(workDir, 'invalid.sqlite');
    const badDb = new DatabaseSync(invalidV1);
    badDb.exec('CREATE TABLE unrelated (id INTEGER PRIMARY KEY);');
    badDb.close();
    await assert.rejects(
      migrateSqliteV1ToV2({
        sourceFilePath: invalidV1,
        targetDir: path.join(workDir, 'out-invalid'),
      }),
      /storage_migration_invalid_source/,
    );

    // Minimal older v1 file with only records table (no memory_*, no prompt_captures, no local_guest_spaces)
    const minimalV1 = path.join(workDir, 'minimal-v1.sqlite');
    const minDb = new DatabaseSync(minimalV1);
    minDb.exec(`
      CREATE TABLE records (
        tenant TEXT NOT NULL, account TEXT NOT NULL, agent TEXT NOT NULL,
        collection TEXT NOT NULL, id TEXT NOT NULL, revision INTEGER NOT NULL, value TEXT NOT NULL,
        PRIMARY KEY(tenant,account,agent,collection,id)
      ) STRICT;
    `);
    minDb
      .prepare(
        `INSERT INTO records (tenant, account, agent, collection, id, revision, value)
         VALUES (?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        TENANT_ID,
        ACCOUNT_ID,
        PA1.agentId,
        'notes',
        'n1',
        1,
        JSON.stringify({ hello: 'world' }),
      );
    minDb.close();

    const minimalOut = path.join(workDir, 'out-minimal');
    const res = await migrateSqliteV1ToV2({
      sourceFilePath: minimalV1,
      targetDir: minimalOut,
    });
    assert.equal(res.agents.length, 1);
    assert.equal(res.counts['records'], 1);
    assert.equal(res.counts['memory_documents'], 0);
    assert.equal(res.counts['prompt_captures'], 0);

    const backend = await createSqliteV2Backend({ id: 'v2-min', rootDir: minimalOut });
    const manager = makeManager(backend);
    try {
      const rec = await manager.transaction(makeRequestContext(PA1), async (tx) =>
        tx.get('notes', 'n1'),
      );
      assert.deepEqual(rec?.value, { hello: 'world' });
    } finally {
      await manager.close();
    }
  } finally {
    await rm(workDir, { recursive: true, force: true });
  }
});

test('v2 -> v2 handles lazy v2 dirs without v2-meta.json, and v1 -> v2 fails closed on verify mismatch', async () => {
  const workDir = await mkdtemp(path.join(os.tmpdir(), 'hh-mig-edge-'));
  try {
    // 1. Lazy v2 source created directly by createSqliteV2Backend (no v2-meta.json, only pa-main.sqlite)
    const lazySourceDir = path.join(workDir, 'lazy-v2-src');
    const backend = await createSqliteV2Backend({ id: 'v2-lazy', rootDir: lazySourceDir });
    const manager = makeManager(backend);
    await manager.transaction(makeRequestContext(PA1), async (tx) => {
      await tx.put('custom-ext', { id: 'only-main', expectedRevision: null, value: { ok: 1 } });
    });
    await manager.close();

    assert.equal(await readSqliteV2Metadata(lazySourceDir), null);

    const lazyVacuumOut = path.join(workDir, 'lazy-v2-vacuum');
    const vacuumRes = await migrateSqliteV2ToV2({
      sourceDir: lazySourceDir,
      targetDir: lazyVacuumOut,
    });
    assert.equal(vacuumRes.method, 'backup');
    assert.equal(vacuumRes.counts['records'], 1);
    assert.equal(
      await pathExists(
        path.join(lazyVacuumOut, 'agents', computeAgentDirName(PA1), 'pa-main.sqlite'),
      ),
      true,
    );
    assert.equal(
      await pathExists(
        path.join(lazyVacuumOut, 'agents', computeAgentDirName(PA1), 'pa-events.sqlite'),
      ),
      false,
    );

    const lazyLogicalOut = path.join(workDir, 'lazy-v2-logical');
    const logicalRes = await migrateSqliteV2ToV2({
      sourceDir: lazySourceDir,
      targetDir: lazyLogicalOut,
      forceLogical: true,
    });
    assert.equal(logicalRes.method, 'v2-logical');
    assert.equal(logicalRes.counts['records'], 1);

    // 2. v1 -> v2 quarantines orphan FTS rows by default and fails closed with strictAnomalies: true
    const orphanV1Path = path.join(workDir, 'orphan-fts.sqlite');
    seedRichLegacyV1Database(orphanV1Path);
    const corruptDb = new DatabaseSync(orphanV1Path);
    corruptDb
      .prepare('INSERT INTO memory_recent_fts (rowid, search_text) VALUES (?, ?)')
      .run(999999, 'orphan row with no backing message');
    corruptDb.close();

    const strictTarget = path.join(workDir, 'orphan-out-strict');
    await assert.rejects(
      migrateSqliteV1ToV2({
        sourceFilePath: orphanV1Path,
        targetDir: strictTarget,
        strictAnomalies: true,
      }),
      /storage_migration_verify_failed/,
    );
    assert.equal(await pathExists(strictTarget), false);
    assert.equal(
      (await readdir(workDir)).some((name) => name.startsWith('.staging-')),
      false,
    );

    const quarantinedTarget = path.join(workDir, 'orphan-out-quarantined');
    const qRes = await migrateSqliteV1ToV2({
      sourceFilePath: orphanV1Path,
      targetDir: quarantinedTarget,
    });
    assert.equal(qRes.quarantined?.total, 1);
    assert.equal(qRes.quarantined?.byTable['memory_recent_fts'], 1);
    const sharedCheckDb = new DatabaseSync(path.join(quarantinedTarget, 'shared.sqlite'), {
      readOnly: true,
    });
    try {
      const qRows = sharedCheckDb
        .prepare('SELECT src_table, src_rowid, reason FROM migration_quarantine')
        .all();
      assert.equal(qRows.length, 1);
      assert.equal(qRows[0].src_table, 'memory_recent_fts');
      assert.equal(Number(qRows[0].src_rowid), 999999);
      assert.equal(qRows[0].reason, 'orphan_fts:memory_recent_messages');
    } finally {
      sharedCheckDb.close();
    }
  } finally {
    await rm(workDir, { recursive: true, force: true });
  }
});

test('initialize rejects any non-empty target (including unrelated backup.sqlite and mid-copy races) and preserves files', async () => {
  const workDir = await mkdtemp(path.join(os.tmpdir(), 'hh-mig-init-empty-'));
  try {
    const v1Path = path.join(workDir, 'pa.sqlite');
    seedRichLegacyV1Database(v1Path);

    // 1. Target directory containing only an unrelated backup.sqlite must be rejected and preserved!
    const unrelatedTarget = path.join(workDir, 'v2-has-backup');
    await mkdir(unrelatedTarget, { recursive: true });
    const backupFile = path.join(unrelatedTarget, 'backup.sqlite');
    await writeFile(backupFile, 'precious-backup-bytes', 'utf8');

    await assert.rejects(
      migrateSqliteV1ToV2({
        sourceFilePath: v1Path,
        targetDir: unrelatedTarget,
        mode: 'initialize',
      }),
      /storage_migration_target_not_empty/,
    );
    assert.equal(await readFile(backupFile, 'utf8'), 'precious-backup-bytes');

    // 2. Empty targetDir where a file is created mid-copy MUST fail at publish time under lock and preserve the file!
    const raceTarget = path.join(workDir, 'v2-race-init');
    await mkdir(raceTarget, { recursive: true });
    const lateFile = path.join(raceTarget, 'late-arrival.sqlite');
    let injected = false;

    await assert.rejects(
      migrateSqliteV1ToV2({
        sourceFilePath: v1Path,
        targetDir: raceTarget,
        mode: 'initialize',
        batchSize: 1,
        onProgress: (p) => {
          if (!injected && p.phase === 'copy' && p.completed >= 1) {
            injected = true;
            // Create file synchronously via SQLite DB file creation or trigger before publish
            const d = new DatabaseSync(lateFile);
            d.exec('CREATE TABLE keep(x INT); INSERT INTO keep VALUES (42);');
            d.close();
          }
        },
      }),
      /storage_migration_target_not_empty/,
    );
    assert.equal(await pathExists(lateFile), true);
    const verifyDb = new DatabaseSync(lateFile, { readOnly: true });
    assert.equal(verifyDb.prepare('SELECT x FROM keep').get().x, 42);
    verifyDb.close();
  } finally {
    await rm(workDir, { recursive: true, force: true });
  }
});

test('recoverInterruptedDirectorySwap recovers mid-swap crashes (before staging move, before backup cleanup, and rollback)', async () => {
  const workDir = await mkdtemp(path.join(os.tmpdir(), 'hh-mig-swap-rec-'));
  try {
    // Case 1: Crash after moving target -> backup, BEFORE moving staging -> target
    const t1 = path.join(workDir, 'target-1');
    const s1 = path.join(workDir, '.staging-target-1-abc');
    const b1 = path.join(workDir, '.old-target-1-abc');
    await mkdir(s1, { recursive: true });
    await writeFile(path.join(s1, 'marker.txt'), 'new-1', 'utf8');
    await mkdir(b1, { recursive: true });
    await writeFile(path.join(b1, 'marker.txt'), 'old-1', 'utf8');
    await writeFile(
      directorySwapJournalPath(t1),
      JSON.stringify({
        version: 1,
        targetDir: t1,
        stagingDir: s1,
        backupDir: b1,
        phase: 'swapping',
      }),
      'utf8',
    );

    const r1 = await recoverInterruptedDirectorySwap(t1);
    assert.equal(r1.recovered, true);
    assert.equal(r1.action, 'completed_swap');
    assert.equal(await readFile(path.join(t1, 'marker.txt'), 'utf8'), 'new-1');
    assert.equal(await pathExists(b1), false);
    assert.equal(await pathExists(s1), false);
    assert.equal(await pathExists(directorySwapJournalPath(t1)), false);

    // Case 2: Crash after moving staging -> target, BEFORE deleting backup
    const t2 = path.join(workDir, 'target-2');
    const s2 = path.join(workDir, '.staging-target-2-def');
    const b2 = path.join(workDir, '.old-target-2-def');
    await mkdir(t2, { recursive: true });
    await writeFile(path.join(t2, 'marker.txt'), 'new-2', 'utf8');
    await mkdir(b2, { recursive: true });
    await writeFile(path.join(b2, 'marker.txt'), 'old-2', 'utf8');
    await writeFile(
      directorySwapJournalPath(t2),
      JSON.stringify({
        version: 1,
        targetDir: t2,
        stagingDir: s2,
        backupDir: b2,
        phase: 'swapping',
      }),
      'utf8',
    );

    const r2 = await recoverInterruptedDirectorySwap(t2);
    assert.equal(r2.recovered, true);
    assert.equal(r2.action, 'cleaned_backup');
    assert.equal(await readFile(path.join(t2, 'marker.txt'), 'utf8'), 'new-2');
    assert.equal(await pathExists(b2), false);
    assert.equal(await pathExists(directorySwapJournalPath(t2)), false);

    // Case 3: Target & staging both missing, backup exists -> rolls back backup -> target
    const t3 = path.join(workDir, 'target-3');
    const s3 = path.join(workDir, '.staging-target-3-ghi');
    const b3 = path.join(workDir, '.old-target-3-ghi');
    await mkdir(b3, { recursive: true });
    await writeFile(path.join(b3, 'marker.txt'), 'old-3-restored', 'utf8');
    await writeFile(
      directorySwapJournalPath(t3),
      JSON.stringify({
        version: 1,
        targetDir: t3,
        stagingDir: s3,
        backupDir: b3,
        phase: 'swapping',
      }),
      'utf8',
    );

    const r3 = await recoverInterruptedDirectorySwap(t3);
    assert.equal(r3.recovered, true);
    assert.equal(r3.action, 'rolled_back');
    assert.equal(await readFile(path.join(t3, 'marker.txt'), 'utf8'), 'old-3-restored');
    assert.equal(await pathExists(b3), false);
    assert.equal(await pathExists(directorySwapJournalPath(t3)), false);
  } finally {
    await rm(workDir, { recursive: true, force: true });
  }
});

test('v1 -> v2 rejects legacy un-upgraded schema < 13 with progress(published = 0) fail-closed', async () => {
  const workDir = await mkdtemp(path.join(os.tmpdir(), 'hh-mig-legacy12-'));
  try {
    const legacyPath = path.join(workDir, 'schema12.sqlite');
    const db = new DatabaseSync(legacyPath);
    db.exec(`
      CREATE TABLE schema_migrations (version INTEGER PRIMARY KEY, name TEXT NOT NULL, applied_at TEXT NOT NULL);
      INSERT INTO schema_migrations VALUES (12, 'progress-published', '2026-01-01T00:00:00.000Z');
      CREATE TABLE records (
        tenant TEXT NOT NULL, account TEXT NOT NULL, agent TEXT NOT NULL,
        collection TEXT NOT NULL, id TEXT NOT NULL, revision INTEGER NOT NULL, value TEXT NOT NULL,
        PRIMARY KEY(tenant,account,agent,collection,id)
      ) STRICT;
      CREATE TABLE progress (
        seq INTEGER PRIMARY KEY,
        progress_id TEXT NOT NULL UNIQUE,
        tenant_id TEXT NOT NULL,
        account_id TEXT NOT NULL,
        agent_id TEXT NOT NULL,
        owner_id TEXT NOT NULL,
        subject_type TEXT,
        subject_id TEXT,
        operation_id TEXT NOT NULL,
        summary TEXT NOT NULL,
        content TEXT NOT NULL,
        card_json TEXT,
        evidence_refs TEXT NOT NULL,
        actor_type TEXT NOT NULL,
        actor_id TEXT NOT NULL,
        run_id TEXT,
        conversation_id TEXT,
        recorded_at TEXT NOT NULL,
        published INTEGER NOT NULL DEFAULT 0
      );
      INSERT INTO progress (
        seq, progress_id, tenant_id, account_id, agent_id, owner_id,
        subject_type, subject_id, operation_id, summary, content, evidence_refs,
        actor_type, actor_id, recorded_at, published
      ) VALUES (
        1, 'p-unpub', 'local', 'acct-1', 'pa-alpha', 'principal-1',
        'goal', 'g-1', 'op-1', 'Draft', 'Unpublished', '[]',
        'agent', 'pa-alpha', '2026-01-01T00:00:00.000Z', 0
      );
    `);
    db.close();

    const outDir = path.join(workDir, 'out-schema12');
    await assert.rejects(
      migrateSqliteV1ToV2({ sourceFilePath: legacyPath, targetDir: outDir }),
      /storage_v1_schema_upgrade_required/,
    );
    assert.equal(await pathExists(outDir), false);
  } finally {
    await rm(workDir, { recursive: true, force: true });
  }
});

test('active migration lock protects in-progress staging dir from cleanupAbandonedStagingDirectories', async () => {
  const workDir = await mkdtemp(path.join(os.tmpdir(), 'hh-mig-lock-cleanup-'));
  try {
    const activeTarget = path.join(workDir, 'active-db');
    const activeStaging = path.join(workDir, '.staging-active-db-inprogress');
    const abandonedStaging = path.join(workDir, '.staging-other-db-abandoned');
    await mkdir(activeStaging, { recursive: true });
    await writeFile(path.join(activeStaging, 'in-flight.txt'), 'do-not-delete', 'utf8');
    await mkdir(abandonedStaging, { recursive: true });

    const release = await acquireDirectoryMigrationLock(activeTarget, activeStaging);
    try {
      // Target-scoped cleanup on locked target skips cleanly
      const removedScoped = await cleanupAbandonedStagingDirectories(workDir, activeTarget);
      assert.deepEqual(removedScoped, []);
      assert.equal(await pathExists(activeStaging), true);

      // Parent-wide cleanup deletes ONLY the unlocked abandoned dir and preserves the locked active staging dir!
      const removedAll = await cleanupAbandonedStagingDirectories(workDir);
      assert.equal(removedAll.length, 1);
      assert.equal(await pathExists(abandonedStaging), false);
      assert.equal(await pathExists(activeStaging), true);
      assert.equal(
        await readFile(path.join(activeStaging, 'in-flight.txt'), 'utf8'),
        'do-not-delete',
      );
    } finally {
      await release();
    }

    // Once lock is released, target-scoped cleanup removes the staging dir
    const removedAfterRelease = await cleanupAbandonedStagingDirectories(workDir, activeTarget);
    assert.equal(removedAfterRelease.length, 1);
    assert.equal(await pathExists(activeStaging), false);
  } finally {
    await rm(workDir, { recursive: true, force: true });
  }
});

test('logical migration repairs stale memory_fts from memory_chunks and avoids polluting output_index_scopes when no output-requests exist', async () => {
  const workDir = await mkdtemp(path.join(os.tmpdir(), 'hh-mig-fts-repair-'));
  try {
    // 1. Seed v1 with stale/empty memory_fts and a PA that has NO output-requests
    const v1Path = path.join(workDir, 'stale-fts.sqlite');
    const db = new DatabaseSync(v1Path);
    db.exec('PRAGMA foreign_keys = ON; PRAGMA journal_mode = WAL;');
    migrateLegacyV1(db);
    db.prepare(
      `INSERT INTO memory_documents (
         tenant, account, agent, id, revision, status, document, content_hash, context,
         keyword_version, vector_profile, graph_profile, vector_state, graph_state,
         vector_reason, graph_reason, created_at, updated_at
       ) VALUES (?, ?, ?, 'doc-1', 1, 'active', '{}', 'h1', '{}', 'kw1', NULL, NULL, 'disabled', 'disabled', NULL, NULL, ?, ?)`,
    ).run(TENANT_ID, ACCOUNT_ID, PA1.agentId, FIXED_NOW_ISO, FIXED_NOW_ISO);
    db.prepare(
      `INSERT INTO memory_chunks (tenant, account, agent, memory_id, revision, chunk_id, value)
       VALUES (?, ?, ?, 'doc-1', 1, 'c-1', ?)`,
    ).run(
      TENANT_ID,
      ACCOUNT_ID,
      PA1.agentId,
      JSON.stringify({
        chunkId: 'c-1',
        content: 'phoenix rebuilt index',
        sourceSpan: { start: 0, end: 21 },
        headingPath: [],
        searchTitle: 'Phoenix',
        searchText: 'phoenix rebuilt index',
      }),
    );
    // Intentionally leave memory_fts EMPTY (stale relative to memory_chunks!)
    assert.equal(Number(db.prepare('SELECT COUNT(*) AS n FROM memory_fts').get().n), 0);
    db.close();

    // v1 -> v2 logical migration rebuilds memory_fts from memory_chunks and verifies cleanly!
    const v2Out = path.join(workDir, 'v2-repaired');
    const v1Res = await migrateSqliteV1ToV2({ sourceFilePath: v1Path, targetDir: v2Out });
    assert.equal(v1Res.counts['memory_chunks'], 1);
    assert.equal(v1Res.counts['memory_fts'], 1);

    // Verify PA1's pa-main.sqlite has ZERO rows in output_index_scopes since PA1 had no output-requests
    const mainPath = path.join(v2Out, 'agents', computeAgentDirName(PA1), 'pa-main.sqlite');
    const mainDb = new DatabaseSync(mainPath, { readOnly: true });
    assert.equal(
      Number(mainDb.prepare('SELECT COUNT(*) AS n FROM output_index_scopes').get().n),
      0,
    );
    mainDb.close();

    // Also verify v2 -> v2 forceLogical repairs a stale memory_fts on v2 source!
    const memPath = path.join(v2Out, 'agents', computeAgentDirName(PA1), 'pa-memory.sqlite');
    const memDb = new DatabaseSync(memPath);
    memDb.exec('DELETE FROM memory_fts;');
    memDb.close();

    const v2LogicalOut = path.join(workDir, 'v2-repaired-again');
    const v2Res = await migrateSqliteV2ToV2({
      sourceDir: v2Out,
      targetDir: v2LogicalOut,
      forceLogical: true,
    });
    assert.equal(v2Res.counts['memory_chunks'], 1);
    assert.equal(v2Res.counts['memory_fts'], 1);
  } finally {
    await rm(workDir, { recursive: true, force: true });
  }
});

test('v1 -> v2 quarantines dirty legacy orphan FKs, invalid scopes, and orphan FTS rows while passing foreign_key_check', async () => {
  const workDir = await mkdtemp(path.join(os.tmpdir(), 'hh-mig-quarantine-'));
  try {
    const dirtyPath = path.join(workDir, 'dirty-v1.sqlite');
    const seeded = seedRichLegacyV1Database(dirtyPath);

    // Inject legacy anomalies with foreign_keys = OFF (matching legacy v1 runtime).
    const db = new DatabaseSync(dirtyPath);
    db.exec('PRAGMA foreign_keys = OFF;');
    // 1. Orphan account_sessions
    db.prepare(
      'INSERT INTO account_sessions (token_hash, tenant_id, account_id, expires_at) VALUES (?, ?, ?, ?)',
    ).run('orphan-tok', TENANT_ID, 'nonexistent-acct', '2026-12-31T00:00:00.000Z');
    // 2. Orphan goal_sessions
    db.prepare(
      `INSERT INTO goal_sessions (goal_id, goal_session_id, plan_version, checkpoint_version, current_round_id, pending_event_ids, state)
       VALUES ('missing-goal', 'gs-orphan', 1, 1, NULL, '[]', 'idle')`,
    ).run();
    // 3. Orphan task referencing nonexistent goal
    db.prepare(
      `INSERT INTO tasks (task_id, tenant_id, account_id, agent_id, goal_id, conversation_id, worker, title, description, done_when, depends_on, state, revision, created_at, updated_at)
       VALUES ('orphan-task', ?, ?, ?, 'missing-goal', NULL, 'agent', 'Orphan', 'desc', '[]', '[]', 'open', 1, ?, ?)`,
    ).run(TENANT_ID, ACCOUNT_ID, PA1.agentId, FIXED_NOW_ISO, FIXED_NOW_ISO);
    // 4. Orphan task_confirmation_responses referencing nonexistent task
    db.prepare(
      `INSERT INTO task_confirmation_responses (confirmation_id, task_id, tenant_id, account_id, agent_id, principal_id, receipt, delivered)
       VALUES ('orphan-conf', 'missing-task', ?, ?, ?, ?, '{}', 0)`,
    ).run(TENANT_ID, ACCOUNT_ID, PA1.agentId, PRINCIPAL_ID);
    // 5. Orphan memory_chunks & memory_vectors referencing nonexistent memory_documents
    db.prepare(
      `INSERT INTO memory_chunks (tenant, account, agent, memory_id, revision, chunk_id, value)
       VALUES (?, ?, ?, 'missing-doc', 1, 'orphan-chunk', '{"searchText":"orphan"}')`,
    ).run(TENANT_ID, ACCOUNT_ID, PA1.agentId);
    db.prepare(
      `INSERT INTO memory_vectors (tenant, account, agent, memory_id, revision, profile, chunk_id, segment_id, source_span, vector)
       VALUES (?, ?, ?, 'missing-doc', 1, 'prof-1', 'c1', 's1', NULL, '[0.1,0.2]')`,
    ).run(TENANT_ID, ACCOUNT_ID, PA1.agentId);
    // 6. Orphan memory_recent_messages referencing nonexistent window
    db.prepare(
      `INSERT INTO memory_recent_messages (
         id, tenant, account, agent, source_kind, connection_id, conversation_id, thread_key,
         source_message_id, source_revision, sent_at, expires_at, window_id, state, body
       ) VALUES (8888, ?, ?, ?, 'hi', 'conn', 'conv', 'th', 'msg-orphan', 1, 1000, 999999, 'missing-win', 'active', 'hi')`,
    ).run(TENANT_ID, ACCOUNT_ID, PA1.agentId);
    // 7. Orphan memory_recent_jsonl_chunks referencing nonexistent import
    db.prepare(
      `INSERT INTO memory_recent_jsonl_chunks (row_id, import_id, tenant, account, agent, line, part, body, role, occurred_at, indexed_at)
       VALUES (7777, 'missing-import', ?, ?, ?, 1, 0, 'orphan jsonl', 'user', ?, 1000)`,
    ).run(TENANT_ID, ACCOUNT_ID, PA1.agentId, FIXED_NOW_ISO);
    // 8. Invalid scope row in records (empty tenant)
    db.prepare(
      `INSERT INTO records (tenant, account, agent, collection, id, revision, value)
       VALUES ('', ?, ?, 'notes', 'bad-scope-rec', 1, '{}')`,
    ).run(ACCOUNT_ID, PA1.agentId);
    db.close();

    const targetDir = path.join(workDir, 'v2-clean');
    const res = await migrateSqliteV1ToV2({
      sourceFilePath: dirtyPath,
      targetDir,
      now: () => FIXED_NOW_ISO,
    });

    assert.equal(res.quarantined?.total, 9);
    assert.equal(res.quarantined?.byTable['account_sessions'], 1);
    assert.equal(res.quarantined?.byTable['goal_sessions'], 1);
    assert.equal(res.quarantined?.byTable['tasks'], 1);
    assert.equal(res.quarantined?.byTable['task_confirmation_responses'], 1);
    assert.equal(res.quarantined?.byTable['memory_chunks'], 1);
    assert.equal(res.quarantined?.byTable['memory_vectors'], 1);
    assert.equal(res.quarantined?.byTable['memory_recent_messages'], 1);
    assert.equal(res.quarantined?.byTable['memory_recent_jsonl_chunks'], 1);
    assert.equal(res.quarantined?.byTable['records'], 1);

    // Inspect migration_quarantine table in shared.sqlite
    const sharedDb = new DatabaseSync(path.join(targetDir, 'shared.sqlite'), { readOnly: true });
    try {
      const rows = sharedDb
        .prepare('SELECT src_table, reason, row_json FROM migration_quarantine ORDER BY id')
        .all();
      assert.equal(rows.length, 9);
      for (const r of rows) {
        assert.ok(typeof r.row_json === 'string' && r.row_json.startsWith('{'));
      }
      assert.deepEqual(sharedDb.prepare('PRAGMA foreign_key_check').all(), []);
    } finally {
      sharedDb.close();
    }

    // Valid data remains 100% intact and queryable through StorageManager!
    await assertFullMigratedDataViaStorageManager(targetDir, seeded);
  } finally {
    await rm(workDir, { recursive: true, force: true });
  }
});

test('v1 -> v2 auto-upgrades pre-v35 source on isolated staging copy without touching original file, enforces disk-space preflight, and yields event loop', async () => {
  const workDir = await mkdtemp(path.join(os.tmpdir(), 'hh-mig-pre35-'));
  try {
    // 1. Seed a genuine v20 legacy DB (user_version = 20, missing 0021-0035 migrations)
    const { initialMigration } = await import(
      '../../../../packages/sqlite-store-shared/dist/v1-migrations/0001-initial.js'
    );
    const { goalsMigration } = await import(
      '../../../../packages/sqlite-store-shared/dist/v1-migrations/0002-goals.js'
    );
    const { eventsMigration } = await import(
      '../../../../packages/sqlite-store-shared/dist/v1-migrations/0003-events.js'
    );
    const { agentScopeMigration } = await import(
      '../../../../packages/sqlite-store-shared/dist/v1-migrations/0004-agent-scope.js'
    );
    const { accountsMigration } = await import(
      '../../../../packages/sqlite-store-shared/dist/v1-migrations/0005-accounts.js'
    );
    const { accountProfilesMigration } = await import(
      '../../../../packages/sqlite-store-shared/dist/v1-migrations/0006-account-profiles.js'
    );
    const { externalAccountsMigration } = await import(
      '../../../../packages/sqlite-store-shared/dist/v1-migrations/0007-external-accounts.js'
    );
    const { eventTimeIndexMigration } = await import(
      '../../../../packages/sqlite-store-shared/dist/v1-migrations/0008-event-time-index.js'
    );
    const { progressMigration } = await import(
      '../../../../packages/sqlite-store-shared/dist/v1-migrations/0009-progress.js'
    );
    const { goalUpdatesMigration } = await import(
      '../../../../packages/sqlite-store-shared/dist/v1-migrations/0010-goal-updates.js'
    );
    const { taskWorkerMigration } = await import(
      '../../../../packages/sqlite-store-shared/dist/v1-migrations/0011-task-worker.js'
    );
    const { progressPublishedMigration } = await import(
      '../../../../packages/sqlite-store-shared/dist/v1-migrations/0012-progress-published.js'
    );
    const { progressReportsMigration } = await import(
      '../../../../packages/sqlite-store-shared/dist/v1-migrations/0013-progress-reports.js'
    );
    const { eventSourceTimeIndexMigration } = await import(
      '../../../../packages/sqlite-store-shared/dist/v1-migrations/0014-event-source-time-index.js'
    );
    const { taskDueMigration } = await import(
      '../../../../packages/sqlite-store-shared/dist/v1-migrations/0015-task-due.js'
    );
    const { memoryMigration } = await import(
      '../../../../packages/sqlite-store-shared/dist/v1-migrations/0016-memory.js'
    );
    const { memoryTypeMigration } = await import(
      '../../../../packages/sqlite-store-shared/dist/v1-migrations/0017-memory-type.js'
    );
    const { memoryLinksMigration } = await import(
      '../../../../packages/sqlite-store-shared/dist/v1-migrations/0018-memory-links.js'
    );
    const { recentMemoryMigration } = await import(
      '../../../../packages/sqlite-store-shared/dist/v1-migrations/0019-recent-memory.js'
    );
    const { recentJsonlMigration } = await import(
      '../../../../packages/sqlite-store-shared/dist/v1-migrations/0020-recent-jsonl.js'
    );

    const pre35Path = path.join(workDir, 'legacy-v20.sqlite');
    const preDb = new DatabaseSync(pre35Path);
    preDb.exec('PRAGMA journal_mode = WAL;');
    const first20 = [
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
    ];
    for (const m of first20) {
      if (m.sql) preDb.exec(m.sql);
      if (m.apply) m.apply(preDb);
      preDb
        .prepare('INSERT INTO schema_migrations (version, name, applied_at) VALUES (?, ?, ?)')
        .run(m.version, m.name, FIXED_NOW_ISO);
      preDb.exec(`PRAGMA user_version = ${m.version};`);
    }
    // Insert some records (including an output-request that v29/output_index will index)
    for (let i = 0; i < 6; i++) {
      preDb
        .prepare(
          `INSERT INTO records (tenant, account, agent, collection, id, revision, value)
           VALUES (?, ?, ?, 'notes', ?, 1, ?)`,
        )
        .run(TENANT_ID, ACCOUNT_ID, PA1.agentId, `n-${i}`, JSON.stringify({ idx: i }));
    }
    preDb.exec('PRAGMA wal_checkpoint(TRUNCATE);');
    preDb.close();

    const pre35HashBefore = await sha256File(pre35Path);

    // 2. Disk-space preflight rejects impossibly high headroom before staging
    const diskFailOut = path.join(workDir, 'out-disk-fail');
    await assert.rejects(
      migrateSqliteV1ToV2({
        sourceFilePath: pre35Path,
        targetDir: diskFailOut,
        minFreeSpaceHeadroomBytes: Number.MAX_SAFE_INTEGER / 4,
      }),
      /storage_insufficient_disk_space/,
    );
    assert.equal(await pathExists(diskFailOut), false);

    // 3. Auto-upgrade v20 -> v35 on staging copy + verify event-loop yields & monotonic atMs
    const outDir = path.join(workDir, 'out-upgraded');
    const events = [];
    let timerFiredDuringCopy = false;
    let timerScheduled = false;
    const res = await migrateSqliteV1ToV2({
      sourceFilePath: pre35Path,
      targetDir: outDir,
      batchSize: 2,
      onProgress: (p) => {
        events.push(p);
        if (p.phase === 'copy' && !timerScheduled) {
          timerScheduled = true;
          setImmediate(() => {
            timerFiredDuringCopy = true;
          });
        }
      },
    });

    assert.equal(res.counts['records'], 6);
    assert.equal(
      await sha256File(pre35Path),
      pre35HashBefore,
      'original pre-v35 file MUST remain untouched',
    );
    assert.equal(
      await pathExists(path.join(outDir, '.v1-upgrade-copy.sqlite')),
      false,
      'temp upgrade copy MUST be cleaned up before publish',
    );
    assert.equal(timerFiredDuringCopy, true, 'event loop MUST yield during chunked copy');
    assert.ok(events.length > 0);
    for (let i = 0; i < events.length; i++) {
      assert.equal(typeof events[i].atMs, 'number');
      if (i > 0) {
        assert.ok(events[i].atMs >= events[i - 1].atMs, 'atMs must be monotonic');
      }
    }

    // 4. Disk-space preflight on v2 -> v2 also rejects cleanly
    await assert.rejects(
      migrateSqliteV2ToV2({
        sourceDir: outDir,
        targetDir: path.join(workDir, 'v2-disk-fail'),
        minFreeSpaceHeadroomBytes: Number.MAX_SAFE_INTEGER / 4,
      }),
      /storage_insufficient_disk_space/,
    );

    // 5. Pre-v4 legacy DB without legacyScope/legacyWorkspaceId fails clearly
    const pre4Path = path.join(workDir, 'legacy-v3.sqlite');
    const p3 = new DatabaseSync(pre4Path);
    for (const m of first20.slice(0, 3)) {
      if (m.sql) p3.exec(m.sql);
      if (m.apply) m.apply(p3);
      p3.prepare('INSERT INTO schema_migrations (version, name, applied_at) VALUES (?, ?, ?)').run(
        m.version,
        m.name,
        FIXED_NOW_ISO,
      );
      p3.exec(`PRAGMA user_version = ${m.version};`);
    }
    p3.close();
    await assert.rejects(
      migrateSqliteV1ToV2({
        sourceFilePath: pre4Path,
        targetDir: path.join(workDir, 'out-pre4'),
      }),
      /storage_v1_schema_upgrade_required/,
    );
  } finally {
    await rm(workDir, { recursive: true, force: true });
  }
});

test('cleanupAbandonedStagingDirectories handles hyphenated UUID target dirs and preserves active swap-journal staging dirs without creating lock files on clean swap checks', async () => {
  const workDir = await mkdtemp(path.join(os.tmpdir(), 'hh-mig-swap-guard-'));
  try {
    // 1. Clean recoverInterruptedDirectorySwap fast-path must NOT create .migrate-lock-*.sqlite
    const cleanTarget = path.join(workDir, 'standard-sqlite-v2-001');
    await mkdir(cleanTarget, { recursive: true, mode: 0o700 });
    const cleanResult = await recoverInterruptedDirectorySwap(cleanTarget);
    assert.equal(cleanResult.recovered, false);
    const entriesAfterFastPath = await readdir(workDir);
    assert.equal(
      entriesAfterFastPath.some((name) => name.startsWith('.migrate-lock-')),
      false,
      'lockless fast-path must not create lock files when no swap journal exists',
    );

    // 2. Staging dir referenced by .swap-<target>.json MUST survive cleanupAbandonedStagingDirectories
    const swapTarget = path.join(workDir, 'standard-sqlite-v2-002');
    const swapStaging = path.join(
      workDir,
      '.staging-standard-sqlite-v2-002-11111111-2222-3333-4444-555555555555',
    );
    const abandonedSibling = path.join(
      workDir,
      '.staging-standard-sqlite-v2-002-aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee',
    );
    const backupDir = path.join(workDir, '.old-standard-sqlite-v2-002-backup');
    await mkdir(swapStaging, { recursive: true, mode: 0o700 });
    await writeFile(path.join(swapStaging, 'marker.txt'), 'swap-winner', 'utf8');
    await mkdir(abandonedSibling, { recursive: true, mode: 0o700 });
    await mkdir(backupDir, { recursive: true, mode: 0o700 });
    await writeFile(
      path.join(workDir, '.swap-standard-sqlite-v2-002.json'),
      `${JSON.stringify({
        version: 1,
        targetDir: swapTarget,
        stagingDir: swapStaging,
        backupDir,
        phase: 'swapping',
      })}\n`,
      'utf8',
    );

    const canonicalWorkDir = await realpath(workDir);
    const removedParentScan = await cleanupAbandonedStagingDirectories(workDir);
    assert.deepEqual(removedParentScan, [
      path.join(canonicalWorkDir, path.basename(abandonedSibling)),
    ]);
    assert.equal(await pathExists(swapStaging), true, 'swap-referenced staging dir must survive');
    assert.equal(await pathExists(abandonedSibling), false);

    // Scoped cleanup with targetDir also preserves the journal-referenced staging dir.
    const removedScoped = await cleanupAbandonedStagingDirectories(workDir, swapTarget);
    assert.deepEqual(removedScoped, []);
    assert.equal(await pathExists(swapStaging), true);

    // Completing swap recovery promotes swapStaging -> swapTarget cleanly.
    const recovered = await recoverInterruptedDirectorySwap(swapTarget);
    assert.equal(recovered.recovered, true);
    assert.equal(recovered.action, 'completed_swap');
    assert.equal(await readFile(path.join(swapTarget, 'marker.txt'), 'utf8'), 'swap-winner');
    assert.equal(await pathExists(backupDir), false);
  } finally {
    await rm(workDir, { recursive: true, force: true });
  }
});
