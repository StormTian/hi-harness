import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { access, mkdir, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { PA_MAIN_SCHEMA_SQL } from '@hi-harness/sqlite-store-shared';
import {
  agentStreamKey,
  EVENT_COLLECTIONS,
  StorageManager,
  TopologyCoordinator,
} from '@hi-harness/storage';
import {
  computeAgentDirName,
  createSqliteV2Backend,
  SQLITE_V2_SCHEMA_VERSION,
  sqliteV2FormatRegistration,
} from '../dist/index.js';

const TENANT_ID = 'local';
const ACCOUNT_ID = 'acct-1';
const PRINCIPAL_ID = 'principal-1';

const PA1 = { tenantId: TENANT_ID, accountId: ACCOUNT_ID, agentId: 'pa-alpha' };
const PA2 = { tenantId: TENANT_ID, accountId: ACCOUNT_ID, agentId: 'pa-beta' };
const PA_GHOST = { tenantId: TENANT_ID, accountId: ACCOUNT_ID, agentId: 'pa-ghost' };

function makeRequestContext(scope, principalId = PRINCIPAL_ID) {
  return {
    requestId: 'req-1',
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
    requestId: 'req-acct-1',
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

async function createTempDir(prefix) {
  return mkdtemp(path.join(os.tmpdir(), prefix));
}

function makeSingleBackendManager(backend, options = {}) {
  const topology = new TopologyCoordinator({
    configRevision: 1,
    primaryStorageId: backend.id,
    instances: [
      {
        id: backend.id,
        format: 'sqlite',
        formatVersion: 2,
        state: 'active',
        updatedAt: '2026-01-01T00:00:00.000Z',
      },
    ],
  });
  topology.registerBackend(backend);
  return new StorageManager({
    topology,
    exclusive: options.exclusive ?? true,
    ...(options.now ? { now: options.now } : {}),
    ...(options.nowMs ? { nowMs: options.nowMs } : {}),
  });
}

test('SQLite v2 1+3N layout, lazy creation, format registration, and health lifecycle', async () => {
  const rootDir = await createTempDir('hh-sqlite-v2-layout-');
  try {
    assert.equal(SQLITE_V2_SCHEMA_VERSION, 1);
    assert.equal(sqliteV2FormatRegistration.format, 'sqlite');
    assert.equal(sqliteV2FormatRegistration.formatVersion, 2);
    assert.equal(sqliteV2FormatRegistration.type, 'standard');
    assert.equal(sqliteV2FormatRegistration.formatComment, 'SQLite v2 (1+3N per-PA split)');

    const backend = await sqliteV2FormatRegistration.create({
      instanceId: 'v2-main',
      rootDir,
      format: 'sqlite',
      formatVersion: 2,
      exclusive: true,
    });
    const manager = makeSingleBackendManager(backend);

    // Initially only shared.sqlite exists; no agents directory.
    assert.equal(await pathExists(path.join(rootDir, 'shared.sqlite')), true);
    assert.equal(await pathExists(path.join(rootDir, 'agents')), false);
    assert.deepEqual(await backend.health(), { ok: true });

    // Reading non-existent PA across all domains returns null/empty and creates ZERO files.
    const ghostCtx = makeRequestContext(PA_GHOST);
    const ghostRead = await manager.transaction(ghostCtx, async (tx) => ({
      main: await tx.get('custom-ext-state', 'missing'),
      evt: await tx.get('events', 'missing'),
      list: await tx.list('events', { limit: 10 }),
    }));
    assert.equal(ghostRead.main, null);
    assert.equal(ghostRead.evt, null);
    assert.deepEqual(ghostRead.list.items, []);
    assert.equal(await manager.goals.get(PA_GHOST, 'g-none'), null);
    assert.equal(await manager.memory.documents.get(PA_GHOST, 'm-none'), null);
    assert.deepEqual(
      await manager.stats.usage.operations(
        ghostCtx,
        '2026-01-01T00:00:00.000Z',
        '2026-12-31T00:00:00.000Z',
        {},
      ),
      { items: [], hasMore: false },
    );
    assert.equal(await pathExists(path.join(rootDir, 'agents')), false);

    // Materialize PA1 across all 3 domains via real writes.
    const pa1Ctx = makeRequestContext(PA1);
    await manager.transaction(pa1Ctx, async (tx) => {
      await tx.put('custom-ext-state', { id: 'k1', expectedRevision: null, value: { ok: true } });
    });
    await manager.transaction(
      pa1Ctx,
      async (tx) => {
        await tx.put('events', {
          id: 'ev1',
          expectedRevision: null,
          value: { received: { event: { timestamp: '2026-03-01T00:00:00.000Z' } } },
        });
      },
      { stream: 'events' },
    );
    await manager.memory.documents.upsert(pa1Ctx, {
      memoryId: 'mem-1',
      operationId: 'op-mem-1',
      expectedRevision: null,
      requestHash: 'rh-1',
      contentHash: 'ch-1',
      document: { title: 'Note 1', content: 'hello world', type: 'note', tags: ['v2'] },
      chunks: [
        {
          chunkId: 'c1',
          content: 'hello world',
          sourceSpan: { start: 0, end: 11 },
          headingPath: ['Note 1'],
          searchText: 'hello world',
          searchTitle: 'Note 1',
        },
      ],
      keywordVersion: 'kw-v1',
      vectorProfile: null,
      graphProfile: null,
      graphNotRequested: true,
    });

    // Materialize PA2 only on main first.
    const pa2Ctx = makeRequestContext(PA2);
    await manager.transaction(pa2Ctx, async (tx) => {
      await tx.put('custom-ext-state', { id: 'k2', expectedRevision: null, value: { ok: true } });
    });

    const pa1Dir = path.join(rootDir, 'agents', computeAgentDirName(PA1));
    const pa2Dir = path.join(rootDir, 'agents', computeAgentDirName(PA2));
    assert.equal(await pathExists(path.join(pa1Dir, 'scope.json')), true);
    assert.equal(await pathExists(path.join(pa1Dir, 'pa-main.sqlite')), true);
    assert.equal(await pathExists(path.join(pa1Dir, 'pa-events.sqlite')), true);
    assert.equal(await pathExists(path.join(pa1Dir, 'pa-memory.sqlite')), true);

    assert.equal(await pathExists(path.join(pa2Dir, 'scope.json')), true);
    assert.equal(await pathExists(path.join(pa2Dir, 'pa-main.sqlite')), true);
    assert.equal(await pathExists(path.join(pa2Dir, 'pa-events.sqlite')), false);
    assert.equal(await pathExists(path.join(pa2Dir, 'pa-memory.sqlite')), false);

    // Explicit ensureAgentFiles(PA2) materializes the remaining 2 files (1 + 3*2 = 7 sqlite files).
    await backend.layout.ensureAgentFiles(PA2);
    assert.equal(await pathExists(path.join(pa2Dir, 'pa-events.sqlite')), true);
    assert.equal(await pathExists(path.join(pa2Dir, 'pa-memory.sqlite')), true);

    const parsedScope1 = JSON.parse(await readFile(path.join(pa1Dir, 'scope.json'), 'utf8'));
    assert.deepEqual(parsedScope1, PA1);
    const agentDirs = await readdir(path.join(rootDir, 'agents'));
    assert.equal(agentDirs.length, 2);

    await manager.close();
    assert.deepEqual(await backend.health(), { ok: false, detail: 'storage_closed' });
    // Idempotent close
    await backend.close();
  } finally {
    await rm(rootDir, { recursive: true, force: true });
  }
});

test('SQLite v2 persistent RO connection reuse, RecordCache isolation, and non-exclusive dataVersion invalidation', async () => {
  const rootDir = await createTempDir('hh-sqlite-v2-ro-pool-');
  try {
    const backend = await createSqliteV2Backend({
      id: 'v2-pool',
      rootDir,
      exclusive: true,
    });
    const manager = makeSingleBackendManager(backend, { exclusive: true });
    const pa1Ctx = makeRequestContext(PA1);

    await manager.transaction(pa1Ctx, async (tx) => {
      await tx.put('custom-ext-state', {
        id: 'item-1',
        expectedRevision: null,
        value: { nested: { count: 1 } },
      });
    });

    // Force first RO read directly on reader, then repeat 100 times -> roOpenCount must stay constant.
    const firstDirect = await backend.reader.records.get(PA1, 'custom-ext-state', 'item-1');
    assert.deepEqual(firstDirect?.value, { nested: { count: 1 } });
    const statsAfterFirst = backend.layout.stats();
    assert.equal(statsAfterFirst.roOpenCount, 1);

    for (let i = 0; i < 100; i += 1) {
      const rec = await backend.reader.records.get(PA1, 'custom-ext-state', 'item-1');
      assert.equal(rec?.revision, 1);
    }
    assert.equal(backend.layout.stats().roOpenCount, 1);

    // RecordCache hits must return fresh isolated copies.
    const firstCached = await manager.transaction(pa1Ctx, async (tx) =>
      tx.get('custom-ext-state', 'item-1'),
    );
    firstCached.value.nested.count = 999;
    const secondCached = await manager.transaction(pa1Ctx, async (tx) =>
      tx.get('custom-ext-state', 'item-1'),
    );
    assert.equal(secondCached.value.nested.count, 1);
    assert.ok(manager.cacheStats().hits >= 2);
    await manager.close();

    // Non-exclusive mode: external write changes PRAGMA data_version and invalidates RecordCache.
    const nonExclBackend = await createSqliteV2Backend({
      id: 'v2-non-excl',
      rootDir,
      exclusive: false,
    });
    const nonExclManager = makeSingleBackendManager(nonExclBackend, { exclusive: false });
    const mainStream = agentStreamKey(PA1, 'main');

    const beforeExt = await nonExclManager.transaction(pa1Ctx, async (tx) =>
      tx.get('custom-ext-state', 'item-1'),
    );
    assert.equal(beforeExt.value.nested.count, 1);
    const dvBefore = await nonExclBackend.reader.dataVersion(mainStream);

    // Second read with no external writes hits RecordCache (dataVersion unchanged).
    const hitsBefore = nonExclManager.cacheStats().hits;
    const cachedHit = await nonExclManager.transaction(pa1Ctx, async (tx) =>
      tx.get('custom-ext-state', 'item-1'),
    );
    assert.equal(cachedHit.value.nested.count, 1);
    assert.equal(nonExclManager.cacheStats().hits, hitsBefore + 1);

    // External writer modifies pa-main.sqlite directly.
    const extDb = new DatabaseSync(nonExclBackend.layout.agentDbPath(PA1, 'main'));
    try {
      extDb
        .prepare(
          `UPDATE records SET revision = 2, value = ? WHERE tenant = ? AND account = ? AND agent = ? AND collection = ? AND id = ?`,
        )
        .run(
          JSON.stringify({ nested: { count: 42 } }),
          PA1.tenantId,
          PA1.accountId,
          PA1.agentId,
          'custom-ext-state',
          'item-1',
        );
    } finally {
      extDb.close();
    }

    const dvAfter = await nonExclBackend.reader.dataVersion(mainStream);
    assert.notEqual(dvAfter, dvBefore);

    const afterExt = await nonExclManager.transaction(pa1Ctx, async (tx) =>
      tx.get('custom-ext-state', 'item-1'),
    );
    assert.equal(afterExt.revision, 2);
    assert.equal(afterExt.value.nested.count, 42);

    await nonExclManager.close();
  } finally {
    await rm(rootDir, { recursive: true, force: true });
  }
});

test('SQLite v2 end-to-end across all 9 stores and 2 PAs (routing, triggers, FTS5, multi-PA, claimGuest)', async () => {
  const rootDir = await createTempDir('hh-sqlite-v2-all-stores-');
  const fixedNowMs = Date.parse('2026-06-01T12:00:00.000Z');
  const fixedNowIso = '2026-06-01T12:00:00.000Z';

  let manager;
  try {
    const backend = await createSqliteV2Backend({
      id: 'v2-full',
      rootDir,
      nowMs: () => fixedNowMs,
    });
    manager = makeSingleBackendManager(backend, {
      now: () => fixedNowIso,
      nowMs: () => fixedNowMs,
    });

    const pa1Ctx = makeRequestContext(PA1);
    const pa2Ctx = makeRequestContext(PA2);
    const acctCtx = makeAccountContext();

    // 1. accountTransaction -> shared.sqlite
    await manager.accountTransaction(acctCtx, async (tx) => {
      await tx.put('agent_directory_v1', {
        id: 'directory',
        expectedRevision: null,
        value: { agents: ['pa-alpha', 'pa-beta'] },
      });
      await tx.put('background-budget', {
        id: 'account',
        expectedRevision: null,
        value: { dailyLimit: 50000 },
      });
    });
    const dirRead = await manager.accountTransaction(acctCtx, async (tx) =>
      tx.get('agent_directory_v1', 'directory'),
    );
    assert.deepEqual(dirRead?.value, { agents: ['pa-alpha', 'pa-beta'] });

    // 2. All 14 EVENT_COLLECTIONS routed to pa-events.sqlite (zero allowlist needed for extensions in pa-main.sqlite)
    assert.equal(EVENT_COLLECTIONS.size, 14);
    await manager.transaction(
      pa1Ctx,
      async (tx) => {
        for (const collection of EVENT_COLLECTIONS) {
          if (collection === 'events') {
            await tx.put(collection, {
              id: 'evt-1',
              expectedRevision: null,
              value: {
                received: {
                  event: {
                    timestamp: '2026-06-01T11:00:00.000Z',
                    client: { app: 'mail', detail: { plugin_id: 'p1', connection_id: 'c1' } },
                    body: { text: 'important quarterly budget review' },
                  },
                },
              },
            });
          } else {
            await tx.put(collection, {
              id: `id-${collection}`,
              expectedRevision: null,
              value: { collection, cursor: 7 },
            });
          }
        }
      },
      { stream: 'events' },
    );

    // Verify channel_checkpoints and all 14 event collections physically reside in pa-events.sqlite
    const pa1EventsDb = new DatabaseSync(backend.layout.agentDbPath(PA1, 'events'), {
      readOnly: true,
    });
    try {
      const eventColRows = pa1EventsDb
        .prepare('SELECT DISTINCT collection FROM records ORDER BY collection')
        .all();
      assert.equal(eventColRows.length, 14);
      assert.ok(eventColRows.some((r) => r.collection === 'channel_checkpoints'));
    } finally {
      pa1EventsDb.close();
    }

    // Event search on pa-events.sqlite
    const evtSearch = await manager.transaction(pa1Ctx, async (tx) =>
      tx.searchEvents({ query: 'quarterly', limit: 10 }),
    );
    assert.equal(evtSearch.items.length, 1);
    assert.equal(evtSearch.items[0].id, 'evt-1');

    // Arbitrary extension collection + output_index trigger + conversation history in pa-main.sqlite
    await manager.transaction(pa1Ctx, async (tx) => {
      await tx.put('custom-ext-state', {
        id: 'ext-1',
        expectedRevision: null,
        value: { plugin: 'custom-third-party', enabled: true },
      });
      await tx.put('output-requests', {
        id: 'out-1',
        expectedRevision: null,
        value: {
          principalId: PRINCIPAL_ID,
          fingerprint: 'fp-1',
          origin: { runId: 'run-1', conversationId: 'conv-1' },
          mergedInto: null,
          status: 'accepted',
          input: { content: { type: 'text', text: 'hello' } },
          createdAt: '2026-06-01T11:30:00.000Z',
          reservedAt: '2026-06-01T11:31:00.000Z',
          version: 1,
          notifiedVersion: 0,
        },
      });
      await tx.put('conversation-views', {
        id: 'conv-1',
        expectedRevision: null,
        value: {
          conversationId: 'conv-1',
          title: 'Main Chat',
          ownerPrincipalId: PRINCIPAL_ID,
        },
      });
      await tx.put('conversation-messages', {
        id: JSON.stringify(['conv-1', '0000000000000001']),
        expectedRevision: null,
        value: {
          conversationId: 'conv-1',
          messageId: 'msg-1',
          seq: 1,
          role: 'user',
          text: 'Check SQLite v2 history search',
          createdAt: '2026-06-01T11:35:00.000Z',
        },
      });
    });

    // Verify output_index trigger fired inside pa-main.sqlite
    const reserved = await manager.transaction(pa1Ctx, async (tx) =>
      tx.outputReservations(PRINCIPAL_ID, '2026-06-01T00:00:00.000Z', 'other'),
    );
    assert.deepEqual(reserved, ['2026-06-01T11:31:00.000Z']);
    const resumeIds = await manager.transaction(pa1Ctx, async (tx) =>
      tx.outputIds(PRINCIPAL_ID, { kind: 'resume', after: '' }),
    );
    assert.deepEqual(resumeIds, ['out-1']);

    // Verify readHistory works over pa-main.sqlite RO handle
    const history = await manager.readHistory(pa1Ctx, {
      conversationId: 'conv-1',
      query: 'SQLite v2',
      limit: 10,
    });
    assert.equal(Array.isArray(history.items), true);
    assert.equal(history.items.length, 1);

    // Cross-stream write guardrail: writing events + custom-ext-state in one tx must fail-closed
    await assert.rejects(
      () =>
        manager.transaction(
          pa1Ctx,
          async (tx) => {
            await tx.put('events', { id: 'ev-bad', expectedRevision: null, value: { ok: false } });
            await tx.put('custom-ext-state', {
              id: 'ext-bad',
              expectedRevision: null,
              value: { ok: false },
            });
          },
          { stream: 'events' },
        ),
      /cross_stream_write_unsupported/,
    );

    // Verify custom-ext-state is NOT in pa-events.sqlite and events is NOT in pa-main.sqlite
    const pa1MainDb = new DatabaseSync(backend.layout.agentDbPath(PA1, 'main'), { readOnly: true });
    try {
      const mainCols = pa1MainDb.prepare('SELECT DISTINCT collection FROM records').all();
      assert.ok(mainCols.some((r) => r.collection === 'custom-ext-state'));
      assert.equal(
        mainCols.some((r) => r.collection === 'events'),
        false,
      );
    } finally {
      pa1MainDb.close();
    }

    // 3. Goals, Tasks, GoalProgress across PA1 and PA2
    const goal1 = await manager.goals.create(PA1, {
      ownerPrincipalId: PRINCIPAL_ID,
      homeConversationId: 'conv-1',
      title: 'Ship SQLite v2',
      description: 'Complete 1+3N split',
      kind: 'outcome',
      doneWhen: ['Tests pass'],
      rules: [],
      operationId: 'op-g1',
    });
    await manager.goals.create(PA2, {
      ownerPrincipalId: PRINCIPAL_ID,
      homeConversationId: 'conv-2',
      title: 'PA2 Goal',
      description: 'Second agent goal',
      kind: 'ongoing',
      doneWhen: [],
      rules: [],
      operationId: 'op-g2',
    });
    assert.equal((await manager.goals.list(PA1, { limit: 10 })).items.length, 1);
    assert.equal((await manager.goals.list(PA2, { limit: 10 })).items.length, 1);

    const taskRes = await manager.tasks.create(
      PA1,
      {
        owner: { goalId: goal1.goalId },
        worker: 'agent',
        title: 'Run integration tests',
        description: 'Verify all 9 stores',
        doneWhen: ['Green'],
        dependsOn: [],
        dueAt: '2026-06-01T11:00:00.000Z',
      },
      PRINCIPAL_ID,
    );
    assert.equal(taskRes.status, 'created');
    const due = await manager.tasks.dueGoals(PA1, PRINCIPAL_ID, fixedNowIso, 10);
    assert.equal(due.length, 1);
    assert.equal(due[0].goalId, goal1.goalId);

    const prog1 = await manager.goalProgress.append(PA1, {
      subject: { type: 'goal', id: goal1.goalId },
      operationId: 'op-p1',
      summary: 'Implemented layout',
      content: 'Created layout.ts and backend.ts',
      actor: { type: 'agent', id: 'pa-alpha' },
      evidenceRefs: [],
    });
    assert.equal(prog1.status, 'created');
    const progPage = await manager.goalProgress.list(
      PA1,
      { type: 'goal', id: goal1.goalId },
      { limit: 10 },
    );
    assert.equal(progPage.items.length, 1);
    assert.equal(progPage.items[0].summary, 'Implemented layout');

    // 4. Memory (documents + FTS5 + cross-PA jobs + recoverJobs)
    const upsertDoc = async (ctx, memoryId, content, profile) =>
      manager.memory.documents.upsert(ctx, {
        memoryId,
        operationId: `op-${memoryId}`,
        expectedRevision: null,
        requestHash: `rh-${memoryId}`,
        contentHash: `ch-${memoryId}`,
        document: { title: memoryId, content, type: 'note', tags: ['test'] },
        chunks: [
          {
            chunkId: 'chunk-1',
            content,
            sourceSpan: { start: 0, end: content.length },
            headingPath: [memoryId],
            searchText: content,
            searchTitle: memoryId,
          },
        ],
        keywordVersion: 'kw-1',
        vectorProfile: profile,
        graphProfile: null,
        graphNotRequested: true,
      });

    await upsertDoc(pa1Ctx, 'doc-pa1', 'zephyr architecture design document', 'vec-v1');
    await upsertDoc(pa2Ctx, 'doc-pa2', 'quasar deployment checklist', 'vec-v1');

    // FTS5 search isolated per PA
    const kwPa1 = await manager.memory.documents.keywordSearch(PA1, ['zephyr'], {}, 10);
    assert.equal(kwPa1.length, 1);
    assert.equal(kwPa1[0].memoryId, 'doc-pa1');
    const kwPa2Miss = await manager.memory.documents.keywordSearch(PA2, ['zephyr'], {}, 10);
    assert.equal(kwPa2Miss.length, 0);

    // Cross-PA claimJob discovers pending vector jobs across BOTH pa1 and pa2
    const jobA = await manager.memory.documents.claimJob('vector', 'vec-v1');
    const jobB = await manager.memory.documents.claimJob('vector', 'vec-v1');
    assert.ok(jobA && jobB);
    assert.deepEqual([jobA.memoryId, jobB.memoryId].sort(), ['doc-pa1', 'doc-pa2']);
    assert.equal(await manager.memory.documents.claimJob('vector', 'vec-v1'), null);

    // Complete jobA with a vector; leave jobB in processing then recoverJobs() across PAs
    const completed = await manager.memory.documents.completeJob(jobA, {
      vectors: [{ chunkId: 'chunk-1', segmentId: 'seg-1', vector: [0.1, 0.2, 0.3] }],
    });
    assert.equal(completed, true);
    const vecHits = await manager.memory.documents.vectorCandidates(
      jobA.context.scope,
      'vec-v1',
      {},
      10,
    );
    assert.equal(vecHits.length, 1);

    await manager.memory.documents.recoverJobs();
    const reclaimedB = await manager.memory.documents.claimJob('vector', 'vec-v1');
    assert.equal(reclaimedB?.memoryId, jobB.memoryId);

    // 5. RecentMemory (ingest + FTS5 recall + cross-PA prune)
    const conv1 = { sourceKind: 'hi', connectionId: 'conn-1', conversationId: 'room-1' };
    const conv2 = { sourceKind: 'hi', connectionId: 'conn-2', conversationId: 'room-2' };
    await manager.memory.recent.ingest(
      PA1,
      {
        conversation: conv1,
        messages: [
          {
            op: 'upsert',
            messageId: 'rm-1',
            sourceRevision: 1,
            sentAt: new Date(fixedNowMs - 10_000).toISOString(),
            text: 'pineapple pizza discussion in pa1',
            searchText: 'pineapple pizza discussion in pa1',
          },
        ],
      },
      fixedNowMs - 10_000,
    );
    await manager.memory.recent.ingest(
      PA2,
      {
        conversation: conv2,
        messages: [
          {
            op: 'upsert',
            messageId: 'rm-2',
            sourceRevision: 1,
            sentAt: new Date(fixedNowMs - 10_000).toISOString(),
            text: 'strawberry waffle discussion in pa2',
            searchText: 'strawberry waffle discussion in pa2',
          },
        ],
      },
      fixedNowMs - 10_000,
    );

    const recentHits = await manager.memory.recent.recall(
      PA1,
      {
        conversations: [conv1],
        terms: ['pineapple'],
        from: fixedNowMs - 60_000,
        to: fixedNowMs + 60_000,
        limit: 10,
      },
      fixedNowMs,
    );
    assert.equal(recentHits.length, 1);
    assert.equal(recentHits[0].messageId, 'rm-1');

    // Cross-PA prune removes expired messages from BOTH PA1 and PA2 (48h retention + 1s)
    const pruned = await manager.memory.recent.prune(fixedNowMs + 49 * 3_600_000, 100);
    assert.equal(pruned, 2);

    // 6. RecentJsonl (importBatch + FTS5 recall + list)
    const jsonlReceipt = await manager.memory.recentJsonl.importBatch(
      PA1,
      {
        importKey: 'file:///tmp/session-1.jsonl',
        format: 'codex',
        startLine: 1,
        nextLine: 3,
        hash: 'hash-1',
        skippedRecords: 0,
        chunks: [
          {
            line: 1,
            part: 0,
            text: 'quantum telemetry log line',
            role: 'user',
            searchText: 'quantum telemetry log line',
          },
        ],
      },
      fixedNowMs,
    );
    assert.equal(jsonlReceipt.addedChunks, 1);
    const jsonlHits = await manager.memory.recentJsonl.recall(PA1, {
      terms: ['quantum'],
      limit: 10,
    });
    assert.equal(jsonlHits.length, 1);
    assert.equal(jsonlHits[0].text, 'quantum telemetry log line');

    // 7. Stats (model_usage + multi-PA accountTotals & aggregate + prompt_captures)
    await manager.stats.usage.upsert(pa1Ctx, {
      id: 'obs-pa1',
      scenario: 'chat',
      sessionId: 'sess-1',
      title: 'PA1 Chat',
      model: 'gpt-5',
      provider: 'openai',
      occurredAt: '2026-06-01T10:00:00.000Z',
      sequence: 1,
      source: 'user',
      usage: { inputTokens: 100, outputTokens: 50 },
    });
    await manager.stats.usage.upsert(pa2Ctx, {
      id: 'obs-pa2',
      scenario: 'chat',
      sessionId: 'sess-2',
      title: 'PA2 Chat',
      model: 'gpt-5',
      provider: 'openai',
      occurredAt: '2026-06-01T11:00:00.000Z',
      sequence: 1,
      source: 'user',
      usage: { inputTokens: 200, outputTokens: 80 },
    });

    const totals = await manager.stats.usage.accountTotals(
      pa1Ctx,
      '2026-06-01T00:00:00.000Z',
      '2026-06-02T00:00:00.000Z',
    );
    assert.equal(totals.user.calls, 2);
    assert.equal(totals.user.totalTokens, 430);

    const singleAgentAgg = await manager.stats.usage.aggregate(
      pa1Ctx,
      '2026-06-01T00:00:00.000Z',
      '2026-06-02T00:00:00.000Z',
      0,
      { allAgents: false },
    );
    assert.equal(singleAgentAgg.length, 1);
    assert.equal(singleAgentAgg[0].totals.totalTokens, 150);

    const allAgentsAgg = await manager.stats.usage.aggregate(
      pa1Ctx,
      '2026-06-01T00:00:00.000Z',
      '2026-06-02T00:00:00.000Z',
      0,
      { allAgents: true },
    );
    assert.equal(allAgentsAgg.length, 2);
    assert.equal(
      allAgentsAgg.reduce((sum, item) => sum + (item.totals.totalTokens ?? 0), 0),
      430,
    );

    await manager.stats.prompts.settings(pa1Ctx, true);
    await manager.stats.prompts.record(
      pa1Ctx,
      'obs-pa1',
      'provider_request',
      () => ({ system: 'be helpful', user: 'hi' }),
      '2026-06-01T12:00:00.000Z',
      'cap-1',
    );
    const captured = await manager.stats.prompts.prompt(pa1Ctx, 'cap-1');
    assert.equal(captured.id, 'cap-1');
    assert.equal(captured.content.system, 'be helpful');

    // 8. Accounts + claimGuest with multi-PA hasLocalData check
    const emailAcctWithData = {
      tenantId: TENANT_ID,
      accountId: 'email-with-data',
      username: 'busy@example.com',
      passwordHash: 'hash-busy',
      externalProvider: null,
      externalSubject: null,
      createdAt: fixedNowIso,
    };
    const emailAcctClean = {
      tenantId: TENANT_ID,
      accountId: 'email-clean',
      username: 'clean@example.com',
      passwordHash: 'hash-clean',
      externalProvider: null,
      externalSubject: null,
      createdAt: fixedNowIso,
    };
    await manager.accounts.create(emailAcctWithData);
    await manager.accounts.create(emailAcctClean);
    await manager.accounts.setDisplayName(TENANT_ID, 'email-clean', 'Clean User');

    // Put local data in PA events DB for email-with-data -> hasLocalData must detect it across 1+3N!
    const busyPaCtx = makeRequestContext({
      tenantId: TENANT_ID,
      accountId: 'email-with-data',
      agentId: 'pa-alpha',
    });
    await manager.transaction(
      busyPaCtx,
      async (tx) => {
        await tx.put('events', {
          id: 'busy-ev-1',
          expectedRevision: null,
          value: { text: 'owned by email-with-data' },
        });
      },
      { stream: 'events' },
    );

    const guestId = await manager.accounts.currentGuestId(TENANT_ID);
    assert.equal(guestId, 'local-user');

    // claimGuest MUST reject emailAcctWithData because it has data in pa-events.sqlite!
    await assert.rejects(
      () =>
        manager.accounts.claimGuest(
          emailAcctWithData,
          { tenantId: TENANT_ID, accountId: guestId },
          false,
        ),
      (err) => err?.code === 'local_data_conflict',
    );

    // claimGuest SUCCEEDS for emailAcctClean (zero local data across all files)
    const claimed = await manager.accounts.claimGuest(
      emailAcctClean,
      { tenantId: TENANT_ID, accountId: guestId },
      false,
    );
    assert.equal(claimed.accountId, guestId);
    assert.equal(await manager.accounts.displayName(TENANT_ID, guestId), 'Clean User');

    const tokenHash = createHash('sha256').update('tok-1').digest('hex');
    const sessionCreated = await manager.accounts.createSession(
      {
        tokenHash,
        tenantId: TENANT_ID,
        accountId: guestId,
        expiresAt: '2026-12-31T00:00:00.000Z',
      },
      fixedNowIso,
      'hash-clean',
    );
    assert.equal(sessionCreated, true);
    const sessionAcct = await manager.accounts.session(tokenHash, fixedNowIso);
    assert.equal(sessionAcct?.username, 'clean@example.com');

    await manager.close();
    manager = undefined;
  } finally {
    if (manager) await manager.close().catch(() => undefined);
    await rm(rootDir, { recursive: true, force: true });
  }
});

test('SQLite v2 restart persistence, multi-PA rediscovery, and MonotonicIdAllocator continuity', async () => {
  const rootDir = await createTempDir('hh-sqlite-v2-restart-');
  const nowMs = Date.parse('2026-07-01T10:00:00.000Z');
  const nowIso = '2026-07-01T10:00:00.000Z';

  try {
    // Phase 1: write data across 2 PAs and close cleanly.
    const backend1 = await createSqliteV2Backend({ id: 'v2-r1', rootDir, nowMs: () => nowMs });
    const manager1 = makeSingleBackendManager(backend1, {
      now: () => nowIso,
      nowMs: () => nowMs,
    });

    const pa1Ctx = makeRequestContext(PA1);
    const pa2Ctx = makeRequestContext(PA2);
    const conv1 = { sourceKind: 'hi', connectionId: 'c1', conversationId: 'conv-r1' };

    await manager1.transaction(pa1Ctx, async (tx) => {
      await tx.put('output-requests', {
        id: 'out-restart-1',
        expectedRevision: null,
        value: {
          principalId: PRINCIPAL_ID,
          fingerprint: 'fp-r1',
          origin: { runId: 'run-r1', conversationId: 'conv-r1' },
          mergedInto: null,
          status: 'accepted',
          input: { content: { type: 'text', text: 'persist me' } },
          createdAt: nowIso,
          reservedAt: nowIso,
          version: 1,
          notifiedVersion: 0,
        },
      });
    });

    const goal = await manager1.goals.create(PA1, {
      ownerPrincipalId: PRINCIPAL_ID,
      homeConversationId: 'conv-r1',
      title: 'Restart Goal',
      description: 'Survives restart',
      kind: 'outcome',
      doneWhen: [],
      rules: [],
      operationId: 'op-goal-r1',
    });

    // Append 2 goal progress rows (seq 1, 2)
    await manager1.goalProgress.append(PA1, {
      subject: { type: 'goal', id: goal.goalId },
      operationId: 'op-prog-1',
      summary: 'Step 1',
      content: 'First',
      actor: { type: 'agent', id: 'pa-alpha' },
      evidenceRefs: [],
    });
    await manager1.goalProgress.append(PA1, {
      subject: { type: 'goal', id: goal.goalId },
      operationId: 'op-prog-2',
      summary: 'Step 2',
      content: 'Second',
      actor: { type: 'agent', id: 'pa-alpha' },
      evidenceRefs: [],
    });

    // Memory document + 2 recent messages + 2 recent JSONL chunks
    await manager1.memory.documents.upsert(pa1Ctx, {
      memoryId: 'mem-r1',
      operationId: 'op-mem-r1',
      expectedRevision: null,
      requestHash: 'rh-r1',
      contentHash: 'ch-r1',
      document: {
        title: 'Restart Doc',
        content: 'aurora borealis persistence',
        type: 'note',
        tags: [],
      },
      chunks: [
        {
          chunkId: 'c1',
          content: 'aurora borealis persistence',
          sourceSpan: { start: 0, end: 27 },
          headingPath: ['Restart Doc'],
          searchText: 'aurora borealis persistence',
          searchTitle: 'Restart Doc',
        },
      ],
      keywordVersion: 'kw-1',
      vectorProfile: null,
      graphProfile: null,
      graphNotRequested: true,
    });

    await manager1.memory.recent.ingest(
      PA1,
      {
        conversation: conv1,
        messages: [
          {
            op: 'upsert',
            messageId: 'm-1',
            sourceRevision: 1,
            sentAt: new Date(nowMs - 2000).toISOString(),
            text: 'nebula one',
            searchText: 'nebula one',
          },
          {
            op: 'upsert',
            messageId: 'm-2',
            sourceRevision: 1,
            sentAt: new Date(nowMs - 1000).toISOString(),
            text: 'nebula two',
            searchText: 'nebula two',
          },
        ],
      },
      nowMs,
    );

    await manager1.memory.recentJsonl.importBatch(
      PA1,
      {
        importKey: 'file:///tmp/restart.jsonl',
        format: 'codex',
        startLine: 1,
        nextLine: 3,
        hash: 'h-r1',
        skippedRecords: 0,
        chunks: [
          { line: 1, part: 0, text: 'comet alpha', role: 'user', searchText: 'comet alpha' },
          { line: 2, part: 0, text: 'comet beta', role: 'assistant', searchText: 'comet beta' },
        ],
      },
      nowMs,
    );

    // Model usage across PA1 and PA2
    await manager1.stats.usage.upsert(pa1Ctx, {
      id: 'u-1',
      scenario: 'chat',
      sessionId: 's1',
      title: 'T1',
      occurredAt: nowIso,
      sequence: 1,
      source: 'user',
      usage: { inputTokens: 10, outputTokens: 20 },
    });
    await manager1.stats.usage.upsert(pa2Ctx, {
      id: 'u-2',
      scenario: 'chat',
      sessionId: 's2',
      title: 'T2',
      occurredAt: nowIso,
      sequence: 1,
      source: 'user',
      usage: { inputTokens: 30, outputTokens: 40 },
    });

    await manager1.close();

    // Phase 2: Reopen fresh backend + StorageManager on the SAME directory.
    const backend2 = await createSqliteV2Backend({ id: 'v2-r2', rootDir, nowMs: () => nowMs });
    const manager2 = makeSingleBackendManager(backend2, {
      now: () => nowIso,
      nowMs: () => nowMs,
    });

    // Both PA scopes must be rediscovered immediately on startup.
    const discovered = backend2.layout.listDiscoveredScopes();
    assert.equal(discovered.length, 2);
    assert.deepEqual(discovered.map((s) => s.agentId).sort(), ['pa-alpha', 'pa-beta']);

    // Reads work via persistent RO handles WITHOUT opening RW handles on PA files yet.
    assert.equal(backend2.layout.stats().rwOpenCount, 1); // only shared.sqlite RW opened on init
    const kwAfter = await manager2.memory.documents.keywordSearch(PA1, ['aurora'], {}, 10);
    assert.equal(kwAfter.length, 1);
    const outIdsAfter = await manager2.transaction(pa1Ctx, async (tx) =>
      tx.outputIds(PRINCIPAL_ID, { kind: 'resume', after: '' }),
    );
    assert.deepEqual(outIdsAfter, ['out-restart-1']);
    const totalsAfter = await manager2.stats.usage.accountTotals(
      pa1Ctx,
      '2026-07-01T00:00:00.000Z',
      '2026-07-02T00:00:00.000Z',
    );
    assert.equal(totalsAfter.user.calls, 2);
    assert.equal(totalsAfter.user.totalTokens, 100);
    assert.equal(backend2.layout.stats().rwOpenCount, 1); // still zero PA RW opens on read-only path!

    // MonotonicIdAllocator must seed from persisted MAX(id) and continue cleanly without collisions!
    const prog3 = await manager2.goalProgress.append(PA1, {
      subject: { type: 'goal', id: goal.goalId },
      operationId: 'op-prog-3',
      summary: 'Step 3 after restart',
      content: 'Third',
      actor: { type: 'agent', id: 'pa-alpha' },
      evidenceRefs: [],
    });
    assert.equal(prog3.status, 'created');
    assert.equal(manager2.monotonicIds.peek('goal_progress'), 3);
    assert.equal(
      (await manager2.goalProgress.list(PA1, { type: 'goal', id: goal.goalId }, { limit: 10 }))
        .items.length,
      3,
    );

    await manager2.memory.recent.ingest(
      PA1,
      {
        conversation: conv1,
        messages: [
          {
            op: 'upsert',
            messageId: 'm-3',
            sourceRevision: 1,
            sentAt: new Date(nowMs).toISOString(),
            text: 'nebula three',
            searchText: 'nebula three',
          },
        ],
      },
      nowMs,
    );
    assert.equal(manager2.monotonicIds.peek('recent_message'), 3);
    const recentAfter = await manager2.memory.recent.recall(
      PA1,
      {
        conversations: [conv1],
        terms: ['nebula'],
        from: nowMs - 10_000,
        to: nowMs + 10_000,
        limit: 10,
      },
      nowMs,
    );
    assert.equal(recentAfter.length, 3);

    await manager2.memory.recentJsonl.importBatch(
      PA1,
      {
        importKey: 'file:///tmp/restart.jsonl',
        format: 'codex',
        startLine: 3,
        nextLine: 4,
        hash: 'h-r2',
        skippedRecords: 0,
        chunks: [
          { line: 3, part: 0, text: 'comet gamma', role: 'user', searchText: 'comet gamma' },
        ],
      },
      nowMs,
    );
    assert.equal(manager2.monotonicIds.peek('recent_jsonl_chunk'), 3);
    const jsonlAfter = await manager2.memory.recentJsonl.recall(PA1, {
      terms: ['comet'],
      limit: 10,
    });
    assert.equal(jsonlAfter.length, 3);

    await manager2.close();
  } finally {
    await rm(rootDir, { recursive: true, force: true });
  }
});

test('SQLite v2 2-instance async multi-write (Primary + Peer), flushPeers(), switchPrimary(), and applyBatch ordering', async () => {
  const rootDir = await createTempDir('hh-sqlite-v2-multiwrite-');
  const dirA = path.join(rootDir, 'inst-a');
  const dirB = path.join(rootDir, 'inst-b');
  const queueDir = path.join(rootDir, '.queue');
  const layoutPath = path.join(rootDir, 'db.json');
  const nowMs = Date.parse('2026-08-01T10:00:00.000Z');
  const nowIso = '2026-08-01T10:00:00.000Z';

  let manager;
  try {
    const backendA = await createSqliteV2Backend({ id: 'v2-a', rootDir: dirA, nowMs: () => nowMs });
    const backendB = await createSqliteV2Backend({ id: 'v2-b', rootDir: dirB, nowMs: () => nowMs });

    const topology = new TopologyCoordinator(
      {
        configRevision: 1,
        primaryStorageId: 'v2-a',
        instances: [
          {
            id: 'v2-a',
            format: 'sqlite',
            formatVersion: 2,
            state: 'active',
            updatedAt: nowIso,
          },
          {
            id: 'v2-b',
            format: 'sqlite',
            formatVersion: 2,
            state: 'active',
            updatedAt: nowIso,
          },
        ],
      },
      { layoutPath, now: () => nowIso },
    );
    topology.registerBackend(backendA);
    topology.registerBackend(backendB);

    manager = new StorageManager({
      topology,
      now: () => nowIso,
      nowMs: () => nowMs,
      peerQueueOptions: { queueDir },
    });

    const pa1Ctx = makeRequestContext(PA1);
    const pa2Ctx = makeRequestContext(PA2);
    const acctCtx = makeAccountContext();
    const conv1 = { sourceKind: 'hi', connectionId: 'c1', conversationId: 'conv-mw' };

    // Write across shared + PA1 (main, events, memory) + PA2 (main, memory)
    await manager.accountTransaction(acctCtx, async (tx) => {
      await tx.put('agent_directory_v1', {
        id: 'directory',
        expectedRevision: null,
        value: { version: 1, agents: ['pa-alpha', 'pa-beta'] },
      });
    });
    await manager.accounts.create({
      tenantId: TENANT_ID,
      accountId: ACCOUNT_ID,
      username: 'mw@example.com',
      passwordHash: 'pw-hash',
      externalProvider: null,
      externalSubject: null,
      createdAt: nowIso,
    });

    await manager.transaction(pa1Ctx, async (tx) => {
      await tx.put('custom-ext-state', {
        id: 'state-1',
        expectedRevision: null,
        value: { step: 1 },
      });
    });
    await manager.transaction(pa1Ctx, async (tx) => {
      await tx.put('custom-ext-state', {
        id: 'state-1',
        expectedRevision: 1,
        value: { step: 2 },
      });
    });
    await manager.transaction(
      pa1Ctx,
      async (tx) => {
        await tx.put('events', {
          id: 'ev-mw-1',
          expectedRevision: null,
          value: { received: { event: { timestamp: nowIso, body: { text: 'replicated event' } } } },
        });
        await tx.put('channel_checkpoints', {
          id: 'cp-1',
          expectedRevision: null,
          value: { offset: 99 },
        });
      },
      { stream: 'events' },
    );

    const goal = await manager.goals.create(PA1, {
      ownerPrincipalId: PRINCIPAL_ID,
      homeConversationId: 'conv-mw',
      title: 'Multi-Write Goal',
      description: 'Syncs to Peer',
      kind: 'outcome',
      doneWhen: [],
      rules: [],
      operationId: 'op-mw-goal',
    });
    await manager.goalProgress.append(PA1, {
      subject: { type: 'goal', id: goal.goalId },
      operationId: 'op-mw-prog-1',
      summary: 'Progress 1',
      content: 'Replicated progress',
      actor: { type: 'agent', id: 'pa-alpha' },
      evidenceRefs: [],
    });

    await manager.memory.documents.upsert(pa1Ctx, {
      memoryId: 'mem-mw-1',
      operationId: 'op-mw-mem-1',
      expectedRevision: null,
      requestHash: 'rh-mw-1',
      contentHash: 'ch-mw-1',
      document: { title: 'MW Doc', content: 'solstice replication test', type: 'note', tags: [] },
      chunks: [
        {
          chunkId: 'c1',
          content: 'solstice replication test',
          sourceSpan: { start: 0, end: 25 },
          headingPath: ['MW Doc'],
          searchText: 'solstice replication test',
          searchTitle: 'MW Doc',
        },
      ],
      keywordVersion: 'kw-1',
      vectorProfile: null,
      graphProfile: null,
      graphNotRequested: true,
    });

    await manager.memory.recent.ingest(
      PA2,
      {
        conversation: conv1,
        messages: [
          {
            op: 'upsert',
            messageId: 'mw-rm-1',
            sourceRevision: 1,
            sentAt: nowIso,
            text: 'equinox recent message',
            searchText: 'equinox recent message',
          },
        ],
      },
      nowMs,
    );

    await manager.stats.usage.upsert(pa2Ctx, {
      id: 'obs-mw-2',
      scenario: 'chat',
      sessionId: 's-mw',
      title: 'MW Usage',
      occurredAt: nowIso,
      sequence: 1,
      source: 'user',
      usage: { inputTokens: 77, outputTokens: 23 },
    });

    // Wait for Peer v2-b to catch up
    const drain1 = await manager.flushPeers({ timeoutMs: 5000 });
    assert.equal(drain1.ok, true);

    // Verify physical 1+3N files exist in BOTH dirA and dirB and hold identical data
    const pa1Hash = computeAgentDirName(PA1);
    const pa2Hash = computeAgentDirName(PA2);
    for (const dir of [dirA, dirB]) {
      assert.equal(await pathExists(path.join(dir, 'shared.sqlite')), true);
      assert.equal(await pathExists(path.join(dir, 'agents', pa1Hash, 'scope.json')), true);
      assert.equal(await pathExists(path.join(dir, 'agents', pa1Hash, 'pa-main.sqlite')), true);
      assert.equal(await pathExists(path.join(dir, 'agents', pa1Hash, 'pa-events.sqlite')), true);
      assert.equal(await pathExists(path.join(dir, 'agents', pa1Hash, 'pa-memory.sqlite')), true);
      assert.equal(await pathExists(path.join(dir, 'agents', pa2Hash, 'pa-main.sqlite')), true);
      assert.equal(await pathExists(path.join(dir, 'agents', pa2Hash, 'pa-memory.sqlite')), true);
    }

    // Compare reads directly between Primary (v2-a) and Peer (v2-b)
    assert.deepEqual(
      await backendB.reader.accounts.find('mw@example.com'),
      await backendA.reader.accounts.find('mw@example.com'),
    );
    assert.deepEqual(
      await backendB.reader.records.get(PA1, 'custom-ext-state', 'state-1'),
      await backendA.reader.records.get(PA1, 'custom-ext-state', 'state-1'),
    );
    assert.deepEqual(
      await backendB.reader.records.get(PA1, 'channel_checkpoints', 'cp-1'),
      await backendA.reader.records.get(PA1, 'channel_checkpoints', 'cp-1'),
    );
    assert.deepEqual(
      await backendB.reader.planning.getGoal(PA1, goal.goalId),
      await backendA.reader.planning.getGoal(PA1, goal.goalId),
    );
    assert.deepEqual(
      await backendB.reader.memory.keywordSearch(PA1, ['solstice'], {}, 10),
      await backendA.reader.memory.keywordSearch(PA1, ['solstice'], {}, 10),
    );
    assert.deepEqual(
      await backendB.reader.memory.recallRecentMessages(
        PA2,
        {
          conversations: [conv1],
          terms: ['equinox'],
          from: nowMs - 1000,
          to: nowMs + 1000,
          limit: 10,
        },
        nowMs,
      ),
      await backendA.reader.memory.recallRecentMessages(
        PA2,
        {
          conversations: [conv1],
          terms: ['equinox'],
          from: nowMs - 1000,
          to: nowMs + 1000,
          limit: 10,
        },
        nowMs,
      ),
    );
    assert.deepEqual(
      await backendB.reader.stats.accountTotals(
        pa1Ctx,
        '2026-08-01T00:00:00.000Z',
        '2026-08-02T00:00:00.000Z',
      ),
      await backendA.reader.stats.accountTotals(
        pa1Ctx,
        '2026-08-01T00:00:00.000Z',
        '2026-08-02T00:00:00.000Z',
      ),
    );

    // Switch Primary from v2-a to v2-b!
    const switchResult = await manager.switchPrimary('v2-b', { timeoutMs: 5000 });
    assert.equal(switchResult.switched, true);
    assert.equal(switchResult.primaryStorageId, 'v2-b');
    assert.equal(topology.getPrimaryId(), 'v2-b');

    // Write post-switch mutations (now Primary=v2-b, Peer=v2-a)
    await manager.transaction(pa1Ctx, async (tx) => {
      await tx.put('custom-ext-state', {
        id: 'state-1',
        expectedRevision: 2,
        value: { step: 3, afterSwitch: true },
      });
    });
    await manager.goalProgress.append(PA1, {
      subject: { type: 'goal', id: goal.goalId },
      operationId: 'op-mw-prog-2',
      summary: 'Progress 2 post-switch',
      content: 'Written to v2-b and replicated back to v2-a',
      actor: { type: 'agent', id: 'pa-alpha' },
      evidenceRefs: [],
    });

    const drain2 = await manager.flushPeers({ timeoutMs: 5000 });
    assert.equal(drain2.ok, true);

    assert.deepEqual(
      await backendA.reader.records.get(PA1, 'custom-ext-state', 'state-1'),
      await backendB.reader.records.get(PA1, 'custom-ext-state', 'state-1'),
    );
    assert.equal(
      (await backendA.reader.records.get(PA1, 'custom-ext-state', 'state-1')).value.step,
      3,
    );
    assert.deepEqual(
      await backendA.reader.planning.listProgress(
        PA1,
        { type: 'goal', id: goal.goalId },
        { limit: 10 },
      ),
      await backendB.reader.planning.listProgress(
        PA1,
        { type: 'goal', id: goal.goalId },
        { limit: 10 },
      ),
    );
    assert.equal(
      (
        await backendA.reader.planning.listProgress(
          PA1,
          { type: 'goal', id: goal.goalId },
          { limit: 10 },
        )
      ).items.length,
      2,
    );

    // Direct applyBatch test: consecutive same-streamKey grouping preserves order across stream switches.
    const mainKey = agentStreamKey(PA1, 'main');
    const evtKey = agentStreamKey(PA1, 'events');
    await backendB.writer.applyBatch([
      {
        batchId: 'b1',
        streamKey: mainKey,
        committedAt: nowIso,
        mutations: [
          {
            op: 'record.put',
            scope: PA1,
            streamDomain: 'main',
            collection: 'custom-ext-state',
            id: 'order-check',
            revision: 1,
            value: { v: 1 },
          },
        ],
      },
      {
        batchId: 'b2',
        streamKey: mainKey,
        committedAt: nowIso,
        mutations: [
          {
            op: 'record.put',
            scope: PA1,
            streamDomain: 'main',
            collection: 'custom-ext-state',
            id: 'order-check',
            revision: 2,
            value: { v: 2 },
          },
        ],
      },
      {
        batchId: 'b3',
        streamKey: evtKey,
        committedAt: nowIso,
        mutations: [
          {
            op: 'record.put',
            scope: PA1,
            streamDomain: 'events',
            collection: 'events',
            id: 'order-ev',
            revision: 1,
            value: { v: 'evt' },
          },
        ],
      },
      {
        batchId: 'b4',
        streamKey: mainKey,
        committedAt: nowIso,
        mutations: [
          {
            op: 'record.put',
            scope: PA1,
            streamDomain: 'main',
            collection: 'custom-ext-state',
            id: 'order-check',
            revision: 3,
            value: { v: 3 },
          },
        ],
      },
    ]);
    assert.deepEqual(await backendB.reader.records.get(PA1, 'custom-ext-state', 'order-check'), {
      id: 'order-check',
      revision: 3,
      value: { v: 3 },
    });
    assert.deepEqual(await backendB.reader.records.get(PA1, 'events', 'order-ev'), {
      id: 'order-ev',
      revision: 1,
      value: { v: 'evt' },
    });

    await manager.close();
    manager = undefined;
  } finally {
    if (manager) await manager.close().catch(() => undefined);
    await rm(rootDir, { recursive: true, force: true });
  }
});

test('SQLite v2 OCC expectedRevision enforcement on Primary vs idempotent replay on Peer', async () => {
  const rootDir = await createTempDir('hh-sqlite-v2-occ-');
  const nowIso = '2026-09-01T00:00:00.000Z';
  const mainStream = agentStreamKey(PA1, 'main');
  let primaryBackend;
  let peerBackend;

  try {
    const primaryDir = path.join(rootDir, 'primary');
    const peerDir = path.join(rootDir, 'peer');

    primaryBackend = await createSqliteV2Backend({
      id: 'v2-primary',
      rootDir: primaryDir,
      isPrimary: () => true,
    });
    peerBackend = await createSqliteV2Backend({
      id: 'v2-peer',
      rootDir: peerDir,
      isPrimary: () => false,
    });

    const batchV1 = {
      batchId: 'occ-1',
      streamKey: mainStream,
      committedAt: nowIso,
      mutations: [
        {
          op: 'record.put',
          scope: PA1,
          streamDomain: 'main',
          collection: 'custom-ext-state',
          id: 'doc-1',
          revision: 1,
          expectedRevision: null,
          value: { version: 1 },
        },
      ],
    };
    const batchV2 = {
      batchId: 'occ-2',
      streamKey: mainStream,
      committedAt: nowIso,
      mutations: [
        {
          op: 'record.put',
          scope: PA1,
          streamDomain: 'main',
          collection: 'custom-ext-state',
          id: 'doc-1',
          revision: 2,
          expectedRevision: 1,
          value: { version: 2 },
        },
      ],
    };

    // Primary enforces expectedRevision (even when options omitted, via isPrimary: () => true)
    await primaryBackend.writer.apply(batchV1);
    await assert.rejects(
      () => primaryBackend.writer.apply(batchV1),
      (err) => err?.code === 'conflict' && err?.message === 'revision_conflict',
    );
    await primaryBackend.writer.apply(batchV2);
    assert.deepEqual(await primaryBackend.reader.records.get(PA1, 'custom-ext-state', 'doc-1'), {
      id: 'doc-1',
      revision: 2,
      value: { version: 2 },
    });

    // Peer applies idempotently even if the same batch is replayed multiple times
    await peerBackend.writer.apply(batchV1);
    await peerBackend.writer.apply(batchV1);
    await peerBackend.writer.apply(batchV2);
    await peerBackend.writer.apply(batchV2);
    assert.deepEqual(await peerBackend.reader.records.get(PA1, 'custom-ext-state', 'doc-1'), {
      id: 'doc-1',
      revision: 2,
      value: { version: 2 },
    });
  } finally {
    if (primaryBackend) await primaryBackend.close().catch(() => undefined);
    if (peerBackend) await peerBackend.close().catch(() => undefined);
    await rm(rootDir, { recursive: true, force: true });
  }
});

test('SQLite v2 special-char scopes and resilient discoverAgents() skipping malformed dirs', async () => {
  const rootDir = await createTempDir('hh-sqlite-v2-scopes-');
  const specialScope = {
    tenantId: 'tenant:org.1',
    accountId: 'acct_2026:user-a.b',
    agentId: 'agent:alpha.v2_01',
  };
  let backend1;
  let backend2;

  try {
    const dirName = computeAgentDirName(specialScope);
    assert.match(dirName, /^[0-9a-f]{32}$/);

    backend1 = await createSqliteV2Backend({ id: 'v2-s1', rootDir });
    await backend1.layout.ensureAgentFiles(specialScope);
    await backend1.writer.apply({
      batchId: 'sp-1',
      streamKey: agentStreamKey(specialScope, 'main'),
      committedAt: '2026-09-01T00:00:00.000Z',
      mutations: [
        {
          op: 'record.put',
          scope: specialScope,
          streamDomain: 'main',
          collection: 'custom-ext-state',
          id: 'k',
          revision: 1,
          value: { ok: 'special' },
        },
      ],
    });
    await backend1.close();
    backend1 = undefined;

    // Create rogue/malformed agent directories to ensure discoverAgents ignores them safely.
    const { mkdir, writeFile } = await import('node:fs/promises');
    await mkdir(path.join(rootDir, 'agents', 'not-a-valid-hash'), { recursive: true });
    await writeFile(
      path.join(rootDir, 'agents', 'not-a-valid-hash', 'scope.json'),
      JSON.stringify(specialScope),
    );
    await mkdir(path.join(rootDir, 'agents', 'corrupt-json-dir'), { recursive: true });
    await writeFile(path.join(rootDir, 'agents', 'corrupt-json-dir', 'scope.json'), '{bad json');

    backend2 = await createSqliteV2Backend({ id: 'v2-s2', rootDir });
    assert.deepEqual(backend2.layout.listDiscoveredScopes(), [specialScope]);
    assert.deepEqual(await backend2.reader.records.get(specialScope, 'custom-ext-state', 'k'), {
      id: 'k',
      revision: 1,
      value: { ok: 'special' },
    });
  } finally {
    if (backend1) await backend1.close().catch(() => undefined);
    if (backend2) await backend2.close().catch(() => undefined);
    await rm(rootDir, { recursive: true, force: true });
  }
});

test('SQLite v2 non-exclusive mode refreshes PA discovery for cross-PA reads and avoids first-read/first-write slot deletion race', async () => {
  const rootDir = await createTempDir('hh-sqlite-v2-shared-mode-');
  const nowIso = '2026-09-10T10:00:00.000Z';
  const nowMs = Date.parse(nowIso);
  const PA_EXT = { tenantId: TENANT_ID, accountId: ACCOUNT_ID, agentId: 'pa-external' };
  const PA_RACE = { tenantId: TENANT_ID, accountId: ACCOUNT_ID, agentId: 'pa-race' };
  let readerBackend;
  let writerBackend;

  try {
    readerBackend = await createSqliteV2Backend({
      id: 'v2-reader',
      rootDir,
      exclusive: false,
      nowMs: () => nowMs,
    });
    writerBackend = await createSqliteV2Backend({
      id: 'v2-writer',
      rootDir,
      exclusive: false,
      nowMs: () => nowMs,
    });

    const writerManager = makeSingleBackendManager(writerBackend, {
      now: () => nowIso,
      nowMs: () => nowMs,
    });

    // Initially readerBackend sees zero PAs and hasLocalData === false
    assert.deepEqual(await readerBackend.layout.listAllAgents(), []);
    assert.equal(await readerBackend.reader.accounts.hasLocalData(TENANT_ID, ACCOUNT_ID), false);

    // External writerBackend creates a brand-new PA with usage + memory job + progress
    const extCtx = makeRequestContext(PA_EXT);
    await writerManager.stats.usage.upsert(extCtx, {
      id: 'ext-u1',
      scenario: 'chat',
      sessionId: 's-ext',
      title: 'External PA',
      occurredAt: nowIso,
      sequence: 1,
      source: 'user',
      usage: { inputTokens: 12, outputTokens: 8 },
    });
    await writerManager.memory.documents.upsert(extCtx, {
      memoryId: 'ext-mem-1',
      operationId: 'op-ext-mem-1',
      expectedRevision: null,
      requestHash: 'rh-ext',
      contentHash: 'ch-ext',
      document: { title: 'Ext', content: 'external discovery', type: 'note', tags: [] },
      chunks: [
        {
          chunkId: 'c1',
          content: 'external discovery',
          sourceSpan: { start: 0, end: 18 },
          headingPath: ['Ext'],
          searchText: 'external discovery',
          searchTitle: 'Ext',
        },
      ],
      keywordVersion: 'kw-1',
      vectorProfile: 'vec-v1',
      graphProfile: null,
      graphNotRequested: true,
    });

    // Non-exclusive readerBackend immediately discovers PA_EXT across all cross-PA aggregate reads!
    assert.deepEqual(await readerBackend.layout.listAllAgents(), [PA_EXT]);
    assert.equal(await readerBackend.reader.accounts.hasLocalData(TENANT_ID, ACCOUNT_ID), true);
    const totals = await readerBackend.reader.stats.accountTotals(
      makeRequestContext(PA1),
      '2026-09-10T00:00:00.000Z',
      '2026-09-11T00:00:00.000Z',
    );
    assert.equal(totals.user.calls, 1);
    assert.equal(totals.user.totalTokens, 20);
    const agg = await readerBackend.reader.stats.aggregate(
      makeRequestContext(PA1),
      '2026-09-10T00:00:00.000Z',
      '2026-09-11T00:00:00.000Z',
      0,
      { allAgents: true },
    );
    assert.equal(agg.length, 1);
    const pendingJob = await readerBackend.reader.memory.findNextClaimableJob('vector', 'vec-v1');
    assert.equal(pendingJob?.memoryId, 'ext-mem-1');

    // Race test (Finding 10): fire getReadOnlyDb synchronously while ensureAgentFile is in flight!
    const writePromise = readerBackend.layout.ensureAgentFile(PA_RACE, 'main');
    const roDuringInit = readerBackend.layout.getReadOnlyDb(PA_RACE, 'main');
    assert.equal(roDuringInit, null);
    await writePromise;
    assert.ok(readerBackend.layout.stats().activeRwHandles >= 2);

    await writerManager.close();
    writerBackend = undefined;
    await readerBackend.close();
    assert.equal(readerBackend.layout.stats().activeRwHandles, 0);
    assert.equal(readerBackend.layout.stats().activeRoHandles, 0);
    readerBackend = undefined;
  } finally {
    if (writerBackend) await writerBackend.close().catch(() => undefined);
    if (readerBackend) await readerBackend.close().catch(() => undefined);
    await rm(rootDir, { recursive: true, force: true });
  }
});

test('SQLite v2 layout recovers interrupted directory swap before opening shared.sqlite', async () => {
  const workDir = await createTempDir('hh-sqlite-v2-swap-startup-');
  const instanceDir = path.join(workDir, 'v2-live');
  const stagingDir = path.join(workDir, '.staging-v2-live-crash');
  const backupDir = path.join(workDir, '.old-v2-live-crash');
  const { rename, writeFile } = await import('node:fs/promises');
  let backend;

  try {
    // Prepare old and new v2 instances
    const oldBackend = await createSqliteV2Backend({ id: 'old', rootDir: instanceDir });
    await oldBackend.writer.apply({
      batchId: 'b-old',
      streamKey: agentStreamKey(PA1, 'main'),
      committedAt: '2026-09-10T00:00:00.000Z',
      mutations: [
        {
          op: 'record.put',
          scope: PA1,
          streamDomain: 'main',
          collection: 'notes',
          id: 'k1',
          revision: 1,
          value: { version: 'old' },
        },
      ],
    });
    await oldBackend.close();

    const stagedBackend = await createSqliteV2Backend({ id: 'staged', rootDir: stagingDir });
    await stagedBackend.writer.apply({
      batchId: 'b-new',
      streamKey: agentStreamKey(PA1, 'main'),
      committedAt: '2026-09-10T00:01:00.000Z',
      mutations: [
        {
          op: 'record.put',
          scope: PA1,
          streamDomain: 'main',
          collection: 'notes',
          id: 'k1',
          revision: 2,
          value: { version: 'new-recovered' },
        },
      ],
    });
    await stagedBackend.close();

    // Simulate crash right after rename(instanceDir -> backupDir), before rename(stagingDir -> instanceDir)
    await rename(instanceDir, backupDir);
    const journalPath = path.join(workDir, '.swap-v2-live.json');
    await writeFile(
      journalPath,
      JSON.stringify({
        version: 1,
        targetDir: instanceDir,
        stagingDir,
        backupDir,
        phase: 'swapping',
      }),
      'utf8',
    );
    assert.equal(await pathExists(instanceDir), false);

    // Opening SqliteV2Backend MUST recover the swap instead of creating an empty DB!
    backend = await createSqliteV2Backend({ id: 'v2-recovered', rootDir: instanceDir });
    assert.deepEqual(await backend.reader.records.get(PA1, 'notes', 'k1'), {
      id: 'k1',
      revision: 2,
      value: { version: 'new-recovered' },
    });
    assert.equal(await pathExists(backupDir), false);
    assert.equal(await pathExists(journalPath), false);
  } finally {
    if (backend) await backend.close().catch(() => undefined);
    await rm(workDir, { recursive: true, force: true });
  }
});

test('SQLite v2 persists monotonic recent_message max ID across delete and reopen (next allocated ID is 101)', async () => {
  const rootDir = await createTempDir('hh-sqlite-v2-recent-seq-');
  const nowIso = '2026-09-10T00:00:00.000Z';
  const nowMs = Date.parse(nowIso);
  let backend1;
  let backend2;
  let manager2;

  try {
    backend1 = await createSqliteV2Backend({ id: 'v2-seq-1', rootDir, nowMs: () => nowMs });
    await backend1.writer.apply({
      batchId: 'b-recent-100',
      streamKey: agentStreamKey(PA1, 'memory'),
      committedAt: nowIso,
      mutations: [
        {
          op: 'entity.put',
          entityType: 'recent_window',
          scope: PA1,
          key: 'win-100',
          state: {
            windowId: 'win-100',
            sourceKind: 'hi',
            connectionId: 'conn-1',
            conversationId: 'conv-1',
            threadKey: 't-1',
            revision: 1,
            state: 'open',
            openedAt: nowMs,
            lastReceivedAt: nowMs,
          },
        },
        {
          op: 'entity.put',
          entityType: 'recent_message',
          scope: PA1,
          key: '100',
          state: {
            id: 100,
            sourceKind: 'hi',
            connectionId: 'conn-1',
            conversationId: 'conv-1',
            threadKey: 't-1',
            sourceMessageId: 'msg-100',
            sourceRevision: 1,
            sentAt: nowMs,
            expiresAt: nowMs + 60_000,
            windowId: 'win-100',
            state: 'active',
            body: 'ephemeral message 100',
          },
        },
      ],
    });
    assert.equal(await backend1.reader.maxSeq('recent_message'), 100);

    // Delete recent_message id=100, then close the backend cleanly.
    await backend1.writer.apply({
      batchId: 'b-recent-del-100',
      streamKey: agentStreamKey(PA1, 'memory'),
      committedAt: nowIso,
      mutations: [
        {
          op: 'entity.delete',
          entityType: 'recent_message',
          scope: PA1,
          target: { kind: 'key', key: '100' },
        },
      ],
    });
    await backend1.close();
    backend1 = undefined;

    // Reopen from disk -> maxSeq('recent_message') MUST still be >= 100 so next allocated ID is 101!
    backend2 = await createSqliteV2Backend({
      id: 'v2-seq-2',
      rootDir,
      existingOnly: true,
      nowMs: () => nowMs,
    });
    assert.ok(
      (await backend2.reader.maxSeq('recent_message')) >= 100,
      'maxSeq(recent_message) must remain >= 100 after deleting id=100 and reopening',
    );
    const topology = new TopologyCoordinator({
      configRevision: 1,
      primaryStorageId: 'v2-seq-2',
      instances: [
        {
          id: 'v2-seq-2',
          format: 'sqlite',
          formatVersion: 2,
          state: 'active',
          updatedAt: nowIso,
        },
      ],
    });
    topology.registerBackend(backend2);
    manager2 = new StorageManager({ topology, now: () => nowIso, nowMs: () => nowMs });
    const nextId = await manager2.monotonicIds.next('recent_message');
    assert.equal(nextId, 101);
  } finally {
    if (manager2) {
      await manager2.close().catch(() => undefined);
    } else if (backend2) {
      await backend2.close().catch(() => undefined);
    }
    if (backend1) await backend1.close().catch(() => undefined);
    await rm(rootDir, { recursive: true, force: true });
  }
});

test('SQLite v2 stamps PRAGMA user_version atomically, guards uninitialized DBs on RO open, preserves progress high-water mark, and scans via temporary RO handles', async () => {
  const rootDir = await mkdtemp(path.join(os.tmpdir(), 'hh-v2-batch3-'));
  let exclusiveBackend;
  let sharedBackend;
  try {
    exclusiveBackend = await createSqliteV2Backend({
      id: 'v2-b3-excl',
      rootDir,
      exclusive: true,
    });

    // 1. Insert goal_progress seq=50, delete it, and verify maxSeq('goal_progress') stays >= 50 via sqlite_sequence!
    const mainKey = agentStreamKey(PA1, 'main');
    await exclusiveBackend.writer.apply({
      batchId: 'prog-put-50',
      streamKey: mainKey,
      committedAt: '2026-12-07T08:00:00.000Z',
      mutations: [
        {
          op: 'entity.put',
          entityType: 'goal_progress',
          scope: PA1,
          key: 'prog-50',
          state: {
            seq: 50,
            progressId: 'prog-50',
            ownerId: 'user-1',
            subjectType: 'goal',
            subjectId: 'goal-1',
            operationId: 'op-50',
            summary: 'Milestone 50',
            content: 'Body',
            evidenceRefs: [],
            actorType: 'agent',
            actorId: 'agent-1',
            recordedAt: '2026-12-07T08:00:00.000Z',
          },
        },
      ],
    });
    await exclusiveBackend.writer.apply({
      batchId: 'prog-del-50',
      streamKey: mainKey,
      committedAt: '2026-12-07T08:00:01.000Z',
      mutations: [
        {
          op: 'entity.delete',
          entityType: 'goal_progress',
          scope: PA1,
          target: { kind: 'key', key: 'prog-50' },
        },
      ],
    });

    // Verify PRAGMA user_version was stamped and maxSeq('goal_progress') survives deletion + uses temp RO handles.
    const pa1MainPath = exclusiveBackend.layout.agentDbPath(PA1, 'main');
    const inspectDb = new DatabaseSync(pa1MainPath, { readOnly: true });
    try {
      assert.equal(inspectDb.prepare('PRAGMA user_version').get().user_version, 1);
    } finally {
      inspectDb.close();
    }

    await exclusiveBackend.close();
    exclusiveBackend = undefined;

    // 2. Reopen fresh exclusive backend -> activeRoHandles must stay 0 across maxSeq & memory fleet scans!
    exclusiveBackend = await createSqliteV2Backend({
      id: 'v2-b3-reopen',
      rootDir,
      exclusive: true,
      existingOnly: true,
    });
    assert.equal(exclusiveBackend.layout.stats().activeRoHandles, 0);
    assert.equal(await exclusiveBackend.reader.maxSeq('goal_progress'), 50);
    assert.deepEqual(await exclusiveBackend.reader.memory.listProcessingJobs(), []);
    assert.equal(
      exclusiveBackend.layout.stats().activeRoHandles,
      0,
      'fleet-wide maxSeq and memory scans must use temporary RO handles without inflating persistent pool',
    );

    // 3. Create an uninitialized 0-table PA file for PA2 (simulating mid-create crash or concurrent non-exclusive open).
    const pa2Dir = exclusiveBackend.layout.agentDirectory(PA2);
    await mkdir(pa2Dir, { recursive: true, mode: 0o700 });
    await writeFile(path.join(pa2Dir, 'scope.json'), `${JSON.stringify(PA2)}\n`, 'utf8');
    const emptyPa2Main = path.join(pa2Dir, 'pa-main.sqlite');
    await writeFile(emptyPa2Main, '', 'utf8');

    // Non-exclusive reader MUST throw retryable storage_initializing and never cache slot.ro.
    sharedBackend = await createSqliteV2Backend({
      id: 'v2-b3-shared',
      rootDir,
      exclusive: false,
      existingOnly: true,
    });
    assert.throws(
      () => sharedBackend.layout.getReadOnlyDb(PA2, 'main'),
      (err) => err?.code === 'unavailable' && /storage_initializing/.test(err?.message ?? ''),
    );
    assert.equal(sharedBackend.layout.stats().activeRoHandles, 0);

    // Exclusive reader discovering the leftover 0-table file treats it as unmaterialized (returns null) without crashing.
    await exclusiveBackend.layout.discoverAgents();
    assert.equal(exclusiveBackend.layout.getReadOnlyDb(PA2, 'main'), null);
  } finally {
    if (sharedBackend) await sharedBackend.close().catch(() => undefined);
    if (exclusiveBackend) await exclusiveBackend.close().catch(() => undefined);
    await rm(rootDir, { recursive: true, force: true });
  }
});

test('pre-existing SQLite v2 pa-main.sqlite without AUTOINCREMENT progress preserves seq high-water mark across write -> delete -> reopen', async () => {
  const rootDir = await createTempDir('hh-sqlite-v2-legacy-progress-hwm-');
  let backend1;
  let backend2;
  try {
    // 1. Seed a v2 instance and replace PA1's pa-main.sqlite with a pre-upgrade schema
    // where `progress.seq` is `INTEGER PRIMARY KEY` (no AUTOINCREMENT, no sqlite_sequence table).
    backend1 = await createSqliteV2Backend({ id: 'v2-legacy-hwm-1', rootDir, exclusive: true });
    const pa1Dir = backend1.layout.agentDirectory(PA1);
    const pa1MainPath = backend1.layout.agentDbPath(PA1, 'main');
    await backend1.close();
    backend1 = undefined;

    await mkdir(pa1Dir, { recursive: true, mode: 0o700 });
    await writeFile(path.join(pa1Dir, 'scope.json'), `${JSON.stringify(PA1)}\n`, 'utf8');
    const preUpgradeDb = new DatabaseSync(pa1MainPath);
    try {
      const legacyPaMainSchema = PA_MAIN_SCHEMA_SQL.replace(
        'seq INTEGER PRIMARY KEY AUTOINCREMENT',
        'seq INTEGER PRIMARY KEY',
      );
      preUpgradeDb.exec(legacyPaMainSchema);
      preUpgradeDb.exec('DROP TABLE IF EXISTS sequence_high_water_marks;');
      assert.equal(
        preUpgradeDb
          .prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'sqlite_sequence'")
          .get(),
        undefined,
        'pre-upgrade pa-main.sqlite must not have sqlite_sequence',
      );
      assert.equal(
        preUpgradeDb
          .prepare(
            "SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'sequence_high_water_marks'",
          )
          .get(),
        undefined,
        'pre-upgrade pa-main.sqlite must not have sequence_high_water_marks',
      );
    } finally {
      preUpgradeDb.close();
    }

    // 2. Reopen with current v2 backend: write high progress seq -> delete it -> close.
    backend1 = await createSqliteV2Backend({
      id: 'v2-legacy-hwm-open',
      rootDir,
      exclusive: true,
      existingOnly: true,
    });
    const mainKey = agentStreamKey(PA1, 'main');
    await backend1.writer.apply({
      batchId: 'legacy-hwm-put-88',
      streamKey: mainKey,
      committedAt: '2026-12-08T08:00:00.000Z',
      mutations: [
        {
          op: 'entity.put',
          entityType: 'goal_progress',
          scope: PA1,
          key: 'prog-88',
          state: {
            seq: 88,
            progressId: 'prog-88',
            ownerId: PRINCIPAL_ID,
            subjectType: 'goal',
            subjectId: 'goal-legacy-hwm',
            operationId: 'op-legacy-hwm-88',
            summary: 'high water progress',
            content: 'must not reuse 88',
            evidenceRefs: [],
            actorType: 'agent',
            actorId: 'pa-alpha',
            recordedAt: '2026-12-08T08:00:00.000Z',
          },
        },
      ],
    });
    await backend1.writer.apply({
      batchId: 'legacy-hwm-del-88',
      streamKey: mainKey,
      committedAt: '2026-12-08T08:00:01.000Z',
      mutations: [
        {
          op: 'entity.delete',
          entityType: 'goal_progress',
          scope: PA1,
          target: { kind: 'key', key: 'prog-88' },
        },
      ],
    });
    await backend1.close();
    backend1 = undefined;

    // Confirm sqlite_sequence is still absent on the pre-upgrade progress table,
    // while sequence_high_water_marks durably preserves seq 88 across reopen!
    const inspectDb = new DatabaseSync(pa1MainPath, { readOnly: true });
    try {
      assert.equal(
        inspectDb
          .prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'sqlite_sequence'")
          .get(),
        undefined,
      );
      assert.equal(inspectDb.prepare('SELECT COUNT(*) AS n FROM progress').get().n, 0);
    } finally {
      inspectDb.close();
    }

    // 3. Reopen fresh backend & verify maxSeq('goal_progress') === 88 (no seq reuse).
    backend2 = await createSqliteV2Backend({
      id: 'v2-legacy-hwm-reopen',
      rootDir,
      exclusive: true,
      existingOnly: true,
    });
    assert.equal(await backend2.reader.maxSeq('goal_progress'), 88);
  } finally {
    if (backend1) await backend1.close().catch(() => undefined);
    if (backend2) await backend2.close().catch(() => undefined);
    await rm(rootDir, { recursive: true, force: true });
  }
});
