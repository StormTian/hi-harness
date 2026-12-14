import {
  ApplicationError,
  type StorageInstanceCleanupProof,
  type StorageInstanceType,
} from '@hi-harness/contracts';
import { readOptionalTextFile, writePrivateTextFile } from '@hi-harness/fs';
import type { StorageBackend } from './backend.js';
import { SerialQueue } from './serial-queue.js';

export const STORAGE_INSTANCE_STATES = [
  'provisioning',
  'syncing',
  'active',
  'needs_rebuild',
  'retiring',
  'retired',
  'cleaned',
] as const;

export type StorageInstanceState = (typeof STORAGE_INSTANCE_STATES)[number];

const STORAGE_INSTANCE_STATE_SET: ReadonlySet<string> = new Set(STORAGE_INSTANCE_STATES);

export type LegacyV1Policy = 'migrate' | 'ignore' | 'fail';

const LEGACY_V1_POLICY_SET: ReadonlySet<string> = new Set<LegacyV1Policy>([
  'migrate',
  'ignore',
  'fail',
]);

export const MAX_PERSISTED_OPERATION_RECEIPTS = 64;

export interface StorageOperationReceipt {
  readonly operationId: string;
  readonly fingerprint: string;
  readonly resultSnapshotRevision: number;
  readonly restartRequired?: true;
  readonly storageStartupOperationId?: string;
  readonly recordedAt: string;
}

export interface StorageOperationReceiptInput {
  readonly operationId: string;
  readonly fingerprint: string;
  readonly restartRequired?: true;
  readonly storageStartupOperationId?: string;
}

export function appendOperationReceipt(
  existing: readonly StorageOperationReceipt[] | undefined,
  receipt: StorageOperationReceipt,
): readonly StorageOperationReceipt[] {
  const filtered = (existing ?? []).filter((entry) => entry.operationId !== receipt.operationId);
  filtered.push(receipt);
  return filtered.length > MAX_PERSISTED_OPERATION_RECEIPTS
    ? filtered.slice(-MAX_PERSISTED_OPERATION_RECEIPTS)
    : filtered;
}

export interface StorageInstanceRecord {
  readonly id: string;
  readonly type?: StorageInstanceType;
  readonly format: string;
  readonly formatVersion: number;
  readonly config?: Readonly<Record<string, unknown>>;
  readonly state: StorageInstanceState;
  readonly isRemote?: boolean;
  /** True ONLY once the runtime has actually provisioned/created this directory itself. */
  readonly owned?: boolean;
  readonly retireAt?: number;
  readonly cleanupAt?: number;
  readonly retainHours?: number;
  readonly retainPermanently?: boolean;
  readonly cleanupProof?: StorageInstanceCleanupProof;
  readonly cleanupPending?: boolean;
  readonly cleanupBlockedReason?: string;
  readonly error?: string;
  readonly updatedAt: string;
}

export interface StorageTopologyLayout {
  readonly configRevision: number;
  readonly primaryStorageId: string;
  readonly pendingPrimaryStorageId?: string;
  readonly instances: readonly StorageInstanceRecord[];
  readonly legacyV1Policy?: LegacyV1Policy;
  readonly operationReceipts?: readonly StorageOperationReceipt[];
}

export type StartupAction = 'load_layout' | 'init_empty' | 'migrate_v1' | 'open_v1' | 'fail_v1';

export interface StartupResolutionInput {
  readonly hasLayout: boolean;
  readonly hasLegacyV1: boolean;
  readonly legacyV1Policy?: LegacyV1Policy;
}

/**
 * Resolves cold-start behavior for a storage root:
 * - Existing `db.json` -> `load_layout`
 * - Empty directory (no `db.json`, no legacy `pa.sqlite`) -> `init_empty`
 * - Legacy `pa.sqlite` without `db.json` -> defaults to `migrate_v1`, honoring explicit `ignore` or `fail`
 */
export function resolveStartupAction(input: StartupResolutionInput): StartupAction {
  if (input.hasLayout) return 'load_layout';
  if (!input.hasLegacyV1) return 'init_empty';
  if (input.legacyV1Policy === 'fail') return 'fail_v1';
  if (input.legacyV1Policy === 'ignore') return 'open_v1';
  return 'migrate_v1';
}

export class StorageClosedError extends ApplicationError {
  readonly reason = 'storage_closed' as const;

  constructor(message = 'storage_closed') {
    super('unavailable', message);
    this.name = 'StorageClosedError';
  }
}

export interface InstanceStateUpdateDetails {
  readonly error?: string;
  readonly clearError?: boolean;
  readonly retireAt?: number;
  readonly cleanupAt?: number;
}

export interface TopologyPauseOptions {
  /** When true, writers arriving during the pause fail immediately with `storage_closed`. */
  readonly rejectNewWrites?: boolean;
  /** When true, the closed/rejecting state persists even after the pause callback finishes. */
  readonly permanent?: boolean;
}

export interface SwitchPrimaryEvent {
  readonly previousPrimaryId: string;
  readonly nextPrimaryId: string;
  readonly configRevision: number;
}

export interface SwitchPrimaryHooks {
  /** Optional CAS check re-verified inside the paused lifecycle lock before committing the flip. */
  readonly expectedRevision?: number;
  /** Optional control-plane receipt persisted atomically with the primary switch. */
  readonly operationReceipt?: StorageOperationReceiptInput;
  /** Must flush the target peer to current headSeq; throwing or returning `{ ok: false }` aborts the switch. */
  readonly flushPeer?: (targetId: string) => Promise<void | { readonly ok: boolean }>;
  /** Invoked inside the write-drain barrier after `db.json` has switched primary and before writes resume. */
  readonly onSwitched?: (event: SwitchPrimaryEvent) => Promise<void> | void;
}

export interface SwitchPrimaryResult {
  readonly previousPrimaryId: string;
  readonly primaryStorageId: string;
  readonly configRevision: number;
  readonly switched: boolean;
}

export interface TopologyCoordinatorOptions {
  /** Absolute path to persisted `db.json`. Omit for pure in-memory mode. */
  readonly layoutPath?: string;
  readonly now?: () => string;
  readonly onPeerStateChange?: (
    instance: StorageInstanceRecord,
    previousState: StorageInstanceState | undefined,
  ) => Promise<void> | void;
}

export interface TopologyCoordinatorLoadOptions extends TopologyCoordinatorOptions {
  /** Fallback layout used when `layoutPath` is omitted or does not exist yet on disk. */
  readonly initialLayout?: StorageTopologyLayout;
  /** When true and `layoutPath` is missing, persists `initialLayout` immediately. */
  readonly persistInitialLayout?: boolean;
}

function cloneRecord(record: StorageInstanceRecord): StorageInstanceRecord {
  return {
    ...record,
    ...(record.config !== undefined ? { config: { ...record.config } } : {}),
    ...(record.cleanupProof !== undefined ? { cleanupProof: { ...record.cleanupProof } } : {}),
  };
}

function cloneOperationReceipt(receipt: StorageOperationReceipt): StorageOperationReceipt {
  return { ...receipt };
}

function cloneLayout(layout: StorageTopologyLayout): StorageTopologyLayout {
  return {
    configRevision: layout.configRevision,
    primaryStorageId: layout.primaryStorageId,
    ...(layout.pendingPrimaryStorageId !== undefined
      ? { pendingPrimaryStorageId: layout.pendingPrimaryStorageId }
      : {}),
    instances: layout.instances.map(cloneRecord),
    ...(layout.legacyV1Policy !== undefined ? { legacyV1Policy: layout.legacyV1Policy } : {}),
    ...(layout.operationReceipts !== undefined
      ? { operationReceipts: layout.operationReceipts.map(cloneOperationReceipt) }
      : {}),
  };
}

function parseInstanceRecord(raw: unknown): StorageInstanceRecord {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new Error('Invalid storage instance record in topology layout');
  }
  const obj = raw as Record<string, unknown>;
  if (typeof obj['id'] !== 'string' || obj['id'].length === 0) {
    throw new Error('Storage instance record requires a non-empty string id');
  }
  if (obj['type'] !== undefined && obj['type'] !== 'standard' && obj['type'] !== 'auxiliary') {
    throw new Error(`Storage instance "${obj['id']}" has invalid type: ${String(obj['type'])}`);
  }
  if (
    obj['format'] === undefined ||
    typeof obj['format'] !== 'string' ||
    obj['format'].length === 0
  ) {
    throw new Error(`Storage instance "${obj['id']}" requires a non-empty format`);
  }
  if (
    typeof obj['formatVersion'] !== 'number' ||
    !Number.isInteger(obj['formatVersion']) ||
    obj['formatVersion'] < 1
  ) {
    throw new Error(`Storage instance "${obj['id']}" requires a positive integer formatVersion`);
  }
  if (typeof obj['state'] !== 'string' || !STORAGE_INSTANCE_STATE_SET.has(obj['state'])) {
    throw new Error(`Storage instance "${obj['id']}" has invalid state: ${String(obj['state'])}`);
  }
  if (typeof obj['updatedAt'] !== 'string' || obj['updatedAt'].length === 0) {
    throw new Error(`Storage instance "${obj['id']}" requires updatedAt timestamp`);
  }
  if (
    obj['config'] !== undefined &&
    (obj['config'] === null || typeof obj['config'] !== 'object' || Array.isArray(obj['config']))
  ) {
    throw new Error(`Storage instance "${obj['id']}" has invalid config object`);
  }
  if (obj['isRemote'] !== undefined && typeof obj['isRemote'] !== 'boolean') {
    throw new Error(`Storage instance "${obj['id']}" has invalid isRemote flag`);
  }
  if (obj['owned'] !== undefined && typeof obj['owned'] !== 'boolean') {
    throw new Error(`Storage instance "${obj['id']}" has invalid owned flag`);
  }
  if (obj['retireAt'] !== undefined && typeof obj['retireAt'] !== 'number') {
    throw new Error(`Storage instance "${obj['id']}" has invalid retireAt timestamp`);
  }
  if (obj['cleanupAt'] !== undefined && typeof obj['cleanupAt'] !== 'number') {
    throw new Error(`Storage instance "${obj['id']}" has invalid cleanupAt timestamp`);
  }
  if (
    obj['retainHours'] !== undefined &&
    (typeof obj['retainHours'] !== 'number' ||
      !Number.isInteger(obj['retainHours']) ||
      obj['retainHours'] < 0)
  ) {
    throw new Error(`Storage instance "${obj['id']}" has invalid retainHours`);
  }
  if (obj['retainPermanently'] !== undefined && typeof obj['retainPermanently'] !== 'boolean') {
    throw new Error(`Storage instance "${obj['id']}" has invalid retainPermanently flag`);
  }
  let cleanupProof: StorageInstanceCleanupProof | undefined;
  if (obj['cleanupProof'] !== undefined) {
    if (
      obj['cleanupProof'] === null ||
      typeof obj['cleanupProof'] !== 'object' ||
      Array.isArray(obj['cleanupProof'])
    ) {
      throw new Error(`Storage instance "${obj['id']}" has invalid cleanupProof`);
    }
    const proof = obj['cleanupProof'] as Record<string, unknown>;
    if (
      typeof proof['targetPath'] !== 'string' ||
      proof['targetPath'].length === 0 ||
      typeof proof['fileKey'] !== 'string' ||
      proof['fileKey'].length === 0 ||
      typeof proof['capturedAt'] !== 'string' ||
      proof['capturedAt'].length === 0
    ) {
      throw new Error(`Storage instance "${obj['id']}" has malformed cleanupProof fields`);
    }
    let proofKind: 'directory' | 'file' | undefined;
    if (proof['kind'] !== undefined) {
      if (proof['kind'] !== 'directory' && proof['kind'] !== 'file') {
        throw new Error(`Storage instance "${obj['id']}" has invalid cleanupProof.kind`);
      }
      proofKind = proof['kind'];
    }
    cleanupProof = {
      ...(proofKind !== undefined ? { kind: proofKind } : {}),
      targetPath: proof['targetPath'],
      fileKey: proof['fileKey'],
      capturedAt: proof['capturedAt'],
    };
  }
  if (obj['cleanupPending'] !== undefined && typeof obj['cleanupPending'] !== 'boolean') {
    throw new Error(`Storage instance "${obj['id']}" has invalid cleanupPending flag`);
  }
  if (
    obj['cleanupBlockedReason'] !== undefined &&
    typeof obj['cleanupBlockedReason'] !== 'string'
  ) {
    throw new Error(`Storage instance "${obj['id']}" has invalid cleanupBlockedReason`);
  }
  if (obj['error'] !== undefined && typeof obj['error'] !== 'string') {
    throw new Error(`Storage instance "${obj['id']}" has invalid error string`);
  }

  return {
    id: obj['id'],
    ...(obj['type'] !== undefined ? { type: obj['type'] as StorageInstanceType } : {}),
    format: obj['format'],
    formatVersion: obj['formatVersion'],
    ...(obj['config'] !== undefined
      ? { config: { ...(obj['config'] as Record<string, unknown>) } }
      : {}),
    state: obj['state'] as StorageInstanceState,
    ...(obj['isRemote'] !== undefined ? { isRemote: obj['isRemote'] } : {}),
    ...(obj['owned'] !== undefined ? { owned: obj['owned'] } : {}),
    ...(obj['retireAt'] !== undefined ? { retireAt: obj['retireAt'] } : {}),
    ...(obj['cleanupAt'] !== undefined ? { cleanupAt: obj['cleanupAt'] } : {}),
    ...(obj['retainHours'] !== undefined ? { retainHours: obj['retainHours'] } : {}),
    ...(obj['retainPermanently'] !== undefined
      ? { retainPermanently: obj['retainPermanently'] }
      : {}),
    ...(cleanupProof !== undefined ? { cleanupProof } : {}),
    ...(obj['cleanupPending'] !== undefined ? { cleanupPending: obj['cleanupPending'] } : {}),
    ...(obj['cleanupBlockedReason'] !== undefined
      ? { cleanupBlockedReason: obj['cleanupBlockedReason'] }
      : {}),
    ...(obj['error'] !== undefined ? { error: obj['error'] } : {}),
    updatedAt: obj['updatedAt'],
  };
}

function parseOperationReceipt(raw: unknown): StorageOperationReceipt {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new Error('Invalid operationReceipt in topology layout');
  }
  const obj = raw as Record<string, unknown>;
  if (typeof obj['operationId'] !== 'string' || obj['operationId'].length === 0) {
    throw new Error('operationReceipt requires a non-empty operationId');
  }
  if (typeof obj['fingerprint'] !== 'string' || obj['fingerprint'].length === 0) {
    throw new Error(`operationReceipt "${obj['operationId']}" requires a non-empty fingerprint`);
  }
  if (
    typeof obj['resultSnapshotRevision'] !== 'number' ||
    !Number.isInteger(obj['resultSnapshotRevision']) ||
    obj['resultSnapshotRevision'] < 0
  ) {
    throw new Error(
      `operationReceipt "${obj['operationId']}" requires a non-negative integer resultSnapshotRevision`,
    );
  }
  if (obj['restartRequired'] !== undefined && obj['restartRequired'] !== true) {
    throw new Error(`operationReceipt "${obj['operationId']}" has invalid restartRequired`);
  }
  if (
    obj['storageStartupOperationId'] !== undefined &&
    (typeof obj['storageStartupOperationId'] !== 'string' ||
      obj['storageStartupOperationId'].length === 0)
  ) {
    throw new Error(
      `operationReceipt "${obj['operationId']}" has invalid storageStartupOperationId`,
    );
  }
  if (typeof obj['recordedAt'] !== 'string' || obj['recordedAt'].length === 0) {
    throw new Error(`operationReceipt "${obj['operationId']}" requires recordedAt timestamp`);
  }
  return {
    operationId: obj['operationId'],
    fingerprint: obj['fingerprint'],
    resultSnapshotRevision: obj['resultSnapshotRevision'],
    ...(obj['restartRequired'] === true ? { restartRequired: true as const } : {}),
    ...(obj['storageStartupOperationId'] !== undefined
      ? { storageStartupOperationId: obj['storageStartupOperationId'] }
      : {}),
    recordedAt: obj['recordedAt'],
  };
}

export function validateTopologyLayout(raw: unknown): StorageTopologyLayout {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new Error('Invalid storage topology layout');
  }
  const obj = raw as Record<string, unknown>;
  if (
    typeof obj['configRevision'] !== 'number' ||
    !Number.isInteger(obj['configRevision']) ||
    obj['configRevision'] < 0
  ) {
    throw new Error('Topology layout requires a non-negative integer configRevision');
  }
  if (typeof obj['primaryStorageId'] !== 'string' || obj['primaryStorageId'].length === 0) {
    throw new Error('Topology layout requires a non-empty primaryStorageId');
  }
  if (!Array.isArray(obj['instances'])) {
    throw new Error('Topology layout requires an instances array');
  }
  if (
    obj['pendingPrimaryStorageId'] !== undefined &&
    (typeof obj['pendingPrimaryStorageId'] !== 'string' ||
      obj['pendingPrimaryStorageId'].length === 0)
  ) {
    throw new Error('Topology layout pendingPrimaryStorageId must be a non-empty string');
  }
  if (
    obj['legacyV1Policy'] !== undefined &&
    (typeof obj['legacyV1Policy'] !== 'string' || !LEGACY_V1_POLICY_SET.has(obj['legacyV1Policy']))
  ) {
    throw new Error(`Invalid legacyV1Policy: ${String(obj['legacyV1Policy'])}`);
  }

  const seenIds = new Set<string>();
  const instances = obj['instances'].map((item) => {
    const record = parseInstanceRecord(item);
    if (seenIds.has(record.id)) {
      throw new Error(`Duplicate storage instance id in topology layout: "${record.id}"`);
    }
    seenIds.add(record.id);
    return record;
  });

  if (instances.length > 0 && !seenIds.has(obj['primaryStorageId'])) {
    throw new Error(
      `Topology layout primaryStorageId "${obj['primaryStorageId']}" does not match any instance`,
    );
  }
  if (
    obj['pendingPrimaryStorageId'] !== undefined &&
    instances.length > 0 &&
    !seenIds.has(obj['pendingPrimaryStorageId'])
  ) {
    throw new Error(
      `Topology layout pendingPrimaryStorageId "${obj['pendingPrimaryStorageId']}" does not match any instance`,
    );
  }

  let operationReceipts: StorageOperationReceipt[] | undefined;
  if (obj['operationReceipts'] !== undefined) {
    if (!Array.isArray(obj['operationReceipts'])) {
      throw new Error('Topology layout operationReceipts must be an array');
    }
    operationReceipts = obj['operationReceipts']
      .map((item) => parseOperationReceipt(item))
      .slice(-MAX_PERSISTED_OPERATION_RECEIPTS);
  }

  return {
    configRevision: obj['configRevision'],
    primaryStorageId: obj['primaryStorageId'],
    ...(obj['pendingPrimaryStorageId'] !== undefined
      ? { pendingPrimaryStorageId: obj['pendingPrimaryStorageId'] }
      : {}),
    instances,
    ...(obj['legacyV1Policy'] !== undefined
      ? { legacyV1Policy: obj['legacyV1Policy'] as LegacyV1Policy }
      : {}),
    ...(operationReceipts !== undefined ? { operationReceipts } : {}),
  };
}

/**
 * Coordinates the persisted `db.json` topology, runtime `StorageBackend` registry,
 * atomic CAS state transitions, write-drain barrier, and primary switching.
 */
export class TopologyCoordinator {
  private layout: StorageTopologyLayout;
  private readonly layoutPath: string | undefined;
  private readonly now: () => string;
  private readonly onPeerStateChange: TopologyCoordinatorOptions['onPeerStateChange'];
  private readonly backends = new Map<string, StorageBackend>();

  // Serializes layout mutations and atomic `db.json` writes.
  private readonly mutationQueue = new SerialQueue();
  // Serializes lifecycle operations (switchPrimary, close, paused guest claim).
  private readonly lifecycleQueue = new SerialQueue();

  // Write drain barrier state.
  private inFlightWrites = 0;
  private pauseDepth = 0;
  private rejectDepth = 0;
  private permanentlyClosed = false;
  private resumeWaiters: Array<() => void> = [];
  private drainWaiters: Array<() => void> = [];

  constructor(layout: StorageTopologyLayout, options: TopologyCoordinatorOptions = {}) {
    this.layout = cloneLayout(validateTopologyLayout(layout));
    this.layoutPath = options.layoutPath;
    this.now = options.now ?? (() => new Date().toISOString());
    this.onPeerStateChange = options.onPeerStateChange;
  }

  static async loadLayout(layoutPath: string): Promise<StorageTopologyLayout | null> {
    const text = await readOptionalTextFile(layoutPath);
    if (text === null) return null;
    return validateTopologyLayout(JSON.parse(text));
  }

  static async load(options: TopologyCoordinatorLoadOptions): Promise<TopologyCoordinator> {
    const diskLayout = options.layoutPath
      ? await TopologyCoordinator.loadLayout(options.layoutPath)
      : null;
    if (diskLayout) {
      return new TopologyCoordinator(diskLayout, options);
    }
    if (!options.initialLayout) {
      throw new ApplicationError(
        'not_found',
        options.layoutPath
          ? `Topology layout file not found at "${options.layoutPath}"`
          : 'TopologyCoordinator.load requires either an existing layoutPath or initialLayout',
      );
    }
    const coordinator = new TopologyCoordinator(options.initialLayout, options);
    if (options.layoutPath && options.persistInitialLayout) {
      await coordinator.save();
    }
    return coordinator;
  }

  private runSerializedMutation<T>(fn: () => Promise<T>): Promise<T> {
    return this.mutationQueue.run(fn);
  }

  /** Serializes topology lifecycle operations (`switchPrimary`, `close`, fenced transfers) in strict FIFO order. */
  runLifecycle<T>(fn: () => Promise<T>): Promise<T> {
    return this.lifecycleQueue.run(fn);
  }

  private async persistLayout(layout: StorageTopologyLayout): Promise<void> {
    if (!this.layoutPath) return;
    await writePrivateTextFile(this.layoutPath, `${JSON.stringify(layout, null, 2)}\n`);
  }

  async save(): Promise<void> {
    await this.runSerializedMutation(async () => {
      await this.persistLayout(this.layout);
    });
  }

  getLayout(): StorageTopologyLayout {
    return cloneLayout(this.layout);
  }

  get configRevision(): number {
    return this.layout.configRevision;
  }

  get isPersisted(): boolean {
    return this.layoutPath !== undefined;
  }

  getPrimaryId(): string {
    return this.layout.primaryStorageId;
  }

  getInstance(id: string): StorageInstanceRecord | undefined {
    const found = this.layout.instances.find((item) => item.id === id);
    return found ? cloneRecord(found) : undefined;
  }

  isRemote(id: string): boolean {
    return Boolean(this.layout.instances.find((item) => item.id === id)?.isRemote);
  }

  registerBackend(backend: StorageBackend): void {
    this.backends.set(backend.id, backend);
  }

  unregisterBackend(id: string): boolean {
    return this.backends.delete(id);
  }

  getBackend(id: string): StorageBackend | undefined {
    return this.backends.get(id);
  }

  getAllBackends(): readonly StorageBackend[] {
    return [...this.backends.values()];
  }

  getPrimary(): StorageBackend {
    const primary = this.backends.get(this.layout.primaryStorageId);
    if (!primary) {
      throw new ApplicationError(
        'unavailable',
        `Primary storage backend "${this.layout.primaryStorageId}" is not registered`,
      );
    }
    return primary;
  }

  getActivePeers(): readonly StorageBackend[] {
    const peers: StorageBackend[] = [];
    for (const instance of this.layout.instances) {
      if (instance.id === this.layout.primaryStorageId) continue;
      if (instance.state !== 'active') continue;
      const backend = this.backends.get(instance.id);
      if (backend) peers.push(backend);
    }
    return peers;
  }

  async markNeedsRebuild(peerId: string, reason: string): Promise<StorageInstanceRecord> {
    return this.runSerializedMutation(async () => {
      if (peerId === this.layout.primaryStorageId) {
        throw new ApplicationError(
          'conflict',
          `Cannot mark primary storage instance "${peerId}" as needs_rebuild`,
        );
      }
      const index = this.layout.instances.findIndex((item) => item.id === peerId);
      if (index === -1) {
        throw new ApplicationError('not_found', `Storage instance "${peerId}" not found`);
      }
      const existing = this.layout.instances[index]!;
      const previousState = existing.state;
      const updated: StorageInstanceRecord = {
        ...existing,
        state: 'needs_rebuild',
        error: reason,
        updatedAt: this.now(),
      };
      const nextInstances = this.layout.instances.slice();
      nextInstances[index] = updated;
      const nextLayout: StorageTopologyLayout = {
        ...this.layout,
        configRevision: this.layout.configRevision + 1,
        instances: nextInstances,
      };
      await this.persistLayout(nextLayout);
      this.layout = nextLayout;
      await this.onPeerStateChange?.(cloneRecord(updated), previousState);
      return cloneRecord(updated);
    });
  }

  async updateInstanceState(
    id: string,
    expectedRevision: number,
    nextState: StorageInstanceState,
    details: InstanceStateUpdateDetails = {},
  ): Promise<StorageInstanceRecord> {
    return this.runSerializedMutation(async () => {
      if (this.layout.configRevision !== expectedRevision) {
        throw new ApplicationError(
          'conflict',
          `Topology configRevision mismatch: expected ${expectedRevision}, actual ${this.layout.configRevision}`,
        );
      }
      const index = this.layout.instances.findIndex((item) => item.id === id);
      if (index === -1) {
        throw new ApplicationError('not_found', `Storage instance "${id}" not found`);
      }
      const existing = this.layout.instances[index]!;
      if (id === this.layout.primaryStorageId && nextState !== 'active') {
        throw new ApplicationError(
          'conflict',
          `Cannot transition primary storage instance "${id}" to "${nextState}"`,
        );
      }
      const previousState = existing.state;
      const updatedBase: StorageInstanceRecord = {
        id: existing.id,
        ...(existing.type !== undefined ? { type: existing.type } : {}),
        format: existing.format,
        formatVersion: existing.formatVersion,
        ...(existing.config !== undefined ? { config: { ...existing.config } } : {}),
        state: nextState,
        ...(existing.isRemote !== undefined ? { isRemote: existing.isRemote } : {}),
        ...(existing.owned !== undefined ? { owned: existing.owned } : {}),
        ...(details.retireAt !== undefined
          ? { retireAt: details.retireAt }
          : existing.retireAt !== undefined
            ? { retireAt: existing.retireAt }
            : {}),
        ...(details.cleanupAt !== undefined
          ? { cleanupAt: details.cleanupAt }
          : existing.cleanupAt !== undefined
            ? { cleanupAt: existing.cleanupAt }
            : {}),
        ...(existing.retainHours !== undefined ? { retainHours: existing.retainHours } : {}),
        ...(existing.retainPermanently !== undefined
          ? { retainPermanently: existing.retainPermanently }
          : {}),
        ...(existing.cleanupProof !== undefined
          ? { cleanupProof: { ...existing.cleanupProof } }
          : {}),
        ...(existing.cleanupPending !== undefined
          ? { cleanupPending: existing.cleanupPending }
          : {}),
        ...(existing.cleanupBlockedReason !== undefined
          ? { cleanupBlockedReason: existing.cleanupBlockedReason }
          : {}),
        ...(!details.clearError && details.error !== undefined
          ? { error: details.error }
          : !details.clearError && existing.error !== undefined
            ? { error: existing.error }
            : {}),
        updatedAt: this.now(),
      };
      const nextInstances = this.layout.instances.slice();
      nextInstances[index] = updatedBase;
      const nextLayout: StorageTopologyLayout = {
        ...this.layout,
        configRevision: this.layout.configRevision + 1,
        instances: nextInstances,
      };
      await this.persistLayout(nextLayout);
      this.layout = nextLayout;
      await this.onPeerStateChange?.(cloneRecord(updatedBase), previousState);
      return cloneRecord(updatedBase);
    });
  }

  /**
   * Atomically mutates the persisted topology layout under the serialized mutation lock,
   * optionally enforcing an exact `expectedRevision` CAS check, and bumps `configRevision`.
   */
  async mutateLayout<T>(
    expectedRevision: number | null,
    mutator: (
      current: StorageTopologyLayout,
      nowIso: string,
    ) =>
      | { readonly layout: Omit<StorageTopologyLayout, 'configRevision'>; readonly result: T }
      | Promise<{
          readonly layout: Omit<StorageTopologyLayout, 'configRevision'>;
          readonly result: T;
        }>,
  ): Promise<T> {
    return this.runSerializedMutation(async () => {
      if (expectedRevision !== null && this.layout.configRevision !== expectedRevision) {
        throw new ApplicationError(
          'conflict',
          `Topology configRevision mismatch: expected ${expectedRevision}, actual ${this.layout.configRevision}`,
        );
      }
      const previousStates = new Map<string, StorageInstanceState>(
        this.layout.instances.map((item) => [item.id, item.state]),
      );
      const { layout: draft, result } = await mutator(cloneLayout(this.layout), this.now());
      const nextLayout = validateTopologyLayout({
        ...draft,
        configRevision: this.layout.configRevision + 1,
      });
      await this.persistLayout(nextLayout);
      this.layout = nextLayout;
      for (const instance of nextLayout.instances) {
        const previousState = previousStates.get(instance.id);
        if (previousState !== instance.state) {
          await this.onPeerStateChange?.(cloneRecord(instance), previousState);
        }
      }
      return result;
    });
  }

  // --- Write drain barrier ---

  get inFlightWriteCount(): number {
    return this.inFlightWrites;
  }

  get isPaused(): boolean {
    return this.pauseDepth > 0 || this.permanentlyClosed;
  }

  get isClosed(): boolean {
    return this.permanentlyClosed || this.rejectDepth > 0;
  }

  private wakeResumeWaiters(): void {
    if (this.resumeWaiters.length === 0) return;
    const waiters = this.resumeWaiters.splice(0, this.resumeWaiters.length);
    for (const resolve of waiters) resolve();
  }

  private wakeDrainWaiters(): void {
    if (this.drainWaiters.length === 0) return;
    const waiters = this.drainWaiters.splice(0, this.drainWaiters.length);
    for (const resolve of waiters) resolve();
  }

  async enterWrite(): Promise<void> {
    while (this.pauseDepth > 0 || this.permanentlyClosed) {
      if (this.permanentlyClosed || this.rejectDepth > 0) {
        throw new StorageClosedError('storage_closed');
      }
      await new Promise<void>((resolve) => {
        this.resumeWaiters.push(resolve);
      });
    }
    this.inFlightWrites += 1;
  }

  leaveWrite(): void {
    if (this.inFlightWrites <= 0) return;
    this.inFlightWrites -= 1;
    if (this.inFlightWrites === 0) {
      this.wakeDrainWaiters();
    }
  }

  /**
   * Blocks new writers and waits for all in-flight writes to complete.
   * Returns an idempotent `resume()` callback.
   */
  async pause(options: TopologyPauseOptions = {}): Promise<() => void> {
    const rejectNewWrites = Boolean(options.rejectNewWrites);
    const permanent = Boolean(options.permanent);

    this.pauseDepth += 1;
    if (rejectNewWrites) {
      this.rejectDepth += 1;
      if (permanent) {
        this.permanentlyClosed = true;
      }
      // Wake any writers parked by an earlier wait-mode pause so they fail fast with storage_closed.
      this.wakeResumeWaiters();
    } else if (permanent) {
      this.permanentlyClosed = true;
      this.wakeResumeWaiters();
    }

    if (this.inFlightWrites > 0) {
      await new Promise<void>((resolve) => {
        this.drainWaiters.push(resolve);
      });
    }

    let resumed = false;
    return () => {
      if (resumed) return;
      resumed = true;
      if (permanent) return;
      this.pauseDepth = Math.max(0, this.pauseDepth - 1);
      if (rejectNewWrites) {
        this.rejectDepth = Math.max(0, this.rejectDepth - 1);
      }
      if (this.pauseDepth === 0 && !this.permanentlyClosed) {
        this.wakeResumeWaiters();
      }
    };
  }

  async runPaused<T>(fn: () => Promise<T> | T, options: TopologyPauseOptions = {}): Promise<T> {
    const resume = await this.pause(options);
    try {
      return await fn();
    } finally {
      resume();
    }
  }

  /**
   * Switches `primaryStorageId` inside the write-drain barrier:
   * 1. Validates target exists, is `active`, and has a registered backend.
   * 2. Calls `hooks.flushPeer(targetId)` — any error or `{ ok: false }` aborts without switching.
   * 3. Re-verifies target is still `active` (guards against peer degradation during flush).
   * 4. Atomically persists the updated `db.json` layout (`primaryStorageId` + bumped `configRevision`).
   * 5. Calls `hooks.onSwitched(...)` (clears cache, resets allocators/version tracker, swaps peer set).
   */
  async switchPrimary(
    targetId: string,
    hooks: SwitchPrimaryHooks = {},
  ): Promise<SwitchPrimaryResult> {
    return this.runLifecycle(async () => {
      if (this.permanentlyClosed) {
        throw new StorageClosedError('storage_closed');
      }
      return this.runPaused(async () => {
        if (
          hooks.expectedRevision !== undefined &&
          this.layout.configRevision !== hooks.expectedRevision
        ) {
          throw new ApplicationError(
            'conflict',
            `Topology configRevision mismatch: expected ${hooks.expectedRevision}, actual ${this.layout.configRevision}`,
          );
        }
        const target = this.layout.instances.find((item) => item.id === targetId);
        if (!target) {
          throw new ApplicationError(
            'not_found',
            `Target storage instance "${targetId}" not found`,
          );
        }
        const previousPrimaryId = this.layout.primaryStorageId;
        if (targetId === previousPrimaryId) {
          return {
            previousPrimaryId,
            primaryStorageId: targetId,
            configRevision: this.layout.configRevision,
            switched: false,
          };
        }
        if (target.state !== 'active') {
          throw new ApplicationError(
            'conflict',
            `Cannot switch primary to "${targetId}": instance state is "${target.state}" (must be "active")`,
          );
        }
        if (!this.backends.has(targetId)) {
          throw new ApplicationError(
            'unavailable',
            `Cannot switch primary to "${targetId}": backend is not registered`,
          );
        }

        if (hooks.flushPeer) {
          const flushOutcome = await hooks.flushPeer(targetId);
          if (flushOutcome && typeof flushOutcome === 'object' && flushOutcome.ok === false) {
            throw new ApplicationError(
              'unavailable',
              `Cannot switch primary to "${targetId}": peer flush did not complete`,
            );
          }
        }

        const event = await this.runSerializedMutation(async () => {
          if (
            hooks.expectedRevision !== undefined &&
            this.layout.configRevision !== hooks.expectedRevision
          ) {
            throw new ApplicationError(
              'conflict',
              `Topology configRevision mismatch: expected ${hooks.expectedRevision}, actual ${this.layout.configRevision}`,
            );
          }
          const currentTarget = this.layout.instances.find((item) => item.id === targetId);
          if (!currentTarget || currentTarget.state !== 'active') {
            throw new ApplicationError(
              'conflict',
              `Cannot switch primary to "${targetId}": instance state became "${currentTarget?.state ?? 'missing'}" during flush`,
            );
          }
          if (currentTarget.type === 'auxiliary') {
            throw new ApplicationError(
              'conflict',
              `Cannot promote auxiliary storage instance "${targetId}" to primary`,
            );
          }
          if (!this.backends.has(targetId)) {
            throw new ApplicationError(
              'conflict',
              `Cannot switch primary to "${targetId}": target_backend_detached`,
            );
          }
          const nowIso = this.now();
          const nextRevision = this.layout.configRevision + 1;
          const nextInstances = this.layout.instances.map((item) => {
            if (item.id !== targetId) return item;
            const {
              retireAt: _omittedRetireAt,
              cleanupAt: _omittedCleanupAt,
              retainHours: _omittedRetainHours,
              retainPermanently: _omittedRetainPermanently,
              ...rest
            } = item;
            return { ...rest, updatedAt: nowIso };
          });
          const nextOperationReceipts = hooks.operationReceipt
            ? appendOperationReceipt(this.layout.operationReceipts, {
                operationId: hooks.operationReceipt.operationId,
                fingerprint: hooks.operationReceipt.fingerprint,
                resultSnapshotRevision: nextRevision,
                ...(hooks.operationReceipt.restartRequired
                  ? { restartRequired: true as const }
                  : {}),
                ...(hooks.operationReceipt.storageStartupOperationId
                  ? { storageStartupOperationId: hooks.operationReceipt.storageStartupOperationId }
                  : {}),
                recordedAt: nowIso,
              })
            : this.layout.operationReceipts;
          const nextLayout: StorageTopologyLayout = {
            configRevision: nextRevision,
            primaryStorageId: targetId,
            instances: nextInstances,
            ...(this.layout.legacyV1Policy !== undefined
              ? { legacyV1Policy: this.layout.legacyV1Policy }
              : {}),
            ...(nextOperationReceipts !== undefined
              ? { operationReceipts: nextOperationReceipts }
              : {}),
          };
          await this.persistLayout(nextLayout);
          this.layout = nextLayout;
          return {
            previousPrimaryId,
            nextPrimaryId: targetId,
            configRevision: nextLayout.configRevision,
          };
        });

        await hooks.onSwitched?.(event);

        return {
          previousPrimaryId: event.previousPrimaryId,
          primaryStorageId: event.nextPrimaryId,
          configRevision: event.configRevision,
          switched: true,
        };
      });
    });
  }
}
