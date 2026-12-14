import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdir, mkdtemp, readdir, readFile, rm, stat, truncate, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import { pathToFileURL } from 'node:url';
import { ApplicationError } from '@hi-harness/contracts';
import {
  HybridPeerQueue,
  InMemoryVersionTracker,
  MonotonicIdAllocator,
  MultiWriteExecutor,
  PrimaryReadGateway,
  StreamLockManager,
  TopologyCoordinator,
  agentStreamKey,
  createStorageRetirementManager,
  isPermanentPeerError,
  resolveStartupAction,
} from '../dist/core/index.js';

const scopeA = { tenantId: 'tenant-1', accountId: 'acct-1', agentId: 'agent-a' };
const mainStreamKey = agentStreamKey(scopeA, 'main');

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function pathExists(filePath) {
  try {
    await stat(filePath);
    return true;
  } catch (error) {
    if (error && error.code === 'ENOENT') return false;
    throw error;
  }
}

async function withTempDir(fn) {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'hh-e2-kernel-'));
  try {
    return await fn(dir);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

async function listNdjsonFiles(rootDir) {
  let entries;
  try {
    entries = await readdir(rootDir, { withFileTypes: true });
  } catch (error) {
    if (error && error.code === 'ENOENT') return [];
    throw error;
  }
  const found = [];
  for (const entry of entries) {
    const full = path.join(rootDir, entry.name);
    if (entry.isDirectory()) {
      found.push(...(await listNdjsonFiles(full)));
    } else if (entry.name.endsWith('.ndjson')) {
      found.push(full);
    }
  }
  return found;
}

async function waitUntil(predicate, timeoutMs = 3000, intervalMs = 10) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await predicate()) return;
    await sleep(intervalMs);
  }
  assert.fail(`Condition not met within ${timeoutMs}ms`);
}

function makeRecordBatch(batchId, id, revision, value, extraMutations = []) {
  return {
    batchId,
    streamKey: mainStreamKey,
    committedAt: '2026-12-05T04:00:00.000Z',
    mutations: [
      {
        op: 'record.put',
        scope: scopeA,
        streamDomain: 'main',
        collection: 'docs',
        id,
        revision,
        value,
      },
      ...extraMutations,
    ],
  };
}

function createMockBackend(id, options = {}) {
  const records = new Map();
  const appliedBatches = [];
  const applyBatchCalls = [];
  let maxSeqValue = options.initialMaxSeq ?? 0;
  let closed = false;

  const applyOne = (batch) => {
    appliedBatches.push(batch);
    for (const m of batch.mutations) {
      if (m.op === 'record.put') {
        records.set(`${m.collection}:${m.id}`, {
          id: m.id,
          revision: m.revision,
          value: structuredClone(m.value),
        });
      } else if (m.op === 'record.delete') {
        records.delete(`${m.collection}:${m.id}`);
      }
    }
  };

  const writer = {
    async apply(batch, applyOptions) {
      if (options.onApply) {
        await options.onApply(batch, applyOptions);
      }
      applyOne(batch);
    },
  };

  if (options.supportsBatchApply) {
    writer.applyBatch = async (batches, applyOptions) => {
      applyBatchCalls.push(batches.map((b) => b.batchId));
      if (options.onApplyBatch) {
        await options.onApplyBatch(batches, applyOptions);
      } else if (options.onApply) {
        for (const batch of batches) {
          await options.onApply(batch, applyOptions);
        }
      }
      for (const batch of batches) {
        applyOne(batch);
      }
    };
  }

  return {
    id,
    format: 'mock',
    formatVersion: 2,
    capabilities: { supportsBatchApply: Boolean(options.supportsBatchApply) },
    records,
    appliedBatches,
    applyBatchCalls,
    setMaxSeq(value) {
      maxSeqValue = value;
    },
    isClosed() {
      return closed;
    },
    reader: {
      async maxSeq() {
        return maxSeqValue;
      },
      records: {
        async get(_scope, collection, recId) {
          const found = records.get(`${collection}:${recId}`);
          return found ? structuredClone(found) : null;
        },
        async getRevision(_scope, collection, recId) {
          return records.get(`${collection}:${recId}`)?.revision ?? null;
        },
        async getMany(_scope, collection, ids) {
          return ids
            .map((recId) => records.get(`${collection}:${recId}`))
            .filter(Boolean)
            .map((item) => structuredClone(item));
        },
      },
    },
    writer,
    async health() {
      return { ok: !closed };
    },
    async close() {
      closed = true;
    },
  };
}

function makeLayout(primaryStorageId, instances) {
  return {
    configRevision: 1,
    primaryStorageId,
    instances: instances.map((inst) => ({
      id: inst.id,
      format: 'mock',
      formatVersion: 2,
      state: inst.state ?? 'active',
      ...(inst.isRemote !== undefined ? { isRemote: inst.isRemote } : {}),
      updatedAt: '2026-12-05T04:00:00.000Z',
    })),
  };
}

describe('MultiWriteExecutor + HybridPeerQueue + TopologyCoordinator (E2)', () => {
  it('commits synchronously to Primary and returns immediately even when Peer is intentionally slow', async () => {
    const primary = createMockBackend('p1');
    const slowPeer = createMockBackend('p2', {
      async onApply() {
        await sleep(220);
      },
    });

    const topology = new TopologyCoordinator(makeLayout('p1', [{ id: 'p1' }, { id: 'p2' }]));
    topology.registerBackend(primary);
    topology.registerBackend(slowPeer);

    const peerQueue = new HybridPeerQueue();
    peerQueue.registerPeer(slowPeer);

    const readGateway = new PrimaryReadGateway(() => topology.getPrimary().reader);
    const executor = new MultiWriteExecutor({
      topology,
      locks: new StreamLockManager(),
      readGateway,
      versionTracker: new InMemoryVersionTracker(true),
      monotonicIds: new MonotonicIdAllocator(() => topology.getPrimary().reader),
      peerQueue,
    });

    const startedAt = Date.now();
    await executor.commit(makeRecordBatch('b1', 'doc-1', 1, { text: 'fast-primary' }));
    const commitElapsedMs = Date.now() - startedAt;

    assert.ok(
      commitElapsedMs < 120,
      `Primary commit must not wait for slow Peer I/O (took ${commitElapsedMs}ms)`,
    );
    assert.equal(primary.appliedBatches.length, 1);
    assert.equal(slowPeer.appliedBatches.length, 0, 'slow peer should still be in flight');
    assert.deepEqual((await readGateway.getRecord(scopeA, 'docs', 'doc-1')).value, {
      text: 'fast-primary',
    });

    const drain = await executor.flushPeers({ timeoutMs: 2000 });
    assert.equal(drain.ok, true);
    assert.equal(drain.peers.p2.status, 'drained');
    assert.equal(slowPeer.appliedBatches.length, 1);

    await executor.close();
  });

  it('leaves RecordCache, VersionTracker, and Peers completely untouched when Primary commit fails', async () => {
    const primary = createMockBackend('p1', {
      async onApply(batch) {
        if (batch.batchId === 'b-fail') {
          throw new ApplicationError('conflict', 'primary_write_failed');
        }
      },
    });
    const peer = createMockBackend('p2');

    const topology = new TopologyCoordinator(makeLayout('p1', [{ id: 'p1' }, { id: 'p2' }]));
    topology.registerBackend(primary);
    topology.registerBackend(peer);

    const peerQueue = new HybridPeerQueue();
    peerQueue.registerPeer(peer);

    const readGateway = new PrimaryReadGateway(() => topology.getPrimary().reader);
    const versionTracker = new InMemoryVersionTracker(true);
    const executor = new MultiWriteExecutor({
      topology,
      locks: new StreamLockManager(),
      readGateway,
      versionTracker,
      monotonicIds: new MonotonicIdAllocator(() => topology.getPrimary().reader),
      peerQueue,
    });

    await executor.commit(makeRecordBatch('b-ok', 'doc-1', 1, { version: 1 }));
    await executor.flushPeers({ timeoutMs: 1000 });

    const versionsBefore = versionTracker.get(scopeA, 'alice');
    const failingBatch = makeRecordBatch('b-fail', 'doc-1', 2, { version: 2 }, [
      {
        op: 'entity.put',
        entityType: 'goal',
        scope: scopeA,
        key: 'goal-1',
        state: { ownerPrincipalId: 'alice', title: 'Should not bump version' },
      },
    ]);

    await assert.rejects(() => executor.commit(failingBatch), /primary_write_failed/);

    // Cache, versionTracker, and peer must remain untouched.
    assert.deepEqual(readGateway.cache.get(scopeA, 'docs', 'doc-1').value, { version: 1 });
    assert.deepEqual(versionTracker.get(scopeA, 'alice'), versionsBefore);
    await executor.flushPeers({ timeoutMs: 1000 });
    assert.deepEqual(
      peer.appliedBatches.map((b) => b.batchId),
      ['b-ok'],
    );
    assert.equal(peerQueue.stats().headSeq, 1);

    await executor.close();
  });

  it('enforces strict causal ordering on the same streamKey under concurrent writes (and supports lockHeld)', async () => {
    const primaryOrder = [];
    const primary = createMockBackend('p1', {
      async onApply(batch) {
        // Reverse delays: earlier batches take longer, proving StreamLock prevents overtaking.
        const idx = Number(batch.batchId.split('-')[1]);
        await sleep(Math.max(1, (6 - idx) * 8));
        primaryOrder.push(batch.batchId);
      },
    });
    const peer = createMockBackend('p2');

    const topology = new TopologyCoordinator(makeLayout('p1', [{ id: 'p1' }, { id: 'p2' }]));
    topology.registerBackend(primary);
    topology.registerBackend(peer);

    const peerQueue = new HybridPeerQueue();
    peerQueue.registerPeer(peer);

    const locks = new StreamLockManager();
    const readGateway = new PrimaryReadGateway(() => topology.getPrimary().reader);
    const executor = new MultiWriteExecutor({
      topology,
      locks,
      readGateway,
      versionTracker: new InMemoryVersionTracker(true),
      monotonicIds: new MonotonicIdAllocator(() => topology.getPrimary().reader),
      peerQueue,
    });

    // Launch 5 concurrent writes on the exact same streamKey & record id.
    await Promise.all([
      executor.commit(makeRecordBatch('b-1', 'counter', 1, { n: 1 })),
      executor.commit(makeRecordBatch('b-2', 'counter', 2, { n: 2 })),
      executor.commit(makeRecordBatch('b-3', 'counter', 3, { n: 3 })),
      locks.runExclusive(mainStreamKey, () =>
        executor.commit(makeRecordBatch('b-4', 'counter', 4, { n: 4 }), { lockHeld: true }),
      ),
      executor.commit(makeRecordBatch('b-5', 'counter', 5, { n: 5 })),
    ]);

    const drain = await executor.flushPeers({ timeoutMs: 2000 });
    assert.equal(drain.ok, true);

    const expectedOrder = ['b-1', 'b-2', 'b-3', 'b-4', 'b-5'];
    assert.deepEqual(primaryOrder, expectedOrder);
    assert.deepEqual(
      peer.appliedBatches.map((b) => b.batchId),
      expectedOrder,
    );
    assert.deepEqual(readGateway.cache.get(scopeA, 'docs', 'counter').value, { n: 5 });
    assert.deepEqual(peer.records.get('docs:counter').value, { n: 5 });

    await executor.close();
  });

  it('shares a single queue across multiple peers with slowest-peer minAckedSeq GC and zero-peer fast path', async () => {
    const queue = new HybridPeerQueue({ maxMemoryBytes: 512 });

    // Zero active peers -> zero memory footprint, headSeq and minAckedSeq advance immediately.
    await queue.enqueue(makeRecordBatch('no-peer-1', 'k', 1, { payload: 'x'.repeat(2000) }));
    assert.equal(queue.stats().headSeq, 1);
    assert.equal(queue.stats().minAckedSeq, 1);
    assert.equal(queue.stats().memoryEntries, 0);
    assert.equal(queue.stats().memoryBytes, 0);

    let releaseSlowPeer;
    const slowGate = new Promise((resolve) => {
      releaseSlowPeer = resolve;
    });
    const fastPeer = createMockBackend('fast');
    const slowPeer = createMockBackend('slow', {
      async onApply() {
        await slowGate;
      },
    });

    queue.registerPeer(fastPeer);
    queue.registerPeer(slowPeer);

    // Single oversized batch (> maxMemoryBytes=512) while queue is empty is exempted from eviction.
    await queue.enqueue(makeRecordBatch('big-1', 'k', 2, { payload: 'y'.repeat(1200) }));
    await waitUntil(() => queue.stats().peers.fast.cursor === 2);

    // Fast peer acked seq=2, but slow peer is still at seq=1, so minAckedSeq holds at 1!
    assert.equal(queue.stats().peers.fast.cursor, 2);
    assert.equal(queue.stats().peers.slow.cursor, 1);
    assert.equal(queue.stats().minAckedSeq, 1);
    assert.equal(queue.stats().memoryEntries, 1);
    assert.equal(queue.hasPeer('slow'), true, 'single oversized batch must not evict slow peer');

    // Release slow peer -> minAckedSeq advances to 2 and RAM is freed!
    releaseSlowPeer();
    const drain = await queue.drain({ timeoutMs: 2000 });
    assert.equal(drain.ok, true);
    assert.equal(queue.stats().minAckedSeq, 2);
    assert.equal(queue.stats().memoryEntries, 0);
    assert.equal(queue.stats().memoryBytes, 0);

    await queue.close();
  });

  it('transparently transitions memory -> spill -> memory and preserves binary blobs across disk segments', async () => {
    await withTempDir(async (tmpDir) => {
      const queueDir = path.join(tmpDir, '.queue');
      let peerDown = true;
      const peer = createMockBackend('p2', {
        async onApply() {
          if (peerDown) {
            throw new Error('ECONNRESET: transient network outage');
          }
        },
      });

      const queue = new HybridPeerQueue({
        queueDir,
        maxMemoryBytes: 1024,
        hardMemoryCapBytes: 16_384,
        segmentTargetBytes: 512,
        revertMemoryRatio: 0.5,
        maxRetryWindowMs: 5000,
        initialRetryDelayMs: 25,
        maxRetryDelayMs: 50,
      });
      queue.registerPeer(peer);

      // Enqueue enough batches with blobs while peer is transiently down to cross RAM watermark and rotate segments.
      const expectedBlob = new Uint8Array([1, 2, 3, 4, 250, 255]);
      for (let i = 1; i <= 10; i++) {
        await queue.enqueue(
          makeRecordBatch(`spill-${i}`, `k-${i}`, i, { data: 'a'.repeat(240), seq: i }, [
            {
              op: 'entity.put',
              entityType: 'prompt_capture',
              scope: scopeA,
              key: `cap-${i}`,
              state: { index: i },
              blobs: { payload: expectedBlob },
            },
          ]),
        );
      }

      await waitUntil(() => {
        const s = queue.stats();
        return s.mode === 'spill' && s.diskSegments >= 2 && s.memoryEntries === 0;
      });
      const spilledStats = queue.stats();
      assert.equal(spilledStats.mode, 'spill');
      assert.ok(
        spilledStats.diskSegments >= 2,
        `expected >= 2 disk segments, got ${spilledStats.diskSegments}`,
      );
      assert.ok(spilledStats.diskBytes > 0);
      assert.equal(spilledStats.memoryEntries, 0, 'spilled batches should be freed from RAM');

      const filesBeforeRecovery = await listNdjsonFiles(queueDir);
      assert.ok(filesBeforeRecovery.length >= 2, 'segment files must exist on disk');
      assert.ok(
        filesBeforeRecovery.every((filePath) =>
          path.basename(path.dirname(filePath)).startsWith('run-'),
        ),
        'segments must reside inside an exclusive per-run subdirectory',
      );

      // Peer recovers within retry window -> transparently reads from disk segments and catches up!
      peerDown = false;
      const drain = await queue.drain({ timeoutMs: 3000 });
      assert.equal(drain.ok, true);
      assert.equal(drain.peers.p2.status, 'drained');
      assert.equal(peer.appliedBatches.length, 10);
      assert.deepEqual(
        peer.appliedBatches.map((b) => b.batchId),
        Array.from({ length: 10 }, (_, idx) => `spill-${idx + 1}`),
      );
      // Verify binary blob fidelity round-tripped through NDJSON disk spill.
      const blobMutation = peer.appliedBatches[9].mutations[1];
      assert.equal(blobMutation.op, 'entity.put');
      assert.deepEqual(blobMutation.blobs.payload, expectedBlob);

      // All disk segments must be unlinked and queue must auto-revert to pure memory mode!
      const afterStats = queue.stats();
      assert.equal(afterStats.mode, 'memory');
      assert.equal(afterStats.diskSegments, 0);
      assert.equal(afterStats.diskBytes, 0);
      assert.equal(afterStats.memoryEntries, 0);
      const filesAfterRecovery = await listNdjsonFiles(queueDir);
      assert.deepEqual(filesAfterRecovery, []);

      await queue.close();
    });
  });

  it('never skips a batch on transient error, degrades peer to needs_rebuild after maxRetryWindowMs, unlinks segments, and reverts to memory', async () => {
    await withTempDir(async (tmpDir) => {
      const layoutPath = path.join(tmpDir, 'db.json');
      const queueDir = path.join(tmpDir, '.queue');

      const topology = new TopologyCoordinator(
        makeLayout('p1', [{ id: 'p1' }, { id: 'p2-failing' }]),
        { layoutPath },
      );
      await topology.save();

      const attemptedBatchIds = [];
      const failingPeer = createMockBackend('p2-failing', {
        async onApply(batch) {
          attemptedBatchIds.push(batch.batchId);
          throw new Error('SQLITE_BUSY: database is locked');
        },
      });
      topology.registerBackend(failingPeer);

      const queue = new HybridPeerQueue({
        queueDir,
        maxMemoryBytes: 800,
        segmentTargetBytes: 400,
        maxRetryWindowMs: 220,
        initialRetryDelayMs: 30,
        maxRetryDelayMs: 60,
        onPeerNeedsRebuild: async (peerId, reason) => {
          await topology.markNeedsRebuild(peerId, reason);
        },
      });
      queue.registerPeer(failingPeer);

      // Push enough batches to spill to disk while p2-failing keeps failing on batch 1.
      for (let i = 1; i <= 6; i++) {
        await queue.enqueue(makeRecordBatch(`retry-${i}`, `k-${i}`, i, { text: 'z'.repeat(250) }));
      }
      assert.equal(queue.stats().mode, 'spill');

      // Wait until retry window expires and peer is degraded.
      const drain = await queue.drain({ peerIds: ['p2-failing'], timeoutMs: 2000 });
      assert.equal(drain.ok, false);
      assert.equal(drain.peers['p2-failing'].status, 'degraded');

      // Strictly retried retry-1 only — NEVER skipped to retry-2!
      assert.ok(
        attemptedBatchIds.length >= 2,
        `expected multiple retries, got ${attemptedBatchIds.length}`,
      );
      assert.ok(
        attemptedBatchIds.every((id) => id === 'retry-1'),
        `must never skip failed batch, attempted: ${attemptedBatchIds.join(', ')}`,
      );

      // Cursor removed, minAckedSeq advanced to headSeq, segments unlinked, auto-reverted to memory!
      const stats = queue.stats();
      assert.equal(queue.hasPeer('p2-failing'), false);
      assert.equal(stats.minAckedSeq, 6);
      assert.equal(stats.diskSegments, 0);
      assert.equal(stats.diskBytes, 0);
      assert.equal(stats.mode, 'memory');

      const remainingFiles = await listNdjsonFiles(queueDir);
      assert.deepEqual(remainingFiles, []);

      // Verify db.json was atomically updated with needs_rebuild.
      const diskJson = JSON.parse(await readFile(layoutPath, 'utf8'));
      const peerRecord = diskJson.instances.find((inst) => inst.id === 'p2-failing');
      assert.equal(peerRecord.state, 'needs_rebuild');
      assert.match(peerRecord.error, /retry_window_exceeded/);
      assert.equal(topology.getActivePeers().length, 0);

      await queue.close();
    });
  });

  it('degrades slowest peer immediately when disk spill exceeds maxDiskBytes and reverts to memory', async () => {
    await withTempDir(async (tmpDir) => {
      const queueDir = path.join(tmpDir, '.queue');
      const degraded = [];

      let releaseStuck;
      const stuckGate = new Promise((r) => {
        releaseStuck = r;
      });
      const stuckPeer = createMockBackend('stuck', {
        async onApply() {
          await stuckGate;
        },
      });

      const queue = new HybridPeerQueue({
        queueDir,
        maxMemoryBytes: 500,
        hardMemoryCapBytes: 16_384,
        segmentTargetBytes: 300,
        maxDiskBytes: 1200,
        maxRetryWindowMs: 60_000,
        onPeerNeedsRebuild: (peerId, reason) => {
          degraded.push({ peerId, reason });
        },
      });
      queue.registerPeer(stuckPeer);

      for (let i = 1; i <= 8; i++) {
        await queue.enqueue(makeRecordBatch(`cap-${i}`, `k-${i}`, i, { blob: 'b'.repeat(300) }));
      }

      await waitUntil(() => degraded.length === 1 && !queue.hasPeer('stuck'));
      assert.equal(degraded.length, 1);
      assert.equal(degraded[0].peerId, 'stuck');
      assert.match(degraded[0].reason, /disk_spill_limit_exceeded/);
      assert.equal(queue.hasPeer('stuck'), false);
      assert.equal(queue.stats().mode, 'memory');
      assert.equal(queue.stats().diskSegments, 0);

      releaseStuck();
      await queue.close();
    });
  });

  it('degrades peer with 0 retries on permanent errors while healthy peers keep replicating', async () => {
    assert.equal(
      isPermanentPeerError(new ApplicationError('invalid_request', 'bad payload')),
      true,
    );
    assert.equal(isPermanentPeerError(new ApplicationError('conflict', 'rev mismatch')), true);
    assert.equal(isPermanentPeerError(new ApplicationError('forbidden', 'denied')), true);
    assert.equal(
      isPermanentPeerError(Object.assign(new Error('custom'), { permanent: true })),
      true,
    );
    assert.equal(
      isPermanentPeerError(new Error('SQLITE_CONSTRAINT: UNIQUE constraint failed')),
      true,
    );
    assert.equal(isPermanentPeerError(new Error('no such table: goals')), true);
    assert.equal(isPermanentPeerError(new Error('SQLITE_BUSY: database is locked')), false);
    assert.equal(isPermanentPeerError(new ApplicationError('unavailable', 'timeout')), false);

    await withTempDir(async (tmpDir) => {
      const layoutPath = path.join(tmpDir, 'db.json');
      const topology = new TopologyCoordinator(
        makeLayout('p1', [{ id: 'p1' }, { id: 'p-bad' }, { id: 'p-good' }]),
        { layoutPath },
      );
      await topology.save();

      let badAttempts = 0;
      const badPeer = createMockBackend('p-bad', {
        async onApply() {
          badAttempts++;
          throw new ApplicationError('invalid_request', 'schema_violation');
        },
      });
      const goodPeer = createMockBackend('p-good');
      topology.registerBackend(badPeer);
      topology.registerBackend(goodPeer);

      const queue = new HybridPeerQueue({
        maxRetryWindowMs: 60_000,
        onPeerNeedsRebuild: async (peerId, reason) => {
          await topology.markNeedsRebuild(peerId, reason);
        },
      });
      queue.registerPeer(badPeer);
      queue.registerPeer(goodPeer);

      await queue.enqueue(makeRecordBatch('perm-1', 'd1', 1, { v: 1 }));
      await queue.enqueue(makeRecordBatch('perm-2', 'd2', 1, { v: 2 }));

      const drainBad = await queue.drain({ peerIds: ['p-bad'], timeoutMs: 2000 });
      assert.equal(drainBad.peers['p-bad'].status, 'degraded');
      assert.equal(badAttempts, 1, 'permanent error must trigger 0 retries');

      const drainGood = await queue.drain({ peerIds: ['p-good'], timeoutMs: 2000 });
      assert.equal(drainGood.ok, true);
      assert.deepEqual(
        goodPeer.appliedBatches.map((b) => b.batchId),
        ['perm-1', 'perm-2'],
      );
      assert.equal(topology.getInstance('p-bad').state, 'needs_rebuild');
      assert.equal(topology.getInstance('p-good').state, 'active');

      await queue.close();
    });
  });

  it('coalesces queued batches into micro-batches via applyBatch when peer supportsBatchApply', async () => {
    let releaseFirst;
    const firstGate = new Promise((r) => {
      releaseFirst = r;
    });
    let callNum = 0;

    const batchPeer = createMockBackend('p-batch', {
      supportsBatchApply: true,
      async onApplyBatch() {
        callNum++;
        if (callNum === 1) {
          await firstGate;
        }
      },
    });

    const queue = new HybridPeerQueue({ maxBatchCount: 16 });
    queue.registerPeer(batchPeer);

    // Enqueue first batch (blocks worker inside call #1).
    await queue.enqueue(makeRecordBatch('mb-1', 'k', 1, { n: 1 }));
    await waitUntil(() => callNum === 1);

    // Queue 5 more batches while worker is busy -> worker should coalesce them in call #2!
    for (let i = 2; i <= 6; i++) {
      await queue.enqueue(makeRecordBatch(`mb-${i}`, 'k', i, { n: i }));
    }

    releaseFirst();
    const drain = await queue.drain({ timeoutMs: 2000 });
    assert.equal(drain.ok, true);
    assert.equal(batchPeer.appliedBatches.length, 6);
    assert.ok(
      batchPeer.applyBatchCalls.some((call) => call.length > 1),
      `expected coalesced micro-batch call, got: ${JSON.stringify(batchPeer.applyBatchCalls)}`,
    );
    assert.deepEqual(batchPeer.applyBatchCalls.flat(), [
      'mb-1',
      'mb-2',
      'mb-3',
      'mb-4',
      'mb-5',
      'mb-6',
    ]);

    await queue.close();
  });

  it('performs bounded drain on close(): local peer drains cleanly, hanging remote peer times out promptly, rejects new writes', async () => {
    await withTempDir(async (tmpDir) => {
      const layoutPath = path.join(tmpDir, 'db.json');
      const queueDir = path.join(tmpDir, '.queue');

      const primary = createMockBackend('p1');
      const localPeer = createMockBackend('p-local', {
        async onApply() {
          await sleep(25);
        },
      });
      const hangingRemotePeer = createMockBackend('p-remote', {
        async onApply() {
          // Intentionally never resolves (simulates dead network socket).
          await new Promise(() => {});
        },
      });

      const topology = new TopologyCoordinator(
        makeLayout('p1', [
          { id: 'p1' },
          { id: 'p-local', isRemote: false },
          { id: 'p-remote', isRemote: true },
        ]),
        { layoutPath },
      );
      await topology.save();
      topology.registerBackend(primary);
      topology.registerBackend(localPeer);
      topology.registerBackend(hangingRemotePeer);

      const peerQueue = new HybridPeerQueue({
        queueDir,
        defaultLocalDrainTimeoutMs: 500,
        defaultRemoteDrainTimeoutMs: 100,
      });
      peerQueue.registerPeer(localPeer, { isRemote: false });
      peerQueue.registerPeer(hangingRemotePeer, { isRemote: true });

      const executor = new MultiWriteExecutor({
        topology,
        locks: new StreamLockManager(),
        readGateway: new PrimaryReadGateway(() => topology.getPrimary().reader),
        versionTracker: new InMemoryVersionTracker(true),
        monotonicIds: new MonotonicIdAllocator(() => topology.getPrimary().reader),
        peerQueue,
      });

      await executor.commit(makeRecordBatch('close-1', 'k1', 1, { ok: true }));

      const closeStart = Date.now();
      const closeDrain = await executor.close({
        localTimeoutMs: 1000,
        remoteTimeoutMs: 120,
        markTimedOutNeedsRebuild: true,
      });
      const closeElapsedMs = Date.now() - closeStart;

      assert.ok(
        closeElapsedMs < 600,
        `close() must be bounded by remoteTimeoutMs, took ${closeElapsedMs}ms`,
      );
      assert.equal(closeDrain.ok, false);
      assert.equal(closeDrain.peers['p-local'].status, 'drained');
      assert.equal(closeDrain.peers['p-remote'].status, 'timed_out');
      assert.equal(localPeer.appliedBatches.length, 1);
      assert.equal(topology.getInstance('p-remote').state, 'needs_rebuild');
      assert.equal(primary.isClosed(), true);
      assert.equal(localPeer.isClosed(), true);
      assert.equal(hangingRemotePeer.isClosed(), true);

      // Any new write after close() must fail immediately with storage_closed.
      await assert.rejects(
        () => executor.commit(makeRecordBatch('after-close', 'k2', 1, { nope: true })),
        /storage_closed/,
      );
    });
  });

  it('switches Primary cleanly: drains target, clears cache/ids/versions, persists db.json, swaps peer set, and refuses needs_rebuild', async () => {
    await withTempDir(async (tmpDir) => {
      const layoutPath = path.join(tmpDir, 'db.json');

      const p1 = createMockBackend('p1', { initialMaxSeq: 10 });
      const p2 = createMockBackend('p2', { initialMaxSeq: 50 });
      const pBroken = createMockBackend('p-broken');

      const topology = new TopologyCoordinator(
        makeLayout('p1', [
          { id: 'p1', state: 'active' },
          { id: 'p2', state: 'active' },
          { id: 'p-broken', state: 'needs_rebuild' },
        ]),
        { layoutPath },
      );
      await topology.save();
      topology.registerBackend(p1);
      topology.registerBackend(p2);
      topology.registerBackend(pBroken);

      const peerQueue = new HybridPeerQueue();
      peerQueue.registerPeer(p2);

      const readGateway = new PrimaryReadGateway(() => topology.getPrimary().reader, {
        exclusive: true,
      });
      const versionTracker = new InMemoryVersionTracker(true);
      const monotonicIds = new MonotonicIdAllocator(() => topology.getPrimary().reader);

      const executor = new MultiWriteExecutor({
        topology,
        locks: new StreamLockManager(),
        readGateway,
        versionTracker,
        monotonicIds,
        peerQueue,
      });

      // Commit on p1, populate RecordCache, seed MonotonicIdAllocator, capture versions.
      await executor.commit(makeRecordBatch('sw-1', 'item-1', 1, { origin: 'p1' }));
      assert.equal(await monotonicIds.next('goal_progress'), 11);
      const versionsBefore = versionTracker.get(scopeA, 'alice');
      assert.equal(readGateway.cache.stats().entries, 1);

      // Refuses switching to a needs_rebuild peer!
      await assert.rejects(() => executor.switchPrimary('p-broken'), /needs_rebuild/);
      assert.equal(topology.getPrimaryId(), 'p1');

      // Switch primary to p2!
      const result = await executor.switchPrimary('p2', { timeoutMs: 2000 });
      assert.equal(result.switched, true);
      assert.equal(result.previousPrimaryId, 'p1');
      assert.equal(result.primaryStorageId, 'p2');
      assert.equal(topology.getPrimaryId(), 'p2');

      // Verify RecordCache cleared, MonotonicIdAllocator re-seeds from p2, VersionTracker reset.
      assert.equal(readGateway.cache.stats().entries, 0);
      assert.equal(monotonicIds.peek('goal_progress'), undefined);
      assert.equal(await monotonicIds.next('goal_progress'), 51);
      const versionsAfter = versionTracker.get(scopeA, 'alice');
      assert.notEqual(versionsAfter.goalsVersion, versionsBefore.goalsVersion);
      assert.notEqual(versionsAfter.tasksVersion, versionsBefore.tasksVersion);

      // Verify db.json persisted atomically on disk.
      const diskLayout = await TopologyCoordinator.loadLayout(layoutPath);
      assert.equal(diskLayout.primaryStorageId, 'p2');
      assert.equal(diskLayout.configRevision, result.configRevision);

      // Verify peer queue swapped: p2 removed as peer, p1 registered as peer!
      assert.equal(peerQueue.hasPeer('p2'), false);
      assert.equal(peerQueue.hasPeer('p1'), true);

      // Subsequent write commits to p2 (new Primary) and replicates asynchronously to p1!
      await executor.commit(makeRecordBatch('sw-2', 'item-2', 1, { origin: 'p2' }));
      const drainAfter = await executor.flushPeers({ timeoutMs: 2000 });
      assert.equal(drainAfter.ok, true);
      assert.equal(p2.records.get('docs:item-2').value.origin, 'p2');
      assert.equal(p1.records.get('docs:item-2').value.origin, 'p2');

      await executor.close();
    });
  });

  it('aborts switchPrimary without modifying db.json if peer drain times out, and enforces write-drain barrier', async () => {
    await withTempDir(async (tmpDir) => {
      const layoutPath = path.join(tmpDir, 'db.json');
      let releasePrimaryWrite;
      const primaryWriteStarted = new Promise((resolve) => {
        releasePrimaryWrite = resolve;
      });
      let unblockPrimaryWrite;
      const primaryWriteGate = new Promise((resolve) => {
        unblockPrimaryWrite = resolve;
      });

      let p1PrimaryWriteCount = 0;
      let p2PrimaryWriteCount = 0;
      const p1 = createMockBackend('p1', {
        async onApply(batch, applyOptions) {
          if (applyOptions?.enforceExpectedRevision) p1PrimaryWriteCount++;
          if (batch.batchId === 'inflight-1') {
            releasePrimaryWrite();
            await primaryWriteGate;
          }
        },
      });
      const p2 = createMockBackend('p2', {
        async onApply(_batch, applyOptions) {
          if (applyOptions?.enforceExpectedRevision) p2PrimaryWriteCount++;
          await sleep(15);
        },
      });
      const pStuck = createMockBackend('p-stuck', {
        async onApply() {
          await new Promise(() => {});
        },
      });

      const topology = new TopologyCoordinator(
        makeLayout('p1', [{ id: 'p1' }, { id: 'p2' }, { id: 'p-stuck' }]),
        { layoutPath },
      );
      await topology.save();
      topology.registerBackend(p1);
      topology.registerBackend(p2);
      topology.registerBackend(pStuck);

      const peerQueue = new HybridPeerQueue();
      peerQueue.registerPeer(p2);
      peerQueue.registerPeer(pStuck);

      const executor = new MultiWriteExecutor({
        topology,
        locks: new StreamLockManager(),
        readGateway: new PrimaryReadGateway(() => topology.getPrimary().reader),
        versionTracker: new InMemoryVersionTracker(true),
        monotonicIds: new MonotonicIdAllocator(() => topology.getPrimary().reader),
        peerQueue,
      });

      // 1. Start an in-flight write on p1, then initiate switchPrimary('p2') and a second write on another stream.
      const events = [];
      const inFlightPromise = executor
        .commit(makeRecordBatch('inflight-1', 'k1', 1, { step: 1 }))
        .then(() => events.push('inflight-done'));
      await primaryWriteStarted;

      const switchPromise = executor.switchPrimary('p2', { timeoutMs: 2000 }).then((res) => {
        events.push(`switched:${res.primaryStorageId}`);
        return res;
      });

      // Give switchPrimary a tick to enter pause() before launching queued write.
      await sleep(10);
      const otherStreamBatch = {
        batchId: 'after-switch',
        streamKey: agentStreamKey(scopeA, 'events'),
        committedAt: '2026-12-05T04:00:00.000Z',
        mutations: [
          {
            op: 'record.put',
            scope: scopeA,
            streamDomain: 'events',
            collection: 'events',
            id: 'ev-1',
            revision: 1,
            value: { after: true },
          },
        ],
      };
      const queuedWritePromise = executor.commit(otherStreamBatch).then(() => {
        events.push(`queued-write-primary:${topology.getPrimaryId()}`);
      });

      unblockPrimaryWrite();
      await Promise.all([inFlightPromise, switchPromise, queuedWritePromise]);

      // In-flight write finished BEFORE switch; queued write waited and hit the NEW primary (p2)!
      assert.deepEqual(events, ['inflight-done', 'switched:p2', 'queued-write-primary:p2']);
      assert.equal(p1PrimaryWriteCount, 1, 'queued write must not commit to old primary p1');
      assert.equal(p2PrimaryWriteCount, 1, 'queued write must commit to new primary p2');

      // 2. Now attempt switching to p-stuck (whose drain times out) -> must abort cleanly!
      const revBefore = topology.configRevision;
      await assert.rejects(() => executor.switchPrimary('p-stuck', { timeoutMs: 80 }), /timed_out/);
      assert.equal(topology.getPrimaryId(), 'p2');
      assert.equal(topology.configRevision, revBefore);
      const diskLayout = await TopologyCoordinator.loadLayout(layoutPath);
      assert.equal(diskLayout.primaryStorageId, 'p2');
      assert.equal(diskLayout.configRevision, revBefore);

      await executor.close({ localTimeoutMs: 500, remoteTimeoutMs: 50 });
    });
  });

  it('resolves cold-start and legacyV1 startup policies and enforces CAS on updateInstanceState', async () => {
    assert.equal(resolveStartupAction({ hasLayout: true, hasLegacyV1: false }), 'load_layout');
    assert.equal(
      resolveStartupAction({ hasLayout: true, hasLegacyV1: true, legacyV1Policy: 'fail' }),
      'load_layout',
    );
    assert.equal(resolveStartupAction({ hasLayout: false, hasLegacyV1: false }), 'init_empty');
    assert.equal(
      resolveStartupAction({ hasLayout: false, hasLegacyV1: true, legacyV1Policy: 'migrate' }),
      'migrate_v1',
    );
    assert.equal(
      resolveStartupAction({ hasLayout: false, hasLegacyV1: true, legacyV1Policy: 'ignore' }),
      'open_v1',
    );
    assert.equal(
      resolveStartupAction({ hasLayout: false, hasLegacyV1: true, legacyV1Policy: 'fail' }),
      'fail_v1',
    );
    assert.equal(
      resolveStartupAction({ hasLayout: false, hasLegacyV1: true }),
      'migrate_v1',
      'omitted legacyV1Policy must default to migrate',
    );

    await withTempDir(async (tmpDir) => {
      const layoutPath = path.join(tmpDir, 'db.json');
      const coordinator = await TopologyCoordinator.load({
        layoutPath,
        initialLayout: makeLayout('p1', [{ id: 'p1' }, { id: 'p2', state: 'provisioning' }]),
        persistInitialLayout: true,
      });

      assert.equal(coordinator.configRevision, 1);
      // Stale expectedRevision fails with conflict
      await assert.rejects(
        () => coordinator.updateInstanceState('p2', 999, 'syncing'),
        (err) => err instanceof ApplicationError && err.code === 'conflict',
      );

      const updated = await coordinator.updateInstanceState('p2', 1, 'retiring', {
        retireAt: 1700000000000,
        cleanupAt: 1700259200000,
      });
      assert.equal(updated.state, 'retiring');
      assert.equal(updated.retireAt, 1700000000000);
      assert.equal(updated.cleanupAt, 1700259200000);
      assert.equal(coordinator.configRevision, 2);

      // Reload from disk confirms atomic persistence.
      const reloaded = await TopologyCoordinator.load({ layoutPath });
      assert.equal(reloaded.configRevision, 2);
      assert.equal(reloaded.getInstance('p2').state, 'retiring');
      assert.equal(reloaded.getInstance('p2').retireAt, 1700000000000);
    });
  });

  it('rejects stale peer promotion when target peer is missing from HybridPeerQueue', async () => {
    await withTempDir(async (tmpDir) => {
      const layoutPath = path.join(tmpDir, 'db.json');
      const p1 = createMockBackend('p1');
      const p2 = createMockBackend('p2');

      const topology = new TopologyCoordinator(makeLayout('p1', [{ id: 'p1' }, { id: 'p2' }]), {
        layoutPath,
      });
      await topology.save();
      topology.registerBackend(p1);
      topology.registerBackend(p2);

      // p2 is deliberately NOT registered in peerQueue (e.g., stale/unregistered peer).
      const peerQueue = new HybridPeerQueue();
      const executor = new MultiWriteExecutor({
        topology,
        locks: new StreamLockManager(),
        readGateway: new PrimaryReadGateway(() => topology.getPrimary().reader),
        versionTracker: new InMemoryVersionTracker(true),
        monotonicIds: new MonotonicIdAllocator(() => topology.getPrimary().reader),
        peerQueue,
      });

      await executor.commit(makeRecordBatch('stale-1', 'k1', 1, { ok: true }));

      await assert.rejects(
        () => executor.switchPrimary('p2', { timeoutMs: 500 }),
        /not registered in replication queue/,
      );
      assert.equal(topology.getPrimaryId(), 'p1');
      const diskLayout = await TopologyCoordinator.loadLayout(layoutPath);
      assert.equal(diskLayout.primaryStorageId, 'p1');

      await executor.close();
    });
  });

  it('serializes concurrent switchPrimary calls without dropping active peer workers and coordinates with close()', async () => {
    await withTempDir(async (tmpDir) => {
      const layoutPath = path.join(tmpDir, 'db.json');
      const p1 = createMockBackend('p1', {
        async onApply() {
          await sleep(15);
        },
      });
      const p2 = createMockBackend('p2', {
        async onApply() {
          await sleep(20);
        },
      });
      const p3 = createMockBackend('p3', {
        async onApply() {
          await sleep(15);
        },
      });

      const topology = new TopologyCoordinator(
        makeLayout('p1', [{ id: 'p1' }, { id: 'p2' }, { id: 'p3' }]),
        { layoutPath },
      );
      await topology.save();
      topology.registerBackend(p1);
      topology.registerBackend(p2);
      topology.registerBackend(p3);

      const peerQueue = new HybridPeerQueue();
      peerQueue.registerPeer(p2);
      peerQueue.registerPeer(p3);

      const executor = new MultiWriteExecutor({
        topology,
        locks: new StreamLockManager(),
        readGateway: new PrimaryReadGateway(() => topology.getPrimary().reader),
        versionTracker: new InMemoryVersionTracker(true),
        monotonicIds: new MonotonicIdAllocator(() => topology.getPrimary().reader),
        peerQueue,
      });

      await executor.commit(makeRecordBatch('init-1', 'k1', 1, { v: 1 }));

      // Launch concurrent A->B and A->C switches: they must execute serially (A->B then B->C).
      const [res1, res2] = await Promise.all([
        executor.switchPrimary('p2', { timeoutMs: 2000 }),
        executor.switchPrimary('p3', { timeoutMs: 2000 }),
      ]);

      assert.equal(res1.previousPrimaryId, 'p1');
      assert.equal(res1.primaryStorageId, 'p2');
      assert.equal(res2.previousPrimaryId, 'p2');
      assert.equal(res2.primaryStorageId, 'p3');
      assert.equal(topology.getPrimaryId(), 'p3');

      // Neither p1 nor p2 was dropped from peerQueue; p3 is primary so it is not in peerQueue.
      assert.equal(peerQueue.hasPeer('p3'), false);
      assert.equal(peerQueue.hasPeer('p1'), true);
      assert.equal(peerQueue.hasPeer('p2'), true);

      // Write on new primary p3 replicates to BOTH p1 and p2.
      await executor.commit(makeRecordBatch('after-chain', 'k2', 1, { v: 2 }));
      const drain = await executor.flushPeers({ timeoutMs: 2000 });
      assert.equal(drain.ok, true);
      assert.equal(p1.records.get('docs:k2').value.v, 2);
      assert.equal(p2.records.get('docs:k2').value.v, 2);

      // Concurrent switchPrimary after close() must reject with storage_closed.
      await executor.close();
      await assert.rejects(() => executor.switchPrimary('p1'), /storage_closed/);
    });
  });

  it('uses exclusive per-run spill directory, cleans stale run-* dirs, and degrades peer on corrupted/truncated segment read', async () => {
    await withTempDir(async (tmpDir) => {
      const queueDir = path.join(tmpDir, '.queue');
      const staleDir = path.join(queueDir, 'run-stale-crash');
      await mkdir(staleDir, { recursive: true });
      await writeFile(path.join(staleDir, 'seg-1.ndjson'), 'corrupted-prior-run\n', 'utf8');

      let peerDown = true;
      const degraded = [];
      const peer = createMockBackend('p-corrupt', {
        async onApply() {
          if (peerDown) throw new Error('ECONNRESET: transient');
        },
      });

      const queue = new HybridPeerQueue({
        queueDir,
        maxMemoryBytes: 600,
        hardMemoryCapBytes: 16_384,
        segmentTargetBytes: 400,
        maxRetryWindowMs: 5000,
        initialRetryDelayMs: 20,
        maxRetryDelayMs: 40,
        onPeerNeedsRebuild: (peerId, reason) => {
          degraded.push({ peerId, reason });
        },
      });
      queue.registerPeer(peer);

      for (let i = 1; i <= 5; i++) {
        await queue.enqueue(makeRecordBatch(`seg-${i}`, `k-${i}`, i, { payload: 'x'.repeat(250) }));
      }
      assert.equal(queue.stats().mode, 'spill');
      await waitUntil(
        async () =>
          (await listNdjsonFiles(queueDir)).length >= 1 && queue.stats().memoryEntries === 0,
      );

      // Stale run directory from previous unclean exit must be cleaned up.
      const subdirs = await readdir(queueDir);
      assert.equal(subdirs.includes('run-stale-crash'), false);
      assert.equal(subdirs.length, 1);
      assert.ok(subdirs[0].startsWith('run-'));

      // Truncate the first spilled segment to simulate on-disk corruption.
      const segFiles = (await listNdjsonFiles(queueDir)).sort();
      assert.ok(segFiles.length >= 1);
      await truncate(segFiles[0], 10);

      // Re-enable peer -> read verifies byte-length & degrades peer instead of silently acking!
      peerDown = false;
      const drain = await queue.drain({ peerIds: ['p-corrupt'], timeoutMs: 2000 });
      assert.equal(drain.ok, false);
      assert.equal(drain.peers['p-corrupt'].status, 'degraded');
      assert.equal(degraded.length, 1);
      assert.match(degraded[0].reason, /queue_read_error/);

      await queue.close();
    });
  });

  it('never rejects committed Primary commit() on post-commit spill I/O failure and degrades lagging peers', async () => {
    await withTempDir(async (tmpDir) => {
      // Create a regular file where queueDir wants to be a directory -> mkdir/append fails with ENOTDIR/EEXIST!
      const blockedQueueDir = path.join(tmpDir, 'not-a-dir');
      await writeFile(blockedQueueDir, 'blocker', 'utf8');

      const primary = createMockBackend('p1');
      let releaseStuck;
      const stuckGate = new Promise((r) => {
        releaseStuck = r;
      });
      const stuckPeer = createMockBackend('p-lagging', {
        async onApply() {
          await stuckGate;
        },
      });

      const topology = new TopologyCoordinator(
        makeLayout('p1', [{ id: 'p1' }, { id: 'p-lagging' }]),
      );
      topology.registerBackend(primary);
      topology.registerBackend(stuckPeer);

      const peerQueue = new HybridPeerQueue({
        queueDir: blockedQueueDir,
        maxMemoryBytes: 500,
        maxRetryWindowMs: 60_000,
        onPeerNeedsRebuild: async (peerId, reason) => {
          await topology.markNeedsRebuild(peerId, reason);
        },
      });
      peerQueue.registerPeer(stuckPeer);

      const executor = new MultiWriteExecutor({
        topology,
        locks: new StreamLockManager(),
        readGateway: new PrimaryReadGateway(() => topology.getPrimary().reader),
        versionTracker: new InMemoryVersionTracker(true),
        monotonicIds: new MonotonicIdAllocator(() => topology.getPrimary().reader),
        peerQueue,
      });

      // Trigger spill failure by exceeding maxMemoryBytes and hardMemoryCapBytes while p-lagging is stuck.
      for (let i = 1; i <= 2; i++) {
        await executor.commit(makeRecordBatch(`io-${i}`, `k-${i}`, i, { data: 'd'.repeat(300) }));
      }
      await sleep(20);
      for (let i = 3; i <= 4; i++) {
        await executor.commit(makeRecordBatch(`io-${i}`, `k-${i}`, i, { data: 'd'.repeat(300) }));
      }

      await waitUntil(
        () => !peerQueue.hasPeer('p-lagging') && peerQueue.stats().memoryEntries === 0,
      );
      // All 4 commits succeeded on Primary, lagging peer was degraded, and memory was freed!
      assert.equal(primary.appliedBatches.length, 4);
      assert.equal(topology.getInstance('p-lagging').state, 'needs_rebuild');
      assert.match(topology.getInstance('p-lagging').error, /spill_io_error/);
      assert.equal(peerQueue.hasPeer('p-lagging'), false);
      assert.equal(peerQueue.stats().memoryEntries, 0);

      releaseStuck();
      await executor.close();
    });
  });

  it('defaults markTimedOutNeedsRebuild=true on close() and propagates markNeedsRebuild persistence errors without deleting queue', async () => {
    await withTempDir(async (tmpDir) => {
      const queueDir = path.join(tmpDir, '.queue');
      const primary = createMockBackend('p1');
      const hangingPeer = createMockBackend('p-hang', {
        async onApply() {
          await new Promise(() => {});
        },
      });

      // Part 1: default markTimedOutNeedsRebuild=true (option omitted) marks timed-out peer needs_rebuild.
      const layoutPath = path.join(tmpDir, 'db.json');
      const topology1 = new TopologyCoordinator(
        makeLayout('p1', [{ id: 'p1' }, { id: 'p-hang' }]),
        { layoutPath },
      );
      await topology1.save();
      topology1.registerBackend(primary);
      topology1.registerBackend(hangingPeer);

      const queue1 = new HybridPeerQueue({ defaultLocalDrainTimeoutMs: 60 });
      queue1.registerPeer(hangingPeer);
      const exec1 = new MultiWriteExecutor({
        topology: topology1,
        locks: new StreamLockManager(),
        readGateway: new PrimaryReadGateway(() => topology1.getPrimary().reader),
        versionTracker: new InMemoryVersionTracker(true),
        monotonicIds: new MonotonicIdAllocator(() => topology1.getPrimary().reader),
        peerQueue: queue1,
      });

      await exec1.commit(makeRecordBatch('def-1', 'k1', 1, { ok: true }));
      const drain1 = await exec1.close({ localTimeoutMs: 60 });
      assert.equal(drain1.peers['p-hang'].status, 'timed_out');
      assert.equal(topology1.getInstance('p-hang').state, 'needs_rebuild');
      const persisted1 = await TopologyCoordinator.loadLayout(layoutPath);
      assert.equal(persisted1.instances.find((i) => i.id === 'p-hang').state, 'needs_rebuild');

      // Part 2: persistence error in markNeedsRebuild propagates, closes backends, and preserves spill files.
      const primary2 = createMockBackend('p1');
      const hangingPeer2 = createMockBackend('p-hang', {
        async onApply() {
          await new Promise(() => {});
        },
      });
      const topology2 = new TopologyCoordinator(makeLayout('p1', [{ id: 'p1' }, { id: 'p-hang' }]));
      topology2.registerBackend(primary2);
      topology2.registerBackend(hangingPeer2);
      topology2.markNeedsRebuild = async () => {
        throw new Error('disk_full_db_json_write_failed');
      };

      const queue2 = new HybridPeerQueue({
        queueDir,
        maxMemoryBytes: 400,
        hardMemoryCapBytes: 16_384,
        segmentTargetBytes: 300,
        defaultLocalDrainTimeoutMs: 60,
      });
      queue2.registerPeer(hangingPeer2);
      const exec2 = new MultiWriteExecutor({
        topology: topology2,
        locks: new StreamLockManager(),
        readGateway: new PrimaryReadGateway(() => topology2.getPrimary().reader),
        versionTracker: new InMemoryVersionTracker(true),
        monotonicIds: new MonotonicIdAllocator(() => topology2.getPrimary().reader),
        peerQueue: queue2,
      });

      for (let i = 1; i <= 4; i++) {
        await exec2.commit(makeRecordBatch(`sp-${i}`, `k-${i}`, i, { text: 'q'.repeat(250) }));
      }
      await waitUntil(async () => (await listNdjsonFiles(queueDir)).length >= 1);
      assert.ok((await listNdjsonFiles(queueDir)).length >= 1);

      await assert.rejects(
        () => exec2.close({ localTimeoutMs: 60 }),
        /disk_full_db_json_write_failed/,
      );
      assert.equal(primary2.isClosed(), true);
      assert.equal(hangingPeer2.isClosed(), true);
      assert.ok(
        (await listNdjsonFiles(queueDir)).length >= 1,
        'spill files must NOT be silently deleted when persisting needs_rebuild fails',
      );
    });
  });

  it('catches hung peers via applyTimeoutMs without concurrent retries, quarantines unsettled calls, and releases on settlement', async () => {
    const degraded = [];
    const resolvers = [];
    let attempts = 0;

    const hungPeer = createMockBackend('p-hung', {
      async onApply() {
        attempts += 1;
        await new Promise((resolve) => {
          resolvers.push(resolve);
        });
      },
    });

    const queue = new HybridPeerQueue({
      applyTimeoutMs: 45,
      maxRetryWindowMs: 130,
      initialRetryDelayMs: 15,
      maxRetryDelayMs: 30,
      onPeerNeedsRebuild: (peerId, reason) => {
        degraded.push({ peerId, reason });
      },
    });
    queue.registerPeer(hungPeer);

    const startedAt = Date.now();
    await queue.enqueue(makeRecordBatch('hung-1', 'k1', 1, { v: 1 }));

    const drain = await queue.drain({ peerIds: ['p-hung'], timeoutMs: 2000 });
    const elapsedMs = Date.now() - startedAt;

    assert.equal(drain.ok, false);
    assert.equal(drain.peers['p-hung'].status, 'degraded');
    assert.equal(
      attempts,
      1,
      `timed-out apply MUST NOT spawn concurrent retries (got ${attempts})`,
    );
    assert.ok(
      elapsedMs < 1000,
      `hung peer should degrade promptly on timeout (took ${elapsedMs}ms)`,
    );
    assert.equal(degraded.length, 1);
    assert.match(degraded[0].reason, /peer_apply_timeout/);
    assert.equal(queue.hasPeer('p-hung'), false);
    assert.equal(queue.isPeerQuarantined('p-hung'), true);

    // Re-registering the quarantined peer while its timed-out call is still in flight MUST fail.
    assert.throws(
      () => queue.registerPeer(hungPeer),
      (err) =>
        err instanceof ApplicationError &&
        err.code === 'unavailable' &&
        /peer_apply_in_flight/.test(err.message),
    );

    // Late settlement of all hung promises after degradation releases quarantine without corrupting state.
    for (const resolve of resolvers) resolve();
    await sleep(20);
    assert.equal(queue.hasPeer('p-hung'), false);
    assert.equal(queue.isPeerQuarantined('p-hung'), false);

    await queue.close();
  });

  it('validates registerPeer startSeq bounds and isolates caller mutations after commit()', async () => {
    const primary = createMockBackend('p1');
    let releasePeer;
    const peerGate = new Promise((r) => {
      releasePeer = r;
    });
    const peer = createMockBackend('p2', {
      async onApply() {
        await peerGate;
      },
    });

    const topology = new TopologyCoordinator(makeLayout('p1', [{ id: 'p1' }, { id: 'p2' }]));
    topology.registerBackend(primary);
    topology.registerBackend(peer);

    const peerQueue = new HybridPeerQueue();
    // Invalid startSeq (> headSeq or negative) rejected before registration.
    assert.throws(() => peerQueue.registerPeer(peer, { startSeq: 1 }), RangeError);
    assert.throws(() => peerQueue.registerPeer(peer, { startSeq: -1 }), RangeError);
    assert.throws(() => peerQueue.registerPeer(peer, { startSeq: 1.5 }), RangeError);

    // Zero-peer enqueue advances headSeq & minAckedSeq -> startSeq < headSeq rejected because backlog not retained.
    await peerQueue.enqueue(makeRecordBatch('z-1', 'z', 1, { v: 1 }));
    assert.throws(() => peerQueue.registerPeer(peer, { startSeq: 0 }), RangeError);

    peerQueue.registerPeer(peer, { startSeq: 1 });

    const readGateway = new PrimaryReadGateway(() => topology.getPrimary().reader);
    const executor = new MultiWriteExecutor({
      topology,
      locks: new StreamLockManager(),
      readGateway,
      versionTracker: new InMemoryVersionTracker(true),
      monotonicIds: new MonotonicIdAllocator(() => topology.getPrimary().reader),
      peerQueue,
    });

    const mutablePayload = { nested: { status: 'committed' } };
    const mutableBlob = new Uint8Array([1, 2, 3, 4]);
    const batch = makeRecordBatch('mut-1', 'doc-mut', 1, mutablePayload, [
      {
        op: 'entity.put',
        entityType: 'prompt_capture',
        scope: scopeA,
        key: 'cap-mut',
        state: { label: 'orig' },
        blobs: { body: mutableBlob },
      },
    ]);

    await executor.commit(batch);

    // Mutate caller-owned objects after commit() returns (while batch is still queued for peer!).
    mutablePayload.nested.status = 'corrupted';
    mutableBlob[0] = 99;
    batch.mutations[1].state.label = 'corrupted';

    releasePeer();
    const drain = await executor.flushPeers({ timeoutMs: 2000 });
    assert.equal(drain.ok, true);

    assert.deepEqual(readGateway.cache.get(scopeA, 'docs', 'doc-mut').value, {
      nested: { status: 'committed' },
    });
    assert.deepEqual(peer.records.get('docs:doc-mut').value, {
      nested: { status: 'committed' },
    });
    const peerEntityPut = peer.appliedBatches[0].mutations[1];
    assert.equal(peerEntityPut.state.label, 'orig');
    assert.deepEqual(peerEntityPut.blobs.body, new Uint8Array([1, 2, 3, 4]));

    await executor.close();
  });

  it('keeps enqueue() O(1) non-blocking when disk spill I/O is slow and completes spill asynchronously', async () => {
    await withTempDir(async (tmpDir) => {
      const queueDir = path.join(tmpDir, '.queue');
      let releasePeer;
      const peerGate = new Promise((r) => {
        releasePeer = r;
      });
      const slowPeer = createMockBackend('p-slow', {
        async onApply() {
          await peerGate;
        },
      });

      let spillCalls = 0;
      const queue = new HybridPeerQueue({
        queueDir,
        maxMemoryBytes: 500,
        hardMemoryCapBytes: 16_384,
        segmentTargetBytes: 1024,
        appendSpillFile: async (filePath, payload) => {
          spillCalls += 1;
          await sleep(140);
          await mkdir(path.dirname(filePath), { recursive: true });
          await writeFile(filePath, payload, { flag: 'a' });
        },
      });
      queue.registerPeer(slowPeer);

      const startedAt = Date.now();
      for (let i = 1; i <= 6; i++) {
        await queue.enqueue(makeRecordBatch(`nb-${i}`, `k-${i}`, i, { text: 'm'.repeat(250) }));
      }
      const enqueueElapsedMs = Date.now() - startedAt;

      assert.ok(
        enqueueElapsedMs < 80,
        `enqueue() must return in O(1) without awaiting slow disk spill (took ${enqueueElapsedMs}ms)`,
      );
      assert.equal(queue.stats().mode, 'spill');

      await waitUntil(
        () =>
          spillCalls >= 1 && queue.stats().diskSegments >= 1 && queue.stats().memoryEntries === 0,
      );

      releasePeer();
      const drain = await queue.drain({ timeoutMs: 3000 });
      assert.equal(drain.ok, true);
      assert.equal(slowPeer.appliedBatches.length, 6);
      await queue.close();
    });
  });

  it('seals active segment on transient spill failure without corrupting offsets or degrading caught-up peers', async () => {
    await withTempDir(async (tmpDir) => {
      const queueDir = path.join(tmpDir, '.queue');
      let releaseSlow;
      const slowGate = new Promise((r) => {
        releaseSlow = r;
      });
      const fastPeer = createMockBackend('p-fast');
      const slowPeer = createMockBackend('p-slow', {
        async onApply() {
          await slowGate;
        },
      });

      const degraded = [];
      const writtenPaths = [];
      let callCount = 0;
      let shouldFailNext = false;

      const queue = new HybridPeerQueue({
        queueDir,
        maxMemoryBytes: 500,
        hardMemoryCapBytes: 8_000,
        segmentTargetBytes: 4_096,
        initialRetryDelayMs: 25,
        maxRetryDelayMs: 50,
        onPeerNeedsRebuild: (peerId, reason) => {
          degraded.push({ peerId, reason });
        },
        appendSpillFile: async (filePath, payload) => {
          callCount += 1;
          writtenPaths.push(filePath);
          await mkdir(path.dirname(filePath), { recursive: true });
          if (shouldFailNext) {
            shouldFailNext = false;
            // Simulate partial corrupt append before ENOSPC error!
            await writeFile(filePath, payload.slice(0, 12), { flag: 'a' });
            throw new Error('ENOSPC: no space left on device');
          }
          await writeFile(filePath, payload, { flag: 'a' });
        },
      });
      queue.registerPeer(fastPeer);
      queue.registerPeer(slowPeer);

      // Spill initial batches into segment #1.
      for (let i = 1; i <= 3; i++) {
        await queue.enqueue(makeRecordBatch(`seal-${i}`, `k-${i}`, i, { body: 'a'.repeat(240) }));
      }
      await waitUntil(() => queue.stats().diskSegments === 1 && queue.stats().memoryEntries === 0);
      const firstSegmentPath = writtenPaths[0];
      assert.ok(firstSegmentPath);

      // Inject a single transient ENOSPC failure on the next append to segment #1.
      shouldFailNext = true;
      await queue.enqueue(makeRecordBatch('seal-4', 'k-4', 4, { body: 'b'.repeat(240) }));
      await queue.enqueue(makeRecordBatch('seal-5', 'k-5', 5, { body: 'c'.repeat(240) }));

      // Wait for retry to seal segment #1 and open a fresh segment #2 cleanly!
      await waitUntil(() => queue.stats().diskSegments === 2 && queue.stats().memoryEntries === 0);
      assert.equal(
        degraded.length,
        0,
        'single transient spill error under hard cap must not degrade peers',
      );
      assert.equal(queue.hasPeer('p-fast'), true);
      assert.equal(queue.hasPeer('p-slow'), true);

      const distinctPaths = [...new Set(writtenPaths)];
      assert.equal(
        distinctPaths.length,
        2,
        `failed append must seal old segment and open fresh segment, paths=${JSON.stringify(writtenPaths)}`,
      );
      assert.ok(callCount >= 3);

      // Unblock slowPeer -> must read all 5 batches intact across BOTH sealed segment #1 and segment #2!
      releaseSlow();
      const drain = await queue.drain({ timeoutMs: 3000 });
      assert.equal(drain.ok, true);
      assert.deepEqual(
        slowPeer.appliedBatches.map((b) => b.batchId),
        ['seal-1', 'seal-2', 'seal-3', 'seal-4', 'seal-5'],
      );
      assert.deepEqual(
        fastPeer.appliedBatches.map((b) => b.batchId),
        ['seal-1', 'seal-2', 'seal-3', 'seal-4', 'seal-5'],
      );
      await queue.close();
    });
  });

  it('degrades only lagging peers (not caught-up peers) when spill fails and RAM crosses hardMemoryCapBytes', async () => {
    await withTempDir(async (tmpDir) => {
      const queueDir = path.join(tmpDir, '.queue');
      let releaseSlow;
      const slowGate = new Promise((r) => {
        releaseSlow = r;
      });
      const fastPeer = createMockBackend('p-fast');
      const slowPeer = createMockBackend('p-slow', {
        async onApply() {
          await slowGate;
        },
      });

      const degraded = [];
      const queue = new HybridPeerQueue({
        queueDir,
        maxMemoryBytes: 500,
        hardMemoryCapBytes: 1200,
        initialRetryDelayMs: 20,
        maxRetryDelayMs: 40,
        onPeerNeedsRebuild: (peerId, reason) => {
          degraded.push({ peerId, reason });
        },
        appendSpillFile: async () => {
          throw new Error('EIO: persistent disk failure');
        },
      });
      queue.registerPeer(fastPeer);
      queue.registerPeer(slowPeer);

      for (let i = 1; i <= 5; i++) {
        await queue.enqueue(makeRecordBatch(`hard-${i}`, `k-${i}`, i, { body: 'x'.repeat(300) }));
        await waitUntil(() => queue.stats().peers['p-fast']?.cursor === i);
      }
      await waitUntil(() => queue.stats().peers['p-fast']?.cursor === 5);
      await waitUntil(() => !queue.hasPeer('p-slow'));

      assert.deepEqual(
        degraded.map((d) => d.peerId),
        ['p-slow'],
        'must degrade ONLY the lagging peer holding back GC, never the caught-up peer',
      );
      assert.equal(queue.hasPeer('p-fast'), true);
      assert.equal(queue.stats().memoryEntries, 0);

      releaseSlow();
      await queue.close();
    });
  });

  it('invokes onDirtyStateChange(true) once per idle epoch and onDirtyStateChange(false) on idle drain or clean close', async () => {
    const events = [];
    const peer = createMockBackend('p-dirty');
    const queue = new HybridPeerQueue({
      dirtyClearDelayMs: 40,
      onDirtyStateChange: (dirty) => {
        events.push(dirty);
      },
    });

    // Zero peers -> never marks dirty.
    await queue.enqueue(makeRecordBatch('d-0', 'k0', 1, { v: 0 }));
    assert.deepEqual(events, []);

    queue.registerPeer(peer);
    await queue.enqueue(makeRecordBatch('d-1', 'k1', 1, { v: 1 }));
    await queue.enqueue(makeRecordBatch('d-2', 'k2', 1, { v: 2 }));
    await queue.enqueue(makeRecordBatch('d-3', 'k3', 1, { v: 3 }));
    assert.deepEqual(events, [true], 'must emit dirty=true only once on empty->non-empty');

    const drain = await queue.drain({ timeoutMs: 2000 });
    assert.equal(drain.ok, true);
    await waitUntil(() => events.length === 2);
    assert.deepEqual(events, [true, false], 'must emit dirty=false after idle delay');

    // Second epoch: close() immediately clears dirty=false when all active peers are caught up.
    await queue.enqueue(makeRecordBatch('d-4', 'k4', 1, { v: 4 }));
    assert.deepEqual(events, [true, false, true]);
    await queue.drain({ timeoutMs: 2000 });
    await queue.close();
    assert.deepEqual(events, [true, false, true, false]);
  });

  it('isolates post-commit readGateway and peerQueue errors after Primary commit succeeds', async () => {
    const primary = createMockBackend('p1');
    const peer = createMockBackend('p2');
    const topology = new TopologyCoordinator(makeLayout('p1', [{ id: 'p1' }, { id: 'p2' }]));
    topology.registerBackend(primary);
    topology.registerBackend(peer);

    const readGateway = new PrimaryReadGateway(() => topology.getPrimary().reader);
    const peerQueue = new HybridPeerQueue();
    peerQueue.registerPeer(peer);

    const executor = new MultiWriteExecutor({
      topology,
      locks: new StreamLockManager(),
      readGateway,
      versionTracker: new InMemoryVersionTracker(true),
      monotonicIds: new MonotonicIdAllocator(() => topology.getPrimary().reader),
      peerQueue,
    });

    // Seed cache with initial value.
    await executor.commit(makeRecordBatch('iso-1', 'doc-1', 1, { v: 1 }));
    await executor.flushPeers({ timeoutMs: 2000 });
    assert.equal(readGateway.cache.stats().entries, 1);

    // 1. Simulated readGateway.applyBatch failure: commit MUST resolve and clear stale cache.
    const origApplyBatch = readGateway.applyBatch.bind(readGateway);
    readGateway.applyBatch = () => {
      throw new Error('simulated_cache_corruption');
    };
    await executor.commit(makeRecordBatch('iso-2', 'doc-1', 2, { v: 2 }));
    assert.equal(
      readGateway.cache.stats().entries,
      0,
      'stale cache must be cleared on applyBatch throw',
    );
    assert.deepEqual((await readGateway.getRecord(scopeA, 'docs', 'doc-1')).value, { v: 2 });
    readGateway.applyBatch = origApplyBatch;

    // 2. Simulated peerQueue.enqueue failure: commit MUST resolve and degrade active peers.
    peerQueue.enqueue = async () => {
      throw new Error('simulated_queue_boom');
    };
    await executor.commit(makeRecordBatch('iso-3', 'doc-1', 3, { v: 3 }));
    assert.equal(primary.records.get('docs:doc-1').value.v, 3);
    assert.equal(topology.getInstance('p2').state, 'needs_rebuild');
    assert.match(topology.getInstance('p2').error, /post_commit_enqueue_failed/);
    assert.equal(peerQueue.hasPeer('p2'), false);

    await executor.close();
  });

  it('StreamLockManager detects reentrant lock acquisition via AsyncLocalStorage while allowing distinct streams and sequential calls', async () => {
    const locks = new StreamLockManager();
    const eventsStreamKey = agentStreamKey(scopeA, 'events');

    // Same-stream reentrancy throws nested_stream_lock immediately instead of deadlocking.
    await assert.rejects(
      () =>
        locks.runExclusive(mainStreamKey, async () => {
          await locks.runExclusive(mainStreamKey, () => 'should-not-run');
        }),
      (error) =>
        error instanceof ApplicationError &&
        error.code === 'internal' &&
        /nested_stream_lock/.test(error.message),
    );
    assert.equal(locks.activeCount, 0);

    // Nested acquisition on a DIFFERENT stream works cleanly, while re-entering the outer stream throws!
    const nestedResult = await locks.runExclusive(mainStreamKey, async () => {
      return locks.runExclusive(eventsStreamKey, async () => {
        await assert.rejects(
          () => locks.runExclusive(mainStreamKey, () => 'deadlock'),
          /nested_stream_lock/,
        );
        return 'ok-nested-distinct';
      });
    });
    assert.equal(nestedResult, 'ok-nested-distinct');

    // Sequential acquisitions on the same stream succeed cleanly.
    const seq1 = await locks.runExclusive(mainStreamKey, () => 1);
    const seq2 = await locks.runExclusive(mainStreamKey, () => 2);
    assert.deepEqual([seq1, seq2], [1, 2]);
    assert.equal(locks.activeCount, 0);
  });

  it('PrimaryReadGateway.getManyRecords handles deduplication and independent copies cleanly', async () => {
    const primary = createMockBackend('p1');
    await primary.writer.apply(
      makeRecordBatch('gm-1', 'doc-1', 1, { nested: { v: 1 } }, [
        {
          op: 'record.put',
          scope: scopeA,
          streamDomain: 'main',
          collection: 'docs',
          id: 'doc-2',
          revision: 1,
          value: { nested: { v: 2 } },
        },
      ]),
    );

    const readGateway = new PrimaryReadGateway(() => primary.reader, { exclusive: true });
    // Warm doc-1 in cache, leave doc-2 uncached, and pass duplicate IDs.
    await readGateway.getRecord(scopeA, 'docs', 'doc-1');
    const results = await readGateway.getManyRecords(scopeA, 'docs', [
      'doc-1',
      'doc-2',
      'doc-1',
      'missing',
      'doc-2',
    ]);
    assert.equal(results.length, 4);
    assert.deepEqual(
      results.map((r) => r.id),
      ['doc-1', 'doc-2', 'doc-1', 'doc-2'],
    );
    // Mutating returned copies must NOT affect sibling duplicates or cached values.
    results[0].value.nested.v = 999;
    results[1].value.nested.v = 888;
    assert.equal(results[2].value.nested.v, 1);
    assert.equal(results[3].value.nested.v, 2);
    assert.equal((await readGateway.getRecord(scopeA, 'docs', 'doc-1')).value.nested.v, 1);
    assert.equal((await readGateway.getRecord(scopeA, 'docs', 'doc-2')).value.nested.v, 2);
  });

  it('serializes executeDueRetirements with switchPrimary via topology.runLifecycle and rejects duplicate cleanup while cleanupPending is true', async () => {
    const primary = createMockBackend('p1');
    let releaseClose;
    const closeGate = new Promise((r) => {
      releaseClose = r;
    });
    let closeStarted;
    const closeStartedPromise = new Promise((r) => {
      closeStarted = r;
    });
    const peerBase = createMockBackend('p2');
    const peer = {
      ...peerBase,
      async close() {
        closeStarted();
        await closeGate;
        await peerBase.close();
      },
    };

    const nowMs = 1_700_000_000_000;
    const topology = new TopologyCoordinator({
      configRevision: 1,
      primaryStorageId: 'p1',
      instances: [
        {
          id: 'p1',
          format: 'sqlite',
          formatVersion: 2,
          state: 'active',
          updatedAt: '2026-01-01T00:00:00.000Z',
        },
        {
          id: 'p2',
          format: 'sqlite',
          formatVersion: 2,
          state: 'active',
          owned: true,
          retireAt: nowMs - 1000,
          retainHours: 24,
          updatedAt: '2026-01-01T00:00:00.000Z',
        },
      ],
    });
    topology.registerBackend(primary);
    topology.registerBackend(peer);

    const retirement = createStorageRetirementManager({ topology, nowMs: () => nowMs });

    // Start executeDueRetirements and pause mid-detach (inside backend.close()).
    const retirePromise = retirement.executeDueRetirements(nowMs);
    await closeStartedPromise;

    // Concurrent switchPrimary MUST wait behind topology.runLifecycle and then fail cleanly
    // because p2 was detached and retired rather than promoting a detached backend!
    const switchPromise = topology.switchPrimary('p2');
    releaseClose();

    const retired = await retirePromise;
    assert.equal(retired.length, 1);
    assert.equal(retired[0].state, 'retired');
    await assert.rejects(switchPromise, /instance state is "retired"|target_backend_detached/);
    assert.equal(topology.getPrimaryId(), 'p1');
    assert.equal(topology.getBackend('p2'), undefined);

    // If cleanupPending is already persisted as true, cleanupRetiredInstance MUST reject with conflict.
    await topology.mutateLayout(null, (current) => ({
      layout: {
        ...current,
        instances: current.instances.map((item) =>
          item.id === 'p2' ? { ...item, cleanupPending: true, cleanupAt: nowMs - 1 } : item,
        ),
      },
      result: undefined,
    }));
    await assert.rejects(
      retirement.cleanupRetiredInstance('p2', { now: nowMs }),
      (err) =>
        err instanceof ApplicationError &&
        err.code === 'conflict' &&
        /already in progress/.test(err.message),
    );
  });

  it('persists dirty marker BEFORE primary.writer.apply(), blocks Primary on dirty write failure, and keeps dirty on failed degrade persistence', async () => {
    const events = [];
    let failDirtyWrite = true;
    const primary = createMockBackend('p1', {
      async onApply() {
        events.push('primary.apply');
      },
    });
    const peer = createMockBackend('p2');
    const topology = new TopologyCoordinator(makeLayout('p1', [{ id: 'p1' }, { id: 'p2' }]));
    topology.registerBackend(primary);
    topology.registerBackend(peer);

    const peerQueue = new HybridPeerQueue({
      dirtyClearDelayMs: 0,
      onDirtyStateChange: async (dirty) => {
        events.push(`dirty:${dirty}`);
        if (dirty && failDirtyWrite) {
          throw new Error('disk_full_dirty_marker');
        }
      },
    });
    peerQueue.registerPeer(peer);

    const executor = new MultiWriteExecutor({
      topology,
      locks: new StreamLockManager(),
      readGateway: new PrimaryReadGateway(() => topology.getPrimary().reader),
      versionTracker: new InMemoryVersionTracker(true),
      monotonicIds: new MonotonicIdAllocator(() => topology.getPrimary().reader),
      peerQueue,
    });

    // When dirty marker write fails, Primary commit MUST NOT execute!
    await assert.rejects(
      executor.commit(makeRecordBatch('pre-dirty-fail', 'k-fail', 1, { v: 1 })),
      /disk_full_dirty_marker/,
    );
    assert.deepEqual(events, ['dirty:true']);
    assert.equal(primary.appliedBatches.length, 0);

    // Once dirty marker succeeds, dirty:true MUST precede primary.apply.
    failDirtyWrite = false;
    events.length = 0;
    await executor.commit(makeRecordBatch('pre-dirty-ok', 'k-ok', 1, { v: 2 }));
    await executor.flushPeers({ timeoutMs: 2000 });
    assert.equal(events[0], 'dirty:true');
    assert.equal(events[1], 'primary.apply');

    // If onPeerNeedsRebuild fails during peer degradation, dirty marker MUST NOT be cleared even on close().
    const dirtyTransitions = [];
    const failingDegradePeer = createMockBackend('p-fail', {
      async onApply() {
        throw new ApplicationError('invalid_request', 'permanent_boom');
      },
    });
    const queue2 = new HybridPeerQueue({
      dirtyClearDelayMs: 0,
      onDirtyStateChange: (dirty) => {
        dirtyTransitions.push(dirty);
      },
      onPeerNeedsRebuild: async () => {
        throw new Error('db_json_write_failed');
      },
    });
    queue2.registerPeer(failingDegradePeer);
    await queue2.enqueue(makeRecordBatch('deg-1', 'k-deg', 1, { v: 1 }));
    await queue2.drain({ timeoutMs: 2000 });
    await queue2.close();
    assert.deepEqual(
      dirtyTransitions,
      [true],
      'dirty marker must remain set when degrade persistence fails',
    );

    await executor.close();
  });

  it('splits micro-batches on streamKey boundaries in both memory and spill modes', async () => {
    await withTempDir(async (tmpDir) => {
      const streamMain = agentStreamKey(scopeA, 'main');
      const streamEvents = agentStreamKey(scopeA, 'events');
      const seenBatches = [];
      let releaseFirst;
      const gate = new Promise((r) => {
        releaseFirst = r;
      });
      let firstCall = true;
      const batchPeer = createMockBackend('p-batch', {
        supportsBatchApply: true,
        async onApplyBatch(batches) {
          if (firstCall) {
            firstCall = false;
            await gate;
          }
          seenBatches.push(batches.map((b) => ({ id: b.batchId, streamKey: b.streamKey })));
        },
      });

      const queue = new HybridPeerQueue({
        queueDir: path.join(tmpDir, '.queue'),
        maxMemoryBytes: 600,
        maxBatchCount: 16,
      });
      queue.registerPeer(batchPeer);

      const makeStreamBatch = (id, streamKey, key, rev, payload = {}) => ({
        batchId: id,
        streamKey,
        committedAt: '2026-12-05T04:00:00.000Z',
        mutations: [
          {
            op: 'record.put',
            scope: scopeA,
            streamDomain: streamKey.endsWith(':events') ? 'events' : 'main',
            collection: 'docs',
            id: key,
            revision: rev,
            value: payload,
          },
        ],
      });

      // Enqueue alternating streams across memory and spill segments.
      await queue.enqueue(makeStreamBatch('b1', streamMain, 'k1', 1, { pad: 'a'.repeat(180) }));
      await queue.enqueue(makeStreamBatch('b2', streamMain, 'k2', 1, { pad: 'b'.repeat(180) }));
      await queue.enqueue(makeStreamBatch('b3', streamEvents, 'k3', 1, { pad: 'c'.repeat(180) }));
      await queue.enqueue(makeStreamBatch('b4', streamEvents, 'k4', 1, { pad: 'd'.repeat(180) }));
      await queue.enqueue(makeStreamBatch('b5', streamMain, 'k5', 1, { pad: 'e'.repeat(180) }));

      releaseFirst();
      const drain = await queue.drain({ timeoutMs: 3000 });
      assert.equal(drain.ok, true);
      for (const group of seenBatches) {
        const distinctStreams = new Set(group.map((entry) => entry.streamKey));
        assert.equal(
          distinctStreams.size,
          1,
          `applyBatch must never mix streams: ${JSON.stringify(group)}`,
        );
      }
      assert.equal(
        seenBatches
          .flat()
          .map((entry) => entry.id)
          .join(','),
        'b1,b2,b3,b4,b5',
      );
      await queue.close();
    });
  });

  it('MonotonicIdAllocator preserves in-process floors across reset() so IDs never regress', async () => {
    let dbMax = 10;
    const allocator = new MonotonicIdAllocator({
      async maxSeq() {
        return dbMax;
      },
    });
    assert.equal(await allocator.next('goal_progress'), 11);
    assert.equal(await allocator.next('goal_progress'), 12);
    assert.equal(allocator.peek('goal_progress'), 12);

    // Simulate rollback/delete or primary switch where underlying maxSeq reports a lower number.
    dbMax = 5;
    allocator.reset();
    assert.equal(allocator.peek('goal_progress'), undefined);
    assert.equal(await allocator.next('goal_progress'), 13);

    // If new primary has a HIGHER maxSeq, re-seeding advances to max(dbMax, floor).
    dbMax = 40;
    allocator.reset();
    assert.equal(await allocator.next('goal_progress'), 41);
  });

  it('keeps the Node event loop alive across awaited drain() and bounded close() when peer retry timers are unrefd', () => {
    const coreModuleUrl = pathToFileURL(
      path.resolve(import.meta.dirname, '../dist/core/index.js'),
    ).href;
    const script = `
      import assert from 'node:assert/strict';
      import { HybridPeerQueue } from ${JSON.stringify(coreModuleUrl)};

      let attempts = 0;
      const peer = {
        id: 'p-transient',
        driver: 'mock',
        isRemote: false,
        capabilities: { supportsBatchApply: false },
        writer: {
          async apply() {
            attempts += 1;
            if (attempts === 1) {
              throw new Error('SQLITE_BUSY: database is locked');
            }
          },
        },
        async close() {},
        async health() { return { ok: true }; },
      };

      const queue = new HybridPeerQueue({
        initialRetryDelayMs: 40,
        maxRetryDelayMs: 40,
        maxRetryWindowMs: 2000,
      });
      queue.registerPeer(peer);
      await queue.enqueue({
        batchId: 'b-keepalive-1',
        streamKey: 'tenant-1:acct-1:agent-a:main',
        committedAt: '2026-12-08T00:00:00.000Z',
        mutations: [
          {
            op: 'record.put',
            scope: { tenantId: 'tenant-1', accountId: 'acct-1', agentId: 'agent-a' },
            streamDomain: 'main',
            collection: 'docs',
            id: 'k1',
            revision: 1,
            value: { ok: true },
          },
        ],
      });

      const drain = await queue.drain({ timeoutMs: 2000 });
      assert.equal(drain.ok, true);
      assert.equal(drain.peers['p-transient'].status, 'drained');
      assert.equal(attempts, 2);

      // Also verify waitWithDeadline() inside close({ quarantineWaitTimeoutMs }) keeps event loop alive.
      const hungQueue = new HybridPeerQueue({
        applyTimeoutMs: 25,
        maxRetryWindowMs: 200,
      });
      hungQueue.registerPeer({
        id: 'p-hung',
        driver: 'mock',
        isRemote: false,
        capabilities: { supportsBatchApply: false },
        writer: {
          apply() {
            return new Promise(() => {});
          },
        },
        async close() {},
        async health() { return { ok: true }; },
      });
      await hungQueue.enqueue({
        batchId: 'b-keepalive-2',
        streamKey: 'tenant-1:acct-1:agent-a:main',
        committedAt: '2026-12-08T00:00:00.000Z',
        mutations: [],
      });
      const hungDrain = await hungQueue.drain({ timeoutMs: 1000 });
      assert.equal(hungDrain.peers['p-hung'].status, 'degraded');
      await hungQueue.close({ quarantineWaitTimeoutMs: 30 });
      await queue.close();
      process.stdout.write('KEEPALIVE_OK');
    `;
    const stdout = execFileSync(process.execPath, ['--input-type=module', '-e', script], {
      encoding: 'utf8',
      timeout: 15000,
    });
    assert.equal(stdout, 'KEEPALIVE_OK');
  });

  it('enforces hardMemoryCapBytes even while a hung spill write is still in-flight (before spillWriteTimeoutMs), and times out stuck disk writes', async () => {
    await withTempDir(async (tmpDir) => {
      const queueDir = path.join(tmpDir, '.queue');
      const degraded = [];
      let spillCalls = 0;

      const stuckPeer = createMockBackend('p-stuck', {
        onApply() {
          return new Promise(() => {});
        },
      });
      const queue = new HybridPeerQueue({
        queueDir,
        maxMemoryBytes: 500,
        hardMemoryCapBytes: 1_500,
        applyTimeoutMs: 5_000,
        spillWriteTimeoutMs: 60_000,
        appendSpillFile: () => {
          spillCalls += 1;
          return new Promise(() => {});
        },
        onPeerNeedsRebuild: async (peerId, reason) => {
          degraded.push({ peerId, reason });
        },
      });
      queue.registerPeer(stuckPeer);

      // Cross maxMemoryBytes (500) while staying below hardMemoryCapBytes (1500) so the hung write starts.
      await queue.enqueue(makeRecordBatch('hung-spill-1', 'k-1', 1, { payload: 'z'.repeat(250) }));
      await queue.enqueue(makeRecordBatch('hung-spill-2', 'k-2', 2, { payload: 'z'.repeat(250) }));
      await waitUntil(() => spillCalls === 1);

      // While appendSpillFile is still hung (spillRetryTimer === null, timeout 60s away),
      // crossing hardMemoryCapBytes MUST immediately degrade the lagging peer and bound RAM.
      const startedAt = Date.now();
      for (let i = 3; i <= 6; i++) {
        await queue.enqueue(
          makeRecordBatch(`hung-spill-${i}`, `k-${i}`, i, { payload: 'z'.repeat(350) }),
        );
      }
      assert.ok(Date.now() - startedAt < 500, 'hard cap enforcement must not wait for 60s timeout');
      assert.equal(degraded.length, 1);
      assert.equal(degraded[0].peerId, 'p-stuck');
      assert.match(degraded[0].reason, /hard_memory_cap_exceeded/);
      assert.equal(queue.hasPeer('p-stuck'), false);
      assert.equal(queue.stats().memoryEntries, 0);
      assert.equal(queue.stats().memoryBytes, 0);

      await queue.close({ quarantineWaitTimeoutMs: 20 });

      // Also verify spillWriteTimeoutMs breaks a hung spill write and triggers spill_write_timeout retry/recovery.
      const timeoutQueueDir = path.join(tmpDir, '.queue-timeout');
      const timeoutDegraded = [];
      let timeoutSpillCalls = 0;
      const stuckPeer2 = createMockBackend('p-stuck-2', {
        onApply() {
          return new Promise(() => {});
        },
      });
      const timeoutQueue = new HybridPeerQueue({
        queueDir: timeoutQueueDir,
        maxMemoryBytes: 500,
        hardMemoryCapBytes: 1_500,
        applyTimeoutMs: 5_000,
        spillWriteTimeoutMs: 40,
        initialRetryDelayMs: 20,
        maxRetryDelayMs: 40,
        appendSpillFile: () => {
          timeoutSpillCalls += 1;
          return new Promise(() => {});
        },
        onPeerNeedsRebuild: async (peerId, reason) => {
          timeoutDegraded.push({ peerId, reason });
        },
      });
      timeoutQueue.registerPeer(stuckPeer2);
      await timeoutQueue.enqueue(
        makeRecordBatch('to-spill-1', 'k-1', 1, { payload: 'w'.repeat(250) }),
      );
      await timeoutQueue.enqueue(
        makeRecordBatch('to-spill-2', 'k-2', 2, { payload: 'w'.repeat(250) }),
      );
      await waitUntil(() => timeoutSpillCalls >= 2);
      // After timeout entered retry backoff, crossing hardMemoryCapBytes includes spill_write_timeout context.
      for (let i = 3; i <= 5; i++) {
        await timeoutQueue.enqueue(
          makeRecordBatch(`to-spill-${i}`, `k-${i}`, i, { payload: 'w'.repeat(350) }),
        );
      }
      assert.equal(timeoutDegraded.length, 1);
      assert.match(timeoutDegraded[0].reason, /spill_write_timeout/);
      await timeoutQueue.close({ quarantineWaitTimeoutMs: 20 });
    });
  });

  it('tracks timed-out spill writes, cleans up late-succeeding segment files, and bounds unsettled timed-out writes', async () => {
    await withTempDir(async (tmpDir) => {
      const queueDir = path.join(tmpDir, '.queue-late-settle');
      let releaseSlowPeer;
      const slowPeerGate = new Promise((r) => {
        releaseSlowPeer = r;
      });
      const slowPeer = createMockBackend('p-slow-late', {
        async onApply() {
          await slowPeerGate;
        },
      });

      // 1. First spill write times out BEFORE creating its segment file, then eventually succeeds later.
      // Second retry succeeds normally on a new segment filename.
      // Once the late write settles, the orphaned first segment file MUST be removed automatically!
      let releaseFirstWrite;
      const firstWriteGate = new Promise((r) => {
        releaseFirstWrite = r;
      });
      let firstSegmentPath = null;
      let secondSegmentPath = null;
      let attempt = 0;

      const queue = new HybridPeerQueue({
        queueDir,
        maxMemoryBytes: 500,
        hardMemoryCapBytes: 16_384,
        spillWriteTimeoutMs: 35,
        initialRetryDelayMs: 20,
        maxRetryDelayMs: 40,
        appendSpillFile: async (filePath, payload) => {
          attempt += 1;
          if (attempt === 1) {
            firstSegmentPath = filePath;
            // Wait until after timeout + immediate catch cleanup have already run, THEN create & write the file.
            await firstWriteGate;
            await mkdir(path.dirname(filePath), { recursive: true });
            await writeFile(filePath, payload, { flag: 'a' });
            return;
          }
          secondSegmentPath = filePath;
          await mkdir(path.dirname(filePath), { recursive: true });
          await writeFile(filePath, payload, { flag: 'a' });
        },
      });
      queue.registerPeer(slowPeer);

      await queue.enqueue(makeRecordBatch('late-1', 'k-1', 1, { payload: 'x'.repeat(280) }));
      await queue.enqueue(makeRecordBatch('late-2', 'k-2', 2, { payload: 'x'.repeat(280) }));

      // Wait until retry #2 has succeeded and registered its new segment on disk.
      await waitUntil(() => attempt >= 2 && queue.stats().diskSegments === 1);
      assert.ok(firstSegmentPath);
      assert.ok(secondSegmentPath);
      assert.notEqual(firstSegmentPath, secondSegmentPath);

      // Now let the timed-out write #1 finish creating and writing firstSegmentPath.
      releaseFirstWrite();
      // Late cleanup must delete firstSegmentPath automatically while keeping secondSegmentPath intact.
      await waitUntil(async () => !(await pathExists(firstSegmentPath)));
      assert.equal(await pathExists(secondSegmentPath), true);

      releaseSlowPeer();
      await queue.close();

      // 2. Verify maxTimedOutSpillWrites bounds concurrent unsettled timed-out writes.
      const boundedQueueDir = path.join(tmpDir, '.queue-bounded-timeouts');
      let hungCalls = 0;
      const stuckPeer = createMockBackend('p-bounded', {
        onApply() {
          return new Promise(() => {});
        },
      });
      const boundedQueue = new HybridPeerQueue({
        queueDir: boundedQueueDir,
        maxMemoryBytes: 500,
        hardMemoryCapBytes: 16_384,
        spillWriteTimeoutMs: 25,
        initialRetryDelayMs: 15,
        maxRetryDelayMs: 20,
        maxTimedOutSpillWrites: 2,
        appendSpillFile: () => {
          hungCalls += 1;
          return new Promise(() => {});
        },
      });
      boundedQueue.registerPeer(stuckPeer);

      await boundedQueue.enqueue(makeRecordBatch('b-1', 'k-1', 1, { payload: 'y'.repeat(280) }));
      await boundedQueue.enqueue(makeRecordBatch('b-2', 'k-2', 2, { payload: 'y'.repeat(280) }));
      await waitUntil(() => hungCalls === 2);
      // Allow several retry ticks to pass: hungCalls must stay capped at 2!
      await sleep(120);
      assert.equal(hungCalls, 2, 'unsettled timed-out spill writes must stay bounded by cap');
      await boundedQueue.close({ quarantineWaitTimeoutMs: 20 });
    });
  });

  it('waits for registerPeer dirty-marker persistence (and propagates failure) before subsequent beginPrimaryCommit proceeds', async () => {
    let resolveDirtyWrite;
    let rejectDirtyWrite;
    let dirtyAttempts = 0;

    const queue = new HybridPeerQueue({
      dirtyClearDelayMs: 60_000,
      onDirtyStateChange: async (dirty) => {
        if (!dirty) return;
        dirtyAttempts += 1;
        await new Promise((resolve, reject) => {
          resolveDirtyWrite = resolve;
          rejectDirtyWrite = reject;
        });
      },
    });

    // Primary commit #1 starts while 0 peers exist -> inFlightPrimaryCommits === 1.
    const endCommit1 = await queue.beginPrimaryCommit();
    assert.equal(dirtyAttempts, 0);

    // Register a peer while commit #1 is in-flight -> triggers strict dirty persistence.
    const peer = createMockBackend('p-reg-race');
    queue.registerPeer(peer);
    await waitUntil(() => dirtyAttempts === 1);

    // Primary commit #2 MUST wait on the same in-flight dirty persistence before proceeding.
    let commit2Resolved = false;
    let commit2Error = null;
    const commit2Promise = queue
      .beginPrimaryCommit()
      .then((end) => {
        commit2Resolved = true;
        return end;
      })
      .catch((err) => {
        commit2Error = err;
      });

    await new Promise((r) => setTimeout(r, 30));
    assert.equal(commit2Resolved, false, 'commit #2 must not proceed before dirty marker finishes');

    // Fail the dirty-marker write -> commit #2 MUST abort, and dirty resets to false so commit #3 retries.
    rejectDirtyWrite(new Error('ENOSPC: dirty marker failed'));
    await commit2Promise;
    assert.ok(commit2Error);
    assert.match(String(commit2Error.message), /ENOSPC/);

    // Commit #3 retries dirty persistence and succeeds once the dirty write resolves.
    const commit3Promise = queue.beginPrimaryCommit();
    await waitUntil(() => dirtyAttempts === 2);
    resolveDirtyWrite();
    const endCommit3 = await commit3Promise;
    endCommit3();
    endCommit1();
    await queue.close();
  });
});
