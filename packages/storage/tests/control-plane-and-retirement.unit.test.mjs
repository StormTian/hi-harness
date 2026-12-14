import assert from 'node:assert/strict';
import {
  chmod,
  mkdir,
  mkdtemp,
  readFile,
  rename,
  rm,
  stat,
  symlink,
  writeFile,
} from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import {
  ApplicationError,
  defaultStorageRetirementSchedule,
  storageInstancesCommandSchema,
} from '@hi-harness/contracts';
import { identifyPrivatePath, verifyAndCleanupPrivateDirectory } from '@hi-harness/fs';
import {
  StorageManager,
  TopologyCoordinator,
  createStorageInstancesController,
  createStorageRetirementManager,
} from '../dist/core/index.js';

const HOUR_MS = 60 * 60 * 1000;

async function withTempDir(fn) {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'hh-e7-control-'));
  await chmod(dir, 0o700);
  try {
    return await fn(dir);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

async function createPrivateInstanceDir(rootDir, name) {
  const dir = path.join(rootDir, name);
  await mkdir(dir, { recursive: true, mode: 0o700 });
  await chmod(dir, 0o700);
  await writeFile(path.join(dir, 'marker.txt'), `data:${name}\n`, { mode: 0o600 });
  return dir;
}

async function pathExists(target) {
  try {
    await stat(target);
    return true;
  } catch (error) {
    if (error && error.code === 'ENOENT') return false;
    throw error;
  }
}

function createFakeBackend(id, options = {}) {
  const applied = [];
  let closed = false;
  return {
    id,
    format: options.format ?? 'sqlite',
    formatVersion: options.formatVersion ?? 2,
    capabilities: { supportsBatchApply: true },
    reader: {
      records: {},
      accounts: {},
      planning: {},
      memory: {},
      stats: {},
      async maxSeq() {
        return 0;
      },
    },
    writer: {
      async apply(batch) {
        if (options.onApply) {
          await options.onApply(batch);
        }
        if (options.applyDelayMs) {
          await new Promise((resolve) => setTimeout(resolve, options.applyDelayMs));
        }
        applied.push(batch);
      },
      async applyBatch(batches) {
        for (const batch of batches) {
          await this.apply(batch);
        }
      },
    },
    async health() {
      return { ok: !closed };
    },
    async close() {
      if (options.onClose) {
        await options.onClose();
      }
      closed = true;
    },
    isClosed() {
      return closed;
    },
    applied,
  };
}

function createTestFormats() {
  return [
    {
      format: 'sqlite',
      formatVersion: 2,
      displayName: 'SQLite v2 (1+3N)',
      factory: {
        async open(ctx) {
          return createFakeBackend(ctx.instanceId, { format: 'sqlite', formatVersion: 2 });
        },
      },
    },
    {
      format: 'sqlite',
      formatVersion: 1,
      displayName: 'SQLite v1 (legacy)',
      factory: {
        async open(ctx) {
          return createFakeBackend(ctx.instanceId, { format: 'sqlite', formatVersion: 1 });
        },
      },
    },
  ];
}

async function createControlPlaneFixture(rootDir, options = {}) {
  let currentMs = options.startMs ?? Date.parse('2026-12-05T10:00:00.000Z');
  const nowMs = () => currentMs;
  const nowIso = () => new Date(currentMs).toISOString();
  const advanceMs = (deltaMs) => {
    currentMs += deltaMs;
  };

  const primaryDir = await createPrivateInstanceDir(rootDir, 'inst-primary');
  const peerDir = await createPrivateInstanceDir(rootDir, 'inst-peer');
  const primaryIdentity = await identifyPrivatePath(primaryDir);
  const peerIdentity = await identifyPrivatePath(peerDir);
  const layoutPath = path.join(rootDir, 'db.json');

  const initialLayout = {
    configRevision: 1,
    primaryStorageId: 'inst-primary',
    instances: [
      {
        id: 'inst-primary',
        format: 'sqlite',
        formatVersion: 2,
        config: { rootDir: primaryDir },
        state: 'active',
        owned: true,
        cleanupProof: {
          targetPath: primaryIdentity.location,
          fileKey: primaryIdentity.cleanupFileKey,
          capturedAt: new Date().toISOString(),
        },
        updatedAt: nowIso(),
      },
      {
        id: 'inst-peer',
        format: 'sqlite',
        formatVersion: 1,
        config: { rootDir: peerDir },
        state: options.peerState ?? 'active',
        owned: true,
        cleanupProof: {
          targetPath: peerIdentity.location,
          fileKey: peerIdentity.cleanupFileKey,
          capturedAt: new Date().toISOString(),
        },
        updatedAt: nowIso(),
      },
    ],
  };

  const topology = await TopologyCoordinator.load({
    layoutPath,
    initialLayout,
    persistInitialLayout: true,
    now: nowIso,
  });

  const primaryBackend = createFakeBackend('inst-primary', { format: 'sqlite', formatVersion: 2 });
  const peerBackend = createFakeBackend('inst-peer', {
    format: 'sqlite',
    formatVersion: 1,
    applyDelayMs: options.peerApplyDelayMs,
  });

  topology.registerBackend(primaryBackend);
  if ((options.peerState ?? 'active') === 'active') {
    topology.registerBackend(peerBackend);
  }

  const manager = new StorageManager({
    topology,
    now: nowIso,
    nowMs,
  });

  const retirement = createStorageRetirementManager({
    topology,
    peerQueue: manager.peerQueue,
    nowMs,
    nowIso,
  });

  let createdSeq = 0;
  const controller = createStorageInstancesController({
    manager,
    formats: createTestFormats(),
    retirement,
    allocateInstanceId: (format, formatVersion) =>
      `${format}-v${formatVersion}-new-${++createdSeq}`,
    nowMs,
    nowIso,
  });

  return {
    layoutPath,
    primaryDir,
    peerDir,
    topology,
    manager,
    retirement,
    controller,
    primaryBackend,
    peerBackend,
    nowMs,
    nowIso,
    advanceMs,
  };
}

describe('Task E7: Proof-based private cleanup & storage control plane', () => {
  it('identifyPrivatePath and verifyAndCleanupPrivateDirectory enforce symlinks, permissions, protected paths, and fileKey proof', async () => {
    await withTempDir(async (rootDir) => {
      const protectedDir = await createPrivateInstanceDir(rootDir, 'active-primary');
      const targetDir = await createPrivateInstanceDir(rootDir, 'retired-peer');
      const symlinkPath = path.join(rootDir, 'symlink-peer');
      await symlink(targetDir, symlinkPath);

      await assert.rejects(() => identifyPrivatePath(symlinkPath), /symbolic link/i);

      const identity = await identifyPrivatePath(targetDir);
      assert.equal(identity.kind, 'directory');
      assert.ok(identity.cleanupFileKey.length > 0);

      // Symlink target is blocked and untouched.
      const symlinkOutcome = await verifyAndCleanupPrivateDirectory({
        targetPath: symlinkPath,
        expectedFileKey: identity.cleanupFileKey,
        activeProtectedPaths: [protectedDir],
      });
      assert.equal(symlinkOutcome.status, 'blocked');
      assert.equal(symlinkOutcome.reason, 'symlink_rejected');
      assert.equal(await pathExists(targetDir), true);

      // Protected path overlap (exact match and ancestor) is blocked.
      const overlapExact = await verifyAndCleanupPrivateDirectory({
        targetPath: protectedDir,
        expectedFileKey: (await identifyPrivatePath(protectedDir)).cleanupFileKey,
        activeProtectedPaths: [protectedDir],
      });
      assert.equal(overlapExact.status, 'blocked');
      assert.equal(overlapExact.reason, 'protected_path_overlap');

      const rootIdentity = await identifyPrivatePath(rootDir);
      const overlapAncestor = await verifyAndCleanupPrivateDirectory({
        targetPath: rootDir,
        expectedFileKey: rootIdentity.cleanupFileKey,
        activeProtectedPaths: [protectedDir],
      });
      assert.equal(overlapAncestor.status, 'blocked');
      assert.equal(overlapAncestor.reason, 'protected_path_overlap');

      // Broad permissions (0755) are blocked on POSIX.
      if (process.platform !== 'win32') {
        await chmod(targetDir, 0o755);
        const modeOutcome = await verifyAndCleanupPrivateDirectory({
          targetPath: targetDir,
          expectedFileKey: identity.cleanupFileKey,
          activeProtectedPaths: [protectedDir],
        });
        assert.equal(modeOutcome.status, 'blocked');
        assert.equal(modeOutcome.reason, 'permissions_too_broad');
        await chmod(targetDir, 0o700);
      }

      // Mismatched fileKey is blocked.
      const wrongKeyOutcome = await verifyAndCleanupPrivateDirectory({
        targetPath: targetDir,
        expectedFileKey: `ino:${BigInt(identity.inode) + 1n}`,
        activeProtectedPaths: [protectedDir],
      });
      assert.equal(wrongKeyOutcome.status, 'blocked');
      assert.equal(wrongKeyOutcome.reason, 'file_key_mismatch');
      assert.equal(await pathExists(targetDir), true);

      // Valid proof succeeds and removes target while keeping protectedDir intact.
      const cleaned = await verifyAndCleanupPrivateDirectory({
        targetPath: targetDir,
        expectedFileKey: identity.cleanupFileKey,
        activeProtectedPaths: [protectedDir],
      });
      assert.equal(cleaned.status, 'cleaned');
      assert.equal(await pathExists(targetDir), false);
      assert.equal(await pathExists(protectedDir), true);

      // Missing directory reports missing cleanly.
      const missing = await verifyAndCleanupPrivateDirectory({
        targetPath: targetDir,
        expectedFileKey: identity.cleanupFileKey,
        activeProtectedPaths: [protectedDir],
      });
      assert.equal(missing.status, 'missing');
    });
  });

  it('list reports live HybridPeerQueue status, formats, and actions', async () => {
    await withTempDir(async (rootDir) => {
      const fixture = await createControlPlaneFixture(rootDir);
      try {
        const listed = await fixture.controller.execute({ action: 'list' });
        assert.equal(listed.restartRequired, undefined);
        assert.equal(listed.snapshot.configRevision, 1);
        assert.equal(listed.snapshot.primaryStorageId, 'inst-primary');
        assert.equal(listed.snapshot.formats.length, 2);

        const primary = listed.snapshot.instances.find((item) => item.id === 'inst-primary');
        const peer = listed.snapshot.instances.find((item) => item.id === 'inst-peer');
        assert.ok(primary);
        assert.ok(peer);
        assert.equal(primary.isPrimary, true);
        assert.deepEqual(primary.actions, []);
        assert.equal(peer.isPrimary, false);
        assert.equal(peer.peerStatus, 'caught_up');
        assert.equal(peer.peerLag, 0);
        assert.equal(peer.onlinePrimaryAvailable, true);
        assert.deepEqual(peer.actions, ['requestPrimary', 'updateSchedule', 'retire']);

        // Mark peer as needs_rebuild -> list reports peerStatus='failed' and retryCreate action.
        await fixture.topology.markNeedsRebuild('inst-peer', 'simulated_failure');
        const degraded = await fixture.controller.execute({ action: 'list' });
        const degradedPeer = degraded.snapshot.instances.find((item) => item.id === 'inst-peer');
        assert.equal(degradedPeer?.peerStatus, 'failed');
        assert.deepEqual(degradedPeer?.actions, ['retryCreate', 'updateSchedule', 'retire']);
      } finally {
        await fixture.manager.close();
      }
    });
  });

  it('create records provisioning instance, sets restartRequired, and enforces idempotency + CAS conflict', async () => {
    await withTempDir(async (rootDir) => {
      const fixture = await createControlPlaneFixture(rootDir);
      try {
        // Unsupported format -> invalid_request
        await assert.rejects(
          () =>
            fixture.controller.execute({
              action: 'create',
              operationId: 'op-bad-format',
              expectedRevision: 1,
              format: { format: 'postgres', formatVersion: 1 },
              config: {},
            }),
          (err) => err instanceof ApplicationError && err.code === 'invalid_request',
        );

        // Stale expectedRevision -> conflict
        await assert.rejects(
          () =>
            fixture.controller.execute({
              action: 'create',
              operationId: 'op-stale',
              expectedRevision: 99,
              format: { format: 'sqlite', formatVersion: 2 },
              config: { rootDir: path.join(rootDir, 'new-inst') },
            }),
          (err) => err instanceof ApplicationError && err.code === 'conflict',
        );

        // Valid create -> provisioning + restartRequired
        const command = {
          action: 'create',
          operationId: 'op-create-1',
          expectedRevision: 1,
          format: { format: 'sqlite', formatVersion: 2 },
          config: { rootDir: path.join(rootDir, 'new-inst') },
          makePrimary: true,
        };
        const created = await fixture.controller.execute(command);
        assert.equal(created.restartRequired, true);
        assert.equal(created.storageStartupOperationId, 'op-create-1');
        assert.equal(created.snapshot.configRevision, 2);
        assert.equal(created.snapshot.pendingPrimaryStorageId, 'sqlite-v2-new-1');

        const newInst = created.snapshot.instances.find((item) => item.id === 'sqlite-v2-new-1');
        assert.ok(newInst);
        assert.equal(newInst.state, 'provisioning');

        // Replaying exact same operationId succeeds idempotently even though configRevision is now 2.
        const replayed = await fixture.controller.execute(command);
        assert.deepEqual(replayed, created);
        assert.equal(fixture.topology.configRevision, 2);

        // Reusing same operationId for a different command fails with conflict.
        await assert.rejects(
          () =>
            fixture.controller.execute({
              ...command,
              makePrimary: false,
            }),
          (err) => err instanceof ApplicationError && err.code === 'conflict',
        );
      } finally {
        await fixture.manager.close();
      }
    });
  });

  it('requestPrimary supports online switch on active peer and offline pending switch', async () => {
    await withTempDir(async (rootDir) => {
      const fixture = await createControlPlaneFixture(rootDir);
      try {
        // Offline requestPrimary sets pendingPrimaryStorageId and requires restart.
        const offline = await fixture.controller.execute({
          action: 'requestPrimary',
          operationId: 'op-primary-offline',
          expectedRevision: 1,
          targetId: 'inst-peer',
          online: false,
        });
        assert.equal(offline.restartRequired, true);
        assert.equal(offline.storageStartupOperationId, 'op-primary-offline');
        assert.equal(offline.snapshot.primaryStorageId, 'inst-primary');
        assert.equal(offline.snapshot.pendingPrimaryStorageId, 'inst-peer');
        assert.equal(offline.snapshot.configRevision, 2);

        // Online requestPrimary on active peer switches directly without restartRequired.
        const online = await fixture.controller.execute({
          action: 'requestPrimary',
          operationId: 'op-primary-online',
          expectedRevision: 2,
          targetId: 'inst-peer',
          online: true,
        });
        assert.equal(online.restartRequired, undefined);
        assert.equal(online.snapshot.primaryStorageId, 'inst-peer');
        assert.equal(online.snapshot.pendingPrimaryStorageId, undefined);
        assert.equal(online.snapshot.configRevision, 3);
        assert.equal(fixture.manager.peerQueue.hasPeer('inst-peer'), false);
        assert.equal(fixture.manager.peerQueue.hasPeer('inst-primary'), true);

        // Persisted db.json reflects the new primary.
        const saved = JSON.parse(await readFile(fixture.layoutPath, 'utf8'));
        assert.equal(saved.primaryStorageId, 'inst-peer');
        assert.equal(saved.pendingPrimaryStorageId, undefined);
      } finally {
        await fixture.manager.close();
      }
    });
  });

  it('rejects retiring the active primary, supports delayed + due retirement, retention gate, and proof-based cleanup + dismissCleaned', async () => {
    await withTempDir(async (rootDir) => {
      const fixture = await createControlPlaneFixture(rootDir);
      try {
        // Cannot retire active primary.
        await assert.rejects(
          () =>
            fixture.controller.execute({
              action: 'retire',
              operationId: 'op-retire-primary',
              expectedRevision: 1,
              targetId: 'inst-primary',
              delayed: false,
            }),
          (err) => err instanceof ApplicationError && err.code === 'conflict',
        );

        // Delayed retirement (default 24h delay + 72h retain).
        const startMs = fixture.nowMs();
        const scheduled = await fixture.controller.execute({
          action: 'retire',
          operationId: 'op-retire-delayed',
          expectedRevision: 1,
          targetId: 'inst-peer',
          delayed: true,
        });
        const retiringPeer = scheduled.snapshot.instances.find((item) => item.id === 'inst-peer');
        assert.equal(retiringPeer?.state, 'retiring');
        assert.equal(
          retiringPeer?.retireAt,
          startMs + defaultStorageRetirementSchedule.delayHours * HOUR_MS,
        );
        assert.equal(
          retiringPeer?.cleanupAt,
          startMs +
            (defaultStorageRetirementSchedule.delayHours +
              defaultStorageRetirementSchedule.retainHours) *
              HOUR_MS,
        );

        // Cleanup proof (fileKey) is persisted in db.json.
        const savedAfterSchedule = JSON.parse(await readFile(fixture.layoutPath, 'utf8'));
        const savedPeer = savedAfterSchedule.instances.find((item) => item.id === 'inst-peer');
        assert.ok(savedPeer.cleanupProof?.fileKey);
        assert.equal(fixture.manager.peerQueue.hasPeer('inst-peer'), true);

        // Before retireAt: executeDueRetirements does nothing.
        fixture.advanceMs(23 * HOUR_MS);
        const notDue = await fixture.retirement.executeDueRetirements();
        assert.equal(notDue.length, 0);
        assert.equal(fixture.topology.getInstance('inst-peer')?.state, 'retiring');

        // At retireAt (24h): executeDueRetirements retires peer, detaches from queue, closes backend.
        fixture.advanceMs(1 * HOUR_MS);
        const retired = await fixture.retirement.executeDueRetirements();
        assert.equal(retired.length, 1);
        assert.equal(retired[0]?.state, 'retired');
        assert.equal(fixture.manager.peerQueue.hasPeer('inst-peer'), false);
        assert.equal(fixture.peerBackend.isClosed(), true);

        const revAfterRetire = fixture.topology.configRevision;

        // Cleanup before retention period elapses (at 24h + 71h) is blocked with conflict.
        fixture.advanceMs(71 * HOUR_MS);
        await assert.rejects(
          () =>
            fixture.controller.execute({
              action: 'cleanup',
              operationId: 'op-cleanup-early',
              expectedRevision: revAfterRetire,
              targetId: 'inst-peer',
            }),
          (err) => err instanceof ApplicationError && err.code === 'conflict',
        );
        assert.equal(await pathExists(fixture.peerDir), true);

        // After retention elapses (24h + 72h): cleanup succeeds with valid proof.
        fixture.advanceMs(1 * HOUR_MS);
        const cleaned = await fixture.controller.execute({
          action: 'cleanup',
          operationId: 'op-cleanup-valid',
          expectedRevision: revAfterRetire,
          targetId: 'inst-peer',
        });
        const cleanedPeer = cleaned.snapshot.instances.find((item) => item.id === 'inst-peer');
        assert.equal(cleanedPeer?.state, 'cleaned');
        assert.equal(await pathExists(fixture.peerDir), false);
        assert.equal(await pathExists(fixture.primaryDir), true);

        // dismissCleaned removes the cleaned record from db.json.
        const dismissed = await fixture.controller.execute({
          action: 'dismissCleaned',
          operationId: 'op-dismiss',
          expectedRevision: cleaned.snapshot.configRevision,
          targetId: 'inst-peer',
        });
        assert.equal(
          dismissed.snapshot.instances.some((item) => item.id === 'inst-peer'),
          false,
        );
      } finally {
        await fixture.manager.close();
      }
    });
  });

  it('immediate retirement + cleanup blocks on fileKey mismatch and symlink swap without deleting', async () => {
    await withTempDir(async (rootDir) => {
      const fixture = await createControlPlaneFixture(rootDir);
      try {
        // Immediate retire with minimum 1h retention.
        const retired = await fixture.controller.execute({
          action: 'retire',
          operationId: 'op-retire-immediate',
          expectedRevision: 1,
          targetId: 'inst-peer',
          delayed: false,
          schedule: { delayHours: 0, retainHours: 1 },
        });
        assert.equal(
          retired.snapshot.instances.find((item) => item.id === 'inst-peer')?.state,
          'retired',
        );
        assert.equal(fixture.manager.peerQueue.hasPeer('inst-peer'), false);
        assert.equal(fixture.peerBackend.isClosed(), true);

        // Advance past minimum 1h retention window so cleanup reaches proof verification.
        fixture.advanceMs(1 * HOUR_MS);

        // Keep the old directory to prevent inode reuse in the replacement fixture.
        const originalPeerDir = path.join(rootDir, 'original-peer');
        await rename(fixture.peerDir, originalPeerDir);
        await mkdir(fixture.peerDir, { mode: 0o700 });
        await writeFile(path.join(fixture.peerDir, 'important-new-data.txt'), 'keep me\n', {
          mode: 0o600,
        });

        await assert.rejects(
          () =>
            fixture.controller.execute({
              action: 'cleanup',
              operationId: 'op-cleanup-mismatch',
              expectedRevision: retired.snapshot.configRevision,
              targetId: 'inst-peer',
            }),
          (err) => err instanceof ApplicationError && err.code === 'conflict',
        );
        assert.equal(await pathExists(path.join(originalPeerDir, 'marker.txt')), true);
        assert.equal(await pathExists(path.join(fixture.peerDir, 'important-new-data.txt')), true);
        const afterMismatch = await fixture.controller.execute({ action: 'list' });
        const peerAfterMismatch = afterMismatch.snapshot.instances.find(
          (item) => item.id === 'inst-peer',
        );
        assert.equal(peerAfterMismatch?.state, 'retired');
        assert.equal(peerAfterMismatch?.cleanupBlockedReason, 'file_key_mismatch');

        // Replace peerDir with a symlink pointing to primaryDir -> MUST be blocked and primaryDir untouched!
        await rm(fixture.peerDir, { recursive: true, force: true });
        await symlink(fixture.primaryDir, fixture.peerDir);

        await assert.rejects(
          () =>
            fixture.controller.execute({
              action: 'cleanup',
              operationId: 'op-cleanup-symlink',
              expectedRevision: afterMismatch.snapshot.configRevision,
              targetId: 'inst-peer',
            }),
          (err) => err instanceof ApplicationError && err.code === 'conflict',
        );
        assert.equal(await pathExists(path.join(fixture.primaryDir, 'marker.txt')), true);
        const afterSymlink = await fixture.controller.execute({ action: 'list' });
        assert.equal(
          afterSymlink.snapshot.instances.find((item) => item.id === 'inst-peer')
            ?.cleanupBlockedReason,
          'symlink_rejected',
        );
      } finally {
        await fixture.manager.close();
      }
    });
  });

  it('retiring an unprovisioned/unowned instance never captures a fresh fileKey and performs metadata-only retirement', async () => {
    await withTempDir(async (rootDir) => {
      const fixture = await createControlPlaneFixture(rootDir);
      try {
        const externalDir = await createPrivateInstanceDir(rootDir, 'unrelated-user-dir');

        // Create an instance pointing at an existing unrelated directory (owned: false, no cleanupProof).
        const created = await fixture.controller.execute({
          action: 'create',
          operationId: 'op-create-unowned',
          expectedRevision: 1,
          format: { format: 'sqlite', formatVersion: 2 },
          config: { rootDir: externalDir },
        });
        const newId = created.snapshot.instances.find((i) => i.id.startsWith('sqlite-v2-new-'))?.id;
        assert.ok(newId);

        // Retire immediately: MUST NOT capture cleanupProof from externalDir, transitions directly to cleaned.
        const retired = await fixture.controller.execute({
          action: 'retire',
          operationId: 'op-retire-unowned',
          expectedRevision: created.snapshot.configRevision,
          targetId: newId,
          delayed: false,
          schedule: { delayHours: 0, retainHours: 1 },
        });
        const retiredView = retired.snapshot.instances.find((i) => i.id === newId);
        assert.equal(retiredView?.state, 'cleaned');

        const saved = JSON.parse(await readFile(fixture.layoutPath, 'utf8'));
        const savedRecord = saved.instances.find((i) => i.id === newId);
        assert.equal(savedRecord.owned, false);
        assert.equal(savedRecord.cleanupProof, undefined);
        assert.equal(await pathExists(path.join(externalDir, 'marker.txt')), true);

        // Dismiss metadata cleanly while externalDir remains completely untouched on disk.
        const dismissed = await fixture.controller.execute({
          action: 'dismissCleaned',
          operationId: 'op-dismiss-unowned',
          expectedRevision: retired.snapshot.configRevision,
          targetId: newId,
        });
        assert.equal(
          dismissed.snapshot.instances.some((i) => i.id === newId),
          false,
        );
        assert.equal(await pathExists(path.join(externalDir, 'marker.txt')), true);
      } finally {
        await fixture.manager.close();
      }
    });
  });

  it('measures delayed retirement retention window from actual detachment time', async () => {
    await withTempDir(async (rootDir) => {
      const fixture = await createControlPlaneFixture(rootDir);
      try {
        const startMs = fixture.nowMs();
        await fixture.controller.execute({
          action: 'retire',
          operationId: 'op-retire-late-detach',
          expectedRevision: 1,
          targetId: 'inst-peer',
          delayed: true,
          schedule: { delayHours: 24, retainHours: 72 },
        });

        // Service was offline until 48h after scheduling (24h past retireAt).
        fixture.advanceMs(48 * HOUR_MS);
        const actualDetachMs = fixture.nowMs();
        const retired = await fixture.retirement.executeDueRetirements(actualDetachMs);
        assert.equal(retired.length, 1);
        assert.equal(retired[0]?.cleanupAt, actualDetachMs + 72 * HOUR_MS);
        assert.notEqual(retired[0]?.cleanupAt, startMs + (24 + 72) * HOUR_MS);

        // Cleanup at original scheduled cleanupAt (startMs + 96h) MUST still be rejected.
        fixture.advanceMs(48 * HOUR_MS); // now = startMs + 96h = actualDetachMs + 48h (< 72h)
        await assert.rejects(
          () =>
            fixture.controller.execute({
              action: 'cleanup',
              operationId: 'op-cleanup-too-early-after-late-detach',
              expectedRevision: fixture.topology.configRevision,
              targetId: 'inst-peer',
            }),
          (err) => err instanceof ApplicationError && err.code === 'conflict',
        );
        assert.equal(await pathExists(fixture.peerDir), true);

        // After full 72h from actual detachment: cleanup succeeds.
        fixture.advanceMs(24 * HOUR_MS);
        const cleaned = await fixture.controller.execute({
          action: 'cleanup',
          operationId: 'op-cleanup-after-full-retention',
          expectedRevision: fixture.topology.configRevision,
          targetId: 'inst-peer',
        });
        assert.equal(
          cleaned.snapshot.instances.find((i) => i.id === 'inst-peer')?.state,
          'cleaned',
        );
        assert.equal(await pathExists(fixture.peerDir), false);
      } finally {
        await fixture.manager.close();
      }
    });
  });

  it('enforces CAS before irreversible side effects (online requestPrimary, immediate retire, cleanup)', async () => {
    await withTempDir(async (rootDir) => {
      const fixture = await createControlPlaneFixture(rootDir);
      try {
        // Stale expectedRevision on immediate retire MUST NOT detach peer or close backend.
        await assert.rejects(
          () =>
            fixture.retirement.scheduleRetirement('inst-peer', {
              expectedRevision: 999,
              delayed: false,
              schedule: { delayHours: 0, retainHours: 1 },
            }),
          (err) => err instanceof ApplicationError && err.code === 'conflict',
        );
        assert.equal(fixture.manager.peerQueue.hasPeer('inst-peer'), true);
        assert.equal(fixture.peerBackend.isClosed(), false);

        // Stale expectedRevision on online switchPrimary MUST NOT switch primary.
        await assert.rejects(
          () => fixture.manager.switchPrimary('inst-peer', { expectedRevision: 999 }),
          (err) => err instanceof ApplicationError && err.code === 'conflict',
        );
        assert.equal(fixture.topology.getPrimaryId(), 'inst-primary');

        // Retire peer cleanly with 1h retention, advance past retention, then attempt cleanup with stale revision -> disk untouched!
        await fixture.retirement.scheduleRetirement('inst-peer', {
          expectedRevision: fixture.topology.configRevision,
          delayed: false,
          schedule: { delayHours: 0, retainHours: 1 },
        });
        fixture.advanceMs(1 * HOUR_MS);
        await assert.rejects(
          () =>
            fixture.retirement.cleanupRetiredInstance('inst-peer', {
              expectedRevision: 1,
            }),
          (err) => err instanceof ApplicationError && err.code === 'conflict',
        );
        assert.equal(await pathExists(path.join(fixture.peerDir, 'marker.txt')), true);
      } finally {
        await fixture.manager.close();
      }
    });
  });

  it('persists operationReceipts in db.json so identical operationId replays idempotently across restarts and rejects payload mismatch', async () => {
    await withTempDir(async (rootDir) => {
      const fixture = await createControlPlaneFixture(rootDir);
      const newDir = path.join(rootDir, 'persisted-peer');
      const command = {
        action: 'create',
        operationId: 'op-survives-restart',
        expectedRevision: 1,
        format: { format: 'sqlite', formatVersion: 2 },
        config: { rootDir: newDir },
        makePrimary: true,
      };
      const firstResult = await fixture.controller.execute(command);
      assert.equal(firstResult.restartRequired, true);
      assert.equal(firstResult.storageStartupOperationId, 'op-survives-restart');
      await fixture.manager.close();

      // Simulate full process restart: reload TopologyCoordinator, StorageManager, and controller from db.json.
      const reloadedTopology = await TopologyCoordinator.load({
        layoutPath: fixture.layoutPath,
        now: fixture.nowIso,
      });
      reloadedTopology.registerBackend(createFakeBackend('inst-primary'));
      reloadedTopology.registerBackend(createFakeBackend('inst-peer', { formatVersion: 1 }));
      const reloadedManager = new StorageManager({
        topology: reloadedTopology,
        now: fixture.nowIso,
        nowMs: fixture.nowMs,
      });
      const reloadedController = createStorageInstancesController({
        manager: reloadedManager,
        formats: createTestFormats(),
        nowMs: fixture.nowMs,
        nowIso: fixture.nowIso,
      });
      try {
        // Replaying the exact same command (even with original expectedRevision=1) succeeds idempotently!
        const replayed = await reloadedController.execute(command);
        assert.equal(replayed.restartRequired, true);
        assert.equal(replayed.storageStartupOperationId, 'op-survives-restart');
        assert.equal(replayed.snapshot.configRevision, firstResult.snapshot.configRevision);

        // Replaying same operationId with different payload fails with 409 conflict!
        await assert.rejects(
          () =>
            reloadedController.execute({
              ...command,
              makePrimary: false,
            }),
          (err) => err instanceof ApplicationError && err.code === 'conflict',
        );
      } finally {
        await reloadedManager.close();
      }
    });
  });

  it('rejects mutating control-plane commands in legacyV1Policy=ignore read-only mode while allowing list', async () => {
    const topology = new TopologyCoordinator({
      configRevision: 1,
      primaryStorageId: 'sqlite-v1-legacy',
      legacyV1Policy: 'ignore',
      instances: [
        {
          id: 'sqlite-v1-legacy',
          format: 'sqlite',
          formatVersion: 1,
          state: 'active',
          updatedAt: '2026-12-05T10:00:00.000Z',
        },
      ],
    });
    topology.registerBackend(createFakeBackend('sqlite-v1-legacy', { formatVersion: 1 }));
    const manager = new StorageManager({ topology });
    const controller = createStorageInstancesController({
      manager,
      formats: createTestFormats(),
    });
    try {
      const listed = await controller.execute({ action: 'list' });
      assert.equal(listed.snapshot.primaryStorageId, 'sqlite-v1-legacy');

      await assert.rejects(
        () =>
          controller.execute({
            action: 'create',
            operationId: 'op-ignore-create',
            expectedRevision: 1,
            format: { format: 'sqlite', formatVersion: 2 },
            config: { rootDir: '/tmp/never-created' },
          }),
        (err) =>
          err instanceof ApplicationError &&
          err.code === 'forbidden' &&
          err.message === 'storage_control_readonly_in_legacy_ignore_mode',
      );
    } finally {
      await manager.close();
    }
  });

  it('excludes creatable=false formats from snapshot.formats and rejects create without mutating db.json', async () => {
    await withTempDir(async (rootDir) => {
      const fixture = await createControlPlaneFixture(rootDir);
      try {
        const controller = createStorageInstancesController({
          manager: fixture.manager,
          formats: [
            {
              format: 'sqlite',
              formatVersion: 2,
              displayName: 'SQLite v2',
              creatable: true,
              factory: {
                async open(ctx) {
                  return createFakeBackend(ctx.instanceId, { format: 'sqlite', formatVersion: 2 });
                },
              },
            },
            {
              format: 'sqlite',
              formatVersion: 1,
              displayName: 'SQLite v1 (legacy)',
              creatable: false,
              factory: {
                async open(ctx) {
                  return createFakeBackend(ctx.instanceId, { format: 'sqlite', formatVersion: 1 });
                },
              },
            },
          ],
          retirement: fixture.retirement,
          nowMs: fixture.nowMs,
          nowIso: fixture.nowIso,
        });

        const beforeDisk = await readFile(fixture.layoutPath, 'utf8');
        const listed = await controller.execute({ action: 'list' });
        assert.deepEqual(
          listed.snapshot.formats.map((f) => `${f.format}@${f.formatVersion}`),
          ['sqlite@2'],
        );

        await assert.rejects(
          () =>
            controller.execute({
              action: 'create',
              operationId: 'op-create-non-creatable-v1',
              expectedRevision: fixture.topology.configRevision,
              format: { format: 'sqlite', formatVersion: 1 },
              config: { databasePath: path.join(rootDir, 'legacy.sqlite') },
            }),
          (err) =>
            err instanceof ApplicationError &&
            err.code === 'invalid_request' &&
            err.message.includes('format_not_creatable'),
        );

        // db.json and in-memory topology MUST remain completely untouched.
        assert.equal(fixture.topology.configRevision, 1);
        assert.equal(fixture.topology.getLayout().instances.length, 2);
        const afterDisk = await readFile(fixture.layoutPath, 'utf8');
        assert.equal(afterDisk, beforeDisk);
      } finally {
        await fixture.manager.close();
      }
    });
  });

  it('enforces retainHours >= 1, supports updateSchedule (delayHours=0 immediate stop, active reschedule, retired retention update), auto-cleanup on due, and clears schedule on switchPrimary', async () => {
    // Schema validation checks
    assert.equal(
      storageInstancesCommandSchema.safeParse({
        action: 'retire',
        operationId: 'op-schema-0',
        expectedRevision: 1,
        targetId: 'inst-peer',
        schedule: { delayHours: 0, retainHours: 0 },
      }).success,
      false,
    );
    assert.equal(
      storageInstancesCommandSchema.safeParse({
        action: 'updateSchedule',
        operationId: 'op-schema-empty',
        expectedRevision: 1,
        targetId: 'inst-peer',
      }).success,
      false,
    );
    assert.equal(
      storageInstancesCommandSchema.safeParse({
        action: 'updateSchedule',
        operationId: 'op-schema-retain-0',
        expectedRevision: 1,
        targetId: 'inst-peer',
        retainHours: 0,
      }).success,
      false,
    );
    assert.equal(
      storageInstancesCommandSchema.safeParse({
        action: 'updateSchedule',
        operationId: 'op-schema-delay-0',
        expectedRevision: 1,
        targetId: 'inst-peer',
        delayHours: 0,
      }).success,
      true,
    );

    await withTempDir(async (rootDir) => {
      const fixture = await createControlPlaneFixture(rootDir);
      try {
        // 1. retainHours: 0 rejected on both retire and updateSchedule.
        await assert.rejects(
          () =>
            fixture.controller.execute({
              action: 'retire',
              operationId: 'op-retire-zero-retain',
              expectedRevision: 1,
              targetId: 'inst-peer',
              delayed: false,
              schedule: { delayHours: 0, retainHours: 0 },
            }),
          (err) => err instanceof ApplicationError && err.code === 'invalid_request',
        );
        await assert.rejects(
          () =>
            fixture.controller.execute({
              action: 'updateSchedule',
              operationId: 'op-update-zero-retain',
              expectedRevision: 1,
              targetId: 'inst-peer',
              retainHours: 0,
            }),
          (err) => err instanceof ApplicationError && err.code === 'invalid_request',
        );

        // 2. updateSchedule({ delayHours: 12, retainHours: 48 }) on active peer stays active and allows online switchPrimary.
        const t0 = fixture.nowMs();
        const rescheduled = await fixture.controller.execute({
          action: 'updateSchedule',
          operationId: 'op-update-active-schedule',
          expectedRevision: 1,
          targetId: 'inst-peer',
          delayHours: 12,
          retainHours: 48,
        });
        const peerAfterUpdate = rescheduled.snapshot.instances.find((i) => i.id === 'inst-peer');
        assert.equal(peerAfterUpdate?.state, 'active');
        assert.equal(peerAfterUpdate?.retireAt, t0 + 12 * HOUR_MS);
        assert.equal(peerAfterUpdate?.retainHours, 48);
        assert.equal(peerAfterUpdate?.cleanupAt, t0 + (12 + 48) * HOUR_MS);
        assert.equal(peerAfterUpdate?.onlinePrimaryAvailable, true);

        // Online switchPrimary to timed active peer clears retireAt/cleanupAt/retainHours so new Primary is never auto-retired!
        const switchedToPeer = await fixture.controller.execute({
          action: 'requestPrimary',
          operationId: 'op-switch-to-timed-peer',
          expectedRevision: rescheduled.snapshot.configRevision,
          targetId: 'inst-peer',
          online: true,
        });
        const promotedPeer = switchedToPeer.snapshot.instances.find((i) => i.id === 'inst-peer');
        assert.equal(promotedPeer?.isPrimary, true);
        assert.equal(promotedPeer?.retireAt, undefined);
        assert.equal(promotedPeer?.cleanupAt, undefined);
        assert.equal(promotedPeer?.retainHours, undefined);

        // Switch back to inst-primary so we can test immediate stop & retired retention update on inst-peer.
        const switchedBack = await fixture.controller.execute({
          action: 'requestPrimary',
          operationId: 'op-switch-back-primary',
          expectedRevision: switchedToPeer.snapshot.configRevision,
          targetId: 'inst-primary',
          online: true,
        });

        // 3. updateSchedule({ delayHours: 0 }) on active peer immediately detaches dual-write while keeping file intact for >= 1h.
        const tStop = fixture.nowMs();
        const stopped = await fixture.controller.execute({
          action: 'updateSchedule',
          operationId: 'op-stop-dual-write-now',
          expectedRevision: switchedBack.snapshot.configRevision,
          targetId: 'inst-peer',
          delayHours: 0,
        });
        const retiredPeer = stopped.snapshot.instances.find((i) => i.id === 'inst-peer');
        assert.equal(retiredPeer?.state, 'retired');
        assert.equal(retiredPeer?.retainHours, defaultStorageRetirementSchedule.retainHours);
        assert.equal(
          retiredPeer?.cleanupAt,
          tStop + defaultStorageRetirementSchedule.retainHours * HOUR_MS,
        );
        // cleanup MUST NOT be offered in actions while retention has not elapsed!
        assert.deepEqual(retiredPeer?.actions, ['updateSchedule']);
        assert.equal(fixture.manager.peerQueue.hasPeer('inst-peer'), false);
        assert.equal(fixture.peerBackend.isClosed(), true);
        assert.equal(await pathExists(fixture.peerDir), true);

        // 4. On retired peer: delayHours is rejected (conflict), retainHours: 0 is rejected (invalid_request), retainHours: 1 adjusts cleanupAt = now + 1h.
        await assert.rejects(
          () =>
            fixture.controller.execute({
              action: 'updateSchedule',
              operationId: 'op-retired-delay-conflict',
              expectedRevision: stopped.snapshot.configRevision,
              targetId: 'inst-peer',
              delayHours: 2,
            }),
          (err) => err instanceof ApplicationError && err.code === 'conflict',
        );
        await assert.rejects(
          () =>
            fixture.controller.execute({
              action: 'updateSchedule',
              operationId: 'op-retired-retain-zero',
              expectedRevision: stopped.snapshot.configRevision,
              targetId: 'inst-peer',
              retainHours: 0,
            }),
          (err) => err instanceof ApplicationError && err.code === 'invalid_request',
        );

        fixture.advanceMs(30 * 60 * 1000); // +30m
        const tShorten = fixture.nowMs();
        const shortened = await fixture.controller.execute({
          action: 'updateSchedule',
          operationId: 'op-retired-shorten-1h',
          expectedRevision: stopped.snapshot.configRevision,
          targetId: 'inst-peer',
          retainHours: 1,
        });
        const shortenedPeer = shortened.snapshot.instances.find((i) => i.id === 'inst-peer');
        assert.equal(shortenedPeer?.state, 'retired');
        assert.equal(shortenedPeer?.retainHours, 1);
        assert.equal(shortenedPeer?.cleanupAt, tShorten + 1 * HOUR_MS);
        assert.deepEqual(shortenedPeer?.actions, ['updateSchedule']);

        // After 1h elapses, cleanup appears in actions and executeDueRetirements auto-cleans it!
        fixture.advanceMs(1 * HOUR_MS);
        const dueSnap = (await fixture.controller.execute({ action: 'list' })).snapshot;
        assert.deepEqual(dueSnap.instances.find((i) => i.id === 'inst-peer')?.actions, [
          'updateSchedule',
          'cleanup',
        ]);

        const autoCleaned = await fixture.retirement.executeDueRetirements();
        assert.equal(autoCleaned.length, 1);
        assert.equal(autoCleaned[0]?.state, 'cleaned');
        assert.equal(await pathExists(fixture.peerDir), false);
        assert.equal(await pathExists(fixture.primaryDir), true);
      } finally {
        await fixture.manager.close();
      }
    });
  });

  it('executeDueRetirements auto-detaches a timed active file-backed v1 peer at retireAt and auto-cleans only pa.sqlite + sidecars at cleanupAt', async () => {
    await withTempDir(async (rootDir) => {
      const dbDir = path.join(rootDir, 'db');
      const v2Dir = await createPrivateInstanceDir(
        path.join(dbDir, 'instances'),
        'sqlite-v2-default',
      );
      const v1File = path.join(dbDir, 'pa.sqlite');
      const v1Wal = `${v1File}-wal`;
      const v1Shm = `${v1File}-shm`;
      await writeFile(v1File, 'SQLite format 3\0legacy-v1-bytes', { mode: 0o600 });
      await writeFile(v1Wal, 'wal-data', { mode: 0o600 });
      await writeFile(v1Shm, 'shm-data', { mode: 0o600 });

      let currentMs = Date.parse('2026-12-05T10:00:00.000Z');
      const nowMs = () => currentMs;
      const nowIso = () => new Date(currentMs).toISOString();

      const v2Identity = await identifyPrivatePath(v2Dir);
      const v1Identity = await identifyPrivatePath(v1File);
      const layoutPath = path.join(dbDir, 'db.json');

      const topology = await TopologyCoordinator.load({
        layoutPath,
        initialLayout: {
          configRevision: 1,
          primaryStorageId: 'sqlite-v2-default',
          instances: [
            {
              id: 'sqlite-v2-default',
              format: 'sqlite',
              formatVersion: 2,
              config: { rootDir: v2Dir },
              state: 'active',
              owned: true,
              cleanupProof: {
                kind: 'directory',
                targetPath: v2Identity.location,
                fileKey: v2Identity.cleanupFileKey,
                capturedAt: new Date().toISOString(),
              },
              updatedAt: nowIso(),
            },
            {
              id: 'sqlite-v1-legacy',
              format: 'sqlite',
              formatVersion: 1,
              config: { databasePath: v1File },
              state: 'active',
              owned: true,
              retireAt: currentMs + 24 * HOUR_MS,
              retainHours: 72,
              cleanupAt: currentMs + (24 + 72) * HOUR_MS,
              cleanupProof: {
                kind: 'file',
                targetPath: v1Identity.location,
                fileKey: v1Identity.cleanupFileKey,
                capturedAt: new Date().toISOString(),
              },
              updatedAt: nowIso(),
            },
          ],
        },
        persistInitialLayout: true,
        now: nowIso,
      });

      const v2Backend = createFakeBackend('sqlite-v2-default', { formatVersion: 2 });
      const v1Backend = createFakeBackend('sqlite-v1-legacy', { formatVersion: 1 });
      topology.registerBackend(v2Backend);
      topology.registerBackend(v1Backend);

      const manager = new StorageManager({ topology, now: nowIso, nowMs });
      const retirement = createStorageRetirementManager({
        topology,
        peerQueue: manager.peerQueue,
        nowMs,
        nowIso,
      });

      try {
        // Before 24h: peer stays active and file stays intact.
        currentMs += 23 * HOUR_MS;
        assert.equal((await retirement.executeDueRetirements()).length, 0);
        assert.equal(topology.getInstance('sqlite-v1-legacy')?.state, 'active');

        // At 24h: auto-detaches active v1 peer -> retired; file remains on disk for 72h retention!
        currentMs += 1 * HOUR_MS;
        const detached = await retirement.executeDueRetirements();
        assert.equal(detached.length, 1);
        assert.equal(detached[0]?.state, 'retired');
        assert.equal(manager.peerQueue.hasPeer('sqlite-v1-legacy'), false);
        assert.equal(v1Backend.isClosed(), true);
        assert.equal(await pathExists(v1File), true);

        // At 24h + 71h: still retained.
        currentMs += 71 * HOUR_MS;
        assert.equal((await retirement.executeDueRetirements()).length, 0);
        assert.equal(await pathExists(v1File), true);

        // At 24h + 72h: auto-cleans ONLY pa.sqlite + -wal/-shm, preserving db.json and sqlite-v2-default!
        currentMs += 1 * HOUR_MS;
        const cleaned = await retirement.executeDueRetirements();
        assert.equal(cleaned.length, 1);
        assert.equal(cleaned[0]?.state, 'cleaned');
        assert.equal(await pathExists(v1File), false);
        assert.equal(await pathExists(v1Wal), false);
        assert.equal(await pathExists(v1Shm), false);
        assert.equal(await pathExists(layoutPath), true);
        assert.equal(await pathExists(path.join(v2Dir, 'marker.txt')), true);
      } finally {
        await manager.close();
      }
    });
  });

  it('independent type-format-vX-NNN numbering, auxiliary restrictions, and permanent file retention', async () => {
    await withTempDir(async (dir) => {
      let currentMs = Date.parse('2026-12-06T00:00:00.000Z');
      const nowMs = () => currentMs;
      const nowIso = () => new Date(currentMs).toISOString();
      const HOUR_MS = 60 * 60 * 1000;

      const dbDir = path.join(dir, 'db');
      await mkdir(dbDir, { recursive: true, mode: 0o700 });
      const v1File = path.join(dbDir, 'pa.sqlite');
      await writeFile(v1File, 'legacy-sqlite-bytes', { mode: 0o600 });
      const v1Identity = await identifyPrivatePath(v1File);
      assert.equal(v1Identity?.kind, 'file');

      const layoutPath = path.join(dbDir, 'db.json');
      const topology = await TopologyCoordinator.load({
        layoutPath,
        persistInitialLayout: true,
        now: nowIso,
        initialLayout: {
          configRevision: 1,
          primaryStorageId: 'standard-sqlite-v2-001',
          instances: [
            {
              id: 'standard-sqlite-v2-001',
              type: 'standard',
              format: 'sqlite',
              formatVersion: 2,
              state: 'active',
              owned: true,
              config: { rootDir: path.join(dbDir, 'instances', 'standard-sqlite-v2-001') },
              updatedAt: nowIso(),
            },
            {
              id: 'standard-sqlite-v1-001',
              type: 'standard',
              format: 'sqlite',
              formatVersion: 1,
              state: 'active',
              owned: true,
              config: { databasePath: v1File },
              retireAt: currentMs + 24 * HOUR_MS,
              retainHours: 72,
              cleanupAt: currentMs + 96 * HOUR_MS,
              cleanupProof: {
                kind: 'file',
                targetPath: v1File,
                fileKey: v1Identity.cleanupFileKey,
                capturedAt: new Date().toISOString(),
              },
              updatedAt: nowIso(),
            },
          ],
        },
      });
      topology.registerBackend(createFakeBackend('standard-sqlite-v2-001', { formatVersion: 2 }));
      topology.registerBackend(createFakeBackend('standard-sqlite-v1-001', { formatVersion: 1 }));
      const manager = new StorageManager({ topology, now: nowIso, nowMs });

      try {
        const retirement = createStorageRetirementManager({
          topology,
          peerQueue: manager.peerQueue,
          nowMs,
          nowIso,
        });
        const controller = createStorageInstancesController({
          manager,
          formats: [
            {
              format: 'sqlite',
              formatVersion: 2,
              type: 'standard',
              displayName: 'SQLite v2',
              factory: { open: async () => createFakeBackend('unused', { formatVersion: 2 }) },
            },
            {
              format: 'sqlite',
              formatVersion: 1,
              type: 'auxiliary',
              displayName: 'SQLite v1 Aux',
              factory: { open: async () => createFakeBackend('unused', { formatVersion: 1 }) },
            },
          ],
          retirement,
          nowMs,
          nowIso,
        });

        // Independent numbering per (type, format, version):
        // standard sqlite@2 -> 002; auxiliary sqlite@2 -> 001; auxiliary sqlite@1 -> 001.
        const initial = await controller.execute({ action: 'list' });
        const c1 = await controller.execute({
          action: 'create',
          operationId: 'op-std-v2-2',
          expectedRevision: initial.snapshot.configRevision,
          format: { format: 'sqlite', formatVersion: 2 },
          config: {},
        });
        assert.ok(c1.snapshot.instances.some((i) => i.id === 'standard-sqlite-v2-002'));

        const c2 = await controller.execute({
          action: 'create',
          operationId: 'op-aux-v2-1',
          expectedRevision: c1.snapshot.configRevision,
          format: { format: 'sqlite', formatVersion: 2 },
          type: 'auxiliary',
          config: {},
        });
        const auxV2 = c2.snapshot.instances.find((i) => i.id === 'auxiliary-sqlite-v2-001');
        assert.equal(auxV2?.type, 'auxiliary');
        assert.equal(auxV2?.name, 'auxiliary-sqlite-v2-001');

        const c3 = await controller.execute({
          action: 'create',
          operationId: 'op-aux-v1-1',
          expectedRevision: c2.snapshot.configRevision,
          format: { format: 'sqlite', formatVersion: 1 },
          config: {},
        });
        const auxV1 = c3.snapshot.instances.find((i) => i.id === 'auxiliary-sqlite-v1-001');
        assert.equal(auxV1?.type, 'auxiliary');

        // Auxiliary instances cannot be created with makePrimary or promoted via requestPrimary.
        await assert.rejects(
          () =>
            controller.execute({
              action: 'create',
              operationId: 'op-aux-primary-bad',
              expectedRevision: c3.snapshot.configRevision,
              format: { format: 'sqlite', formatVersion: 2 },
              type: 'auxiliary',
              makePrimary: true,
              config: {},
            }),
          (error) => error instanceof ApplicationError && error.code === 'invalid_request',
        );

        await topology.updateInstanceState(
          'auxiliary-sqlite-v2-001',
          c3.snapshot.configRevision,
          'active',
        );
        topology.registerBackend(
          createFakeBackend('auxiliary-sqlite-v2-001', { formatVersion: 2 }),
        );
        const afterAuxActive = await controller.execute({ action: 'list' });
        const auxView = afterAuxActive.snapshot.instances.find(
          (i) => i.id === 'auxiliary-sqlite-v2-001',
        );
        assert.equal(auxView?.actions.includes('requestPrimary'), false);
        assert.equal(auxView?.onlinePrimaryAvailable, undefined);

        await assert.rejects(
          () =>
            controller.execute({
              action: 'requestPrimary',
              operationId: 'op-promote-aux-bad',
              expectedRevision: afterAuxActive.snapshot.configRevision,
              targetId: 'auxiliary-sqlite-v2-001',
              online: true,
            }),
          (error) => error instanceof ApplicationError && error.code === 'conflict',
        );

        // Enable permanent retention on active v1 peer -> survives 24h detach & 1000h later.
        const permSet = await controller.execute({
          action: 'updateSchedule',
          operationId: 'op-perm-v1',
          expectedRevision: afterAuxActive.snapshot.configRevision,
          targetId: 'standard-sqlite-v1-001',
          retainPermanently: true,
        });
        const permV1 = permSet.snapshot.instances.find((i) => i.id === 'standard-sqlite-v1-001');
        assert.equal(permV1?.retainPermanently, true);
        assert.equal(permV1?.cleanupAt, undefined);
        assert.equal(permV1?.retainHours, undefined);

        currentMs += 24 * HOUR_MS;
        const detached = await retirement.executeDueRetirements();
        assert.equal(detached.length, 1);
        assert.equal(detached[0]?.state, 'retired');
        assert.equal(detached[0]?.retainPermanently, true);
        assert.equal(detached[0]?.cleanupAt, undefined);

        // Even 1000 hours later, auto-cleanup does nothing and manual cleanup is blocked!
        currentMs += 1000 * HOUR_MS;
        assert.equal((await retirement.executeDueRetirements()).length, 0);
        assert.equal(await pathExists(v1File), true);

        const afterWait = await controller.execute({ action: 'list' });
        const retiredPermView = afterWait.snapshot.instances.find(
          (i) => i.id === 'standard-sqlite-v1-001',
        );
        assert.equal(retiredPermView?.actions.includes('cleanup'), false);
        assert.equal(retiredPermView?.actions.includes('updateSchedule'), true);

        await assert.rejects(
          () =>
            controller.execute({
              action: 'cleanup',
              operationId: 'op-cleanup-perm-bad',
              expectedRevision: afterWait.snapshot.configRevision,
              targetId: 'standard-sqlite-v1-001',
            }),
          (error) => error instanceof ApplicationError && error.code === 'conflict',
        );

        // Turning off permanent retention without retainHours is rejected.
        await assert.rejects(
          () =>
            controller.execute({
              action: 'updateSchedule',
              operationId: 'op-finite-missing-hours',
              expectedRevision: afterWait.snapshot.configRevision,
              targetId: 'standard-sqlite-v1-001',
              retainPermanently: false,
            }),
          (error) => error instanceof ApplicationError && error.code === 'invalid_request',
        );

        // Turning off permanent retention with retainHours=2 enables cleanup after 2h.
        const finiteSet = await controller.execute({
          action: 'updateSchedule',
          operationId: 'op-finite-v1',
          expectedRevision: afterWait.snapshot.configRevision,
          targetId: 'standard-sqlite-v1-001',
          retainHours: 2,
          retainPermanently: false,
        });
        const finiteV1 = finiteSet.snapshot.instances.find(
          (i) => i.id === 'standard-sqlite-v1-001',
        );
        assert.equal(finiteV1?.retainPermanently, undefined);
        assert.equal(finiteV1?.retainHours, 2);
        assert.equal(finiteV1?.cleanupAt, currentMs + 2 * HOUR_MS);

        // While cleanupPending is true, updateSchedule must fail closed with conflict.
        await topology.mutateLayout(finiteSet.snapshot.configRevision, (layout, mutatedAt) => ({
          layout: {
            ...layout,
            instances: layout.instances.map((item) =>
              item.id === 'standard-sqlite-v1-001'
                ? { ...item, cleanupPending: true, updatedAt: mutatedAt }
                : item,
            ),
          },
          result: undefined,
        }));
        await assert.rejects(
          () =>
            controller.execute({
              action: 'updateSchedule',
              operationId: 'op-perm-during-cleanup-pending',
              expectedRevision: topology.configRevision,
              targetId: 'standard-sqlite-v1-001',
              retainPermanently: true,
            }),
          (error) => error instanceof ApplicationError && error.code === 'conflict',
        );
        // Clear simulated cleanupPending so scheduled cleanup can run.
        await topology.mutateLayout(topology.configRevision, (layout, mutatedAt) => ({
          layout: {
            ...layout,
            instances: layout.instances.map((item) => {
              if (item.id !== 'standard-sqlite-v1-001') return item;
              const { cleanupPending: _cleared, ...rest } = item;
              return { ...rest, updatedAt: mutatedAt };
            }),
          },
          result: undefined,
        }));

        currentMs += 2 * HOUR_MS;
        const cleaned = await retirement.executeDueRetirements();
        assert.equal(cleaned.length, 1);
        assert.equal(cleaned[0]?.state, 'cleaned');
        assert.equal(await pathExists(v1File), false);

        // Dismissing standard-sqlite-v2-002 must not cause the next created standard sqlite@2 to reuse 002.
        await controller.execute({
          action: 'retire',
          operationId: 'op-retire-std-v2-2',
          expectedRevision: topology.configRevision,
          targetId: 'standard-sqlite-v2-002',
          delayed: false,
        });
        await controller.execute({
          action: 'dismissCleaned',
          operationId: 'op-dismiss-std-v2-2',
          expectedRevision: topology.configRevision,
          targetId: 'standard-sqlite-v2-002',
        });
        const c4 = await controller.execute({
          action: 'create',
          operationId: 'op-std-v2-3',
          expectedRevision: topology.configRevision,
          format: { format: 'sqlite', formatVersion: 2 },
          config: {},
        });
        assert.ok(
          c4.snapshot.instances.some((i) => i.id === 'standard-sqlite-v2-003'),
          'expected max+1 sequence allocation (003) after 002 was dismissed',
        );
      } finally {
        await manager.close();
      }
    });
  });

  it("defers destructive disk cleanup while a detached backend's quarantined write or deferred close is still pending", async () => {
    await withTempDir(async (dir) => {
      let currentMs = Date.parse('2026-12-08T00:00:00.000Z');
      const nowMs = () => currentMs;
      const nowIso = () => new Date(currentMs).toISOString();
      const HOUR_MS = 60 * 60 * 1000;

      const primaryDir = await createPrivateInstanceDir(dir, 'drain-primary');
      const peerDir = await createPrivateInstanceDir(dir, 'drain-peer');
      const primaryIdentity = await identifyPrivatePath(primaryDir);
      const peerIdentity = await identifyPrivatePath(peerDir);
      const layoutPath = path.join(dir, 'db.json');

      const topology = await TopologyCoordinator.load({
        layoutPath,
        persistInitialLayout: true,
        now: nowIso,
        initialLayout: {
          configRevision: 1,
          primaryStorageId: 'inst-primary',
          instances: [
            {
              id: 'inst-primary',
              format: 'sqlite',
              formatVersion: 2,
              config: { rootDir: primaryDir },
              state: 'active',
              owned: true,
              cleanupProof: {
                targetPath: primaryIdentity.location,
                fileKey: primaryIdentity.cleanupFileKey,
                capturedAt: new Date().toISOString(),
              },
              updatedAt: nowIso(),
            },
            {
              id: 'inst-peer',
              format: 'sqlite',
              formatVersion: 1,
              config: { rootDir: peerDir },
              state: 'active',
              owned: true,
              cleanupProof: {
                targetPath: peerIdentity.location,
                fileKey: peerIdentity.cleanupFileKey,
                capturedAt: new Date().toISOString(),
              },
              updatedAt: nowIso(),
            },
          ],
        },
      });

      let applyStartedResolve;
      const applyStarted = new Promise((r) => {
        applyStartedResolve = r;
      });
      let releaseApply;
      const applyGate = new Promise((r) => {
        releaseApply = r;
      });
      let closeStartedResolve;
      const closeStarted = new Promise((r) => {
        closeStartedResolve = r;
      });
      let releaseClose;
      const closeGate = new Promise((r) => {
        releaseClose = r;
      });

      const primaryBackend = createFakeBackend('inst-primary', { formatVersion: 2 });
      const peerBackend = createFakeBackend('inst-peer', {
        formatVersion: 1,
        async onApply() {
          applyStartedResolve();
          await applyGate;
        },
        async onClose() {
          closeStartedResolve();
          await closeGate;
        },
      });
      topology.registerBackend(primaryBackend);
      topology.registerBackend(peerBackend);

      const manager = new StorageManager({ topology, now: nowIso, nowMs });
      const retirement = createStorageRetirementManager({
        topology,
        peerQueue: manager.peerQueue,
        nowMs,
        nowIso,
      });
      const controller = createStorageInstancesController({
        manager,
        formats: createTestFormats(),
        retirement,
        nowMs,
        nowIso,
      });

      try {
        // Trigger an in-flight peer apply() so unregistering the peer puts it into quarantine.
        await manager.peerQueue.enqueue({
          batchId: 'b-quarantine-1',
          streamKey: 'shared',
          committedAt: nowIso(),
          mutations: [],
        });
        await applyStarted;

        // Immediately retire inst-peer while apply() is still in-flight: must not block retirement.
        const retired = await retirement.scheduleRetirement('inst-peer', {
          delayed: false,
          schedule: { delayHours: 0, retainHours: 1 },
        });
        assert.equal(retired.state, 'retired');
        assert.equal(retirement.isBackendDrainPending('inst-peer'), true);

        // Advance past retention window so cleanupAt is due.
        currentMs += 2 * HOUR_MS;

        // Phase A: Quarantined apply() is still pending -> cleanup must be deferred without blocking lifecycle lock.
        const snapPhaseA = (await controller.execute({ action: 'list' })).snapshot;
        const viewPhaseA = snapPhaseA.instances.find((item) => item.id === 'inst-peer');
        assert.equal(viewPhaseA?.actions.includes('cleanup'), false);
        assert.equal((await retirement.executeDueRetirements()).length, 0);
        await assert.rejects(
          () => retirement.cleanupRetiredInstance('inst-peer', { now: currentMs }),
          (error) =>
            error instanceof ApplicationError &&
            error.code === 'conflict' &&
            /draining or closing/i.test(error.message),
        );
        assert.equal(topology.getInstance('inst-peer')?.cleanupBlockedReason, undefined);
        assert.equal(await pathExists(path.join(peerDir, 'marker.txt')), true);

        // Phase B: Release quarantined apply(); deferred backend.close() starts and stays pending.
        releaseApply();
        await closeStarted;
        assert.equal(retirement.isBackendDrainPending('inst-peer'), true);
        const snapPhaseB = (await controller.execute({ action: 'list' })).snapshot;
        const viewPhaseB = snapPhaseB.instances.find((item) => item.id === 'inst-peer');
        assert.equal(viewPhaseB?.actions.includes('cleanup'), false);
        assert.equal((await retirement.executeDueRetirements()).length, 0);
        await assert.rejects(
          () => retirement.cleanupRetiredInstance('inst-peer', { now: currentMs }),
          (error) =>
            error instanceof ApplicationError &&
            error.code === 'conflict' &&
            /draining or closing/i.test(error.message),
        );
        assert.equal(await pathExists(path.join(peerDir, 'marker.txt')), true);

        // Phase C: Release deferred backend.close() -> cleanup becomes eligible and succeeds cleanly!
        releaseClose();
        for (let i = 0; i < 50 && retirement.isBackendDrainPending('inst-peer'); i++) {
          await new Promise((r) => setTimeout(r, 10));
        }
        assert.equal(retirement.isBackendDrainPending('inst-peer'), false);
        assert.equal(peerBackend.isClosed(), true);

        const snapPhaseC = (await controller.execute({ action: 'list' })).snapshot;
        const viewPhaseC = snapPhaseC.instances.find((item) => item.id === 'inst-peer');
        assert.equal(viewPhaseC?.actions.includes('cleanup'), true);

        const cleaned = await retirement.executeDueRetirements();
        assert.equal(cleaned.length, 1);
        assert.equal(cleaned[0]?.state, 'cleaned');
        assert.equal(await pathExists(peerDir), false);
      } finally {
        releaseApply();
        releaseClose();
        await manager.close();
      }
    });
  });
});
