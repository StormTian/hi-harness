import { ApplicationError } from '@hi-harness/contracts';
import type { DrainPeersOptions, DrainResult, HybridPeerQueue } from './hybrid-peer-queue.js';
import type { MonotonicIdAllocator } from './monotonic-id.js';
import { cloneMutationBatch, type LogicalMutationBatch } from './mutations.js';
import type { PrimaryReadGateway } from './read-gateway.js';
import type { StreamLockManager } from './stream-lock.js';
import {
  StorageClosedError,
  type StorageOperationReceiptInput,
  type SwitchPrimaryResult,
  type TopologyCoordinator,
} from './topology.js';
import type { InMemoryVersionTracker } from './version-tracker.js';

export interface MultiWriteExecutorDeps {
  readonly topology: TopologyCoordinator;
  readonly locks: StreamLockManager;
  readonly readGateway: PrimaryReadGateway;
  readonly versionTracker: InMemoryVersionTracker;
  readonly monotonicIds: MonotonicIdAllocator;
  readonly peerQueue: HybridPeerQueue;
}

export interface CommitBatchOptions {
  /**
   * Set to `true` when the caller (e.g. a pessimistic `DomainCommandPlanner`) already holds
   * `StreamLockManager.runExclusive(batch.streamKey)`.
   */
  readonly lockHeld?: boolean;
  /**
   * Set to `true` when the caller already holds `topology.runPaused(...)` (e.g. `accounts.claimGuest`),
   * so `commit()` does not deadlock trying to re-enter the write drain barrier.
   */
  readonly topologyPauseHeld?: boolean;
}

export interface SwitchPrimaryOptions {
  readonly timeoutMs?: number;
  readonly expectedRevision?: number;
  readonly operationReceipt?: StorageOperationReceiptInput;
}

export interface CloseExecutorOptions {
  readonly localTimeoutMs?: number;
  readonly remoteTimeoutMs?: number;
  /** When true (default), marks any peer that failed to drain before timeout as `needs_rebuild` in `db.json`. */
  readonly markTimedOutNeedsRebuild?: boolean;
  /** When true (default), closes all registered backends after draining the peer queue. */
  readonly closeBackends?: boolean;
}

/**
 * Coordinates synchronous Primary commits with asynchronous multi-peer replication:
 * 1. Serializes writes per `streamKey` via `StreamLockManager` (unless `lockHeld: true`).
 * 2. Enters the `TopologyCoordinator` write drain barrier.
 * 3. Applies an owned snapshot of `batch` synchronously to the current Primary backend (NO 2PC).
 * 4. Updates `PrimaryReadGateway` (`RecordCache`) and `InMemoryVersionTracker`.
 * 5. Enqueues `batch` into `HybridPeerQueue` and returns immediately without waiting on Peer I/O.
 */
export class MultiWriteExecutor {
  readonly topology: TopologyCoordinator;
  readonly locks: StreamLockManager;
  readonly readGateway: PrimaryReadGateway;
  readonly versionTracker: InMemoryVersionTracker;
  readonly monotonicIds: MonotonicIdAllocator;
  readonly peerQueue: HybridPeerQueue;

  private closePromise: Promise<DrainResult> | null = null;

  constructor(deps: MultiWriteExecutorDeps) {
    this.topology = deps.topology;
    this.locks = deps.locks;
    this.readGateway = deps.readGateway;
    this.versionTracker = deps.versionTracker;
    this.monotonicIds = deps.monotonicIds;
    this.peerQueue = deps.peerQueue;
  }

  async commit(batch: LogicalMutationBatch, options: CommitBatchOptions = {}): Promise<void> {
    // Capture a deeply owned snapshot before any async boundary so caller mutations cannot corrupt state.
    const snapshot = cloneMutationBatch(batch);

    const execute = async (): Promise<void> => {
      if (options.topologyPauseHeld) {
        if (this.topology.isClosed) {
          throw new StorageClosedError('storage_closed');
        }
      } else {
        await this.topology.enterWrite();
      }
      try {
        const endPrimaryCommit = await this.peerQueue.beginPrimaryCommit();
        try {
          const primary = this.topology.getPrimary();
          await primary.writer.apply(snapshot, { enforceExpectedRevision: true });

          // Post-commit fault isolation: Primary commit has durably succeeded, so post-commit
          // cache/version/queue errors MUST NEVER reject back to the caller.
          try {
            this.readGateway.applyBatch(snapshot);
          } catch {
            try {
              this.readGateway.clearCache();
            } catch {
              // Keep committed write successful even if cache invalidation fails.
            }
          }

          try {
            this.versionTracker.applyBatch(snapshot);
          } catch {
            try {
              this.versionTracker.reset();
            } catch {
              // Keep committed write successful even if version reset fails.
            }
          }

          try {
            // TODO: 通过本地轻量 RecoveryJournal 建立全局唯一提交点（Commit Point），将未消费批次持久化到本地日志，在崩溃重启后自动重放补齐各非主 Peer。
            await this.peerQueue.enqueue(snapshot);
          } catch (enqueueError) {
            const reason = `post_commit_enqueue_failed: ${
              enqueueError instanceof Error ? enqueueError.message : String(enqueueError)
            }`;
            const peerIds = new Set<string>([
              ...this.peerQueue.getActivePeerIds(),
              ...this.topology.getActivePeers().map((peer) => peer.id),
            ]);
            for (const peerId of peerIds) {
              try {
                await this.peerQueue.unregisterPeer(peerId);
              } catch {
                // Best-effort worker stop.
              }
              try {
                await this.topology.markNeedsRebuild(peerId, reason);
              } catch {
                // Never fail a durably committed Primary write.
              }
            }
          }
        } finally {
          endPrimaryCommit();
        }
      } finally {
        if (!options.topologyPauseHeld) {
          this.topology.leaveWrite();
        }
      }
    };

    if (options.lockHeld) {
      return execute();
    }
    return this.locks.runExclusive(snapshot.streamKey, execute);
  }

  flushPeers(options: DrainPeersOptions = {}): Promise<DrainResult> {
    return this.peerQueue.drain(options);
  }

  async switchPrimary(
    targetId: string,
    options: SwitchPrimaryOptions = {},
  ): Promise<SwitchPrimaryResult> {
    return this.topology.switchPrimary(targetId, {
      ...(options.expectedRevision !== undefined
        ? { expectedRevision: options.expectedRevision }
        : {}),
      ...(options.operationReceipt !== undefined
        ? { operationReceipt: options.operationReceipt }
        : {}),
      flushPeer: async (peerId) => {
        if (this.peerQueue.isPeerQuarantined(peerId)) {
          throw new ApplicationError(
            'unavailable',
            `peer_apply_in_flight: cannot promote peer "${peerId}" while an earlier apply call is still in flight`,
          );
        }
        // Under the paused write barrier, target MUST be actively registered and fully caught up.
        if (!this.peerQueue.hasPeer(peerId)) {
          throw new ApplicationError(
            'conflict',
            `Cannot switch primary to "${peerId}": peer is not registered in replication queue`,
          );
        }
        const drainResult = await this.peerQueue.drain({
          peerIds: [peerId],
          ...(options.timeoutMs === undefined ? {} : { timeoutMs: options.timeoutMs }),
        });
        const status = drainResult.peers[peerId];
        const headSeq = this.peerQueue.stats().headSeq;
        if (
          !drainResult.ok ||
          status?.status !== 'drained' ||
          status.cursor !== drainResult.targetSeq ||
          status.cursor !== headSeq ||
          !this.peerQueue.hasPeer(peerId)
        ) {
          throw new ApplicationError(
            'unavailable',
            `Cannot switch primary to "${peerId}": peer drain ${status?.status ?? 'failed'}`,
          );
        }
        return { ok: true };
      },
      onSwitched: async ({ previousPrimaryId, nextPrimaryId }) => {
        this.readGateway.clearCache();
        this.monotonicIds.reset();
        this.versionTracker.reset();

        if (this.peerQueue.hasPeer(nextPrimaryId)) {
          await this.peerQueue.unregisterPeer(nextPrimaryId);
        }

        const oldPrimaryInstance = this.topology.getInstance(previousPrimaryId);
        const oldPrimaryBackend = this.topology.getBackend(previousPrimaryId);
        if (
          previousPrimaryId !== nextPrimaryId &&
          oldPrimaryInstance?.state === 'active' &&
          oldPrimaryBackend &&
          !this.peerQueue.hasPeer(previousPrimaryId)
        ) {
          this.peerQueue.registerPeer(oldPrimaryBackend, {
            isRemote: Boolean(oldPrimaryInstance.isRemote),
          });
        }
      },
    });
  }

  close(options: CloseExecutorOptions = {}): Promise<DrainResult> {
    if (this.closePromise) return this.closePromise;
    this.closePromise = this.performClose(options);
    return this.closePromise;
  }

  private async performClose(options: CloseExecutorOptions): Promise<DrainResult> {
    return this.topology.runLifecycle(async () => {
      await this.topology.pause({ rejectNewWrites: true, permanent: true });

      const drainResult = await this.peerQueue.drain({
        ...(options.localTimeoutMs === undefined ? {} : { localTimeoutMs: options.localTimeoutMs }),
        ...(options.remoteTimeoutMs === undefined
          ? {}
          : { remoteTimeoutMs: options.remoteTimeoutMs }),
      });

      const markTimedOut = options.markTimedOutNeedsRebuild ?? true;
      let markError: unknown = null;
      if (markTimedOut) {
        for (const [peerId, status] of Object.entries(drainResult.peers)) {
          if (status.status === 'timed_out') {
            try {
              await this.topology.markNeedsRebuild(peerId, 'close_drain_timeout');
              await this.peerQueue.unregisterPeer(peerId).catch(() => undefined);
            } catch (error) {
              markError = error;
              break;
            }
          }
        }
      }

      const shouldCloseBackends = options.closeBackends !== false;
      const quarantineWaitTimeoutMs = Math.min(
        options.localTimeoutMs ?? 1_000,
        options.remoteTimeoutMs ?? 1_000,
      );

      if (markError !== null) {
        await this.peerQueue
          .close({ preserveQueueDir: true, quarantineWaitTimeoutMs })
          .catch(() => undefined);
        if (shouldCloseBackends) {
          await Promise.allSettled(
            this.topology.getAllBackends().map((backend) => backend.close()),
          );
        }
        throw markError;
      }

      await this.peerQueue.close({ quarantineWaitTimeoutMs });
      if (shouldCloseBackends) {
        await Promise.allSettled(this.topology.getAllBackends().map((backend) => backend.close()));
      }
      return drainResult;
    });
  }
}
