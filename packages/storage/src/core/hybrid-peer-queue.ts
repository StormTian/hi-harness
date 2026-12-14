import { randomUUID } from 'node:crypto';
import path from 'node:path';
import { ApplicationError } from '@hi-harness/contracts';
import {
  appendPrivateTextFile,
  listDirectories,
  readPrivateTextRange,
  removeDirectory,
  removePrivateFile,
} from '@hi-harness/fs';
import type { StorageBackend } from './backend.js';
import {
  cloneMutationBatch,
  estimateBatchBytes,
  parseMutationBatchObject,
  serializeMutationBatch,
  type LogicalMutationBatch,
} from './mutations.js';
import { SerialQueue } from './serial-queue.js';
import { StorageClosedError } from './topology.js';

export type HybridQueueMode = 'memory' | 'spill';

export interface HybridPeerQueueOptions {
  /** Directory for spill-to-disk NDJSON segments (e.g. `<storageRoot>/.queue`). Omit for memory-only mode. */
  readonly queueDir?: string;
  readonly maxMemoryEntries?: number;
  readonly maxMemoryBytes?: number;
  /**
   * Hard RAM cap enforced when disk spill is failing (default `Math.max(maxMemoryBytes * 2, maxMemoryBytes + 1)`,
   * which is 128 MiB at the default 64 MiB `maxMemoryBytes`). Lagging peers are only degraded if RAM crosses this cap.
   */
  readonly hardMemoryCapBytes?: number;
  readonly hardMemoryCapEntries?: number;
  readonly revertMemoryRatio?: number;
  readonly maxDiskBytes?: number;
  readonly segmentTargetBytes?: number;
  readonly maxBatchCount?: number;
  readonly maxBatchBytes?: number;
  readonly maxRetryWindowMs?: number;
  readonly applyTimeoutMs?: number;
  /** Max duration to wait for a single disk spill append before treating it as a spill I/O failure (default `applyTimeoutMs`). */
  readonly spillWriteTimeoutMs?: number;
  readonly initialRetryDelayMs?: number;
  readonly maxRetryDelayMs?: number;
  readonly defaultLocalDrainTimeoutMs?: number;
  readonly defaultRemoteDrainTimeoutMs?: number;
  /**
   * Invoked when the queue transitions between clean (`0` pending batches for active peers)
   * and dirty (`>= 1` pending batch for at least one active peer).
   */
  readonly onDirtyStateChange?: (dirty: boolean) => Promise<void> | void;
  /** Idle delay after all active peers catch up before invoking `onDirtyStateChange(false)` (default 5000ms). */
  readonly dirtyClearDelayMs?: number;
  readonly onPeerNeedsRebuild?: (
    peerId: string,
    reason: string,
    error?: unknown,
  ) => Promise<void> | void;
  /** Optional append hook (defaults to `@hi-harness/fs` `appendPrivateTextFile`), useful for fault-injection tests. */
  readonly appendSpillFile?: (filePath: string, payload: string) => Promise<void>;
  /** Maximum number of unsettled timed-out spill writes allowed in flight concurrently (default 4). */
  readonly maxTimedOutSpillWrites?: number;
  readonly now?: () => number;
}

export interface RegisterPeerOptions {
  readonly isRemote?: boolean;
  /** Initial acknowledged sequence number for this peer (defaults to current `headSeq`). */
  readonly startSeq?: number;
}

export interface ClosePeerQueueOptions {
  /** When true, stops workers and frees memory without deleting spill files on disk. */
  readonly preserveQueueDir?: boolean;
  /** Bounded budget (ms) to wait for quarantined in-flight apply() calls to settle before returning. */
  readonly quarantineWaitTimeoutMs?: number;
}

export interface DrainPeersOptions {
  readonly peerIds?: readonly string[];
  /** Uniform timeout override for every targeted peer. */
  readonly timeoutMs?: number;
  readonly localTimeoutMs?: number;
  readonly remoteTimeoutMs?: number;
}

export interface PeerDrainStatus {
  readonly status: 'drained' | 'timed_out' | 'degraded';
  readonly cursor: number;
}

export interface DrainResult {
  readonly ok: boolean;
  readonly targetSeq: number;
  readonly peers: Record<string, PeerDrainStatus>;
}

export interface HybridPeerQueuePeerStats {
  readonly cursor: number;
  readonly lag: number;
  readonly isRemote: boolean;
  readonly retrying: boolean;
  readonly retryAttempt: number;
}

export interface HybridPeerQueueStats {
  readonly mode: HybridQueueMode;
  readonly headSeq: number;
  readonly minAckedSeq: number;
  readonly memoryEntries: number;
  readonly memoryBytes: number;
  readonly diskSegments: number;
  readonly diskBytes: number;
  readonly peers: Record<string, HybridPeerQueuePeerStats>;
}

interface QueueEntry {
  readonly seq: number;
  readonly batch: LogicalMutationBatch;
  readonly bytes: number;
}

interface DiskSegment {
  readonly startSeq: number;
  endSeq: number;
  readonly path: string;
  bytes: number;
  /** Cumulative byte offsets for entries `[startSeq..endSeq]`; `offsets.length === count + 1`. */
  readonly offsets: number[];
  /** Estimated batch bytes per entry for micro-batch byte budgeting. */
  readonly entryBytes: number[];
  /** Logical stream key per entry so spill micro-batches never span multiple streams. */
  readonly entryStreamKeys: string[];
  closed: boolean;
  /** Reference count of active appends/reads pinning this segment against GC unlink. */
  pinCount: number;
}

interface ReadBatchResult {
  readonly startSeq: number;
  readonly endSeq: number;
  readonly batches: readonly LogicalMutationBatch[];
}

interface PeerWorkerState {
  readonly id: string;
  readonly backend: StorageBackend;
  readonly isRemote: boolean;
  cursor: number;
  status: 'active' | 'degrading' | 'degraded' | 'stopped';
  firstFailureAt: number | null;
  retryAttempt: number;
  inExternalCall: boolean;
  callGeneration: number;
  activeApplyCancel: (() => void) | null;
  retryTimer: ReturnType<typeof setTimeout> | null;
  retryWaitResolve: (() => void) | null;
  wakeResolve: (() => void) | null;
  loopPromise: Promise<void>;
}

const DEFAULT_MAX_MEMORY_ENTRIES = 10_000;
const DEFAULT_MAX_MEMORY_BYTES = 64 * 1024 * 1024; // 64 MiB
const DEFAULT_REVERT_MEMORY_RATIO = 0.5;
const DEFAULT_MAX_DISK_BYTES = 512 * 1024 * 1024; // 512 MiB
const DEFAULT_SEGMENT_TARGET_BYTES = 4 * 1024 * 1024; // 4 MiB
const DEFAULT_MAX_BATCH_COUNT = 32;
const DEFAULT_MAX_BATCH_BYTES = 4 * 1024 * 1024; // 4 MiB
const DEFAULT_MAX_RETRY_WINDOW_MS = 180_000; // 3 minutes
const DEFAULT_APPLY_TIMEOUT_MS = 30_000; // 30 seconds
const DEFAULT_INITIAL_RETRY_DELAY_MS = 100;
const DEFAULT_MAX_RETRY_DELAY_MS = 5_000;
const DEFAULT_LOCAL_DRAIN_TIMEOUT_MS = 5_000;
const DEFAULT_REMOTE_DRAIN_TIMEOUT_MS = 2_000;
const DEFAULT_DIRTY_CLEAR_DELAY_MS = 5_000;
const DEFAULT_MAX_TIMED_OUT_SPILL_WRITES = 4;

const PERMANENT_APP_ERROR_CODES: ReadonlySet<string> = new Set([
  'invalid_request',
  'conflict',
  'forbidden',
  'too_large',
  'not_implemented',
]);

const PERMANENT_SQLITE_PATTERNS: readonly RegExp[] = [
  /SQLITE_CONSTRAINT/i,
  /SQLITE_MISMATCH/i,
  /SQLITE_CORRUPT/i,
  /SQLITE_NOTADB/i,
  /SQLITE_READONLY/i,
  /\bno such table\b/i,
  /\bno such column\b/i,
  /\bhas no column named\b/i,
  /\bUNIQUE constraint failed\b/i,
  /\bNOT NULL constraint failed\b/i,
  /\bCHECK constraint failed\b/i,
  /\bFOREIGN KEY constraint failed\b/i,
];

/**
 * Classifies whether a peer replication error is permanent (0 retries, immediate `needs_rebuild`)
 * vs transient (in-place exponential backoff retry up to `maxRetryWindowMs`, never skipping a batch).
 */
export function isPermanentPeerError(error: unknown): boolean {
  if (!error || typeof error !== 'object') return false;
  const candidate = error as {
    permanent?: unknown;
    code?: unknown;
    errstr?: unknown;
    message?: unknown;
    name?: unknown;
  };
  if (candidate.permanent === true) return true;
  if (
    (error instanceof ApplicationError || candidate.name === 'ApplicationError') &&
    typeof candidate.code === 'string' &&
    PERMANENT_APP_ERROR_CODES.has(candidate.code)
  ) {
    return true;
  }
  const inspectStrings = [candidate.code, candidate.errstr, candidate.message].filter(
    (part): part is string => typeof part === 'string' && part.length > 0,
  );
  for (const text of inspectStrings) {
    for (const pattern of PERMANENT_SQLITE_PATTERNS) {
      if (pattern.test(text)) return true;
    }
  }
  return false;
}

function formatErrorMessage(error: unknown): string {
  if (error instanceof Error) return error.message;
  return String(error);
}

function assertPositiveInt(name: string, value: number): void {
  if (!Number.isInteger(value) || value <= 0) {
    throw new RangeError(`HybridPeerQueue ${name} must be a positive integer, got ${value}`);
  }
}

/**
 * Encapsulated black-box async peer replication queue.
 * Transparently manages RAM vs local NDJSON spill segments, slowest-peer GC (`minAckedSeq`),
 * micro-batching (`applyBatch`), never-skip-batch transient retries up to 3 minutes,
 * automatic `needs_rebuild` degradation, and automatic reversion to pure memory mode.
 */
export class HybridPeerQueue {
  private readonly queueDir: string | undefined;
  private readonly runDirName: string | undefined;
  private readonly runDir: string | undefined;
  private staleDirsCleaned = false;
  private readonly maxMemoryEntries: number;
  private readonly maxMemoryBytes: number;
  private readonly hardMemoryCapBytes: number;
  private readonly hardMemoryCapEntries: number;
  private readonly revertMemoryRatio: number;
  private readonly maxDiskBytes: number;
  private readonly segmentTargetBytes: number;
  private readonly maxBatchCount: number;
  private readonly maxBatchBytes: number;
  private readonly maxRetryWindowMs: number;
  private readonly applyTimeoutMs: number;
  private readonly spillWriteTimeoutMs: number;
  private readonly maxTimedOutSpillWrites: number;
  private readonly initialRetryDelayMs: number;
  private readonly maxRetryDelayMs: number;
  private readonly defaultLocalDrainTimeoutMs: number;
  private readonly defaultRemoteDrainTimeoutMs: number;
  private readonly onDirtyStateChange: HybridPeerQueueOptions['onDirtyStateChange'];
  private readonly dirtyClearDelayMs: number;
  private readonly onPeerNeedsRebuild: HybridPeerQueueOptions['onPeerNeedsRebuild'];
  private readonly appendSpillFile: (filePath: string, payload: string) => Promise<void>;
  private readonly now: () => number;

  private mode: HybridQueueMode = 'memory';
  private headSeq = 0;
  private minAckedSeq = 0;
  private closed = false;

  // Normal RAM storage (ascending seq insertion order).
  private readonly memoryEntries = new Map<number, QueueEntry>();
  private memoryBytes = 0;

  // Hot tail waiting to be flushed to disk segments while in spill mode.
  private readonly pendingSpillEntries = new Map<number, QueueEntry>();
  private pendingSpillBytes = 0;

  // Disk spill segments ordered by ascending `startSeq`.
  private readonly segments: DiskSegment[] = [];
  private activeSegment: DiskSegment | null = null;
  private segmentNonce = 0;
  private diskBytes = 0;
  private readonly diskWriteQueue = new SerialQueue();
  private spillFlushPromise: Promise<void> | null = null;
  private spillFlushRequested = false;
  private spillRetryTimer: ReturnType<typeof setTimeout> | null = null;
  private spillFailureCount = 0;
  private lastSpillError: unknown = null;
  private readonly timedOutSpillWrites = new Set<Promise<void>>();
  private preserveQueueDirOnClose = false;

  // Dirty-state tracking for crash recovery markers (`.peer-dirty.json`).
  private dirty = false;
  private dirtyClearTimer: ReturnType<typeof setTimeout> | null = null;
  private readonly dirtyStateQueue = new SerialQueue();
  private lastDirtyTruePromise: Promise<void> | null = null;
  private inFlightDirtyTruePromise: Promise<void> | null = null;
  private inFlightPrimaryCommits = 0;
  private hasFailedDegradePersistence = false;

  // Registered active peer workers, degraded records, and quarantined unsettled apply() calls.
  private readonly peers = new Map<string, PeerWorkerState>();
  private readonly degradingPeers = new Map<string, Promise<void>>();
  private readonly degradedPeers = new Map<string, { cursor: number; reason: string }>();
  private readonly quarantinedPeers = new Map<string, Promise<void>>();
  private readonly drainWaiters = new Set<() => void>();

  constructor(options: HybridPeerQueueOptions = {}) {
    this.queueDir = options.queueDir ? path.resolve(options.queueDir) : undefined;
    this.runDirName = this.queueDir ? `run-${randomUUID()}` : undefined;
    this.runDir =
      this.queueDir && this.runDirName ? path.join(this.queueDir, this.runDirName) : undefined;
    this.maxMemoryEntries = options.maxMemoryEntries ?? DEFAULT_MAX_MEMORY_ENTRIES;
    this.maxMemoryBytes = options.maxMemoryBytes ?? DEFAULT_MAX_MEMORY_BYTES;
    this.hardMemoryCapBytes =
      options.hardMemoryCapBytes ?? Math.max(this.maxMemoryBytes * 4, this.maxMemoryBytes + 1);
    this.hardMemoryCapEntries =
      options.hardMemoryCapEntries ??
      Math.max(this.maxMemoryEntries * 4, this.maxMemoryEntries + 1);
    this.revertMemoryRatio = options.revertMemoryRatio ?? DEFAULT_REVERT_MEMORY_RATIO;
    this.maxDiskBytes = options.maxDiskBytes ?? DEFAULT_MAX_DISK_BYTES;
    this.segmentTargetBytes = options.segmentTargetBytes ?? DEFAULT_SEGMENT_TARGET_BYTES;
    this.maxBatchCount = options.maxBatchCount ?? DEFAULT_MAX_BATCH_COUNT;
    this.maxBatchBytes = options.maxBatchBytes ?? DEFAULT_MAX_BATCH_BYTES;
    this.maxRetryWindowMs = options.maxRetryWindowMs ?? DEFAULT_MAX_RETRY_WINDOW_MS;
    this.applyTimeoutMs = options.applyTimeoutMs ?? DEFAULT_APPLY_TIMEOUT_MS;
    this.spillWriteTimeoutMs = options.spillWriteTimeoutMs ?? this.applyTimeoutMs;
    this.maxTimedOutSpillWrites =
      options.maxTimedOutSpillWrites ?? DEFAULT_MAX_TIMED_OUT_SPILL_WRITES;
    this.initialRetryDelayMs = options.initialRetryDelayMs ?? DEFAULT_INITIAL_RETRY_DELAY_MS;
    this.maxRetryDelayMs = options.maxRetryDelayMs ?? DEFAULT_MAX_RETRY_DELAY_MS;
    this.defaultLocalDrainTimeoutMs =
      options.defaultLocalDrainTimeoutMs ?? DEFAULT_LOCAL_DRAIN_TIMEOUT_MS;
    this.defaultRemoteDrainTimeoutMs =
      options.defaultRemoteDrainTimeoutMs ?? DEFAULT_REMOTE_DRAIN_TIMEOUT_MS;
    this.onDirtyStateChange = options.onDirtyStateChange;
    this.dirtyClearDelayMs = options.dirtyClearDelayMs ?? DEFAULT_DIRTY_CLEAR_DELAY_MS;
    this.onPeerNeedsRebuild = options.onPeerNeedsRebuild;
    this.appendSpillFile = options.appendSpillFile ?? appendPrivateTextFile;
    this.now = options.now ?? (() => Date.now());

    assertPositiveInt('maxMemoryEntries', this.maxMemoryEntries);
    assertPositiveInt('maxMemoryBytes', this.maxMemoryBytes);
    assertPositiveInt('hardMemoryCapBytes', this.hardMemoryCapBytes);
    assertPositiveInt('hardMemoryCapEntries', this.hardMemoryCapEntries);
    assertPositiveInt('maxDiskBytes', this.maxDiskBytes);
    assertPositiveInt('segmentTargetBytes', this.segmentTargetBytes);
    assertPositiveInt('maxBatchCount', this.maxBatchCount);
    assertPositiveInt('maxBatchBytes', this.maxBatchBytes);
    assertPositiveInt('maxRetryWindowMs', this.maxRetryWindowMs);
    assertPositiveInt('applyTimeoutMs', this.applyTimeoutMs);
    assertPositiveInt('spillWriteTimeoutMs', this.spillWriteTimeoutMs);
    assertPositiveInt('maxTimedOutSpillWrites', this.maxTimedOutSpillWrites);
    assertPositiveInt('initialRetryDelayMs', this.initialRetryDelayMs);
    assertPositiveInt('maxRetryDelayMs', this.maxRetryDelayMs);
    if (!Number.isInteger(this.dirtyClearDelayMs) || this.dirtyClearDelayMs < 0) {
      throw new RangeError(
        `HybridPeerQueue dirtyClearDelayMs must be a non-negative integer, got ${this.dirtyClearDelayMs}`,
      );
    }
    if (
      !Number.isFinite(this.revertMemoryRatio) ||
      this.revertMemoryRatio <= 0 ||
      this.revertMemoryRatio >= 1
    ) {
      throw new RangeError(
        `HybridPeerQueue revertMemoryRatio must be in (0, 1), got ${this.revertMemoryRatio}`,
      );
    }
  }

  private getMinValidStartSeq(): number {
    let oldest = Number.POSITIVE_INFINITY;
    if (this.segments.length > 0) {
      oldest = Math.min(oldest, this.segments[0]!.startSeq);
    }
    const firstMemSeq = this.memoryEntries.keys().next().value;
    if (firstMemSeq !== undefined) {
      oldest = Math.min(oldest, firstMemSeq);
    }
    const firstPendingSeq = this.pendingSpillEntries.keys().next().value;
    if (firstPendingSeq !== undefined) {
      oldest = Math.min(oldest, firstPendingSeq);
    }
    if (!Number.isFinite(oldest)) {
      return Math.max(this.minAckedSeq, this.headSeq);
    }
    return Math.max(this.minAckedSeq, oldest - 1);
  }

  private async cleanStaleRunDirs(): Promise<void> {
    if (!this.queueDir) return;
    try {
      const dirs = await listDirectories(this.queueDir);
      for (const name of dirs) {
        if (name.startsWith('run-') && name !== this.runDirName) {
          await removeDirectory(path.join(this.queueDir, name)).catch(() => undefined);
        }
      }
    } catch {
      // Best-effort cleanup of stale run directories from prior unclean exits.
    }
  }

  registerPeer(backend: StorageBackend, options: RegisterPeerOptions = {}): void {
    if (this.closed) {
      throw new StorageClosedError('storage_closed');
    }
    if (this.peers.has(backend.id)) {
      throw new ApplicationError(
        'conflict',
        `Peer "${backend.id}" is already registered in HybridPeerQueue`,
      );
    }
    if (this.quarantinedPeers.has(backend.id)) {
      throw new ApplicationError(
        'unavailable',
        `peer_apply_in_flight: peer "${backend.id}" still has an unsettled apply call`,
      );
    }
    const startSeq = options.startSeq ?? this.headSeq;
    const minValidStartSeq = this.getMinValidStartSeq();
    if (!Number.isSafeInteger(startSeq) || startSeq < minValidStartSeq || startSeq > this.headSeq) {
      throw new RangeError(
        `HybridPeerQueue registerPeer startSeq (${startSeq}) must be a safe integer in [${minValidStartSeq}, ${this.headSeq}]`,
      );
    }
    this.degradedPeers.delete(backend.id);
    const peer: PeerWorkerState = {
      id: backend.id,
      backend,
      isRemote: Boolean(options.isRemote),
      cursor: startSeq,
      status: 'active',
      firstFailureAt: null,
      retryAttempt: 0,
      inExternalCall: false,
      callGeneration: 0,
      activeApplyCancel: null,
      retryTimer: null,
      retryWaitResolve: null,
      wakeResolve: null,
      loopPromise: Promise.resolve(),
    };
    this.peers.set(backend.id, peer);
    peer.loopPromise = this.runPeerLoop(peer);
    if (startSeq < this.headSeq || this.inFlightPrimaryCommits > 0) {
      this.cancelDirtyClearTimer();
      if (this.onDirtyStateChange) {
        void this.persistDirtyTrueStrict().catch(() => undefined);
      }
      if (startSeq < this.headSeq) {
        this.wakePeer(peer);
      }
    }
  }

  async unregisterPeer(peerId: string): Promise<void> {
    const peer = this.peers.get(peerId);
    if (!peer) return;
    peer.status = 'stopped';
    this.peers.delete(peerId);
    this.cancelPeerTimersAndWake(peer);
    if (!peer.inExternalCall) {
      await peer.loopPromise;
    }
    await this.gc();
    this.notifyDrainWaiters();
  }

  hasPeer(peerId: string): boolean {
    return this.peers.has(peerId);
  }

  isPeerQuarantined(peerId: string): boolean {
    return this.quarantinedPeers.has(peerId);
  }

  getPeerQuarantine(peerId: string): Promise<void> | undefined {
    return this.quarantinedPeers.get(peerId);
  }

  private quarantineInFlightCall(peerId: string, rawInvokePromise: Promise<unknown>): void {
    const previous = this.quarantinedPeers.get(peerId);
    const settledCurrent = rawInvokePromise.then(
      () => undefined,
      () => undefined,
    );
    const combined = previous
      ? Promise.allSettled([previous, settledCurrent]).then(() => undefined)
      : settledCurrent;
    const tracked = combined.finally(() => {
      if (this.quarantinedPeers.get(peerId) === tracked) {
        this.quarantinedPeers.delete(peerId);
      }
    });
    this.quarantinedPeers.set(peerId, tracked);
  }

  getActivePeerIds(): string[] {
    return [...this.peers.keys()];
  }

  private enqueueDiskWrite<T>(task: () => Promise<T>): Promise<T> {
    return this.diskWriteQueue.run(task);
  }

  private enqueueDirtyTransition(nextDirty: boolean): Promise<void> {
    const callback = this.onDirtyStateChange;
    if (!callback) return Promise.resolve();
    return this.dirtyStateQueue.run(async () => {
      try {
        await callback(nextDirty);
      } catch {
        // Never fail primary commits or peer loops if a dirty-marker listener throws.
      }
    });
  }

  private persistDirtyTrueStrict(): Promise<void> {
    const callback = this.onDirtyStateChange;
    if (!callback) return Promise.resolve();
    if (this.dirty && this.inFlightDirtyTruePromise === null) {
      return Promise.resolve();
    }
    if (this.inFlightDirtyTruePromise !== null) {
      return this.inFlightDirtyTruePromise;
    }
    this.cancelDirtyClearTimer();
    this.dirty = true;
    const pending = this.dirtyStateQueue
      .run(async () => {
        await callback(true);
      })
      .then(
        () => {
          if (this.inFlightDirtyTruePromise === pending) {
            this.inFlightDirtyTruePromise = null;
          }
        },
        (error) => {
          if (this.inFlightDirtyTruePromise === pending) {
            this.inFlightDirtyTruePromise = null;
            this.dirty = false;
          }
          throw error;
        },
      );
    this.inFlightDirtyTruePromise = pending;
    this.lastDirtyTruePromise = pending;
    return pending;
  }

  /**
   * Must be called BEFORE `primary.writer.apply()` so `.peer-dirty.json` is durably persisted
   * prior to mutating Primary whenever active peers exist. Returns an idempotent completion
   * callback that MUST be invoked in `finally`.
   */
  async beginPrimaryCommit(): Promise<() => void> {
    if (this.closed) {
      throw new StorageClosedError('storage_closed');
    }
    this.inFlightPrimaryCommits += 1;
    this.cancelDirtyClearTimer();
    try {
      if (this.peers.size > 0 && this.onDirtyStateChange) {
        await this.persistDirtyTrueStrict();
      }
    } catch (error) {
      this.inFlightPrimaryCommits = Math.max(0, this.inFlightPrimaryCommits - 1);
      this.scheduleDirtyClearIfCaughtUp();
      throw error;
    }
    let ended = false;
    return () => {
      if (ended) return;
      ended = true;
      this.inFlightPrimaryCommits = Math.max(0, this.inFlightPrimaryCommits - 1);
      if (this.inFlightPrimaryCommits === 0) {
        this.scheduleDirtyClearIfCaughtUp();
      }
    };
  }

  private cancelDirtyClearTimer(): void {
    if (this.dirtyClearTimer !== null) {
      clearTimeout(this.dirtyClearTimer);
      this.dirtyClearTimer = null;
    }
  }

  private areAllActivePeersCaughtUp(): boolean {
    for (const peer of this.peers.values()) {
      if (peer.cursor < this.headSeq) return false;
    }
    return true;
  }

  private canClearDirty(forClose = false): boolean {
    if (!forClose && this.closed) return false;
    return (
      this.dirty &&
      this.inFlightPrimaryCommits === 0 &&
      this.degradingPeers.size === 0 &&
      !this.hasFailedDegradePersistence &&
      this.areAllActivePeersCaughtUp()
    );
  }

  private scheduleDirtyClearIfCaughtUp(): void {
    if (!this.onDirtyStateChange || !this.canClearDirty(false)) return;
    if (this.dirtyClearTimer !== null) return;

    const finishClear = () => {
      this.dirtyClearTimer = null;
      if (!this.canClearDirty(false)) return;
      this.dirty = false;
      this.inFlightDirtyTruePromise = null;
      this.lastDirtyTruePromise = null;
      void this.enqueueDirtyTransition(false);
    };

    if (this.dirtyClearDelayMs === 0) {
      finishClear();
      return;
    }

    this.dirtyClearTimer = setTimeout(finishClear, this.dirtyClearDelayMs);
    this.dirtyClearTimer.unref?.();
  }

  /** Awaits any in-flight dirty-state persistence callback (e.g. `.peer-dirty.json`). */
  async ensureDirtyMarkerPersisted(): Promise<void> {
    if (this.lastDirtyTruePromise) {
      await this.lastDirtyTruePromise.catch(() => undefined);
    }
    await this.dirtyStateQueue.idle();
  }

  private scheduleSpillFlush(fromRetryTimer = false): void {
    if (this.closed || !this.runDir) return;
    if (fromRetryTimer && this.spillRetryTimer !== null) {
      clearTimeout(this.spillRetryTimer);
      this.spillRetryTimer = null;
    }
    this.spillFlushRequested = true;
    if (this.spillRetryTimer !== null && !fromRetryTimer) {
      // Preserve active exponential backoff timer instead of hammering a failing disk on every enqueue.
      return;
    }
    if (this.spillFlushPromise) return;
    this.spillFlushPromise = this.runSpillFlushLoop().finally(() => {
      this.spillFlushPromise = null;
      if (
        !this.closed &&
        this.spillFlushRequested &&
        this.pendingSpillEntries.size > 0 &&
        this.spillRetryTimer === null
      ) {
        this.scheduleSpillFlush();
      }
    });
  }

  private async runSpillFlushLoop(): Promise<void> {
    while (!this.closed && this.spillFlushRequested) {
      this.spillFlushRequested = false;
      if (this.pendingSpillEntries.size === 0 || this.peers.size === 0) {
        await this.gc();
        break;
      }
      const entriesToSpill = [...this.pendingSpillEntries.values()];
      try {
        await this.enqueueDiskWrite(() => this.flushEntriesToDisk(entriesToSpill));
        this.spillFailureCount = 0;
        this.lastSpillError = null;
        await this.gc();
        await this.enforceDiskLimitIfNeeded();
      } catch (spillError) {
        this.spillFailureCount += 1;
        this.lastSpillError = spillError;
        await this.handleSpillFailure(spillError);
        if (!this.closed && this.pendingSpillEntries.size > 0 && this.peers.size > 0) {
          const retryDelayMs = Math.min(
            this.maxRetryDelayMs,
            this.initialRetryDelayMs * 2 ** Math.min(this.spillFailureCount - 1, 10),
          );
          this.spillRetryTimer = setTimeout(() => {
            this.spillRetryTimer = null;
            if (!this.closed && this.pendingSpillEntries.size > 0 && this.peers.size > 0) {
              this.scheduleSpillFlush(true);
            }
          }, retryDelayMs);
          this.spillRetryTimer.unref?.();
          break;
        }
      }
    }
  }

  /**
   * Enqueues an immutable committed batch for all active peers in O(1) without awaiting disk spill I/O.
   * Zero memory/disk overhead when no active peers are registered.
   * When RAM exceeds `maxMemoryBytes`/`maxMemoryEntries`, schedules an asynchronous background spill flusher.
   * Post-commit disk spill / GC I/O failures never throw back to the committed Primary caller.
   */
  async enqueue(batch: LogicalMutationBatch): Promise<number> {
    if (this.closed) {
      throw new StorageClosedError('storage_closed');
    }
    const seq = ++this.headSeq;
    if (this.peers.size === 0) {
      this.minAckedSeq = seq;
      return seq;
    }

    this.cancelDirtyClearTimer();
    let dirtyTransitionPromise: Promise<void> | null = null;
    if (this.onDirtyStateChange && (!this.dirty || this.inFlightDirtyTruePromise !== null)) {
      dirtyTransitionPromise = this.persistDirtyTrueStrict().catch(() => undefined);
    }

    const ownedBatch = cloneMutationBatch(batch);
    const bytes = estimateBatchBytes(ownedBatch);
    const entry: QueueEntry = { seq, batch: ownedBatch, bytes };

    if (this.mode === 'memory') {
      this.memoryEntries.set(seq, entry);
      this.memoryBytes += bytes;

      const exceedsEntries = this.memoryEntries.size > this.maxMemoryEntries;
      const exceedsBytes = this.memoryBytes > this.maxMemoryBytes;
      // Exempt a single oversized batch when queue is otherwise empty so 1 big batch never kills healthy peers.
      const singleOversizedExempt = this.memoryEntries.size === 1 && !exceedsEntries;

      if ((exceedsEntries || exceedsBytes) && !singleOversizedExempt) {
        if (this.runDir) {
          this.mode = 'spill';
          for (const [itemSeq, item] of this.memoryEntries) {
            this.pendingSpillEntries.set(itemSeq, item);
            this.pendingSpillBytes += item.bytes;
          }
          this.memoryEntries.clear();
          this.memoryBytes = 0;
          this.wakeAllWorkers();
          this.scheduleSpillFlush();
          if (this.isOverHardMemoryCap()) {
            await this.enforceHardMemoryCap();
          }
          if (dirtyTransitionPromise) {
            await dirtyTransitionPromise;
          }
        } else {
          if (dirtyTransitionPromise) {
            await dirtyTransitionPromise;
          }
          this.wakeAllWorkers();
          await this.enforceMemoryLimitWithoutDisk();
        }
      } else {
        if (dirtyTransitionPromise) {
          await dirtyTransitionPromise;
        }
        this.wakeAllWorkers();
      }
    } else {
      // Currently in spill mode: stage in RAM hot tail in O(1), unconditionally enforce the
      // hard memory cap (even while a disk spill write or retry is still in-flight/hung),
      // and wake the background spill flusher.
      this.pendingSpillEntries.set(seq, entry);
      this.pendingSpillBytes += bytes;
      this.wakeAllWorkers();
      if (this.isOverHardMemoryCap()) {
        await this.enforceHardMemoryCap();
      }
      if (dirtyTransitionPromise) {
        await dirtyTransitionPromise;
      }
      this.scheduleSpillFlush();
    }

    return seq;
  }

  private isOverHardMemoryCap(): boolean {
    const totalRamEntries = this.memoryEntries.size + this.pendingSpillEntries.size;
    const totalRamBytes = this.memoryBytes + this.pendingSpillBytes;
    const singleOversizedExempt =
      totalRamEntries === 1 && totalRamEntries <= this.hardMemoryCapEntries;
    return (
      !singleOversizedExempt &&
      (totalRamBytes > this.hardMemoryCapBytes || totalRamEntries > this.hardMemoryCapEntries)
    );
  }

  private async appendSpillFileWithTimeout(
    segment: DiskSegment,
    isNewSegment: boolean,
    payload: string,
  ): Promise<void> {
    if (this.timedOutSpillWrites.size >= this.maxTimedOutSpillWrites) {
      throw new Error(
        `spill_write_abandoned_limit_exceeded (${this.timedOutSpillWrites.size}/${this.maxTimedOutSpillWrites})`,
      );
    }

    const filePath = segment.path;
    const rawWrite = Promise.resolve().then(() => this.appendSpillFile(filePath, payload));
    // Prevent unhandled rejection if the underlying write settles after a timeout.
    rawWrite.catch(() => undefined);

    let timedOut = false;
    let timer: ReturnType<typeof setTimeout> | null = null;
    try {
      await Promise.race([
        rawWrite,
        new Promise<never>((_resolve, reject) => {
          timer = setTimeout(() => {
            timedOut = true;
            reject(
              new Error(`spill_write_timeout after ${this.spillWriteTimeoutMs}ms: ${filePath}`),
            );
          }, this.spillWriteTimeoutMs);
          timer.unref?.();
        }),
      ]);
    } catch (error) {
      if (timedOut) {
        if (!isNewSegment) {
          // Keep existing registered segment pinned until the late write settles so gc() cannot race with it.
          segment.pinCount += 1;
        }
        let lateCleanup!: Promise<void>;
        lateCleanup = rawWrite
          .catch(() => undefined)
          .then(async () => {
            if (isNewSegment) {
              // The segment was never registered in `this.segments`; remove any late-created file once settled.
              await removePrivateFile(filePath).catch(() => undefined);
            } else {
              segment.pinCount = Math.max(0, segment.pinCount - 1);
              if (this.closed) {
                if (!this.preserveQueueDirOnClose) {
                  await removePrivateFile(filePath).catch(() => undefined);
                }
              } else {
                await this.gc(false);
              }
            }
          })
          .finally(() => {
            this.timedOutSpillWrites.delete(lateCleanup);
          });
        this.timedOutSpillWrites.add(lateCleanup);
      }
      throw error;
    } finally {
      if (timer !== null) {
        clearTimeout(timer);
      }
    }
  }

  private async enforceHardMemoryCap(): Promise<void> {
    await this.gc(false);
    while (
      this.peers.size > 0 &&
      (this.memoryBytes + this.pendingSpillBytes > this.hardMemoryCapBytes ||
        this.memoryEntries.size + this.pendingSpillEntries.size > this.hardMemoryCapEntries)
    ) {
      const totalRamEntries = this.memoryEntries.size + this.pendingSpillEntries.size;
      if (totalRamEntries === 1 && totalRamEntries <= this.hardMemoryCapEntries) {
        break;
      }
      const slowest = this.findSlowestLaggingPeer();
      if (!slowest) break;
      const spillDetail =
        this.lastSpillError !== null
          ? `; last spill_io_error: ${formatErrorMessage(this.lastSpillError)}`
          : '';
      await this.degradePeer(
        slowest,
        `hard_memory_cap_exceeded (${this.memoryBytes + this.pendingSpillBytes} bytes / ${totalRamEntries} entries${spillDetail})`,
        this.lastSpillError ?? undefined,
        false,
      );
    }
    await this.gc(false);
  }

  private async handleSpillFailure(error: unknown): Promise<void> {
    await this.gc();
    const reason = `spill_io_error: ${formatErrorMessage(error)}`;
    while (
      this.peers.size > 0 &&
      (this.memoryBytes + this.pendingSpillBytes > this.hardMemoryCapBytes ||
        this.memoryEntries.size + this.pendingSpillEntries.size > this.hardMemoryCapEntries ||
        this.diskBytes > this.maxDiskBytes)
    ) {
      const totalRamEntries = this.memoryEntries.size + this.pendingSpillEntries.size;
      if (
        totalRamEntries === 1 &&
        totalRamEntries <= this.hardMemoryCapEntries &&
        this.diskBytes <= this.maxDiskBytes
      ) {
        break;
      }
      const slowest = this.findSlowestLaggingPeer();
      if (!slowest) break;
      await this.degradePeer(slowest, reason, error);
    }
    await this.gc();
  }

  private async flushEntriesToDisk(entries: readonly QueueEntry[]): Promise<void> {
    if (!this.runDir || entries.length === 0) return;

    if (!this.staleDirsCleaned) {
      this.staleDirsCleaned = true;
      await this.cleanStaleRunDirs();
    }

    interface StagedSegmentWrite {
      segment: DiskSegment;
      isNewSegment: boolean;
      pinned: boolean;
      lines: string[];
      totalLineBytes: number;
      stagedEntries: Array<{ entry: QueueEntry; lineBytes: number }>;
    }

    const unpinStaged = (staged: StagedSegmentWrite): void => {
      if (staged.pinned) {
        staged.pinned = false;
        staged.segment.pinCount = Math.max(0, staged.segment.pinCount - 1);
      }
    };

    const flushStaged = async (staged: StagedSegmentWrite): Promise<void> => {
      if (staged.stagedEntries.length === 0) {
        unpinStaged(staged);
        return;
      }
      if (!staged.pinned) {
        staged.segment.pinCount += 1;
        staged.pinned = true;
      }
      try {
        const payload = staged.lines.join('');
        await this.appendSpillFileWithTimeout(staged.segment, staged.isNewSegment, payload);

        let offset = staged.segment.offsets[staged.segment.offsets.length - 1] ?? 0;
        for (const { entry, lineBytes } of staged.stagedEntries) {
          offset += lineBytes;
          staged.segment.offsets.push(offset);
          staged.segment.entryBytes.push(entry.bytes);
          staged.segment.entryStreamKeys.push(entry.batch.streamKey);
          staged.segment.endSeq = entry.seq;
          staged.segment.bytes = offset;

          if (this.pendingSpillEntries.delete(entry.seq)) {
            this.pendingSpillBytes = Math.max(0, this.pendingSpillBytes - entry.bytes);
          }
        }
        if (this.pendingSpillEntries.size === 0) {
          this.pendingSpillBytes = 0;
        }

        if (staged.isNewSegment) {
          this.segments.push(staged.segment);
          this.activeSegment = staged.segment;
        }
        this.diskBytes += staged.totalLineBytes;
      } catch (appendError) {
        // Seal the failed segment immediately so subsequent spills open a fresh segment file
        // instead of appending at a potentially partial/corrupted byte offset.
        staged.segment.closed = true;
        if (this.activeSegment === staged.segment) {
          this.activeSegment = null;
        }
        if (staged.isNewSegment) {
          await removePrivateFile(staged.segment.path).catch(() => undefined);
        }
        throw appendError;
      } finally {
        unpinStaged(staged);
      }
    };

    let current: StagedSegmentWrite | null = null;

    try {
      for (const entry of entries) {
        if (this.closed || this.peers.size === 0 || entry.seq <= this.minAckedSeq) {
          if (this.pendingSpillEntries.delete(entry.seq)) {
            this.pendingSpillBytes = Math.max(0, this.pendingSpillBytes - entry.bytes);
          }
          continue;
        }

        const line = `{"seq":${entry.seq},"batch":${serializeMutationBatch(entry.batch)}}\n`;
        const lineBytes = Buffer.byteLength(line, 'utf8');

        // Determine target segment: must remain contiguous and respect segmentTargetBytes.
        const currentSegment: DiskSegment | null = current ? current.segment : this.activeSegment;
        const currentExpectedNextSeq = current
          ? (current.stagedEntries[current.stagedEntries.length - 1]?.entry.seq ??
              current.segment.endSeq) + 1
          : currentSegment
            ? currentSegment.endSeq + 1
            : -1;
        const currentProjectedBytes = current
          ? current.segment.bytes + current.totalLineBytes
          : currentSegment
            ? currentSegment.bytes
            : 0;
        const currentHasEntries = current
          ? current.segment.offsets.length > 1 || current.stagedEntries.length > 0
          : currentSegment
            ? currentSegment.offsets.length > 1
            : false;

        const needsNewSegment =
          !currentSegment ||
          currentSegment.closed ||
          currentExpectedNextSeq !== entry.seq ||
          (currentHasEntries && currentProjectedBytes >= this.segmentTargetBytes);

        if (needsNewSegment) {
          if (current) {
            await flushStaged(current);
            current.segment.closed = true;
            current = null;
          } else if (this.activeSegment) {
            this.activeSegment.closed = true;
            this.activeSegment = null;
          }
          const segPath = path.join(
            this.runDir,
            `seg-${String(entry.seq).padStart(12, '0')}-${++this.segmentNonce}.ndjson`,
          );
          const newSeg: DiskSegment = {
            startSeq: entry.seq,
            endSeq: entry.seq - 1,
            path: segPath,
            bytes: 0,
            offsets: [0],
            entryBytes: [],
            entryStreamKeys: [],
            closed: false,
            pinCount: 1,
          };
          current = {
            segment: newSeg,
            isNewSegment: true,
            pinned: true,
            lines: [line],
            totalLineBytes: lineBytes,
            stagedEntries: [{ entry, lineBytes }],
          };
        } else {
          if (!current) {
            // Pin active segment immediately so gc() cannot detach/unlink it before append completes.
            currentSegment.pinCount += 1;
            current = {
              segment: currentSegment,
              isNewSegment: false,
              pinned: true,
              lines: [],
              totalLineBytes: 0,
              stagedEntries: [],
            };
          }
          current.lines.push(line);
          current.totalLineBytes += lineBytes;
          current.stagedEntries.push({ entry, lineBytes });
        }
      }

      if (current) {
        await flushStaged(current);
        current = null;
      }
    } finally {
      if (current) {
        unpinStaged(current);
      }
    }

    if (this.pendingSpillEntries.size === 0) {
      this.pendingSpillBytes = 0;
    }
  }

  private findSlowestPeer(): PeerWorkerState | null {
    let slowest: PeerWorkerState | null = null;
    for (const peer of this.peers.values()) {
      if (peer.status !== 'active') continue;
      if (!slowest || peer.cursor < slowest.cursor) {
        slowest = peer;
      }
    }
    return slowest;
  }

  private findSlowestLaggingPeer(): PeerWorkerState | null {
    let slowest: PeerWorkerState | null = null;
    for (const peer of this.peers.values()) {
      if (peer.status !== 'active') continue;
      if (peer.cursor >= this.headSeq) continue;
      if (!slowest || peer.cursor < slowest.cursor) {
        slowest = peer;
      }
    }
    return slowest;
  }

  private async enforceDiskLimitIfNeeded(): Promise<void> {
    while (this.diskBytes > this.maxDiskBytes && this.peers.size > 0) {
      const slowest = this.findSlowestLaggingPeer();
      if (!slowest) break;
      await this.degradePeer(
        slowest,
        `disk_spill_limit_exceeded (${this.diskBytes} > ${this.maxDiskBytes})`,
      );
    }
  }

  private async enforceMemoryLimitWithoutDisk(): Promise<void> {
    while (
      (this.memoryBytes > this.maxMemoryBytes || this.memoryEntries.size > this.maxMemoryEntries) &&
      this.peers.size > 0
    ) {
      if (this.memoryEntries.size === 1 && this.memoryEntries.size <= this.maxMemoryEntries) {
        break;
      }
      const slowest = this.findSlowestPeer();
      if (!slowest) break;
      await this.degradePeer(
        slowest,
        `memory_limit_exceeded (${this.memoryBytes} bytes / ${this.memoryEntries.size} entries)`,
      );
    }
  }

  private async readBatchForPeer(peer: PeerWorkerState): Promise<ReadBatchResult | null> {
    const startSeq = peer.cursor + 1;
    if (startSeq > this.headSeq) return null;

    // 1. Check RAM or pending spill hot tail first.
    const firstInMem = this.memoryEntries.get(startSeq) ?? this.pendingSpillEntries.get(startSeq);
    if (firstInMem) {
      const streamKey = firstInMem.batch.streamKey;
      const batches: LogicalMutationBatch[] = [firstInMem.batch];
      let endSeq = firstInMem.seq;
      let totalBytes = firstInMem.bytes;
      for (
        let seq = startSeq + 1;
        seq <= this.headSeq && batches.length < this.maxBatchCount;
        seq++
      ) {
        const next = this.memoryEntries.get(seq) ?? this.pendingSpillEntries.get(seq);
        if (!next) break;
        // Split micro-batches on streamKey boundary so SqliteV2 applyBatch is always single-file atomic.
        if (next.batch.streamKey !== streamKey) break;
        if (totalBytes + next.bytes > this.maxBatchBytes) break;
        batches.push(next.batch);
        endSeq = next.seq;
        totalBytes += next.bytes;
      }
      return { startSeq, endSeq, batches };
    }

    // 2. Locate the disk segment containing `startSeq`.
    let segment = this.findSegmentContaining(startSeq);
    if (!segment) {
      // Wait once for any in-flight spill transition before concluding segment state.
      await this.diskWriteQueue.idle();
      if (this.closed || peer.status !== 'active') return null;
      const retryMem = this.memoryEntries.get(startSeq) ?? this.pendingSpillEntries.get(startSeq);
      if (retryMem) {
        return { startSeq, endSeq: retryMem.seq, batches: [retryMem.batch] };
      }
      segment = this.findSegmentContaining(startSeq);
      if (!segment) {
        if (startSeq <= this.headSeq) {
          throw new Error(
            `Unrecoverable queue sequence gap for peer "${peer.id}": missing seq ${startSeq} (headSeq=${this.headSeq})`,
          );
        }
        return null;
      }
    }

    const firstIndex = startSeq - segment.startSeq;
    const maxIndexInSeg = segment.endSeq - segment.startSeq;
    const firstStreamKey = segment.entryStreamKeys[firstIndex];
    let lastIndex = firstIndex;
    let totalBytes = segment.entryBytes[firstIndex] ?? 0;
    while (
      lastIndex < maxIndexInSeg &&
      lastIndex - firstIndex + 1 < this.maxBatchCount &&
      segment.entryStreamKeys[lastIndex + 1] === firstStreamKey &&
      totalBytes + (segment.entryBytes[lastIndex + 1] ?? 0) <= this.maxBatchBytes
    ) {
      lastIndex += 1;
      totalBytes += segment.entryBytes[lastIndex] ?? 0;
    }

    const expectedCount = lastIndex - firstIndex + 1;
    const startOffset = segment.offsets[firstIndex]!;
    const endOffset = segment.offsets[lastIndex + 1]!;
    const expectedLength = endOffset - startOffset;

    segment.pinCount += 1;
    let rawChunk: string;
    try {
      rawChunk = await readPrivateTextRange(segment.path, startOffset, expectedLength);
    } finally {
      segment.pinCount = Math.max(0, segment.pinCount - 1);
      if (!this.closed && segment.pinCount === 0 && segment.endSeq <= this.minAckedSeq) {
        void this.gc();
      }
    }
    if (this.closed || peer.status !== 'active') return null;

    const actualByteLength = Buffer.byteLength(rawChunk, 'utf8');
    if (actualByteLength !== expectedLength) {
      throw new Error(
        `Spill segment read byte-length mismatch for "${segment.path}" [${startOffset}..${endOffset}): expected ${expectedLength}, got ${actualByteLength}`,
      );
    }
    if (!rawChunk.endsWith('\n')) {
      throw new Error(
        `Spill segment read missing trailing newline for "${segment.path}" [${startOffset}..${endOffset})`,
      );
    }

    const lines = rawChunk.slice(0, -1).split('\n');
    if (lines.length !== expectedCount) {
      throw new Error(
        `Spill segment read entry-count mismatch for "${segment.path}": expected ${expectedCount}, got ${lines.length}`,
      );
    }

    const batches: LogicalMutationBatch[] = [];
    for (let i = 0; i < lines.length; i++) {
      const expectedSeq = startSeq + i;
      const parsedLine: unknown = JSON.parse(lines[i]!);
      if (
        !parsedLine ||
        typeof parsedLine !== 'object' ||
        Array.isArray(parsedLine) ||
        (parsedLine as Record<string, unknown>)['seq'] !== expectedSeq
      ) {
        throw new Error(
          `Spill segment sequence mismatch in "${segment.path}": expected seq ${expectedSeq}, got ${String((parsedLine as Record<string, unknown> | null)?.['seq'])}`,
        );
      }
      batches.push(parseMutationBatchObject((parsedLine as Record<string, unknown>)['batch']));
    }

    return {
      startSeq,
      endSeq: startSeq + expectedCount - 1,
      batches,
    };
  }

  private findSegmentContaining(seq: number): DiskSegment | undefined {
    for (const seg of this.segments) {
      if (seq >= seg.startSeq && seq <= seg.endSeq) {
        return seg;
      }
      if (seg.startSeq > seq) break;
    }
    return undefined;
  }

  private runPeerApplyWithTimeout(
    peer: PeerWorkerState,
    invoke: () => Promise<void>,
    timeoutMs: number,
  ): Promise<void> {
    const gen = ++peer.callGeneration;
    peer.inExternalCall = true;
    return new Promise<void>((resolve, reject) => {
      let settled = false;
      let rawSettled = false;
      let timer: ReturnType<typeof setTimeout> | null = null;

      const rawPromise = Promise.resolve().then(invoke);

      const clearTimer = () => {
        if (timer !== null) {
          clearTimeout(timer);
          timer = null;
        }
        if (peer.activeApplyCancel === cancel) {
          peer.activeApplyCancel = null;
        }
      };

      const cancel = () => {
        if (peer.callGeneration === gen) {
          peer.callGeneration += 1;
        }
        if (!rawSettled) {
          this.quarantineInFlightCall(peer.id, rawPromise);
        }
        if (settled) return;
        settled = true;
        clearTimer();
        peer.inExternalCall = false;
        resolve();
      };

      const finishResolve = () => {
        rawSettled = true;
        if (settled || peer.callGeneration !== gen) return;
        settled = true;
        clearTimer();
        peer.inExternalCall = false;
        resolve();
      };

      const finishReject = (err: unknown) => {
        rawSettled = true;
        if (settled || peer.callGeneration !== gen) return;
        settled = true;
        clearTimer();
        peer.inExternalCall = false;
        reject(err);
      };

      peer.activeApplyCancel = cancel;
      timer = setTimeout(
        () => {
          if (settled || peer.callGeneration !== gen) return;
          // Advance generation and quarantine the unsettled apply() call so this peer cannot
          // receive concurrent retries, be re-registered, or be promoted until the call settles.
          peer.callGeneration += 1;
          if (!rawSettled) {
            this.quarantineInFlightCall(peer.id, rawPromise);
          }
          settled = true;
          clearTimer();
          peer.inExternalCall = false;
          const timeoutErr = new ApplicationError(
            'unavailable',
            `peer_apply_timeout (${timeoutMs}ms)`,
          );
          (timeoutErr as { isApplyTimeout?: boolean }).isApplyTimeout = true;
          reject(timeoutErr);
        },
        Math.max(1, timeoutMs),
      );
      timer.unref?.();

      rawPromise.then(finishResolve, finishReject);
    });
  }

  private async runPeerLoop(peer: PeerWorkerState): Promise<void> {
    try {
      while (!this.closed && peer.status === 'active') {
        let readResult: ReadBatchResult | null;
        try {
          readResult = await this.readBatchForPeer(peer);
        } catch (readError) {
          if (this.closed || peer.status !== 'active') break;
          await this.degradePeer(
            peer,
            `queue_read_error: ${formatErrorMessage(readError)}`,
            readError,
          );
          break;
        }

        if (!readResult || readResult.batches.length === 0) {
          this.notifyDrainWaiters();
          await this.waitForWake(peer);
          continue;
        }

        let callStartedAt = this.now();
        try {
          const useBatchApply = Boolean(
            peer.backend.capabilities.supportsBatchApply && peer.backend.writer.applyBatch,
          );

          const computeCallTimeoutMs = (startedAt: number): number => {
            const remainingWindowMs =
              peer.firstFailureAt === null
                ? this.maxRetryWindowMs
                : Math.max(1, this.maxRetryWindowMs - (startedAt - peer.firstFailureAt));
            return Math.min(this.applyTimeoutMs, remainingWindowMs);
          };

          if (useBatchApply) {
            callStartedAt = this.now();
            await this.runPeerApplyWithTimeout(
              peer,
              () =>
                peer.backend.writer.applyBatch!(readResult.batches, {
                  enforceExpectedRevision: false,
                }),
              computeCallTimeoutMs(callStartedAt),
            );
            if (this.closed || peer.status !== 'active') break;

            peer.firstFailureAt = null;
            peer.retryAttempt = 0;
            peer.cursor = readResult.endSeq;
            await this.gc();
            this.notifyDrainWaiters();
          } else {
            for (let i = 0; i < readResult.batches.length; i++) {
              if (this.closed || peer.status !== 'active') break;
              const batch = readResult.batches[i]!;
              callStartedAt = this.now();
              await this.runPeerApplyWithTimeout(
                peer,
                () => peer.backend.writer.apply(batch, { enforceExpectedRevision: false }),
                computeCallTimeoutMs(callStartedAt),
              );
              if (this.closed || peer.status !== 'active') break;

              peer.firstFailureAt = null;
              peer.retryAttempt = 0;
              peer.cursor = readResult.startSeq + i;
              await this.gc();
              this.notifyDrainWaiters();
            }
          }
        } catch (error) {
          if (this.closed || peer.status !== 'active') break;

          // Permanent error -> 0 retries, immediate needs_rebuild.
          if (isPermanentPeerError(error)) {
            await this.degradePeer(peer, `permanent_error: ${formatErrorMessage(error)}`, error);
            break;
          }

          // Timeout leaves the underlying apply() unsettled in flight -> non-retryable; degrade & quarantine.
          const isTimeout = Boolean((error as { isApplyTimeout?: unknown })?.isApplyTimeout);
          if (isTimeout) {
            await this.degradePeer(peer, `peer_apply_timeout: ${formatErrorMessage(error)}`, error);
            break;
          }

          // Transient error -> never skip batch; exponential backoff in place up to maxRetryWindowMs.
          const nowMs = this.now();
          if (peer.firstFailureAt === null) {
            peer.firstFailureAt = nowMs;
          }
          const elapsedMs = nowMs - peer.firstFailureAt;
          if (elapsedMs >= this.maxRetryWindowMs) {
            await this.degradePeer(
              peer,
              `retry_window_exceeded (${elapsedMs}ms >= ${this.maxRetryWindowMs}ms): ${formatErrorMessage(error)}`,
              error,
            );
            break;
          }

          const backoff = Math.min(
            this.maxRetryDelayMs,
            this.initialRetryDelayMs * 2 ** Math.min(peer.retryAttempt, 20),
          );
          peer.retryAttempt += 1;
          const remainingMs = Math.max(1, this.maxRetryWindowMs - elapsedMs);
          const delayMs = Math.min(backoff, remainingMs);
          await this.sleepRetry(peer, delayMs);
        }
      }
    } catch {
      // Worker loops are background tasks and must never emit unhandled rejections.
    }
  }

  private async degradePeer(
    peer: PeerWorkerState,
    reason: string,
    error?: unknown,
    awaitDiskUnlink = true,
  ): Promise<void> {
    if (peer.status !== 'active') return;
    peer.status = 'degrading';
    this.peers.delete(peer.id);
    this.cancelPeerTimersAndWake(peer);

    // Register in degradingPeers BEFORE running gc() or onPeerNeedsRebuild so canClearDirty()
    // never clears `.peer-dirty.json` while peer degradation persistence is still in flight.
    let resolveFinalize!: () => void;
    const finalize = new Promise<void>((resolve) => {
      resolveFinalize = resolve;
    });
    this.degradingPeers.set(peer.id, finalize);

    try {
      await this.gc(awaitDiskUnlink);
      if (this.onPeerNeedsRebuild) {
        try {
          await this.onPeerNeedsRebuild(peer.id, reason, error);
        } catch {
          // Keep dirty marker persisted so crash recovery still forces rebuild on restart.
          this.hasFailedDegradePersistence = true;
        }
      }
    } finally {
      peer.status = 'degraded';
      this.degradedPeers.set(peer.id, { cursor: peer.cursor, reason });
      this.degradingPeers.delete(peer.id);
      this.scheduleDirtyClearIfCaughtUp();
      this.notifyDrainWaiters();
      resolveFinalize();
    }
  }

  private async gc(awaitDiskUnlink = true): Promise<void> {
    let nextMin = this.headSeq;
    if (this.peers.size > 0) {
      nextMin = Number.POSITIVE_INFINITY;
      for (const peer of this.peers.values()) {
        if (peer.cursor < nextMin) nextMin = peer.cursor;
      }
    }
    if (nextMin > this.minAckedSeq) {
      this.minAckedSeq = nextMin;
    }

    // Trim RAM entries with seq <= minAckedSeq.
    for (const [seq, entry] of this.memoryEntries) {
      if (seq <= this.minAckedSeq) {
        this.memoryEntries.delete(seq);
        this.memoryBytes -= entry.bytes;
      } else {
        break;
      }
    }
    if (this.memoryEntries.size === 0) this.memoryBytes = 0;

    // Trim hot-tail pendingSpillEntries already acked.
    for (const [seq, entry] of this.pendingSpillEntries) {
      if (seq <= this.minAckedSeq) {
        this.pendingSpillEntries.delete(seq);
        this.pendingSpillBytes -= entry.bytes;
      } else {
        break;
      }
    }
    if (this.pendingSpillEntries.size === 0) this.pendingSpillBytes = 0;

    // Detach and unlink unpinned segments whose endSeq <= minAckedSeq.
    const pathsToUnlink: string[] = [];
    while (
      this.segments.length > 0 &&
      this.segments[0]!.pinCount === 0 &&
      this.segments[0]!.endSeq <= this.minAckedSeq
    ) {
      const seg = this.segments.shift()!;
      seg.closed = true;
      if (this.activeSegment === seg) {
        this.activeSegment = null;
      }
      this.diskBytes = Math.max(0, this.diskBytes - seg.bytes);
      pathsToUnlink.push(seg.path);
    }
    if (this.segments.length === 0) this.diskBytes = 0;

    if (pathsToUnlink.length > 0) {
      const unlinkPromise = this.enqueueDiskWrite(async () => {
        for (const segPath of pathsToUnlink) {
          await removePrivateFile(segPath).catch(() => undefined);
        }
      });
      if (awaitDiskUnlink) {
        await unlinkPromise;
      } else {
        void unlinkPromise.catch(() => undefined);
      }
    }

    // Auto-revert spill -> memory once all disk segments are unlinked AND queued bytes < revertMemoryRatio * maxMemoryBytes.
    if (
      this.mode === 'spill' &&
      this.segments.length === 0 &&
      this.pendingSpillEntries.size === 0 &&
      this.memoryBytes < this.maxMemoryBytes * this.revertMemoryRatio &&
      this.memoryEntries.size < this.maxMemoryEntries * this.revertMemoryRatio
    ) {
      this.mode = 'memory';
    }

    this.scheduleDirtyClearIfCaughtUp();
  }

  private wakePeer(peer: PeerWorkerState): void {
    const resolve = peer.wakeResolve;
    if (resolve) {
      peer.wakeResolve = null;
      resolve();
    }
  }

  private wakeAllWorkers(): void {
    for (const peer of this.peers.values()) {
      this.wakePeer(peer);
    }
  }

  private waitForWake(peer: PeerWorkerState): Promise<void> {
    if (this.closed || peer.status !== 'active' || peer.cursor < this.headSeq) {
      return Promise.resolve();
    }
    return new Promise<void>((resolve) => {
      peer.wakeResolve = resolve;
    });
  }

  private sleepRetry(peer: PeerWorkerState, delayMs: number): Promise<void> {
    if (this.closed || peer.status !== 'active' || delayMs <= 0) {
      return Promise.resolve();
    }
    return new Promise<void>((resolve) => {
      const done = () => {
        if (peer.retryTimer !== null) {
          clearTimeout(peer.retryTimer);
          peer.retryTimer = null;
        }
        peer.retryWaitResolve = null;
        resolve();
      };
      peer.retryWaitResolve = done;
      peer.retryTimer = setTimeout(done, delayMs);
      peer.retryTimer.unref?.();
    });
  }

  private cancelPeerTimersAndWake(peer: PeerWorkerState): void {
    if (peer.activeApplyCancel) {
      const cancel = peer.activeApplyCancel;
      peer.activeApplyCancel = null;
      cancel();
    }
    if (peer.retryTimer !== null) {
      clearTimeout(peer.retryTimer);
      peer.retryTimer = null;
    }
    if (peer.retryWaitResolve) {
      const resolve = peer.retryWaitResolve;
      peer.retryWaitResolve = null;
      resolve();
    }
    this.wakePeer(peer);
  }

  private notifyDrainWaiters(): void {
    if (this.drainWaiters.size === 0) return;
    for (const check of [...this.drainWaiters]) {
      check();
    }
  }

  private waitWithDeadline(
    promise: Promise<unknown>,
    deadlineMs: number,
  ): Promise<'completed' | 'timed_out'> {
    const remainingMs = Math.max(0, deadlineMs - Date.now());
    return new Promise<'completed' | 'timed_out'>((resolve) => {
      let settled = false;
      const timer = setTimeout(() => {
        if (settled) return;
        settled = true;
        resolve('timed_out');
      }, remainingMs);
      promise.then(
        () => {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          resolve('completed');
        },
        () => {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          resolve('completed');
        },
      );
    });
  }

  /**
   * Waits up to a bounded absolute deadline for targeted (or all active) peers to catch up to the
   * `headSeq` snapshot captured when `drain()` was invoked.
   * The deadline timers keep the process alive while this drain is pending.
   */
  async drain(options: DrainPeersOptions = {}): Promise<DrainResult> {
    const drainStartedAt = Date.now();
    const targetSeq = this.headSeq;
    const targetIds = options.peerIds
      ? [...options.peerIds]
      : [...new Set([...this.peers.keys(), ...this.degradingPeers.keys()])];

    if (targetIds.length === 0) {
      const emptyDeadline =
        drainStartedAt +
        Math.max(0, options.timeoutMs ?? options.localTimeoutMs ?? this.defaultLocalDrainTimeoutMs);
      const pendingDisk = this.spillFlushPromise
        ? Promise.allSettled([this.spillFlushPromise, this.diskWriteQueue.idle()])
        : this.diskWriteQueue.idle();
      await this.waitWithDeadline(pendingDisk, emptyDeadline);
      return { ok: true, targetSeq, peers: {} };
    }

    const peerResults: Record<string, PeerDrainStatus> = {};
    let maxDeadline = drainStartedAt;

    await Promise.all(
      targetIds.map(async (peerId) => {
        const existingPeer = this.peers.get(peerId);
        const timeoutMs =
          options.timeoutMs ??
          (existingPeer?.isRemote
            ? (options.remoteTimeoutMs ?? this.defaultRemoteDrainTimeoutMs)
            : (options.localTimeoutMs ?? this.defaultLocalDrainTimeoutMs));
        const deadline = drainStartedAt + Math.max(0, timeoutMs);
        if (deadline > maxDeadline) {
          maxDeadline = deadline;
        }

        const inFlightDegrade = this.degradingPeers.get(peerId);
        if (inFlightDegrade) {
          const outcome = await this.waitWithDeadline(inFlightDegrade, deadline);
          if (outcome === 'timed_out') {
            const degraded = this.degradedPeers.get(peerId);
            peerResults[peerId] = {
              status: 'timed_out',
              cursor: degraded?.cursor ?? existingPeer?.cursor ?? 0,
            };
            return;
          }
        }
        const peer = this.peers.get(peerId);
        if (!peer) {
          const degraded = this.degradedPeers.get(peerId);
          peerResults[peerId] = {
            status: 'degraded',
            cursor: degraded?.cursor ?? 0,
          };
          return;
        }
        if (peer.cursor >= targetSeq) {
          peerResults[peerId] = { status: 'drained', cursor: peer.cursor };
          return;
        }

        const remainingMs = Math.max(0, deadline - Date.now());
        peerResults[peerId] = await new Promise<PeerDrainStatus>((resolve) => {
          let settled = false;
          let timer: ReturnType<typeof setTimeout> | null = null;

          const finish = (result: PeerDrainStatus) => {
            if (settled) return;
            settled = true;
            if (timer !== null) {
              clearTimeout(timer);
              timer = null;
            }
            this.drainWaiters.delete(check);
            resolve(result);
          };

          const check = () => {
            if (peer.cursor >= targetSeq) {
              finish({ status: 'drained', cursor: peer.cursor });
              return;
            }
            if (peer.status === 'degrading') {
              return;
            }
            if (peer.status === 'degraded' || this.degradedPeers.has(peerId)) {
              finish({ status: 'degraded', cursor: peer.cursor });
              return;
            }
            if (this.closed || peer.status !== 'active') {
              finish({ status: 'timed_out', cursor: peer.cursor });
            }
          };

          this.drainWaiters.add(check);
          timer = setTimeout(() => {
            finish({ status: 'timed_out', cursor: peer.cursor });
          }, remainingMs);

          this.wakePeer(peer);
          check();
        });
      }),
    );

    const pendingDisk = this.spillFlushPromise
      ? Promise.allSettled([this.spillFlushPromise, this.diskWriteQueue.idle()])
      : this.diskWriteQueue.idle();
    await this.waitWithDeadline(pendingDisk, maxDeadline);

    const ok = Object.values(peerResults).every((entry) => entry.status === 'drained');
    return {
      ok,
      targetSeq,
      peers: peerResults,
    };
  }

  /** Stops all workers, clears in-memory buffers, and removes the per-run spill directory unless preserved. */
  async close(options: ClosePeerQueueOptions = {}): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    this.preserveQueueDirOnClose = Boolean(options.preserveQueueDir);

    this.cancelDirtyClearTimer();
    if (this.spillRetryTimer !== null) {
      clearTimeout(this.spillRetryTimer);
      this.spillRetryTimer = null;
    }

    const stoppingPeers = [...this.peers.values()];
    const allCaughtUp = stoppingPeers.every((peer) => peer.cursor >= this.headSeq);
    this.peers.clear();
    for (const peer of stoppingPeers) {
      peer.status = 'stopped';
      this.cancelPeerTimersAndWake(peer);
    }
    this.notifyDrainWaiters();

    // Await workers that are idle or finishing queue I/O; do not hang on stuck external remote calls.
    await Promise.allSettled(
      stoppingPeers.filter((peer) => !peer.inExternalCall).map((peer) => peer.loopPromise),
    );

    // Wait for any in-flight degradation callbacks before deciding whether dirty marker can be cleared.
    if (this.degradingPeers.size > 0) {
      await Promise.allSettled([...this.degradingPeers.values()]);
    }

    // Bounded wait for quarantined unsettled apply() calls so short-lived calls finish cleanly before close.
    const quarantineWaitMs = options.quarantineWaitTimeoutMs ?? 0;
    if (quarantineWaitMs > 0 && this.quarantinedPeers.size > 0) {
      await this.waitWithDeadline(
        Promise.allSettled([...this.quarantinedPeers.values()]),
        Date.now() + quarantineWaitMs,
      );
    }

    const spillCloseWaitMs = options.quarantineWaitTimeoutMs ?? this.defaultLocalDrainTimeoutMs;
    if (this.spillFlushPromise) {
      await this.waitWithDeadline(
        this.spillFlushPromise.catch(() => undefined),
        Date.now() + spillCloseWaitMs,
      );
    }
    if (spillCloseWaitMs > 0) {
      await this.waitWithDeadline(this.diskWriteQueue.idle(), Date.now() + spillCloseWaitMs);
      if (this.timedOutSpillWrites.size > 0) {
        await this.waitWithDeadline(
          Promise.allSettled([...this.timedOutSpillWrites]),
          Date.now() + spillCloseWaitMs,
        );
      }
    }

    this.memoryEntries.clear();
    this.memoryBytes = 0;
    this.pendingSpillEntries.clear();
    this.pendingSpillBytes = 0;
    this.segments.length = 0;
    this.activeSegment = null;
    this.diskBytes = 0;
    this.mode = 'memory';

    const shouldClearDirty =
      allCaughtUp &&
      this.dirty &&
      this.inFlightPrimaryCommits === 0 &&
      this.degradingPeers.size === 0 &&
      !this.hasFailedDegradePersistence;
    if (shouldClearDirty) {
      this.dirty = false;
      this.inFlightDirtyTruePromise = null;
      this.lastDirtyTruePromise = null;
      await this.enqueueDirtyTransition(false);
    } else {
      await this.dirtyStateQueue.idle();
    }

    if (!options.preserveQueueDir && this.queueDir) {
      if (this.runDir) {
        await removeDirectory(this.runDir).catch(() => undefined);
      }
      await this.cleanStaleRunDirs();
    }
  }

  stats(): HybridPeerQueueStats {
    const peersSnapshot: Record<string, HybridPeerQueuePeerStats> = {};
    for (const [id, peer] of this.peers) {
      peersSnapshot[id] = {
        cursor: peer.cursor,
        lag: Math.max(0, this.headSeq - peer.cursor),
        isRemote: peer.isRemote,
        retrying: peer.firstFailureAt !== null,
        retryAttempt: peer.retryAttempt,
      };
    }
    return {
      mode: this.mode,
      headSeq: this.headSeq,
      minAckedSeq: this.minAckedSeq,
      memoryEntries: this.memoryEntries.size + this.pendingSpillEntries.size,
      memoryBytes: this.memoryBytes + this.pendingSpillBytes,
      diskSegments: this.segments.length,
      diskBytes: this.diskBytes,
      peers: peersSnapshot,
    };
  }
}
