import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { describe, it } from 'node:test';
import { ApplicationError } from '@hi-harness/contracts';
import {
  StorageManager,
  TopologyCoordinator,
  agentStreamKey,
  parseStreamKey,
  sharedStreamKey,
  toPhysicalAgentDomain,
} from '@hi-harness/storage';
import {
  PA_EVENTS_INDEXES_SQL,
  PA_EVENTS_SCHEMA_SQL,
  PA_EVENTS_TABLES_SQL,
  PA_MAIN_INDEXES_SQL,
  PA_MAIN_SCHEMA_SQL,
  PA_MAIN_TABLES_SQL,
  PA_MEMORY_INDEXES_SQL,
  PA_MEMORY_SCHEMA_SQL,
  PA_MEMORY_TABLES_SQL,
  SHARED_INDEXES_SQL,
  SHARED_SCHEMA_SQL,
  SHARED_TABLES_SQL,
  UNIFIED_SCHEMA_SQL,
  applyMutationBatchToSqlite,
  applyMutationBatchesToSqlite,
  clearStatementCache,
  configureSqliteConnection,
  createSqliteAccountsReader,
  createSqliteMemoryReader,
  createSqlitePlanningReader,
  createSqliteRecordsReader,
  createSqliteStatsReader,
  prepareCached,
  readDataVersion,
  readSqliteMaxSeq,
  runQuickCheck,
} from '../dist/index.js';

const scopeA = { tenantId: 'tenant-1', accountId: 'acct-1', agentId: 'agent-a' };
const scopeB = { tenantId: 'tenant-1', accountId: 'acct-1', agentId: 'agent-b' };

const ctxA = { scope: scopeA, principalId: 'user-1' };
const ctxB = { scope: scopeB, principalId: 'user-1' };
const accountCtx = { scope: { tenantId: 'tenant-1', accountId: 'acct-1' }, principalId: 'user-1' };

function paKey(scope) {
  return `${scope.tenantId}\0${scope.accountId}\0${scope.agentId}`;
}

/**
 * Creates a real in-memory SQLite v2 (`1+3N`) `StorageBackend` using `@hi-harness/sqlite-store-shared`:
 * - 1 `shared` DB (`SHARED_SCHEMA_SQL`)
 * - 3 DBs per PA (`pa-main`, `pa-events`, `pa-memory`) created lazily on first write
 */
function createSqliteV2MemoryBackend(id, options = {}) {
  const sharedDb = new DatabaseSync(':memory:');
  configureSqliteConnection(sharedDb);
  sharedDb.exec(SHARED_SCHEMA_SQL);

  const paDbs = new Map(); // paKey -> { scope, main, events, memory }
  const appliedBatches = [];

  function ensurePa(scope) {
    const key = paKey(scope);
    let entry = paDbs.get(key);
    if (!entry) {
      const main = new DatabaseSync(':memory:');
      const events = new DatabaseSync(':memory:');
      const memory = new DatabaseSync(':memory:');
      configureSqliteConnection(main);
      configureSqliteConnection(events);
      configureSqliteConnection(memory);
      main.exec(PA_MAIN_SCHEMA_SQL);
      events.exec(PA_EVENTS_SCHEMA_SQL);
      memory.exec(PA_MEMORY_SCHEMA_SQL);
      entry = { scope: { ...scope }, main, events, memory };
      paDbs.set(key, entry);
    }
    return entry;
  }

  function getPa(scope) {
    return paDbs.get(paKey(scope)) ?? null;
  }

  function resolveDbForStream(streamKey, create = false) {
    const parsed = parseStreamKey(streamKey);
    if (parsed.domain === 'shared') return sharedDb;
    const entry = create ? ensurePa(parsed.scope) : getPa(parsed.scope);
    if (!entry) return null;
    return entry[toPhysicalAgentDomain(parsed.domain)];
  }

  const reader = {
    records: createSqliteRecordsReader((scope, domain) => {
      if (domain === 'shared') return sharedDb;
      const entry = getPa(scope);
      return entry ? entry[domain] : null;
    }),
    accounts: createSqliteAccountsReader(sharedDb, {
      listAccountDatabases: (tenantId, accountId) => {
        const dbs = [];
        for (const entry of paDbs.values()) {
          if (entry.scope.tenantId === tenantId && entry.scope.accountId === accountId) {
            dbs.push(entry.main, entry.events, entry.memory);
          }
        }
        return dbs;
      },
    }),
    planning: createSqlitePlanningReader((scope) => getPa(scope)?.main ?? null),
    memory: createSqliteMemoryReader({
      getDb: (scope) => getPa(scope)?.memory ?? null,
      listAllDbs: () => [...paDbs.values()].map((e) => e.memory),
    }),
    stats: createSqliteStatsReader(
      {
        getDb: (scope) => getPa(scope)?.main ?? null,
        listAccountDbs: (tenantId, accountId) => {
          const dbs = [];
          for (const entry of paDbs.values()) {
            if (entry.scope.tenantId === tenantId && entry.scope.accountId === accountId) {
              dbs.push(entry.main);
            }
          }
          return dbs;
        },
      },
      options.nowMs ? { nowMs: options.nowMs } : {},
    ),
    async maxSeq(entityType) {
      const domain = entityType === 'goal_progress' ? 'main' : 'memory';
      let max = 0;
      for (const entry of paDbs.values()) {
        const candidate = readSqliteMaxSeq(entry[domain], entityType);
        if (candidate > max) max = candidate;
      }
      return max;
    },
    async dataVersion(streamKey) {
      const db = resolveDbForStream(streamKey, false);
      return db ? readDataVersion(db) : 0;
    },
  };

  return {
    id,
    format: 'sqlite',
    formatVersion: 2,
    capabilities: { supportsBatchApply: true },
    sharedDb,
    paDbs,
    appliedBatches,
    reader,
    writer: {
      async apply(batch, options) {
        appliedBatches.push(batch);
        const db = resolveDbForStream(batch.streamKey, true);
        applyMutationBatchToSqlite(db, batch, {
          isPrimary: Boolean(options?.enforceExpectedRevision),
        });
      },
      async applyBatch(batches, options) {
        // Group consecutive batches targeting the same streamKey (same SQLite file) into one tx.
        let i = 0;
        while (i < batches.length) {
          const streamKey = batches[i].streamKey;
          const group = [batches[i]];
          i++;
          while (i < batches.length && batches[i].streamKey === streamKey) {
            group.push(batches[i]);
            i++;
          }
          for (const b of group) appliedBatches.push(b);
          const db = resolveDbForStream(streamKey, true);
          applyMutationBatchesToSqlite(db, group, {
            isPrimary: Boolean(options?.enforceExpectedRevision),
          });
        }
      },
    },
    async health() {
      const allDbs = [
        sharedDb,
        ...[...paDbs.values()].flatMap((e) => [e.main, e.events, e.memory]),
      ];
      return { ok: allDbs.every((db) => runQuickCheck(db)) };
    },
    async close() {
      sharedDb.close();
      for (const entry of paDbs.values()) {
        entry.main.close();
        entry.events.close();
        entry.memory.close();
      }
      paDbs.clear();
    },
  };
}

/**
 * Creates a real in-memory SQLite v1 (single unified DB) `StorageBackend`
 * using the exact same `@hi-harness/sqlite-store-shared` readers and writer!
 */
function createSqliteV1MemoryBackend(id, options = {}) {
  const db = new DatabaseSync(':memory:');
  configureSqliteConnection(db);
  db.exec(UNIFIED_SCHEMA_SQL);

  const reader = {
    records: createSqliteRecordsReader(db),
    accounts: createSqliteAccountsReader(db),
    planning: createSqlitePlanningReader(db),
    memory: createSqliteMemoryReader(db),
    stats: createSqliteStatsReader(db, options.nowMs ? { nowMs: options.nowMs } : {}),
    async maxSeq(entityType) {
      return readSqliteMaxSeq(db, entityType);
    },
    async dataVersion() {
      return readDataVersion(db);
    },
  };

  return {
    id,
    format: 'sqlite',
    formatVersion: 1,
    capabilities: { supportsBatchApply: true },
    db,
    reader,
    writer: {
      async apply(batch, options) {
        applyMutationBatchToSqlite(db, batch, {
          isPrimary: Boolean(options?.enforceExpectedRevision),
        });
      },
      async applyBatch(batches, options) {
        applyMutationBatchesToSqlite(db, batches, {
          isPrimary: Boolean(options?.enforceExpectedRevision),
        });
      },
    },
    async health() {
      return { ok: runQuickCheck(db) };
    },
    async close() {
      db.close();
    },
  };
}

function createManagerWithBackends(primary, peers = [], extraOptions = {}) {
  const updatedAt = '2026-01-01T00:00:00.000Z';
  const instances = [
    {
      id: primary.id,
      format: primary.format,
      formatVersion: primary.formatVersion,
      state: 'active',
      updatedAt,
    },
    ...peers.map((p) => ({
      id: p.id,
      format: p.format,
      formatVersion: p.formatVersion,
      state: 'active',
      updatedAt,
    })),
  ];
  const topology = new TopologyCoordinator({
    configRevision: 1,
    primaryStorageId: primary.id,
    instances,
  });
  topology.registerBackend(primary);
  for (const peer of peers) {
    topology.registerBackend(peer);
  }
  return new StorageManager({ topology, ...extraOptions });
}

describe('@hi-harness/sqlite-store-shared', () => {
  it('checks the verified report again inside the primary goal write transaction', async () => {
    const primary = createSqliteV2MemoryBackend('v2-primary');
    const manager = createManagerWithBackends(primary);
    try {
      const goal = await manager.goals.create(scopeA, {
        ownerPrincipalId: 'user-1',
        homeConversationId: 'main',
        title: 'Report',
        description: 'Verify',
        kind: 'outcome',
      });
      const { progress } = await manager.goalProgress.append(scopeA, {
        subject: { type: 'goal', id: goal.goalId },
        operationId: 'release',
        summary: 'Published',
        content: 'Report',
        meta: { version: 1, kind: 'update' },
        actor: { type: 'agent', id: 'user-1' },
      });
      const apply = primary.writer.apply.bind(primary.writer);
      primary.writer.apply = async (batch, options) => {
        const db = primary.paDbs.get(paKey(scopeA)).main;
        // Keep the replacement's evidence valid so only the report ID differs.
        db.prepare(
          "UPDATE records SET id='replacement' WHERE collection='progress-meta' AND id=?",
        ).run(progress.progressId);
        db.prepare("UPDATE progress SET progress_id='replacement' WHERE progress_id=?").run(
          progress.progressId,
        );
        return apply(batch, options);
      };
      await assert.rejects(
        manager.goals.update(scopeA, {
          goalId: goal.goalId,
          expectedRevision: goal.revision,
          patch: { state: 'achieved' },
          requireCompletionEvidence: true,
          checkedReport: progress.progressId,
        }),
        { code: 'conflict' },
      );
      assert.equal((await manager.goals.get(scopeA, goal.goalId)).state, 'active');
    } finally {
      await manager.close();
    }
  });

  it('configures PRAGMAs strictly and passes quick_check on all 1+3N and unified schemas', () => {
    for (const [label, ddl] of [
      ['shared', SHARED_SCHEMA_SQL],
      ['pa-main', PA_MAIN_SCHEMA_SQL],
      ['pa-events', PA_EVENTS_SCHEMA_SQL],
      ['pa-memory', PA_MEMORY_SCHEMA_SQL],
      ['unified', UNIFIED_SCHEMA_SQL],
    ]) {
      const db = new DatabaseSync(':memory:');
      configureSqliteConnection(db, { synchronous: 'FULL', busyTimeoutMs: 5000 });
      assert.equal(Number(db.prepare('PRAGMA foreign_keys').get().foreign_keys), 1, label);
      assert.equal(
        Number(db.prepare('PRAGMA defer_foreign_keys').get().defer_foreign_keys),
        0,
        label,
      );
      assert.equal(Number(db.prepare('PRAGMA busy_timeout').get().timeout), 5000, label);
      db.exec(ddl);
      assert.equal(runQuickCheck(db), true, `${label} quick_check`);
      assert.equal(typeof readDataVersion(db), 'number');
      db.close();
    }
  });

  it('maintains output_index automatically via triggers on output-requests and serves all record queries', async () => {
    const primary = createSqliteV2MemoryBackend('v2-primary');
    const peer = createSqliteV1MemoryBackend('v1-peer');
    const manager = createManagerWithBackends(primary, [peer]);

    try {
      // 1. output-requests trigger test
      await manager.transaction(ctxA, async (tx) => {
        await tx.put('output-requests', {
          id: 'out-1',
          expectedRevision: null,
          value: {
            principalId: 'user-1',
            fingerprint: 'fp-1',
            origin: { runId: 'run-1', conversationId: 'conv-1' },
            mergedInto: null,
            status: 'written',
            createdAt: '2026-01-01T10:00:00.000Z',
            reservedAt: '2026-01-01T10:00:00.000Z',
            input: { content: { type: 'text' }, itemRef: { type: 'goal', id: 'g-1' } },
            version: 2,
            notifiedVersion: 1,
          },
        });
        await tx.put('output-requests', {
          id: 'out-2',
          expectedRevision: null,
          value: {
            principalId: 'user-1',
            fingerprint: 'fp-2',
            origin: { runId: 'run-2', conversationId: 'conv-1' },
            mergedInto: 'out-1',
            status: 'accepted',
            createdAt: '2026-01-01T11:00:00.000Z',
            reservedAt: '2026-01-01T11:00:00.000Z',
            input: { content: { type: 'text' } },
            version: 1,
            notifiedVersion: 1,
          },
        });
      });

      // Verify output_index populated via SQLite trigger without manual seeding
      await manager.transaction(ctxA, async (tx) => {
        assert.deepEqual(await tx.outputIds('user-1', { kind: 'duplicate', fingerprint: 'fp-1' }), [
          'out-1',
        ]);
        assert.deepEqual(await tx.outputIds('user-1', { kind: 'history', item: 'goal:g-1' }), [
          'out-1',
        ]);
        assert.deepEqual(await tx.outputIds('user-1', { kind: 'attention' }), ['out-1']);
        const runs = { kind: 'textByRun', runIds: ['run-1', 'run-2', 'missing'] };
        assert.deepEqual(await tx.outputIds('user-1', runs), ['out-1']);
        assert.deepEqual(await tx.outputIds('user-2', runs), []);
        assert.deepEqual(await tx.outputIds('user-1', { ...runs, runIds: [] }), []);
        assert.deepEqual(await tx.outputIds('user-1', { ...runs, runIds: ['run-2'] }), []);
        assert.deepEqual(await tx.outputIds('user-1', { kind: 'resume', after: '' }), ['out-1']);
        assert.deepEqual(
          await tx.outputIds('user-1', { kind: 'children', parent: 'out-1', after: '' }),
          ['out-2'],
        );
        assert.deepEqual(
          await tx.outputReservations('user-1', '2026-01-01T00:00:00.000Z', 'out-2'),
          ['2026-01-01T10:00:00.000Z'],
        );
      });

      await manager.transaction(ctxA, async (tx) => {
        const row = await tx.get('output-requests', 'out-1');
        await tx.put('output-requests', {
          id: 'out-3',
          expectedRevision: null,
          value: {
            ...row.value,
            status: 'deferred',
            origin: { ...row.value.origin, runId: 'run-3' },
            deliveries: [{ channelId: 'conversation', state: 'written', messageId: 'msg-3' }],
          },
        });
      });
      await manager.transaction(ctxA, async (tx) => {
        assert.deepEqual(await tx.outputIds('user-1', { kind: 'pendingText' }), ['out-3']);
        assert.deepEqual(await tx.outputIds('user-2', { kind: 'pendingText' }), []);
        assert.deepEqual(await tx.outputIds('user-1', { kind: 'attention' }), ['out-1']);
      });

      // Delete out-2 and confirm trigger removes it from output_index
      await manager.transaction(ctxA, async (tx) => {
        await tx.delete('output-requests', 'out-2');
      });
      await manager.transaction(ctxA, async (tx) => {
        assert.deepEqual(
          await tx.outputIds('user-1', { kind: 'children', parent: 'out-1', after: '' }),
          [],
        );
      });

      // 2. Outbox round-trip + duplicate conflict
      await manager.transaction(ctxA, async (tx) => {
        await tx.appendOutbox({ id: 'ob-1', destination: 'webhook', payload: { ok: true } });
      });
      await manager.transaction(ctxA, async (tx) => {
        const stored = await tx.get('outbox', 'ob-1');
        assert.deepEqual(stored?.value, { destination: 'webhook', payload: { ok: true } });
      });

      // 3. Events domain (`pa-events`) queries: inbox, delivery, searchEvents
      await manager.transaction(
        ctxA,
        async (tx) => {
          await tx.put('events', {
            id: 'ev-1',
            expectedRevision: null,
            value: {
              received: {
                event: {
                  timestamp: '2026-01-02T12:00:00.000Z',
                  client: { app: 'chat', detail: { plugin_id: 'p1', connection_id: 'c1' } },
                  body: { text: 'Hello quantum world' },
                },
              },
            },
          });
          await tx.put('event_inbox', {
            id: 'in-1',
            expectedRevision: null,
            value: {
              eventId: 'ev-1',
              target: { type: 'conversation', id: 'conv-1' },
              tag: 'do',
              enqueuedAt: '2026-01-02T12:00:01.000Z',
            },
          });
          await tx.put('event_delivery_queue', {
            id: 'del-1',
            expectedRevision: null,
            value: {
              delivery: { target: { type: 'conversation', id: 'conv-1' } },
              eventIds: ['ev-1'],
              state: 'pending',
            },
          });
        },
        { stream: 'events' },
      );

      await manager.transaction(ctxA, async (tx) => {
        const targets = await tx.eventInboxTargets({ limit: 10 });
        assert.equal(targets.items.length, 1);
        assert.deepEqual(targets.items[0].target, { type: 'conversation', id: 'conv-1' });
        const inbox = await tx.eventInboxPage({
          target: { type: 'conversation', id: 'conv-1' },
          limit: 10,
        });
        assert.equal(inbox.items.length, 1);
        assert.equal(inbox.items[0].value.eventId, 'ev-1');
        const deliveries = await tx.eventDeliveryPage({ limit: 10, eventId: 'ev-1' });
        assert.equal(deliveries.items.length, 1);
        assert.equal(deliveries.items[0].state, 'pending');
        assert.equal(await tx.eventOutstanding('ev-1'), 'pending');
        const search = await tx.searchEvents({ query: 'QUANTUM', limit: 10 });
        assert.equal(search.items.length, 1);
        assert.equal(search.items[0].id, 'ev-1');
      });

      // 4. Conversation rows + schedules + followups + wikiPage + readHistory worker
      await manager.transaction(ctxA, async (tx) => {
        await tx.put('conversation-views', {
          id: 'conv-1',
          expectedRevision: null,
          value: { conversationId: 'conv-1', title: 'Main' },
        });
        await tx.put('conversation-messages', {
          id: JSON.stringify(['conv-1', 1]),
          expectedRevision: null,
          value: {
            conversationId: 'conv-1',
            messageId: 'm-1',
            seq: 1,
            role: 'user',
            text: 'Find needle alpha',
            createdAt: '2026-01-03T10:00:00.000Z',
          },
        });
        await tx.put('conversation-messages', {
          id: JSON.stringify(['conv-1', 2]),
          expectedRevision: null,
          value: {
            conversationId: 'conv-1',
            messageId: 'm-2',
            seq: 2,
            role: 'assistant',
            text: 'Found alpha response',
            createdAt: '2026-01-03T10:01:00.000Z',
          },
        });
        await tx.put('schedules', {
          id: 'sched-1',
          expectedRevision: null,
          value: {
            ownerPrincipalId: 'user-1',
            state: 'active',
            rule: { kind: 'once' },
            nextFireAt: '2026-01-04T00:00:00.000Z',
            createdAt: '2026-01-03T09:00:00.000Z',
          },
        });
        await tx.put('goal-followups', {
          id: 'fu-1',
          expectedRevision: null,
          value: {
            owner: 'user-1',
            conversationId: 'conv-1',
            pluginId: 'plug-1',
            ideaId: 'idea-1',
            state: 'ready',
            goalId: 'g-1',
          },
        });
        await tx.put('memory-documents', {
          id: 'wiki-1',
          expectedRevision: null,
          value: { type: 'concept', origin: 'user', createdAt: '2026-01-03T08:00:00.000Z' },
        });
        await tx.put('memory-documents', {
          id: 'wiki-2',
          expectedRevision: null,
          value: {
            type: 'observation',
            evidence: [{ sourceId: 'm-1', quote: 'needle' }],
            createdAt: '2026-01-02T08:00:00.000Z',
          },
        });
        await tx.put('memory-documents', {
          id: 'wiki-unverified',
          expectedRevision: null,
          value: { type: 'observation', evidence: [], createdAt: '2026-01-04T08:00:00.000Z' },
        });
      });

      await manager.transaction(ctxA, async (tx) => {
        assert.equal(await tx.lastConversationMessageSeq('conv-1'), 2);
        const msgs = await tx.conversationRows({ kind: 'messages', conversationId: 'conv-1' });
        assert.equal(msgs.length, 2);
        const timing = await tx.listScheduleTiming({ ownerPrincipalId: 'user-1', limit: 10 });
        assert.equal(timing.items.length, 1);
        assert.equal(timing.items[0].scheduleId, 'sched-1');
        const scheds = await tx.listSchedules({
          ownerPrincipalId: 'user-1',
          limit: 10,
          groupForDisplay: true,
        });
        assert.equal(scheds.items.length, 1);
        const activeFu = await tx.activeFollowups('user-1', 'conv-1');
        assert.equal(activeFu.length, 1);
        const fuStatus = await tx.followupStatus('user-1', ['fu-1'], 'plug-1', 'idea-1', false);
        assert.deepEqual(fuStatus, [{ id: 'fu-1', state: 'ready', goalId: 'g-1' }]);
        const wiki = await tx.wikiPage({ offset: 0, limit: 10, superseded: [] });
        assert.deepEqual(wiki.ids, ['wiki-1', 'wiki-2']);
        assert.deepEqual(wiki.counts, [
          { type: 'concept', count: 1 },
          { type: 'observation', count: 1 },
        ]);
      });

      const history = await manager.readHistory(ctxA, {
        conversationId: 'conv-1',
        query: 'needle',
        limit: 10,
      });
      assert.equal(history.items.length, 1);
      assert.equal(history.items[0].messageId, 'm-1');

      // Flush async replication to v1 peer and verify identical state on v1 peer!
      const drain = await manager.flushPeers({ timeoutMs: 5000 });
      assert.equal(drain.ok, true);
      assert.deepEqual(
        await peer.reader.records.outputIds(scopeA, 'user-1', { kind: 'attention' }),
        ['out-1'],
      );
      assert.deepEqual(
        await peer.reader.records.outputIds(scopeA, 'user-1', { kind: 'pendingText' }),
        ['out-3'],
      );
      assert.equal(await peer.reader.records.eventOutstanding(scopeA, 'ev-1'), 'pending');
    } finally {
      await manager.close();
    }
  });

  it('requires a fresh report when a goal changes within the same clock tick', async () => {
    const primary = createSqliteV2MemoryBackend('v2-primary');
    const manager = createManagerWithBackends(primary, [], {
      now: () => new Date(1750000000000).toISOString(),
    });
    try {
      const goal = await manager.goals.create(scopeA, {
        ownerPrincipalId: 'user-1',
        homeConversationId: 'main',
        title: 'Release',
        description: 'Verify the desktop build',
        kind: 'outcome',
      });
      const publish = (operationId) =>
        manager.goalProgress.append(scopeA, {
          subject: { type: 'goal', id: goal.goalId },
          operationId,
          summary: 'Verified',
          content: 'Release report',
          actor: { type: 'agent', id: 'user-1' },
          meta: { version: 1, kind: 'update' },
        });
      const { progress } = await publish('desktop');
      const revised = await manager.goals.update(scopeA, {
        goalId: goal.goalId,
        expectedRevision: goal.revision,
        patch: { description: 'Verify both desktop and mobile' },
      });
      assert.equal(revised.goal.updatedAt, progress.recordedAt);
      const finish = () =>
        manager.goals.update(scopeA, {
          goalId: goal.goalId,
          expectedRevision: revised.goal.revision,
          patch: { state: 'achieved' },
          requireCompletionEvidence: true,
        });
      assert.deepEqual(await finish(), { status: 'invalid_transition', reason: 'update_required' });
      assert.equal((await publish('desktop')).status, 'duplicate');
      assert.deepEqual(await finish(), { status: 'invalid_transition', reason: 'update_required' });
      await publish('desktop-and-mobile');
      assert.equal((await finish()).status, 'updated');
    } finally {
      await manager.close();
    }
  });

  it('rejects stale completion evidence and work reopened between validation and commit', async () => {
    const primary = createSqliteV2MemoryBackend('v2-primary');
    const manager = createManagerWithBackends(primary, [], {
      now: () => new Date(1750000000000).toISOString(),
    });
    try {
      const goal = await manager.goals.create(scopeA, {
        ownerPrincipalId: 'user-1',
        homeConversationId: 'main',
        title: 'Release',
        description: 'Verify',
        kind: 'outcome',
      });
      const publish = (operationId) =>
        manager.goalProgress.append(scopeA, {
          subject: { type: 'goal', id: goal.goalId },
          operationId,
          summary: 'Verified',
          content: 'Release report',
          actor: { type: 'agent', id: 'user-1' },
          meta: { version: 1, kind: 'update' },
        });
      const finish = () =>
        manager.goals.update(scopeA, {
          goalId: goal.goalId,
          expectedRevision: goal.revision,
          patch: { state: 'achieved' },
          requireCompletionEvidence: true,
        });
      const { task } = await manager.tasks.create(scopeA, {
        owner: { goalId: goal.goalId },
        title: 'Approval',
        description: 'Publish',
      });
      await publish('early');
      await manager.tasks.update(scopeA, {
        taskId: task.taskId,
        expectedRevision: 1,
        patch: { state: 'closed' },
      });
      assert.deepEqual(await finish(), { status: 'invalid_transition', reason: 'update_required' });
      await publish('current');
      const apply = primary.writer.apply.bind(primary.writer);
      primary.writer.apply = async (batch, options) => {
        primary.paDbs
          .get(paKey(scopeA))
          .main.prepare("UPDATE tasks SET state='open', revision=revision+1 WHERE task_id=?")
          .run(task.taskId);
        return apply(batch, options);
      };
      await assert.rejects(finish(), { code: 'conflict' });
      assert.equal((await manager.goals.get(scopeA, goal.goalId)).state, 'active');
      // Deleting the only task leaves neither a blocker nor an updated_at value.
      const db = primary.paDbs.get(paKey(scopeA)).main;
      db.prepare("UPDATE tasks SET state='closed' WHERE task_id=?").run(task.taskId);
      primary.writer.apply = async (batch, options) => {
        db.prepare('DELETE FROM tasks WHERE task_id=?').run(task.taskId);
        db.prepare(
          "UPDATE records SET revision=revision+1, value=json_quote('another-batch') WHERE collection='goal-task-revisions' AND id=?",
        ).run(goal.goalId);
        return apply(batch, options);
      };
      await assert.rejects(finish(), { code: 'conflict' });
      assert.equal((await manager.goals.get(scopeA, goal.goalId)).state, 'active');
    } finally {
      await manager.close();
    }
  });

  it('runs accounts, goals, tasks (with cycle check + cascade delete), and goalProgress end-to-end', async () => {
    const primary = createSqliteV2MemoryBackend('v2-primary');
    const peer = createSqliteV1MemoryBackend('v1-peer');
    const manager = createManagerWithBackends(primary, [peer]);

    try {
      // Accounts
      const created = await manager.accounts.create({
        tenantId: 'local',
        accountId: 'email-1',
        username: 'alice@example.com',
        passwordHash: 'hash-1',
        externalProvider: null,
        externalSubject: null,
        createdAt: '2026-01-01T00:00:00.000Z',
      });
      assert.equal(created, true);
      await manager.accounts.setDisplayName('local', 'email-1', 'Alice');
      assert.equal(await manager.accounts.displayName('local', 'email-1'), 'Alice');
      assert.equal(
        await manager.accounts.createSession(
          {
            tokenHash: 'tok-1',
            tenantId: 'local',
            accountId: 'email-1',
            expiresAt: '2026-12-31T00:00:00.000Z',
          },
          '2026-01-01T00:00:00.000Z',
          'hash-1',
        ),
        true,
      );
      const sessAccount = await manager.accounts.session('tok-1', '2026-06-01T00:00:00.000Z');
      assert.equal(sessAccount?.username, 'alice@example.com');
      assert.equal(await manager.accounts.session('tok-1', '2027-01-01T00:00:00.000Z'), null);

      const guestId = await manager.accounts.currentGuestId('local');
      assert.equal(guestId, 'local-user');
      const claimed = await manager.accounts.claimGuest(
        await manager.accounts.get('local', 'email-1'),
        { tenantId: 'local', accountId: guestId },
        false,
      );
      assert.equal(claimed.accountId, 'local-user');
      assert.equal(await manager.accounts.displayName('local', 'local-user'), 'Alice');
      assert.notEqual(await manager.accounts.currentGuestId('local'), 'local-user');
      await manager.accounts.setAvatar('local', 'local-user', 'data:image/png;base64,AAAA');
      assert.equal(
        await manager.accounts.avatarDataUrl('local', 'local-user'),
        'data:image/png;base64,AAAA',
      );

      // Goals
      const { goal, goalCount } = await manager.goals.createWithCount(scopeA, {
        ownerPrincipalId: 'user-1',
        homeConversationId: 'conv-1',
        title: 'Launch v2',
        description: 'Ship clean storage',
        kind: 'outcome',
        doneWhen: ['Tests pass'],
        rules: ['No shortcuts'],
        operationId: 'op-g1',
      });
      assert.equal(goalCount, 1);
      assert.equal(
        (await manager.goals.getByOperation(scopeA, 'user-1', 'op-g1'))?.goalId,
        goal.goalId,
      );
      assert.equal(
        (await manager.goals.getBySession(scopeA, goal.goalSessionId))?.goalId,
        goal.goalId,
      );
      assert.equal((await manager.goals.getSession(scopeA, goal.goalId))?.state, 'idle');

      // Tasks + cycle detection + cascading delete + confirmation
      const t1Res = await manager.tasks.create(scopeA, {
        owner: { goalId: goal.goalId },
        title: 'Task 1',
        description: 'First',
        worker: 'agent',
        dueAt: '2026-01-02T00:00:00.000Z',
      });
      assert.equal(t1Res.status, 'created');
      const t1 = t1Res.task;

      const t2Res = await manager.tasks.create(scopeA, {
        owner: { goalId: goal.goalId },
        title: 'Task 2',
        description: 'Depends on 1',
        dependsOn: [t1.taskId],
        worker: 'human',
      });
      assert.equal(t2Res.status, 'created');
      const t2 = t2Res.task;
      assert.deepEqual(t2.blockedBy, [t1.taskId]);

      // Cycle check: t1 cannot depend on t2
      const cycleRes = await manager.tasks.update(scopeA, {
        taskId: t1.taskId,
        expectedRevision: t1.revision,
        patch: { dependsOn: [t2.taskId] },
      });
      assert.equal(cycleRes.status, 'invalid_dependency');

      // Due goals & counts
      const due = await manager.tasks.dueGoals(scopeA, 'user-1', '2026-01-03T00:00:00.000Z', 10);
      assert.equal(due.length, 1);
      assert.equal(due[0].agent, 1);
      const counts = await manager.tasks.counts(scopeA, 'user-1', goal.goalId);
      assert.equal(counts.length, 2);

      // Confirmation flow on t1
      const askConf = await manager.tasks.update(scopeA, {
        taskId: t1.taskId,
        expectedRevision: t1.revision,
        patch: {
          confirmation: {
            kind: 'approval',
            title: 'Confirm?',
            summary: 'Ready to deploy',
            inputPrompt: null,
          },
        },
      });
      assert.equal(askConf.status, 'updated');
      const confId = askConf.task.confirmation.confirmationId;
      const confResp = await manager.tasks.respondConfirmation(scopeA, {
        confirmationId: confId,
        taskId: t1.taskId,
        expectedRevision: askConf.task.revision,
        principalId: 'user-1',
        decision: 'approve',
        feedback: 'go',
      });
      assert.equal(confResp.status, 'saved');
      assert.equal((await manager.tasks.pendingConfirmations(scopeA, 'user-1')).length, 1);
      await manager.tasks.markConfirmationDelivered(scopeA, confId);
      assert.equal((await manager.tasks.pendingConfirmations(scopeA, 'user-1')).length, 0);

      // Cascade delete t1 -> removes t1 from t2.dependsOn and bumps t2.revision
      const refreshedT1 = await manager.tasks.get(scopeA, t1.taskId);
      const delRes = await manager.tasks.delete(scopeA, {
        taskId: t1.taskId,
        expectedRevision: refreshedT1.revision,
        includeDependents: true,
      });
      assert.equal(delRes.status, 'deleted');
      assert.equal(delRes.dependents?.length, 1);
      const refreshedT2 = await manager.tasks.get(scopeA, t2.taskId);
      assert.deepEqual(refreshedT2.dependsOn, []);
      assert.deepEqual(refreshedT2.blockedBy, []);
      assert.equal(refreshedT2.revision, t2.revision + 1);

      // GoalProgress with explicit seq + quota + feed + timeline
      const p1 = await manager.goalProgress.append(
        scopeA,
        {
          subject: { type: 'goal', id: goal.goalId },
          operationId: 'prog-1',
          summary: 'Step 1',
          content: 'Details 1',
          actor: { type: 'agent', id: 'agent-a' },
          evidenceRefs: ['ev-1'],
        },
        { since: '2020-01-01T00:00:00.000Z', limit: 2 },
      );
      assert.equal(p1.status, 'created');
      const p2 = await manager.goalProgress.append(
        scopeA,
        {
          subject: { type: 'goal', id: goal.goalId },
          operationId: 'prog-2',
          summary: 'Step 2',
          content: 'Details 2',
          actor: { type: 'agent', id: 'agent-a' },
        },
        { since: '2020-01-01T00:00:00.000Z', limit: 2 },
      );
      assert.equal(p2.status, 'created');
      const p3 = await manager.goalProgress.append(
        scopeA,
        {
          subject: { type: 'goal', id: goal.goalId },
          operationId: 'prog-3',
          summary: 'Step 3',
          content: 'Over quota',
          actor: { type: 'agent', id: 'agent-a' },
        },
        { since: '2020-01-01T00:00:00.000Z', limit: 2 },
      );
      assert.equal(p3.status, 'quota_exceeded');
      const feed = await manager.goalProgress.feed(scopeA, 'user-1', { limit: 10 });
      assert.equal(feed.items.length, 2);
      assert.equal(feed.items[0].subjectTitle, 'Launch v2');

      const drain = await manager.flushPeers({ timeoutMs: 5000 });
      assert.equal(drain.ok, true);
      assert.equal((await peer.reader.planning.getGoal(scopeA, goal.goalId))?.title, 'Launch v2');
      assert.equal(
        (
          await peer.reader.planning.listProgress(
            scopeA,
            { type: 'goal', id: goal.goalId },
            { limit: 10 },
          )
        ).items.length,
        2,
      );
    } finally {
      await manager.close();
    }
  });

  it('only returns the closest original messages in the same account, agent and thread', async () => {
    const primary = createSqliteV2MemoryBackend('v2-primary');
    const manager = createManagerWithBackends(primary, []);
    const store = manager.memory.documents;
    const put = (memoryId, minute, changes = {}, context = ctxA, goalId = undefined) =>
      store.upsert(context, {
        memoryId,
        operationId: memoryId,
        expectedRevision: null,
        requestHash: memoryId,
        contentHash: memoryId,
        document: {
          content: memoryId,
          ...(goalId ? { goalId } : {}),
          source: {
            kind: 'original',
            id: 'event:' + memoryId,
            conversationId: 'thread',
            occurredAt: new Date(Date.UTC(2026, 11, 1, 0, minute)).toISOString(),
            ...changes,
          },
        },
        chunks: [
          {
            chunkId: 'c',
            content: memoryId,
            headingPath: [],
            sourceSpan: { start: 0, end: memoryId.length },
            searchText: 'test',
          },
        ],
        keywordVersion: 'kw',
        vectorProfile: null,
        graphProfile: null,
        graphNotRequested: true,
      });
    try {
      for (let i = 0; i < 7; i++) await put('m' + i, i * 2);
      await put('other', 5, { conversationId: 'other' });
      await put('session', 5, { id: 'session:1' });
      await put('wrong-kind', 5, { kind: 'document' });
      await put('same-source', 5, { id: 'event:m3' });
      await put('goal', 7, {}, ctxA, 'other-goal');
      await put('other-account', 5, {}, { ...ctxA, scope: { ...scopeA, accountId: 'account-b' } });
      await put('other-agent', 5, {}, { ...ctxA, scope: { ...scopeA, agentId: 'agent-b' } });
      const rows = await store.originalNeighbors(scopeA, 'm3', 1);
      assert.deepEqual(
        rows.map((r) => [r.side, r.content]),
        [
          ['before', 'm0'],
          ['before', 'm1'],
          ['before', 'm2'],
          ['after', 'm4'],
          ['after', 'm5'],
          ['after', 'm6'],
        ],
      );
      assert.deepEqual(await store.originalNeighbors(scopeA, 'm3', 2), []);
      assert.deepEqual(await store.originalNeighbors(scopeA, 'goal', 1), []);
      assert.deepEqual(await store.originalNeighbors(scopeA, 'wrong-kind', 1), []);
      assert.deepEqual(await store.originalNeighbors(scopeA, 'absent', 1), []);
    } finally {
      await manager.close();
    }
  });

  it('pushes sourceIds and conversationIds filters down to keyword and vector recall', async () => {
    const primary = createSqliteV2MemoryBackend('v2-primary');
    const peer = createSqliteV1MemoryBackend('v1-peer');
    const manager = createManagerWithBackends(primary, [peer]);
    const store = manager.memory.documents;
    const put = async (memoryId, sourceId, conversationId, vector) => {
      await store.upsert(ctxA, {
        memoryId,
        operationId: 'op-' + memoryId,
        expectedRevision: null,
        document: {
          source: {
            kind: 'original',
            id: sourceId,
            ...(conversationId ? { conversationId } : {}),
          },
        },
        chunks: [
          {
            chunkId: 'c1',
            content: `coding hours note ${memoryId}`,
            headingPath: [],
            sourceSpan: { start: 0, end: 20 },
            searchText: `coding hours note ${memoryId}`,
          },
        ],
        keywordVersion: 'kw',
        vectorProfile: 'vec-v1',
        graphProfile: null,
        graphNotRequested: true,
      });
      const job = await store.claimJob('vector', 'vec-v1');
      assert.ok(job);
      await store.completeJob(job, { vectors: [{ chunkId: 'c1', vector }] });
    };
    try {
      await put('orig-a', 'src-a', 'conv-1', [1, 0]);
      await put('orig-b', 'src-b', 'conv-1', [0.9, 0.1]);
      await put('orig-c', 'src-c', 'conv-2', [1, 0]);

      const kwByConv = await store.keywordSearch(
        scopeA,
        ['coding'],
        { sourceKinds: ['original'], conversationIds: ['conv-1'] },
        10,
      );
      assert.deepEqual(kwByConv.map((h) => h.memoryId).sort(), ['orig-a', 'orig-b']);

      const kwBySrc = await store.keywordSearch(
        scopeA,
        ['coding'],
        { sourceKinds: ['original'], sourceIds: ['src-c'] },
        10,
      );
      assert.deepEqual(
        kwBySrc.map((h) => h.memoryId),
        ['orig-c'],
      );

      const vecByConv = await store.vectorCandidates(
        scopeA,
        'vec-v1',
        { sourceKinds: ['original'], conversationIds: ['conv-1'] },
        10,
      );
      assert.deepEqual(vecByConv.map((h) => h.memoryId).sort(), ['orig-a', 'orig-b']);

      const vecBySrc = await store.vectorCandidates(
        scopeA,
        'vec-v1',
        { sourceKinds: ['original'], sourceIds: ['src-a'] },
        10,
      );
      assert.deepEqual(
        vecBySrc.map((h) => h.memoryId),
        ['orig-a'],
      );
    } finally {
      await manager.close();
    }
  });

  it('expires only event embeddings at seven days and prevents stale claims and reindexing', async () => {
    const primary = createSqliteV2MemoryBackend('v2-primary');
    const peer = createSqliteV1MemoryBackend('v1-peer');
    const start = Date.parse('2026-12-01T08:00:00+08:00');
    let now = start;
    const manager = createManagerWithBackends(primary, [peer], {
      now: () => new Date(now).toISOString(),
    });
    const store = manager.memory.documents;
    const put = (memoryId, kind, id, occurredAt = new Date(start).toISOString()) =>
      store.upsert(ctxA, {
        memoryId,
        operationId: memoryId,
        expectedRevision: null,
        requestHash: memoryId,
        contentHash: memoryId,
        document: {
          content: 'agentloop',
          source: { kind, id, ...(occurredAt ? { occurredAt } : {}) },
        },
        chunks: [
          {
            chunkId: 'c',
            content: 'agentloop',
            headingPath: [],
            sourceSpan: { start: 0, end: 9 },
            searchText: 'agentloop',
          },
        ],
        keywordVersion: 'kw',
        vectorProfile: 'v',
        graphProfile: null,
        graphNotRequested: true,
      });
    const embed = async () => {
      const job = await store.claimJob('vector', 'v');
      assert.ok(job);
      assert.equal(
        await store.completeJob(job, { vectors: [{ chunkId: 'c', vector: [1, 0] }] }),
        true,
      );
    };
    const ids = async () =>
      (await store.vectorCandidates(scopeA, 'v', {}, 20)).map((h) => h.memoryId).sort();
    try {
      await put('event', 'original', 'event:e1');
      await embed();
      await put('chat', 'original', 'session:s1');
      await embed();
      await put('generated', 'generated', 'event:e1');
      await embed();
      await put('fallback', 'event', 'e2', null);
      await embed();
      await put('inflight', 'event', 'e3');
      const late = await store.claimJob('vector', 'v');
      await put('pending', 'event', 'e4');
      now += 7 * 86400000 - 1;
      assert.deepEqual(await ids(), ['chat', 'event', 'fallback', 'generated']);
      assert.equal(await store.pruneEventVectors(10), 0);
      now++;
      assert.deepEqual(await ids(), ['chat', 'generated']);
      assert.equal(
        await store.completeJob(late, { vectors: [{ chunkId: 'c', vector: [1, 0] }] }),
        false,
      );
      assert.equal(await store.claimJob('vector', 'v'), null);
      assert.equal(await store.pruneEventVectors(1), 1);
      assert.equal(await store.pruneEventVectors(10), 1);
      assert.equal(await store.pruneEventVectors(10), 0);
      assert.equal(
        (await put('old', 'original', 'event:e5')).index.vector.reason,
        'event_vector_expired',
      );
      now += 365 * 86400000;
      assert.equal(await store.pruneEventVectors(10), 0);
      assert.deepEqual(await ids(), ['chat', 'generated']);
      assert.equal((await store.keywordSearch(scopeA, ['agentloop'], {}, 20)).length, 7);
      assert.equal((await store.get(scopeA, 'event')).document.content, 'agentloop');
      const db = primary.paDbs.get(paKey(scopeA)).memory;
      assert.equal(db.prepare('SELECT count(*) n FROM memory_vectors').get().n, 2);
      assert.equal((await manager.flushPeers({ timeoutMs: 5000 })).ok, true);
      assert.equal(
        (await peer.reader.memory.getDocument(scopeA, 'event')).index.vector.state,
        'disabled',
      );
      await store.configureProfiles({ vector: 'v2', graph: null });
      for (const id of ['event', 'pending', 'fallback', 'old', 'inflight']) {
        assert.deepEqual((await store.get(scopeA, id)).index.vector, {
          state: 'disabled',
          reason: 'event_vector_expired',
        });
      }
      assert.equal((await store.get(scopeA, 'generated')).index.vector.state, 'pending');
      assert.equal((await store.get(scopeA, 'chat')).index.vector.state, 'pending');
    } finally {
      await manager.close();
    }
  });

  it('accepts 30,000 eligible segments and rejects overflow in both read modes', async () => {
    const primary = createSqliteV2MemoryBackend('v2-primary');
    const manager = createManagerWithBackends(primary);
    const store = manager.memory.documents;
    try {
      await store.upsert(ctxA, {
        memoryId: 'many',
        operationId: 'many',
        expectedRevision: null,
        requestHash: 'r',
        contentHash: 'c',
        document: { content: 'x', source: { kind: 'manual', id: 'm' } },
        chunks: [
          {
            chunkId: 'c',
            content: 'x',
            sourceSpan: { start: 0, end: 1 },
            headingPath: [],
            searchText: 'x',
          },
        ],
        keywordVersion: 'k',
        vectorProfile: 'v',
        graphProfile: null,
        graphNotRequested: true,
      });
      const job = await store.claimJob('vector', 'v');
      await store.completeJob(job, { vectors: [{ chunkId: 'c', vector: [1, 0] }] });
      const db = primary.paDbs.get(paKey(scopeA)).memory;
      db.exec(`WITH RECURSIVE seq(i) AS (SELECT 1 UNION ALL SELECT i+1 FROM seq WHERE i<29999)
        INSERT INTO memory_vectors SELECT tenant,account,agent,memory_id,revision,profile,chunk_id,'extra-'||i,NULL,'[0,1]' FROM memory_vectors CROSS JOIN seq`);
      let seen = 0;
      assert.deepEqual(await store.vectorCandidates(scopeA, 'v', {}, 30_000, () => seen++), []);
      assert.equal(seen, 30_000);
      db.exec(
        `INSERT INTO memory_vectors SELECT tenant,account,agent,memory_id,revision,profile,chunk_id,'overflow',NULL,'[1,0]' FROM memory_vectors LIMIT 1`,
      );
      await assert.rejects(
        store.vectorCandidates(scopeA, 'v', {}, 30_000),
        /vector_capacity_exceeded/,
      );
      await assert.rejects(
        store.vectorCandidates(scopeA, 'v', {}, 30_000, () => {}),
        /vector_capacity_exceeded/,
      );
      assert.deepEqual(
        await store.vectorCandidates(scopeB, 'v', {}, 30_000, () => assert.fail()),
        [],
      );
    } finally {
      await manager.close();
    }
  });

  it('runs memory (FTS5, vectors, graph blobs, jobs), recentMemory (FTS5 + prune), and recentJsonl end-to-end', async () => {
    const primary = createSqliteV2MemoryBackend('v2-primary');
    const peer = createSqliteV1MemoryBackend('v1-peer');
    const manager = createManagerWithBackends(primary, [peer]);

    try {
      // 1. Long-term memory upsert + FTS5 keywordSearch + vector & graph jobs
      const receipt = await manager.memory.documents.upsert(ctxA, {
        memoryId: 'mem-1',
        operationId: 'op-mem-1',
        expectedRevision: null,
        requestHash: 'req-1',
        contentHash: 'hash-1',
        document: {
          title: 'Architecture Notes',
          content: 'SQLite FTS5 powers keyword recall',
          type: 'note',
          tags: ['sqlite'],
          source: { kind: 'manual', occurredAt: '2026-02-10T10:00:00.000Z' },
        },
        chunks: [
          {
            chunkId: 'c-1',
            content: 'SQLite FTS5 powers keyword recall',
            sourceSpan: { start: 0, end: 33 },
            headingPath: ['Architecture'],
            searchTitle: 'architecture notes',
            searchText: 'sqlite fts5 powers keyword recall',
          },
        ],
        keywordVersion: 'kw-v1',
        vectorProfile: 'vec-v1',
        graphProfile: 'graph-v1',
        graphNotRequested: false,
      });
      assert.equal(receipt.revision, 1);

      const kwHits = await manager.memory.documents.keywordSearch(scopeA, ['fts5'], {}, 10);
      assert.equal(kwHits.length, 1);
      assert.equal(kwHits[0].memoryId, 'mem-1');

      const timeHits = await manager.memory.documents.timeCandidates(
        scopeA,
        { from: '2026-02-01', to: '2026-02-20' },
        {},
        10,
      );
      assert.equal(timeHits.length, 1);

      // Claim & complete vector job
      const vecJob = await manager.memory.documents.claimJob('vector', 'vec-v1');
      assert.ok(vecJob);
      assert.equal(
        await manager.memory.documents.completeJob(vecJob, {
          vectors: [{ chunkId: 'c-1', vector: [0.5, 0.25, 0.75] }],
        }),
        true,
      );
      const vecCandidates = await manager.memory.documents.vectorCandidates(
        scopeA,
        'vec-v1',
        {},
        10,
      );
      assert.equal(vecCandidates.length, 1);
      assert.deepEqual(vecCandidates[0].vector, [0.5, 0.25, 0.75]);

      // Claim & complete graph job (with Float32Array blob vector)
      const graphJob = await manager.memory.documents.claimJob('graph', 'graph-v1');
      assert.ok(graphJob);
      assert.equal(
        await manager.memory.documents.completeJob(graphJob, {
          graph: [
            {
              factId: 'f-1',
              chunkId: 'c-1',
              statement: 'SQLite uses FTS5',
              predicate: 'USES',
              subject: {
                key: 'local:sqlite',
                name: 'SQLite',
                type: 'SYSTEM',
                subtype: 'database',
                identity: 'local',
              },
              polarity: 'affirmed',
              status: 'active',
              causes: [],
              quotes: [{ start: 0, end: 11, text: 'SQLite FTS5' }],
              vector: [0.25, 0.5],
            },
          ],
        }),
        true,
      );
      const graphCandidates = await manager.memory.documents.graphCandidates(
        scopeA,
        'graph-v1',
        {},
        10,
      );
      assert.equal(graphCandidates.length, 1);
      assert.equal(graphCandidates[0].fact.factId, 'f-1');
      assert.deepEqual(graphCandidates[0].fact.vector, [0.25, 0.5]);
      assert.equal(await manager.memory.documents.graphReadyCount(scopeA, 'graph-v1'), 1);

      // Memory links
      await manager.memory.documents.recordMemoryLinks(scopeA, 'graph-v1', {
        entities: [{ leftKey: 'a', rightKey: 'b', verdict: 'same' }],
        facts: [{ effectFact: 'f-1', causeFact: 'f-0', verdict: 'causal' }],
      });
      const links = await manager.memory.documents.memoryLinks(scopeA, 'graph-v1');
      assert.equal(links.entities.length, 1);
      assert.equal(links.facts.length, 1);

      // 2. Recent memory ingest + FTS5 recall + claim + finish + prune
      const baseMs = Date.parse('2026-03-01T12:00:00.000Z');
      const convRef = { sourceKind: 'hi', connectionId: 'conn-1', conversationId: 'chat-1' };
      const ingestReceipts = await manager.memory.recent.ingest(
        scopeA,
        {
          conversation: convRef,
          messages: [
            {
              op: 'upsert',
              messageId: 'rm-1',
              sourceRevision: 1,
              sentAt: '2026-03-01T11:00:00.000Z',
              text: 'Discussing telemetry pipeline',
              searchText: 'discussing telemetry pipeline',
            },
          ],
        },
        baseMs,
      );
      assert.equal(ingestReceipts[0].status, 'applied');

      const recentHits = await manager.memory.recent.recall(
        scopeA,
        {
          conversations: [convRef],
          terms: ['telemetry'],
          from: baseMs - 7_200_000,
          to: baseMs + 60_000,
          limit: 10,
        },
        baseMs,
      );
      assert.equal(recentHits.length, 1);
      assert.equal(recentHits[0].messageId, 'rm-1');

      // Claim after idle timeout & finish
      const claimedWin = await manager.memory.recent.claim(
        scopeA,
        { conversations: [convRef] },
        baseMs + 10 * 60_000,
      );
      assert.ok(claimedWin);
      assert.equal(claimedWin.messages.length, 1);
      await manager.memory.recent.finish(
        scopeA,
        {
          windowId: claimedWin.windowId,
          revision: claimedWin.revision,
          claimToken: claimedWin.claimToken,
          outcome: 'processed',
        },
        baseMs + 11 * 60_000,
      );

      // 3. Recent JSONL import + FTS5 recall + merged list
      const jsonlReceipt = await manager.memory.recentJsonl.importBatch(
        scopeA,
        {
          importKey: 'file://transcript-1.jsonl',
          format: 'hh-transcript',
          startLine: 1,
          nextLine: 3,
          hash: 'h-1',
          skippedRecords: 0,
          chunks: [
            {
              line: 1,
              part: 0,
              role: 'user',
              text: 'Deploy canary cluster',
              searchText: 'deploy canary cluster',
            },
          ],
        },
        baseMs + 1_000,
      );
      assert.equal(jsonlReceipt.addedChunks, 1);
      const jsonlHits = await manager.memory.recentJsonl.recall(scopeA, {
        terms: ['canary'],
        limit: 10,
      });
      assert.equal(jsonlHits.length, 1);
      assert.equal(jsonlHits[0].id, jsonlReceipt.id);

      const mergedPage = await manager.memory.recentJsonl.list(scopeA, { limit: 10 }, baseMs);
      assert.equal(mergedPage.items.length, 2);

      // Prune expired recent message (after 48h TTL) -> verifies FTS trigger cleanup too
      const pruned = await manager.memory.recent.prune(baseMs + 60 * 60 * 60_000, 10);
      assert.equal(pruned, 1);
      const memDb = primary.paDbs.get(paKey(scopeA)).memory;
      assert.equal(Number(memDb.prepare('SELECT COUNT(*) AS n FROM memory_recent_fts').get().n), 0);

      // Verify async replication to v1 peer
      const drain = await manager.flushPeers({ timeoutMs: 5000 });
      assert.equal(drain.ok, true);
      const peerKw = await peer.reader.memory.keywordSearch(scopeA, ['fts5'], {}, 10);
      assert.equal(peerKw.length, 1);
      const peerJsonl = await peer.reader.memory.recallRecentJsonl(scopeA, {
        terms: ['canary'],
        limit: 10,
      });
      assert.equal(peerJsonl.length, 1);
    } finally {
      await manager.close();
    }
  });

  it('runs stats (model_usage + prompt_captures with BLOBs and before-cutoff retention) end-to-end', async () => {
    const fixedNow = Date.parse('2026-04-01T12:00:00.000Z');
    const primary = createSqliteV2MemoryBackend('v2-primary', { nowMs: () => fixedNow });
    const peer = createSqliteV1MemoryBackend('v1-peer', { nowMs: () => fixedNow });
    const manager = createManagerWithBackends(primary, [peer], { nowMs: () => fixedNow });

    try {
      // Seed an old usage row directly on primary to verify `before` cutoff deletion on first upsert
      await manager.stats.usage.upsert(ctxA, {
        id: 'run:old',
        occurredAt: '2024-01-01T00:00:00.000Z',
        sequence: 1,
        scenario: 'chat',
        sessionId: 'sess-old',
        title: 'Old',
        model: 'gpt-5',
        provider: 'openai',
        source: 'user',
        usage: { inputTokens: 10, outputTokens: 5 },
      });

      // Second upsert on a new observation on scopeB to test cross-PA `accountTotals` and `aggregate({ allAgents: true })`
      await manager.stats.usage.upsert(ctxA, {
        id: 'run:r1',
        occurredAt: '2026-04-01T10:00:00.000Z',
        sequence: 1,
        scenario: 'chat',
        sessionId: 'sess-1',
        title: 'Chat A',
        model: 'gpt-5',
        provider: 'openai',
        source: 'user',
        usage: { inputTokens: 100, outputTokens: 50, cachedInputTokens: 40 },
      });
      await manager.stats.usage.upsert(ctxB, {
        id: 'run:r2',
        occurredAt: '2026-04-01T11:00:00.000Z',
        sequence: 1,
        scenario: 'chat',
        sessionId: 'sess-1',
        title: 'Chat B',
        model: 'gpt-5',
        provider: 'openai',
        source: 'background',
        usage: { inputTokens: 200, outputTokens: 100 },
      });

      const totals = await manager.stats.usage.accountTotals(
        ctxA,
        '2026-04-01T00:00:00.000Z',
        '2026-04-02T00:00:00.000Z',
      );
      assert.equal(totals.user.calls, 1);
      assert.equal(totals.user.totalTokens, 150);
      assert.equal(totals.background.calls, 1);
      assert.equal(totals.background.totalTokens, 300);

      const aggAll = await manager.stats.usage.aggregate(
        ctxA,
        '2026-04-01T00:00:00.000Z',
        '2026-04-02T00:00:00.000Z',
        0,
        { allAgents: true },
      );
      assert.equal(aggAll.length, 1);
      assert.equal(aggAll[0].totals.calls, 2);
      assert.equal(aggAll[0].totals.totalTokens, 450);

      // Prompt captures with gzip BLOB
      const enabled = await manager.stats.prompts.settings(ctxA, true);
      assert.equal(enabled.enabled, true);
      await manager.stats.prompts.record(
        ctxA,
        'run:r1',
        'provider_request',
        () => ({ system: 'You are helpful.', user: 'Hello!' }),
        '2026-04-01T12:00:00.000Z',
        'cap-1',
      );
      const captured = await manager.stats.prompts.prompt(ctxA, 'cap-1');
      assert.equal(captured.id, 'cap-1');
      assert.deepEqual(captured.content, { system: 'You are helpful.', user: 'Hello!' });

      const ops = await manager.stats.usage.operations(
        ctxA,
        '2026-04-01T00:00:00.000Z',
        '2026-04-02T00:00:00.000Z',
        {},
      );
      assert.equal(ops.items.length, 1);
      assert.equal(ops.items[0].prompts.length, 1);
      assert.equal(ops.items[0].prompts[0].id, 'cap-1');

      // Verify `before` cutoff deletion on `model_usage` directly via writer
      const mainDbA = primary.paDbs.get(paKey(scopeA)).main;
      applyMutationBatchToSqlite(mainDbA, {
        batchId: 'cutoff-test',
        streamKey: agentStreamKey(scopeA, 'main'),
        committedAt: '2026-04-01T12:00:00.000Z',
        mutations: [
          {
            op: 'entity.delete',
            entityType: 'model_usage',
            scope: scopeA,
            target: { kind: 'before', field: 'occurredAt', cutoff: '2025-01-01T00:00:00.000Z' },
          },
        ],
      });
      assert.equal(await primary.reader.stats.getUsageObservation(scopeA, 'run:old'), null);
      assert.ok(await primary.reader.stats.getUsageObservation(scopeA, 'run:r1'));

      const drain = await manager.flushPeers({ timeoutMs: 5000 });
      assert.equal(drain.ok, true);
      const peerCap = await peer.reader.stats.getPromptCapture(
        ctxA,
        'cap-1',
        '2026-03-01T00:00:00.000Z',
      );
      assert.ok(peerCap);
      assert.ok(peerCap.body instanceof Uint8Array);
    } finally {
      await manager.close();
    }
  });

  it('applies micro-batches atomically and rolls back cleanly on error', () => {
    const db = new DatabaseSync(':memory:');
    configureSqliteConnection(db);
    db.exec(UNIFIED_SCHEMA_SQL);

    try {
      const streamKey = agentStreamKey(scopeA, 'main');
      const b1 = {
        batchId: 'b1',
        streamKey,
        committedAt: '2026-05-01T00:00:00.000Z',
        mutations: [
          {
            op: 'record.put',
            scope: scopeA,
            streamDomain: 'main',
            collection: 'notes',
            id: 'n1',
            revision: 1,
            expectedRevision: null,
            value: { text: 'first' },
          },
        ],
      };
      const b2 = {
        batchId: 'b2',
        streamKey,
        committedAt: '2026-05-01T00:00:01.000Z',
        mutations: [
          {
            op: 'record.put',
            scope: scopeA,
            streamDomain: 'main',
            collection: 'notes',
            id: 'n2',
            revision: 1,
            expectedRevision: null,
            value: { text: 'second' },
          },
        ],
      };

      applyMutationBatchesToSqlite(db, [b1, b2], { isPrimary: true });
      assert.equal(Number(db.prepare('SELECT COUNT(*) AS n FROM records').get().n), 2);

      // Batch 3 succeeds, Batch 4 hits expectedRevision conflict -> entire micro-batch must rollback!
      const b3 = {
        batchId: 'b3',
        streamKey,
        committedAt: '2026-05-01T00:00:02.000Z',
        mutations: [
          {
            op: 'record.put',
            scope: scopeA,
            streamDomain: 'main',
            collection: 'notes',
            id: 'n3',
            revision: 1,
            expectedRevision: null,
            value: { text: 'should-rollback' },
          },
        ],
      };
      const b4Conflict = {
        batchId: 'b4',
        streamKey,
        committedAt: '2026-05-01T00:00:03.000Z',
        mutations: [
          {
            op: 'record.put',
            scope: scopeA,
            streamDomain: 'main',
            collection: 'notes',
            id: 'n1',
            revision: 3,
            expectedRevision: 99,
            value: { text: 'conflict' },
          },
        ],
      };

      assert.throws(
        () => applyMutationBatchesToSqlite(db, [b3, b4Conflict], { isPrimary: true }),
        (err) => err instanceof ApplicationError && err.code === 'conflict',
      );
      assert.equal(Number(db.prepare('SELECT COUNT(*) AS n FROM records').get().n), 2);
      assert.equal(
        db.prepare("SELECT 1 FROM records WHERE collection='notes' AND id='n3'").get(),
        undefined,
      );
    } finally {
      db.close();
    }
  });

  it('replays identical LogicalMutationBatch twice idempotently across records, output_index, and FTS5', () => {
    const db = new DatabaseSync(':memory:');
    configureSqliteConnection(db);
    db.exec(UNIFIED_SCHEMA_SQL);

    try {
      const mainBatch = {
        batchId: 'replay-main',
        streamKey: agentStreamKey(scopeA, 'main'),
        committedAt: '2026-06-01T00:00:00.000Z',
        mutations: [
          {
            op: 'record.put',
            scope: scopeA,
            streamDomain: 'main',
            collection: 'output-requests',
            id: 'out-replay',
            revision: 1,
            expectedRevision: null,
            value: {
              principalId: 'user-1',
              fingerprint: 'fp-replay',
              origin: { runId: 'run-r', conversationId: 'conv-r' },
              mergedInto: null,
              status: 'written',
              createdAt: '2026-06-01T00:00:00.000Z',
              reservedAt: '2026-06-01T00:00:00.000Z',
              input: { content: { type: 'text' } },
              version: 1,
              notifiedVersion: 1,
            },
          },
          {
            op: 'entity.put',
            entityType: 'goal_progress',
            scope: scopeA,
            key: 'prog-replay',
            state: {
              seq: 42,
              progressId: 'prog-replay',
              ownerId: 'user-1',
              subjectType: 'goal',
              subjectId: 'g-1',
              operationId: 'op-replay',
              summary: 'Done',
              content: 'Body',
              card: null,
              evidenceRefs: [],
              actorType: 'agent',
              actorId: 'agent-a',
              runId: null,
              recordedAt: '2026-06-01T00:00:00.000Z',
            },
          },
        ],
      };

      const memBatch = {
        batchId: 'replay-mem',
        streamKey: agentStreamKey(scopeA, 'memory'),
        committedAt: '2026-06-01T00:00:00.000Z',
        mutations: [
          {
            op: 'entity.put',
            entityType: 'memory_document',
            scope: scopeA,
            key: 'm-replay',
            state: {
              memoryId: 'm-replay',
              revision: 1,
              status: 'active',
              document: { title: 'Replay', content: 'Idempotent FTS5', type: 'note' },
              contentHash: 'h-r',
              context: ctxA,
              keywordVersion: 'kw-1',
              vectorProfile: null,
              graphProfile: null,
              vectorState: 'disabled',
              graphState: 'disabled',
              vectorReason: null,
              graphReason: null,
              createdAt: '2026-06-01T00:00:00.000Z',
              updatedAt: '2026-06-01T00:00:00.000Z',
            },
          },
          {
            op: 'entity.put',
            entityType: 'memory_chunk',
            scope: scopeA,
            key: ['m-replay', 'c-1'],
            state: {
              memoryId: 'm-replay',
              revision: 1,
              chunkId: 'c-1',
              chunk: {
                chunkId: 'c-1',
                content: 'Idempotent FTS5',
                sourceSpan: { start: 0, end: 15 },
                headingPath: [],
                searchTitle: 'replay',
                searchText: 'idempotent fts5',
              },
              searchTitle: 'replay',
              searchText: 'idempotent fts5',
            },
          },
          {
            op: 'entity.put',
            entityType: 'recent_window',
            scope: scopeA,
            key: 'win-r',
            state: {
              windowId: 'win-r',
              sourceKind: 'hi',
              connectionId: 'conn-1',
              conversationId: 'conv-1',
              threadKey: '',
              state: 'open',
              revision: 1,
              openedAt: 1000,
              lastReceivedAt: 1000,
              sealedAt: null,
              claimToken: null,
              leaseUntil: null,
            },
          },
          {
            op: 'entity.put',
            entityType: 'recent_message',
            scope: scopeA,
            key: [7],
            state: {
              id: 7,
              sourceKind: 'hi',
              connectionId: 'conn-1',
              conversationId: 'conv-1',
              sourceMessageId: 'sm-1',
              sourceRevision: 1,
              sentAt: 1000,
              expiresAt: 9999999999999,
              threadKey: '',
              authorId: null,
              authorRole: null,
              replyToMessageId: null,
              windowId: 'win-r',
              state: 'active',
              body: 'replay message',
              searchText: 'replay message',
            },
          },
          {
            op: 'entity.put',
            entityType: 'recent_jsonl_import',
            scope: scopeA,
            key: 'imp-r',
            state: {
              id: 'imp-r',
              importKeyHash: 'hash-r',
              deleted: false,
              format: 'codex',
              lastStartLine: 1,
              nextLine: 2,
              lastHash: 'lh-1',
              lastAddedChunks: 1,
              lastSkippedRecords: 0,
            },
          },
          {
            op: 'entity.put',
            entityType: 'recent_jsonl_chunk',
            scope: scopeA,
            key: [9],
            state: {
              rowId: 9,
              importId: 'imp-r',
              line: 1,
              part: 0,
              body: 'jsonl replay chunk',
              role: 'user',
              occurredAt: null,
              indexedAt: 2000,
              searchText: 'jsonl replay chunk',
            },
          },
        ],
      };

      // Peer replay applies the exact same batches twice (isPrimary: false)
      applyMutationBatchToSqlite(db, mainBatch, { isPrimary: false });
      applyMutationBatchToSqlite(db, mainBatch, { isPrimary: false });
      applyMutationBatchToSqlite(db, memBatch, { isPrimary: false });
      applyMutationBatchToSqlite(db, memBatch, { isPrimary: false });

      const count = (tbl) => Number(db.prepare(`SELECT COUNT(*) AS n FROM ${tbl}`).get().n);
      assert.equal(count('records'), 1);
      assert.equal(count('output_index'), 1);
      assert.equal(count('progress'), 1);
      assert.equal(count('memory_documents'), 1);
      assert.equal(count('memory_chunks'), 1);
      assert.equal(count('memory_fts'), 1);
      assert.equal(count('memory_recent_messages'), 1);
      assert.equal(count('memory_recent_fts'), 1);
      assert.equal(count('memory_recent_jsonl_chunks'), 1);
      assert.equal(count('memory_recent_jsonl_fts'), 1);
      assert.equal(
        Number(
          db
            .prepare("SELECT COUNT(*) AS n FROM memory_fts WHERE memory_fts MATCH 'idempotent'")
            .get().n,
        ),
        1,
      );
      assert.equal(
        Number(
          db
            .prepare(
              "SELECT COUNT(*) AS n FROM memory_recent_fts WHERE memory_recent_fts MATCH 'replay'",
            )
            .get().n,
        ),
        1,
      );
      assert.equal(
        Number(
          db
            .prepare(
              "SELECT COUNT(*) AS n FROM memory_recent_jsonl_fts WHERE memory_recent_jsonl_fts MATCH 'jsonl'",
            )
            .get().n,
        ),
        1,
      );
      assert.equal(runQuickCheck(db), true);
    } finally {
      db.close();
    }
  });

  it('matches the migrated v1 schema in v2 tables, columns, defaults, FKs, index/trigger/FTS5 SQL, and 1+3N split placement', async () => {
    const { applySqliteV1Migrations: migrate } = await import(
      '../../../plugins/storage/sqlite/dist/index.js'
    );
    const v1Db = new DatabaseSync(':memory:');
    const sharedUnionDb = new DatabaseSync(':memory:');
    const splitDbs = {
      shared: new DatabaseSync(':memory:'),
      main: new DatabaseSync(':memory:'),
      events: new DatabaseSync(':memory:'),
      memory: new DatabaseSync(':memory:'),
    };
    try {
      configureSqliteConnection(v1Db);
      migrate(v1Db);
      configureSqliteConnection(sharedUnionDb);
      sharedUnionDb.exec(UNIFIED_SCHEMA_SQL);

      for (const [domain, ddl] of [
        ['shared', SHARED_SCHEMA_SQL],
        ['main', PA_MAIN_SCHEMA_SQL],
        ['events', PA_EVENTS_SCHEMA_SQL],
        ['memory', PA_MEMORY_SCHEMA_SQL],
      ]) {
        configureSqliteConnection(splitDbs[domain]);
        splitDbs[domain].exec(ddl);
      }

      const normalizeSql = (sql) =>
        String(sql)
          .replace(/CREATE\s+(UNIQUE\s+)?INDEX\s+IF\s+NOT\s+EXISTS\s+/i, 'CREATE $1INDEX ')
          .replace(/CREATE\s+TRIGGER\s+IF\s+NOT\s+EXISTS\s+/i, 'CREATE TRIGGER ')
          .replace(/CREATE\s+VIRTUAL\s+TABLE\s+IF\s+NOT\s+EXISTS\s+/i, 'CREATE VIRTUAL TABLE ')
          .replace(/\s+/g, ' ')
          .replace(/\s*([(),=<>])\s*/g, '$1')
          .trim();

      const listObjects = (db, type) =>
        db
          .prepare(
            `SELECT name FROM sqlite_master
             WHERE type = ? AND name NOT LIKE 'sqlite_%'
               AND name NOT LIKE 'memory_fts_%'
               AND name NOT LIKE 'memory_recent_fts_%'
               AND name NOT LIKE 'memory_recent_jsonl_fts_%'
               AND name <> 'schema_migrations'
             ORDER BY name`,
          )
          .all(type)
          .map((r) => String(r.name));

      const sqlMap = (db, type) =>
        new Map(
          db
            .prepare(
              `SELECT name, sql FROM sqlite_master
               WHERE type = ? AND sql IS NOT NULL AND name NOT LIKE 'sqlite_%'
                 AND name NOT LIKE 'memory_fts_%'
                 AND name NOT LIKE 'memory_recent_fts_%'
                 AND name NOT LIKE 'memory_recent_jsonl_fts_%'
                 AND name <> 'schema_migrations'
               ORDER BY name`,
            )
            .all(type)
            .map((r) => [String(r.name), normalizeSql(r.sql)]),
        );

      const tableInfo = (db, tableName) =>
        db
          .prepare(`PRAGMA table_info("${tableName}")`)
          .all()
          .map((c) => `${c.name}|${c.type}|${c.notnull}|${c.dflt_value ?? 'NULL'}|${c.pk}`)
          .sort();

      const foreignKeys = (db, tableName) =>
        db
          .prepare(`PRAGMA foreign_key_list("${tableName}")`)
          .all()
          .map((f) => `${f.table}|${f.from}|${f.to}|${f.on_update}|${f.on_delete}`)
          .sort();

      // 1. UNIFIED_SCHEMA_SQL vs the migrated v1 schema (plus v2-only internal metadata tables)
      const v1Tables = listObjects(v1Db, 'table');
      const unionTables = listObjects(sharedUnionDb, 'table');
      assert.equal(unionTables.includes('migration_quarantine'), true);
      assert.equal(unionTables.includes('sequence_high_water_marks'), true);
      assert.deepEqual(
        unionTables.filter(
          (name) => name !== 'migration_quarantine' && name !== 'sequence_high_water_marks',
        ),
        v1Tables,
        'table names (excluding v2 internal metadata tables) must match the migrated v1 schema',
      );

      for (const tableName of v1Tables) {
        assert.deepEqual(
          tableInfo(sharedUnionDb, tableName),
          tableInfo(v1Db, tableName),
          `table_info (type/notnull/default/pk) mismatch for ${tableName}`,
        );
        assert.deepEqual(
          foreignKeys(sharedUnionDb, tableName),
          foreignKeys(v1Db, tableName),
          `foreign_key_list mismatch for ${tableName}`,
        );
      }

      const v1Indexes = sqlMap(v1Db, 'index');
      const unionIndexes = sqlMap(sharedUnionDb, 'index');
      assert.deepEqual(
        [...unionIndexes.entries()],
        [...v1Indexes.entries()],
        'normalized index SQL (including partial predicates) must match the migrated v1 schema',
      );

      const v1Triggers = sqlMap(v1Db, 'trigger');
      const unionTriggers = sqlMap(sharedUnionDb, 'trigger');
      assert.deepEqual(
        [...unionTriggers.entries()],
        [...v1Triggers.entries()],
        'normalized trigger SQL must match the migrated v1 schema',
      );

      for (const ftsTable of ['memory_fts', 'memory_recent_fts', 'memory_recent_jsonl_fts']) {
        const v1FtsSql = normalizeSql(
          v1Db.prepare("SELECT sql FROM sqlite_master WHERE type='table' AND name=?").get(ftsTable)
            .sql,
        );
        const unionFtsSql = normalizeSql(
          sharedUnionDb
            .prepare("SELECT sql FROM sqlite_master WHERE type='table' AND name=?")
            .get(ftsTable).sql,
        );
        assert.equal(
          unionFtsSql,
          v1FtsSql,
          `FTS5 SQL (including tokenizer) mismatch for ${ftsTable}`,
        );
        assert.match(unionFtsSql, /tokenize='unicode61'/i);
      }

      // 2. Domain placement across 1+3N split schemas (SHARED, PA_MAIN, PA_EVENTS, PA_MEMORY)
      const expectedDomainTables = {
        shared: [
          'account_avatars',
          'account_profiles',
          'account_sessions',
          'accounts',
          'device_grants',
          'local_guest_spaces',
          'migration_quarantine',
          'records',
        ],
        main: [
          'goal_sessions',
          'goals',
          'model_usage',
          'output_index',
          'output_index_scopes',
          'progress',
          'progress_legacy',
          'prompt_capture_enabled',
          'prompt_captures',
          'records',
          'sequence_high_water_marks',
          'task_confirmation_responses',
          'tasks',
        ],
        events: ['records'],
        memory: [
          'memory_chunks',
          'memory_documents',
          'memory_entity_links',
          'memory_extraction_windows',
          'memory_fact_links',
          'memory_fts',
          'memory_graph',
          'memory_graph_settings',
          'memory_jobs',
          'memory_operations',
          'memory_recent_fts',
          'memory_recent_jsonl_chunks',
          'memory_recent_jsonl_fts',
          'memory_recent_jsonl_imports',
          'memory_recent_messages',
          'memory_vectors',
          'sequence_high_water_marks',
        ],
      };

      const splitIndexUnion = new Map();
      const splitTriggerUnion = new Map();
      const splitTableSet = new Set();

      for (const [domain, expectedTables] of Object.entries(expectedDomainTables)) {
        const db = splitDbs[domain];
        assert.deepEqual(
          listObjects(db, 'table'),
          expectedTables,
          `unexpected table placement in ${domain} schema`,
        );
        for (const tableName of expectedTables) {
          if (tableName === 'migration_quarantine' || tableName === 'sequence_high_water_marks') {
            continue;
          }
          splitTableSet.add(tableName);
          assert.deepEqual(
            tableInfo(db, tableName),
            tableInfo(v1Db, tableName),
            `${domain}.${tableName} table_info mismatch`,
          );
          assert.deepEqual(
            foreignKeys(db, tableName),
            foreignKeys(v1Db, tableName),
            `${domain}.${tableName} foreign_key_list mismatch`,
          );
        }
        for (const [idxName, idxSql] of sqlMap(db, 'index')) {
          assert.equal(
            splitIndexUnion.has(idxName),
            false,
            `duplicate index across split schemas: ${idxName}`,
          );
          splitIndexUnion.set(idxName, idxSql);
        }
        for (const [trgName, trgSql] of sqlMap(db, 'trigger')) {
          assert.equal(
            splitTriggerUnion.has(trgName),
            false,
            `duplicate trigger across split schemas: ${trgName}`,
          );
          splitTriggerUnion.set(trgName, trgSql);
        }
      }

      assert.deepEqual(
        [...splitTableSet].sort(),
        v1Tables,
        'union of split tables must cover the migrated v1 schema',
      );
      assert.deepEqual(
        [...splitIndexUnion.entries()].sort(([a], [b]) => a.localeCompare(b)),
        [...v1Indexes.entries()],
        'union of split indexes must match the migrated v1 schema SQL identically',
      );
      assert.deepEqual(
        [...splitTriggerUnion.entries()].sort(([a], [b]) => a.localeCompare(b)),
        [...v1Triggers.entries()],
        'union of split triggers must match the migrated v1 schema SQL identically',
      );

      for (const ftsTable of ['memory_fts', 'memory_recent_fts', 'memory_recent_jsonl_fts']) {
        const splitFtsSql = normalizeSql(
          splitDbs.memory
            .prepare("SELECT sql FROM sqlite_master WHERE type='table' AND name=?")
            .get(ftsTable).sql,
        );
        const v1FtsSql = normalizeSql(
          v1Db.prepare("SELECT sql FROM sqlite_master WHERE type='table' AND name=?").get(ftsTable)
            .sql,
        );
        assert.equal(splitFtsSql, v1FtsSql, `pa-memory ${ftsTable} SQL mismatch`);
      }
    } finally {
      v1Db.close();
      sharedUnionDb.close();
      for (const db of Object.values(splitDbs)) db.close();
    }
  });

  it('allocates globally unique sequential integer PKs across multiple PAs on v2 Primary replicating to unified v1 Peer without overwrite', async () => {
    const primary = createSqliteV2MemoryBackend('v2-primary');
    const peer = createSqliteV1MemoryBackend('v1-peer');
    const manager = createManagerWithBackends(primary, [peer]);
    const nowMs = Date.parse('2026-07-10T10:00:00.000Z');
    const convA = { sourceKind: 'hi', connectionId: 'c1', conversationId: 'conv-a' };
    const convB = { sourceKind: 'hi', connectionId: 'c1', conversationId: 'conv-b' };

    try {
      // 1. goal_progress across two fresh PAs
      const goalA = await manager.goals.create(scopeA, {
        ownerPrincipalId: 'user-1',
        homeConversationId: 'conv-a',
        title: 'Goal A',
        description: 'PA A',
        kind: 'outcome',
        operationId: 'op-ga',
      });
      const goalB = await manager.goals.create(scopeB, {
        ownerPrincipalId: 'user-1',
        homeConversationId: 'conv-b',
        title: 'Goal B',
        description: 'PA B',
        kind: 'outcome',
        operationId: 'op-gb',
      });
      const progA = await manager.goalProgress.append(scopeA, {
        subject: { type: 'goal', id: goalA.goalId },
        operationId: 'op-pa-1',
        summary: 'PA A progress',
        content: 'From PA A',
        actor: { type: 'agent', id: 'agent-a' },
      });
      const progB = await manager.goalProgress.append(scopeB, {
        subject: { type: 'goal', id: goalB.goalId },
        operationId: 'op-pb-1',
        summary: 'PA B progress',
        content: 'From PA B',
        actor: { type: 'agent', id: 'agent-b' },
      });
      assert.equal(progA.status, 'created');
      assert.equal(progB.status, 'created');

      // 2. recent_message across two fresh PAs
      await manager.memory.recent.ingest(
        scopeA,
        {
          conversation: convA,
          messages: [
            {
              op: 'upsert',
              messageId: 'rm-a-1',
              sourceRevision: 1,
              sentAt: new Date(nowMs).toISOString(),
              text: 'alpha recent',
              searchText: 'alpha recent',
            },
          ],
        },
        nowMs,
      );
      await manager.memory.recent.ingest(
        scopeB,
        {
          conversation: convB,
          messages: [
            {
              op: 'upsert',
              messageId: 'rm-b-1',
              sourceRevision: 1,
              sentAt: new Date(nowMs).toISOString(),
              text: 'beta recent',
              searchText: 'beta recent',
            },
          ],
        },
        nowMs,
      );

      // 3. recent_jsonl_chunk across two fresh PAs
      await manager.memory.recentJsonl.importBatch(
        scopeA,
        {
          importKey: 'file:///pa-a.jsonl',
          format: 'codex',
          startLine: 1,
          nextLine: 2,
          hash: 'ha-1',
          skippedRecords: 0,
          chunks: [
            { line: 1, part: 0, text: 'jsonl from A', role: 'user', searchText: 'jsonl from A' },
          ],
        },
        nowMs,
      );
      await manager.memory.recentJsonl.importBatch(
        scopeB,
        {
          importKey: 'file:///pa-b.jsonl',
          format: 'codex',
          startLine: 1,
          nextLine: 2,
          hash: 'hb-1',
          skippedRecords: 0,
          chunks: [
            { line: 1, part: 0, text: 'jsonl from B', role: 'user', searchText: 'jsonl from B' },
          ],
        },
        nowMs,
      );

      // Flush to unified v1 Peer and assert globally unique IDs (1, 2) and ZERO overwrite!
      const drain = await manager.flushPeers({ timeoutMs: 5000 });
      assert.equal(drain.ok, true);

      const peerProgress = peer.db
        .prepare('SELECT seq, agent_id, summary FROM progress ORDER BY seq')
        .all();
      assert.deepEqual(
        peerProgress.map((r) => [Number(r.seq), r.agent_id, r.summary]),
        [
          [1, 'agent-a', 'PA A progress'],
          [2, 'agent-b', 'PA B progress'],
        ],
      );

      const peerRecent = peer.db
        .prepare('SELECT id, agent, source_message_id FROM memory_recent_messages ORDER BY id')
        .all();
      assert.deepEqual(
        peerRecent.map((r) => [Number(r.id), r.agent, r.source_message_id]),
        [
          [1, 'agent-a', 'rm-a-1'],
          [2, 'agent-b', 'rm-b-1'],
        ],
      );

      const peerJsonl = peer.db
        .prepare('SELECT row_id, agent, body FROM memory_recent_jsonl_chunks ORDER BY row_id')
        .all();
      assert.deepEqual(
        peerJsonl.map((r) => [Number(r.row_id), r.agent, r.body]),
        [
          [1, 'agent-a', 'jsonl from A'],
          [2, 'agent-b', 'jsonl from B'],
        ],
      );
    } finally {
      await manager.close();
    }
  });

  it('rejects integer_pk_identity_conflict in writer when a different logical identity collides on seq/id/row_id', () => {
    const db = new DatabaseSync(':memory:');
    try {
      configureSqliteConnection(db);
      db.exec(UNIFIED_SCHEMA_SQL);

      // Seed initial rows for scopeA (seq=1, id=1, row_id=1)
      applyMutationBatchToSqlite(db, {
        batchId: 'b-init',
        streamKey: agentStreamKey(scopeA, 'main'),
        committedAt: '2026-07-10T00:00:00.000Z',
        mutations: [
          {
            op: 'entity.put',
            entityType: 'goal_progress',
            scope: scopeA,
            key: 'prog-a',
            state: {
              seq: 1,
              progressId: 'prog-a',
              ownerId: 'user-1',
              subjectType: 'goal',
              subjectId: 'g-1',
              operationId: 'op-a',
              summary: 'Original A',
              content: 'A content',
              evidenceRefs: [],
              actorType: 'agent',
              actorId: 'agent-a',
              recordedAt: '2026-07-10T00:00:00.000Z',
            },
          },
          {
            op: 'entity.put',
            entityType: 'recent_window',
            scope: scopeA,
            key: 'win-a',
            state: {
              windowId: 'win-a',
              sourceKind: 'hi',
              connectionId: 'c1',
              conversationId: 'conv-a',
              threadKey: '',
              revision: 1,
              state: 'open',
              openedAt: 1000,
              lastReceivedAt: 1000,
            },
          },
          {
            op: 'entity.put',
            entityType: 'recent_message',
            scope: scopeA,
            key: [1],
            state: {
              id: 1,
              sourceKind: 'hi',
              connectionId: 'c1',
              conversationId: 'conv-a',
              sourceMessageId: 'msg-a',
              sourceRevision: 1,
              sentAt: 1000,
              expiresAt: 999999,
              threadKey: '',
              windowId: 'win-a',
              state: 'active',
              body: 'Original msg A',
              searchText: 'Original msg A',
            },
          },
          {
            op: 'entity.put',
            entityType: 'recent_jsonl_import',
            scope: scopeA,
            key: 'imp-a',
            state: {
              id: 'imp-a',
              importKeyHash: 'hash-a',
              deleted: false,
              format: 'codex',
            },
          },
          {
            op: 'entity.put',
            entityType: 'recent_jsonl_chunk',
            scope: scopeA,
            key: [1],
            state: {
              rowId: 1,
              importId: 'imp-a',
              line: 1,
              part: 0,
              body: 'Original chunk A',
              role: 'user',
              occurredAt: null,
              indexedAt: 1000,
              searchText: 'Original chunk A',
            },
          },
        ],
      });

      // Conflicting scopeB row reusing seq=1 MUST throw integer_pk_identity_conflict and preserve scopeA!
      assert.throws(
        () =>
          applyMutationBatchToSqlite(db, {
            batchId: 'b-conflict-prog',
            streamKey: agentStreamKey(scopeB, 'main'),
            committedAt: '2026-07-10T00:01:00.000Z',
            mutations: [
              {
                op: 'entity.put',
                entityType: 'goal_progress',
                scope: scopeB,
                key: 'prog-b',
                state: {
                  seq: 1,
                  progressId: 'prog-b',
                  ownerId: 'user-1',
                  subjectType: 'goal',
                  subjectId: 'g-2',
                  operationId: 'op-b',
                  summary: 'Overwrite attempt',
                  content: 'Bad',
                  evidenceRefs: [],
                  actorType: 'agent',
                  actorId: 'agent-b',
                  recordedAt: '2026-07-10T00:01:00.000Z',
                },
              },
            ],
          }),
        (err) =>
          err instanceof ApplicationError &&
          err.code === 'conflict' &&
          err.message === 'integer_pk_identity_conflict',
      );
      assert.equal(
        db.prepare('SELECT progress_id FROM progress WHERE seq = 1').get().progress_id,
        'prog-a',
      );

      // Conflicting scopeB recent_message reusing id=1 MUST throw integer_pk_identity_conflict
      assert.throws(
        () =>
          applyMutationBatchToSqlite(db, {
            batchId: 'b-conflict-msg',
            streamKey: agentStreamKey(scopeB, 'memory'),
            committedAt: '2026-07-10T00:01:00.000Z',
            mutations: [
              {
                op: 'entity.put',
                entityType: 'recent_window',
                scope: scopeB,
                key: 'win-b',
                state: {
                  windowId: 'win-b',
                  sourceKind: 'hi',
                  connectionId: 'c1',
                  conversationId: 'conv-b',
                  threadKey: '',
                  revision: 1,
                  state: 'open',
                  openedAt: 2000,
                  lastReceivedAt: 2000,
                },
              },
              {
                op: 'entity.put',
                entityType: 'recent_message',
                scope: scopeB,
                key: [1],
                state: {
                  id: 1,
                  sourceKind: 'hi',
                  connectionId: 'c1',
                  conversationId: 'conv-b',
                  sourceMessageId: 'msg-b',
                  sourceRevision: 1,
                  sentAt: 2000,
                  expiresAt: 999999,
                  threadKey: '',
                  windowId: 'win-b',
                  state: 'active',
                  body: 'Overwrite msg',
                  searchText: 'Overwrite msg',
                },
              },
            ],
          }),
        (err) =>
          err instanceof ApplicationError &&
          err.code === 'conflict' &&
          err.message === 'integer_pk_identity_conflict',
      );
      assert.equal(
        db.prepare('SELECT source_message_id FROM memory_recent_messages WHERE id = 1').get()
          .source_message_id,
        'msg-a',
      );

      // Conflicting scopeB recent_jsonl_chunk reusing row_id=1 MUST throw integer_pk_identity_conflict
      assert.throws(
        () =>
          applyMutationBatchToSqlite(db, {
            batchId: 'b-conflict-jsonl',
            streamKey: agentStreamKey(scopeB, 'memory'),
            committedAt: '2026-07-10T00:01:00.000Z',
            mutations: [
              {
                op: 'entity.put',
                entityType: 'recent_jsonl_import',
                scope: scopeB,
                key: 'imp-b',
                state: {
                  id: 'imp-b',
                  importKeyHash: 'hash-b',
                  deleted: false,
                  format: 'codex',
                },
              },
              {
                op: 'entity.put',
                entityType: 'recent_jsonl_chunk',
                scope: scopeB,
                key: [1],
                state: {
                  rowId: 1,
                  importId: 'imp-b',
                  line: 1,
                  part: 0,
                  body: 'Overwrite chunk',
                  role: 'user',
                  occurredAt: null,
                  indexedAt: 2000,
                  searchText: 'Overwrite chunk',
                },
              },
            ],
          }),
        (err) =>
          err instanceof ApplicationError &&
          err.code === 'conflict' &&
          err.message === 'integer_pk_identity_conflict',
      );
      assert.equal(
        db.prepare('SELECT import_id FROM memory_recent_jsonl_chunks WHERE row_id = 1').get()
          .import_id,
        'imp-a',
      );
    } finally {
      db.close();
    }
  });

  it('excludes derived output_index_scopes from hasLocalData, respects sqlite_sequence in readSqliteMaxSeq, and handles surrogate pairs in listByPrefix', async () => {
    const db = new DatabaseSync(':memory:');
    try {
      configureSqliteConnection(db);
      db.exec(UNIFIED_SCHEMA_SQL);

      // 1. hasLocalData ignores derived output_index_scopes & output_index rows
      const accountsReader = createSqliteAccountsReader(db);
      db.prepare('INSERT INTO output_index_scopes (tenant, account, agent) VALUES (?, ?, ?)').run(
        scopeA.tenantId,
        scopeA.accountId,
        scopeA.agentId,
      );
      assert.equal(await accountsReader.hasLocalData(scopeA.tenantId, scopeA.accountId), false);

      // 2. readSqliteMaxSeq respects sqlite_sequence after deleting newest JSONL chunk
      db.prepare(
        `INSERT INTO memory_recent_jsonl_imports (id, tenant, account, agent, import_key_hash, deleted, format)
         VALUES ('imp-seq', ?, ?, ?, 'h-seq', 0, 'codex')`,
      ).run(scopeA.tenantId, scopeA.accountId, scopeA.agentId);
      db.prepare(
        `INSERT INTO memory_recent_jsonl_chunks (row_id, import_id, tenant, account, agent, line, part, body, role, occurred_at, indexed_at)
         VALUES (7, 'imp-seq', ?, ?, ?, 1, 0, 'newest', 'user', NULL, 1000)`,
      ).run(scopeA.tenantId, scopeA.accountId, scopeA.agentId);
      assert.equal(readSqliteMaxSeq(db, 'recent_jsonl_chunk'), 7);
      db.prepare('DELETE FROM memory_recent_jsonl_chunks WHERE row_id = 7').run();
      assert.equal(
        Number(db.prepare('SELECT COUNT(*) AS n FROM memory_recent_jsonl_chunks').get().n),
        0,
      );
      assert.equal(readSqliteMaxSeq(db, 'recent_jsonl_chunk'), 7);

      // 2b. readSqliteMaxSeq respects sqlite_sequence after deleting newest recent_message (id=100)
      db.prepare(
        `INSERT INTO memory_extraction_windows (
           window_id, tenant, account, agent, source_kind, connection_id, conversation_id,
           thread_key, revision, state, opened_at, last_received_at
         ) VALUES ('win-seq', ?, ?, ?, 'hi', 'conn-1', 'conv-1', 't-1', 1, 'open', 1000, 1000)`,
      ).run(scopeA.tenantId, scopeA.accountId, scopeA.agentId);
      db.prepare(
        `INSERT INTO memory_recent_messages (
           id, tenant, account, agent, source_kind, connection_id, conversation_id,
           thread_key, source_message_id, source_revision, sent_at, expires_at,
           window_id, state, body
         ) VALUES (100, ?, ?, ?, 'hi', 'conn-1', 'conv-1', 't-1', 'msg-100', 1, 1000, 999999, 'win-seq', 'active', 'hi')`,
      ).run(scopeA.tenantId, scopeA.accountId, scopeA.agentId);
      assert.equal(readSqliteMaxSeq(db, 'recent_message'), 100);
      db.prepare('DELETE FROM memory_recent_messages WHERE id = 100').run();
      assert.equal(
        Number(db.prepare('SELECT COUNT(*) AS n FROM memory_recent_messages').get().n),
        0,
      );
      assert.equal(readSqliteMaxSeq(db, 'recent_message'), 100);

      // 2c. Legacy v1 table without AUTOINCREMENT still persists recent_message high-water mark via writer
      const legacyDb = new DatabaseSync(':memory:');
      try {
        configureSqliteConnection(legacyDb);
        legacyDb.exec(
          UNIFIED_SCHEMA_SQL.replace(
            'id INTEGER PRIMARY KEY AUTOINCREMENT,',
            'id INTEGER PRIMARY KEY,',
          ),
        );
        applyMutationBatchToSqlite(legacyDb, {
          batchId: 'b-legacy-recent-seq',
          streamKey: agentStreamKey(scopeA, 'memory'),
          mutations: [
            {
              op: 'entity.put',
              entityType: 'recent_window',
              scope: scopeA,
              key: 'win-legacy-seq',
              state: {
                windowId: 'win-legacy-seq',
                sourceKind: 'hi',
                connectionId: 'conn-1',
                conversationId: 'conv-1',
                threadKey: 't-1',
                revision: 1,
                state: 'open',
                openedAt: 1000,
                lastReceivedAt: 1000,
              },
            },
            {
              op: 'entity.put',
              entityType: 'recent_message',
              scope: scopeA,
              key: '100',
              state: {
                id: 100,
                sourceKind: 'hi',
                connectionId: 'conn-1',
                conversationId: 'conv-1',
                threadKey: 't-1',
                sourceMessageId: 'msg-legacy-100',
                sourceRevision: 1,
                sentAt: 1000,
                expiresAt: 999999,
                windowId: 'win-legacy-seq',
                state: 'active',
                body: 'legacy body',
              },
            },
          ],
        });
        assert.equal(readSqliteMaxSeq(legacyDb, 'recent_message'), 100);
        applyMutationBatchToSqlite(legacyDb, {
          batchId: 'b-legacy-recent-del',
          streamKey: agentStreamKey(scopeA, 'memory'),
          mutations: [
            {
              op: 'entity.delete',
              entityType: 'recent_message',
              scope: scopeA,
              target: { kind: 'key', key: '100' },
            },
          ],
        });
        assert.equal(
          Number(legacyDb.prepare('SELECT COUNT(*) AS n FROM memory_recent_messages').get().n),
          0,
        );
        assert.equal(readSqliteMaxSeq(legacyDb, 'recent_message'), 100);
      } finally {
        legacyDb.close();
      }

      // 3. listByPrefix handles surrogate-pair emoji and U+10FFFF suffixes accurately
      const recordsReader = createSqliteRecordsReader(db);
      const insertRec = db.prepare(
        `INSERT INTO records (tenant, account, agent, collection, id, revision, value)
         VALUES (?, ?, ?, 'emoji-test', ?, 1, '{"ok":true}')`,
      );
      insertRec.run(scopeA.tenantId, scopeA.accountId, scopeA.agentId, '😀');
      insertRec.run(scopeA.tenantId, scopeA.accountId, scopeA.agentId, '😀x');
      insertRec.run(scopeA.tenantId, scopeA.accountId, scopeA.agentId, '😀\u{10ffff}');
      insertRec.run(scopeA.tenantId, scopeA.accountId, scopeA.agentId, '😁x');
      insertRec.run(scopeA.tenantId, scopeA.accountId, scopeA.agentId, 'plain');

      const hits = await recordsReader.listByPrefix(scopeA, 'emoji-test', '😀', 10);
      assert.deepEqual(
        hits.map((h) => h.id),
        ['😀', '😀x', '😀\u{10ffff}'],
      );
    } finally {
      db.close();
    }
  });

  it('supports switching Primary between SQLite v2 (1+3N) and SQLite v1, and readOnly output reads', async () => {
    const v2 = createSqliteV2MemoryBackend('v2');
    const v1 = createSqliteV1MemoryBackend('v1');
    const manager = createManagerWithBackends(v2, [v1]);

    try {
      await manager.transaction(ctxA, async (tx) => {
        await tx.put('output-requests', {
          id: 'ro-1',
          expectedRevision: null,
          value: {
            principalId: 'user-1',
            fingerprint: 'fp-ro',
            origin: { runId: 'r-ro', conversationId: 'c-ro' },
            mergedInto: null,
            status: 'written',
            createdAt: '2026-07-01T00:00:00.000Z',
            reservedAt: '2026-07-01T00:00:00.000Z',
            input: { content: { type: 'text' } },
            version: 1,
            notifiedVersion: 1,
          },
        });
      });

      // Read through a readOnly reader on v2's pa-main DB without writing output_index_scopes
      const mainDb = v2.paDbs.get(paKey(scopeA)).main;
      const roReader = createSqliteRecordsReader(mainDb, { readOnly: true });
      assert.deepEqual(await roReader.outputIds(scopeA, 'user-1', { kind: 'attention' }), ['ro-1']);
      assert.equal(
        Number(mainDb.prepare('SELECT COUNT(*) AS n FROM output_index_scopes').get().n),
        0,
      );

      // Switch primary from v2 (1+3N) -> v1 (single DB), then write on v1 and verify replication back to v2!
      const switched = await manager.switchPrimary('v1', { timeoutMs: 5000 });
      assert.equal(switched.primaryStorageId, 'v1');
      assert.equal(switched.switched, true);

      await manager.transaction(ctxA, async (tx) => {
        await tx.put('notes', {
          id: 'after-switch',
          expectedRevision: null,
          value: { from: 'v1-primary' },
        });
      });

      const drainBack = await manager.flushPeers({ timeoutMs: 5000 });
      assert.equal(drainBack.ok, true);
      const replicatedToV2 = await v2.reader.records.get(scopeA, 'notes', 'after-switch');
      assert.deepEqual(replicatedToV2?.value, { from: 'v1-primary' });
    } finally {
      await manager.close();
    }
  });

  it('caches statements per connection with LRU eviction, sets journal_size_limit, and keyset-pages diagnosticRows without pinning snapshots', async () => {
    const { mkdtemp, rm } = await import('node:fs/promises');
    const os = await import('node:os');
    const path = await import('node:path');
    const tmpDir = await mkdtemp(path.join(os.tmpdir(), 'hh-sqlite-shared-'));
    const dbPath = path.join(tmpDir, 'test.sqlite');
    const db = new DatabaseSync(dbPath);
    const writerDb = new DatabaseSync(dbPath);
    try {
      configureSqliteConnection(db);
      configureSqliteConnection(writerDb);

      // 1. WAL hygiene: journal_size_limit is configured to 64 MiB on RW connections
      const limitRow = db.prepare('PRAGMA journal_size_limit').get();
      assert.equal(Number(limitRow.journal_size_limit), 67_108_864);

      // 2. Split tables + indexes DDL produces valid schemas
      db.exec(SHARED_TABLES_SQL);
      db.exec(SHARED_INDEXES_SQL);
      db.exec(PA_EVENTS_TABLES_SQL);
      db.exec(PA_EVENTS_INDEXES_SQL);
      db.exec(PA_MAIN_TABLES_SQL);
      db.exec(PA_MAIN_INDEXES_SQL);
      db.exec(PA_MEMORY_TABLES_SQL);
      db.exec(PA_MEMORY_INDEXES_SQL);

      // 3. prepareCached reuses identical statements and evicts LRU beyond cap
      const s1 = prepareCached(db, 'SELECT 1 AS v', 2);
      const s1Again = prepareCached(db, 'SELECT 1 AS v', 2);
      assert.equal(s1, s1Again);
      const s2 = prepareCached(db, 'SELECT 2 AS v', 2);
      // Touch s1 so s2 becomes LRU
      assert.equal(prepareCached(db, 'SELECT 1 AS v', 2), s1);
      prepareCached(db, 'SELECT 3 AS v', 2);
      const s2Reloaded = prepareCached(db, 'SELECT 2 AS v', 2);
      assert.notEqual(s2Reloaded, s2);
      clearStatementCache(db);

      // 4. diagnosticRows keyset-pages > 250 rows without holding an open read transaction across yields
      const insert = db.prepare(
        `INSERT INTO records (tenant, account, agent, collection, id, revision, value)
         VALUES (?, ?, ?, 'events', ?, 1, ?)`,
      );
      db.exec('BEGIN IMMEDIATE');
      for (let i = 0; i < 310; i++) {
        const id = `evt-${String(i).padStart(4, '0')}`;
        insert.run(
          scopeA.tenantId,
          scopeA.accountId,
          scopeA.agentId,
          id,
          JSON.stringify({
            received: { event: { timestamp: '2026-07-01T12:00:00.000Z' } },
          }),
        );
      }
      db.exec('COMMIT');

      const reader = createSqliteRecordsReader(db);
      const iter = reader
        .diagnosticRows(scopeA, 'events', {
          from: '2026-07-01T00:00:00.000Z',
          to: '2026-07-02T00:00:00.000Z',
        })
        [Symbol.asyncIterator]();

      const first = await iter.next();
      assert.equal(first.done, false);
      assert.equal(first.value.id, 'evt-0000');

      // While paused mid-iteration, a second connection can write AND truncate WAL without SQLITE_BUSY!
      writerDb
        .prepare(
          `INSERT INTO records (tenant, account, agent, collection, id, revision, value)
           VALUES (?, ?, ?, 'notes', 'mid-iter-write', 1, '{"ok":true}')`,
        )
        .run(scopeA.tenantId, scopeA.accountId, scopeA.agentId);
      const ckpt = writerDb.prepare('PRAGMA wal_checkpoint(TRUNCATE)').get();
      assert.equal(Number(ckpt.busy), 0, 'diagnosticRows must not pin WAL snapshot across yield');

      const seen = [first.value.id];
      while (true) {
        const next = await iter.next();
        if (next.done) break;
        seen.push(next.value.id);
      }
      assert.equal(seen.length, 310);
      assert.equal(seen[309], 'evt-0309');
    } finally {
      db.close();
      writerDb.close();
      await rm(tmpDir, { recursive: true, force: true });
    }
  });

  it('commits concurrent main, planning, stats, and events streams for the same PA atomically onto 1+3N physical SQLite files', async () => {
    const primary = createSqliteV2MemoryBackend('v2-primary-concurrent');
    const peer = createSqliteV1MemoryBackend('v1-peer-concurrent');
    const manager = createManagerWithBackends(primary, [peer]);

    try {
      const [mainRes, eventRes, goal, usageRes] = await Promise.all([
        manager.transaction(ctxA, async (tx) => {
          await tx.put('docs', { id: 'doc-c1', expectedRevision: null, value: { v: 1 } });
          return 'main-ok';
        }),
        manager.transaction(
          ctxA,
          async (tx) => {
            await tx.put('events', { id: 'evt-c1', expectedRevision: null, value: { v: 2 } });
            return 'events-ok';
          },
          { stream: 'events' },
        ),
        manager.goals.create(scopeA, {
          ownerPrincipalId: 'user-1',
          homeConversationId: 'conv-1',
          title: 'Concurrent SQLite Goal',
          description: 'Shares pa-main.sqlite with main & stats streams',
          kind: 'outcome',
        }),
        manager.stats.usage.upsert(ctxA, {
          id: 'usage-c1',
          occurredAt: '2026-12-07T07:00:00.000Z',
          sequence: 1,
          scenario: 'conversation',
          sessionId: 'sess-1',
          title: 'Concurrent SQLite Usage',
          model: 'test-model',
          provider: 'test-provider',
          source: 'user',
          usage: { inputTokens: 15, outputTokens: 25 },
        }),
      ]);

      assert.equal(mainRes, 'main-ok');
      assert.equal(eventRes, 'events-ok');
      assert.ok(goal.goalId);
      assert.equal(usageRes, undefined);

      await manager.flushPeers();
      assert.equal((await manager.readRecordValue(ctxA, 'docs', 'doc-c1'))?.v, 1);
      assert.equal((await manager.readRecordValue(ctxA, 'events', 'evt-c1'))?.v, 2);
      assert.equal((await manager.goals.get(scopeA, goal.goalId))?.title, 'Concurrent SQLite Goal');
      // Verify all 3 logical streams (main, planning, stats) reused the single pa-main.sqlite handle
      assert.equal(primary.paDbs.size, 1);
    } finally {
      await manager.close();
    }
  });
});
