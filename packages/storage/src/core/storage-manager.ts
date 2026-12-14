import {
  assertDataScope,
  type AccountRequestContext,
  type ConversationHistoryQuery,
  type JsonValue,
  type RequestContext,
} from '@hi-harness/contracts';
import type {
  AccountStore,
  GoalProgressStore,
  GoalStore,
  SqliteStorageHandle,
  StorageService,
  TaskStore,
} from '../api.js';
import { createAccountsPlanner } from '../planners/accounts-planner.js';
import { createMemoryPlanners, type PlannedMemoryStores } from '../planners/memory-planner.js';
import { createPlanningPlanners } from '../planners/planning-planner.js';
import { createStatsPlanners, type PlannedStatsStores } from '../planners/stats-planner.js';
import {
  TransactionRecorder,
  type RecorderTransaction,
  type TransactionRecorderCallOptions,
} from '../planners/transaction-recorder.js';
import {
  HybridPeerQueue,
  type DrainPeersOptions,
  type DrainResult,
  type HybridPeerQueueOptions,
  type HybridPeerQueueStats,
} from './hybrid-peer-queue.js';
import { MonotonicIdAllocator } from './monotonic-id.js';
import {
  MultiWriteExecutor,
  type CloseExecutorOptions,
  type SwitchPrimaryOptions,
} from './multi-write-executor.js';
import {
  PrimaryReadGateway,
  type RecordCacheOptions,
  type RecordCacheStats,
} from './read-gateway.js';
import type { StorageBackend } from './backend.js';
import { StreamLockManager } from './stream-lock.js';
import {
  TopologyCoordinator,
  type StorageTopologyLayout,
  type SwitchPrimaryResult,
} from './topology.js';
import { InMemoryVersionTracker } from './version-tracker.js';

export interface StorageManagerOptions {
  readonly topology: TopologyCoordinator;
  readonly exclusive?: boolean;
  readonly cacheOptions?: RecordCacheOptions;
  readonly peerQueueOptions?: HybridPeerQueueOptions;
  /** Optional pre-built core components (for advanced composition or testing). */
  readonly locks?: StreamLockManager;
  readonly readGateway?: PrimaryReadGateway;
  readonly versionTracker?: InMemoryVersionTracker;
  readonly monotonicIds?: MonotonicIdAllocator;
  readonly peerQueue?: HybridPeerQueue;
  readonly now?: () => string;
  readonly nowMs?: () => number;
}

export interface OpenStandaloneStorageOptions extends Omit<StorageManagerOptions, 'topology'> {
  readonly backend: StorageBackend;
  readonly id?: string;
  readonly format?: string;
  readonly formatVersion?: number;
  readonly config?: Record<string, unknown>;
  readonly layoutPath?: string;
  readonly persistInitialLayout?: boolean;
  readonly databasePath?: string;
  readonly schemaVersion?: number;
  readonly startup?: 'initialized' | 'migrated' | 'ready';
  readonly closeBackendOnClose?: boolean;
}

export interface StandaloneStorageHandle extends SqliteStorageHandle {
  readonly manager: StorageManager;
  readonly topology: TopologyCoordinator;
  readonly memory: PlannedMemoryStores;
  readonly stats: PlannedStatsStores;
  flushPeers(options?: DrainPeersOptions): Promise<DrainResult>;
  switchPrimary(targetId: string, options?: SwitchPrimaryOptions): Promise<SwitchPrimaryResult>;
  peerQueueStats(): HybridPeerQueueStats;
  cacheStats(): RecordCacheStats;
}

export interface StorageManagerHandleMeta {
  readonly databasePath: string;
  readonly schemaVersion: number;
  readonly startup: 'initialized' | 'migrated' | 'ready';
  readonly close: () => Promise<void>;
}

/**
 * Clean-room unified storage facade assembling the async multi-write kernel
 * (`TopologyCoordinator`, `StreamLockManager`, `PrimaryReadGateway`, `HybridPeerQueue`,
 * `MultiWriteExecutor`, `MonotonicIdAllocator`, `InMemoryVersionTracker`) with
 * `TransactionRecorder` and the 4 pure-TS `DomainCommandPlanner` modules covering all 9 stores.
 */
export class StorageManager implements StorageService {
  readonly topology: TopologyCoordinator;
  readonly locks: StreamLockManager;
  readonly readGateway: PrimaryReadGateway;
  readonly versionTracker: InMemoryVersionTracker;
  readonly monotonicIds: MonotonicIdAllocator;
  readonly peerQueue: HybridPeerQueue;
  readonly multiWrite: MultiWriteExecutor;
  readonly recorder: TransactionRecorder;

  readonly accounts: AccountStore;
  readonly goals: GoalStore;
  readonly tasks: TaskStore;
  readonly goalProgress: GoalProgressStore;
  readonly memory: PlannedMemoryStores;
  readonly stats: PlannedStatsStores;

  constructor(options: StorageManagerOptions) {
    const exclusive = options.exclusive ?? true;
    const now = options.now ?? (() => new Date().toISOString());
    const nowMs = options.nowMs ?? (() => Date.now());

    this.topology = options.topology;
    this.locks = options.locks ?? new StreamLockManager();
    this.readGateway =
      options.readGateway ??
      new PrimaryReadGateway(() => this.topology.getPrimary().reader, {
        exclusive,
        ...(options.cacheOptions ? { cacheOptions: options.cacheOptions } : {}),
      });
    this.versionTracker = options.versionTracker ?? new InMemoryVersionTracker(exclusive);
    this.monotonicIds =
      options.monotonicIds ?? new MonotonicIdAllocator(() => this.topology.getPrimary().reader);

    if (options.peerQueue) {
      this.peerQueue = options.peerQueue;
    } else {
      const userOnNeedsRebuild = options.peerQueueOptions?.onPeerNeedsRebuild;
      this.peerQueue = new HybridPeerQueue({
        ...options.peerQueueOptions,
        onPeerNeedsRebuild: async (peerId, reason, error) => {
          await this.topology.markNeedsRebuild(peerId, reason);
          await userOnNeedsRebuild?.(peerId, reason, error);
        },
      });
    }

    for (const peer of this.topology.getActivePeers()) {
      if (!this.peerQueue.hasPeer(peer.id)) {
        this.peerQueue.registerPeer(peer, { isRemote: this.topology.isRemote(peer.id) });
      }
    }

    this.multiWrite = new MultiWriteExecutor({
      topology: this.topology,
      locks: this.locks,
      readGateway: this.readGateway,
      versionTracker: this.versionTracker,
      monotonicIds: this.monotonicIds,
      peerQueue: this.peerQueue,
    });

    this.recorder = new TransactionRecorder({
      readGateway: this.readGateway,
      locks: this.locks,
      multiWrite: this.multiWrite,
      now,
    });

    this.accounts = createAccountsPlanner({
      readGateway: this.readGateway,
      locks: this.locks,
      multiWrite: this.multiWrite,
      topology: this.topology,
      now,
    });

    const planning = createPlanningPlanners({
      readGateway: this.readGateway,
      locks: this.locks,
      multiWrite: this.multiWrite,
      monotonicIds: this.monotonicIds,
      versionTracker: this.versionTracker,
      now,
    });
    this.goals = planning.goals;
    this.tasks = planning.tasks;
    this.goalProgress = planning.goalProgress;

    this.memory = createMemoryPlanners({
      readGateway: this.readGateway,
      locks: this.locks,
      multiWrite: this.multiWrite,
      monotonicIds: this.monotonicIds,
      now,
    });

    this.stats = createStatsPlanners({
      readGateway: this.readGateway,
      locks: this.locks,
      multiWrite: this.multiWrite,
      nowMs,
    });
  }

  async readRecordValue(
    context: RequestContext,
    collection: string,
    id: string,
    signal?: AbortSignal,
  ): Promise<JsonValue | undefined> {
    assertDataScope(context.scope);
    signal?.throwIfAborted();
    const record = await this.readGateway.getRecord<JsonValue>(context.scope, collection, id);
    signal?.throwIfAborted();
    return record?.value;
  }

  readHistory(
    context: RequestContext,
    query: ConversationHistoryQuery,
    startedAt?: number,
  ): Promise<JsonValue> {
    return this.recorder.readHistory(context, query, startedAt);
  }

  accountTransaction<T>(
    context: AccountRequestContext,
    operation: (transaction: RecorderTransaction) => Promise<T>,
    options?: TransactionRecorderCallOptions,
  ): Promise<T> {
    return this.recorder.accountTransaction(context, operation, options);
  }

  transaction<T>(
    context: RequestContext,
    operation: (transaction: RecorderTransaction) => Promise<T>,
    options?: TransactionRecorderCallOptions,
  ): Promise<T> {
    return this.recorder.transaction(context, operation, options);
  }

  flushPeers(options?: DrainPeersOptions): Promise<DrainResult> {
    return this.multiWrite.flushPeers(options);
  }

  switchPrimary(targetId: string, options?: SwitchPrimaryOptions): Promise<SwitchPrimaryResult> {
    return this.multiWrite.switchPrimary(targetId, options);
  }

  close(options?: CloseExecutorOptions): Promise<DrainResult> {
    return this.multiWrite.close(options);
  }

  peerQueueStats(): HybridPeerQueueStats {
    return this.peerQueue.stats();
  }

  cacheStats(): RecordCacheStats {
    return this.readGateway.cache.stats();
  }

  /**
   * Adapts this `StorageManager` to the standard `SqliteStorageHandle` surface
   * without duplicating method forwarding across runtime bootstrap and tests.
   */
  toStorageHandle(meta: StorageManagerHandleMeta): SqliteStorageHandle {
    return {
      accounts: this.accounts,
      goals: this.goals,
      tasks: this.tasks,
      goalProgress: this.goalProgress,
      readRecordValue: (context, collection, id, signal) =>
        this.readRecordValue(context, collection, id, signal),
      readHistory: (context, query, startedAt) => this.readHistory(context, query, startedAt),
      accountTransaction: (context, operation) => this.accountTransaction(context, operation),
      transaction: (context, operation, options) => this.transaction(context, operation, options),
      databasePath: meta.databasePath,
      schemaVersion: meta.schemaVersion,
      startup: meta.startup,
      close: meta.close,
    };
  }

  /**
   * Single unified factory for opening a standalone single-instance `StorageManager`
   * (used by tests, tools, and direct backend harnesses) with automatic backend teardown.
   */
  static async openStandalone(
    options: OpenStandaloneStorageOptions,
  ): Promise<StandaloneStorageHandle> {
    const id = options.id ?? options.backend.id;
    const now = options.now ?? (() => new Date().toISOString());
    const initialLayout: StorageTopologyLayout = {
      configRevision: 1,
      primaryStorageId: id,
      instances: [
        {
          id,
          format: options.format ?? options.backend.format,
          formatVersion: options.formatVersion ?? options.backend.formatVersion,
          ...(options.config !== undefined ? { config: options.config } : {}),
          state: 'active',
          owned: true,
          updatedAt: now(),
        },
      ],
    };

    const topology = await TopologyCoordinator.load({
      ...(options.layoutPath !== undefined ? { layoutPath: options.layoutPath } : {}),
      initialLayout,
      persistInitialLayout: options.persistInitialLayout ?? false,
      now,
    });
    topology.registerBackend(options.backend);

    const {
      backend,
      id: _id,
      format: _format,
      formatVersion: _formatVersion,
      config: _config,
      layoutPath: _layoutPath,
      persistInitialLayout: _persistInitialLayout,
      databasePath,
      schemaVersion,
      startup,
      closeBackendOnClose,
      ...managerOptions
    } = options;

    const manager = new StorageManager({
      ...managerOptions,
      topology,
    });

    let closing: Promise<void> | undefined;
    const close = (): Promise<void> => {
      closing ??= (async () => {
        let firstError: unknown;
        try {
          await manager.close({
            localTimeoutMs: 5_000,
            remoteTimeoutMs: 2_000,
            closeBackends: false,
          });
        } catch (error) {
          firstError = error;
        }
        if (closeBackendOnClose !== false) {
          try {
            await backend.close();
          } catch (error) {
            firstError ??= error;
          }
        }
        if (firstError !== undefined) throw firstError;
      })();
      return closing;
    };

    const handle = manager.toStorageHandle({
      databasePath: databasePath ?? id,
      schemaVersion: schemaVersion ?? backend.formatVersion,
      startup: startup ?? 'ready',
      close,
    });

    return {
      ...handle,
      manager,
      topology: manager.topology,
      memory: manager.memory,
      stats: manager.stats,
      flushPeers: (drainOptions) => manager.flushPeers(drainOptions),
      switchPrimary: (targetId, switchOptions) => manager.switchPrimary(targetId, switchOptions),
      peerQueueStats: () => manager.peerQueueStats(),
      cacheStats: () => manager.cacheStats(),
    };
  }
}
