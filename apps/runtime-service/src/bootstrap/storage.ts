import { randomUUID } from 'node:crypto';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import {
  ApplicationError,
  defaultStorageRetirementSchedule,
  formatStorageInstanceName,
  type DataScope,
  type JsonValue,
  type StorageInstanceCleanupProof,
  type StorageInstancesController,
} from '@hi-harness/contracts';
import {
  acquireStorageProcessLock,
  cleanupAbandonedStagedCleanupTarget,
  createPrivateDirectory,
  extractPrivatePathInode,
  identifyPrivatePath,
  isLocalDirectoryEmptyOrMissing,
  isLocalRegularFile,
  listLocalSqliteFiles,
  privatePathsOverlap,
  readOptionalTextFile,
  recoverInterruptedDirectorySwap,
  removePrivateFile,
  resolveCanonicalPath,
  resolveContainedLocalPath,
  syncPrivateFile,
  verifyCleanupProofIdentity,
  writePrivateTextFile,
} from '@hi-harness/fs';
import type {
  InstalledPlugins,
  StorageMigrationProgressEvent,
  StoragePluginRegistration,
} from '@hi-harness/plugin-sdk';
import {
  createStorageInstancesController,
  createStorageRetirementManager,
  defaultResolveInstancePath,
  resolveStartupAction,
  StorageManager,
  TopologyCoordinator,
  type LegacyV1Policy,
  type StorageBackend,
  type StorageFormatRegistration,
  type StorageInstanceRecord,
  type StorageTopologyLayout,
} from '@hi-harness/storage';
import type { RuntimeStartupMigrationProgress } from '../launch/control.js';

const DEFAULT_V2_INSTANCE_ID = formatStorageInstanceName('standard', 'sqlite', 2, 1);
const LEGACY_V1_INSTANCE_ID = formatStorageInstanceName('standard', 'sqlite', 1, 1);
const V1_MIGRATION_INTENT_FILENAME = '.v1-migration-intent.json';
const V1_MIGRATION_FAILED_FILENAME = '.v1-migration-failed.json';
const PEER_DIRTY_MARKER_FILENAME = '.peer-dirty.json';
const DEFAULT_V1_MIGRATION_RETRY_BACKOFF_MS = 6 * 60 * 60 * 1000; // 6 hours
const DEFAULT_MIGRATION_HEARTBEAT_INTERVAL_MS = 5_000;
const DEFAULT_CLOSE_LOCAL_TIMEOUT_MS = 5_000;
const DEFAULT_CLOSE_REMOTE_TIMEOUT_MS = 2_000;
const DEFAULT_RETIREMENT_RECONCILE_INTERVAL_MS = 5 * 60 * 1000;
const HOUR_MS = 60 * 60 * 1000;

interface V1MigrationIntent {
  readonly version: 1;
  readonly runId: string;
  readonly targetDir: string;
  readonly targetId: string;
  readonly sourceFilePath: string;
  readonly sourceFileKey: string;
  readonly startedAt: string;
}

interface V1MigrationFailureMarker {
  readonly version: 1;
  readonly failedAt: string;
  readonly retryAfter: string;
  readonly retryAfterMs: number;
  readonly reason: string;
  readonly sourceFilePath: string;
}

interface V2MetaMigrationIdentity {
  readonly migrationRunId?: string;
  readonly sourceFileKey?: string;
}

export interface OpenRuntimeStorageOptions {
  readonly dataRoot: string;
  readonly databasePath?: string;
  readonly exclusive?: boolean;
  readonly legacyV1Policy?: LegacyV1Policy;
  /** Optional explicit scope forwarded to `sqlite@1` when upgrading pre-v4 legacy databases. */
  readonly legacyScope?: DataScope;
  /** Optional explicit workspace ID forwarded to `sqlite@1` when upgrading pre-v4 legacy databases. */
  readonly legacyWorkspaceId?: string;
  readonly installedPlugins: InstalledPlugins;
  /** Optional pre-loaded storage plugins (when caller already invoked `installedPlugins.storages()`). */
  readonly storagePlugins?: readonly StoragePluginRegistration[];
  readonly isPluginEnabled?: (pluginId: string) => boolean;
  /** Optional dual-write duration in hours before auto-detaching a migrated legacy v1 peer when a `sqlite@1` plugin is loaded (default 24h; 0 skips dual-write). */
  readonly migratedV1PeerDualWriteHours?: number;
  /** Optional retention duration in hours before auto-cleaning a retired legacy v1 file (default 72h; minimum 1h). */
  readonly migratedV1PeerRetainHours?: number;
  /**
   * When true and a `sqlite@1` plugin is installed, recoverable `v1 -> v2` migration failures
   * (`storage_insufficient_disk_space`, `storage_creation_interrupted`, `AbortError`) persist
   * `.v1-migration-failed.json` and safely fall back to direct `open_v1` mode without writing `db.json`.
   * Hijack-protection failures (`storage_migration_target_not_empty`) ALWAYS fail closed.
   */
  readonly fallbackToV1OnMigrationFailure?: boolean;
  /** Override minimum free disk headroom in bytes passed to offline migrators (default 512 MiB). */
  readonly minFreeSpaceHeadroomBytes?: number;
  /** Override idle delay before clearing `.peer-dirty.json` once active peers catch up (default 5000ms). */
  readonly dirtyClearDelayMs?: number;
  /** Override migration liveness heartbeat interval in ms (default 5000ms). */
  readonly migrationHeartbeatIntervalMs?: number;
  readonly reportStartupMigration?: (
    progress: RuntimeStartupMigrationProgress,
  ) => Promise<void> | void;
  readonly assertStartupMigrationCurrent?: () => void;
  /** Interval for periodic due-retirement reconciliation (default 5 minutes; 0 disables timer). */
  readonly retirementReconcileIntervalMs?: number;
  readonly signal?: AbortSignal;
  readonly now?: () => string;
  readonly nowMs?: () => number;
}

export interface RuntimeStorageHandle {
  readonly storage: StorageManager;
  readonly controller: StorageInstancesController;
  readonly databasePath: string;
  readonly schemaVersion: number;
  readonly startup: 'initialized' | 'migrated' | 'ready';
  close(): Promise<void>;
}

function formatKey(format: string, formatVersion: number): string {
  return `${format}@${formatVersion}`;
}

function toRuntimeMigrationProgress(
  event: StorageMigrationProgressEvent,
): RuntimeStartupMigrationProgress {
  const atMs =
    event.atMs !== undefined && Number.isSafeInteger(event.atMs) && event.atMs >= 0
      ? event.atMs
      : Math.round(performance.now());
  if (
    event.total !== undefined &&
    Number.isSafeInteger(event.total) &&
    event.total > 0 &&
    Number.isSafeInteger(event.completed) &&
    event.completed >= 0
  ) {
    return {
      phase: event.phase,
      completed: Math.min(event.completed, event.total),
      total: event.total,
      atMs,
    };
  }
  return { phase: event.phase, atMs };
}

function isSqliteV1Instance(instance: StorageInstanceRecord): boolean {
  return instance.format === 'sqlite' && instance.formatVersion === 1;
}

function resolveConfiguredInstanceRoot(
  instance: StorageInstanceRecord,
  instancesRoot: string,
): string | undefined {
  const rootDir = instance.config?.['rootDir'];
  if (typeof rootDir === 'string' && rootDir.length > 0) {
    return path.isAbsolute(rootDir) ? rootDir : path.resolve(instancesRoot, rootDir);
  }
  const configuredPath = instance.config?.['path'];
  if (typeof configuredPath === 'string' && configuredPath.length > 0) {
    return path.isAbsolute(configuredPath)
      ? configuredPath
      : path.resolve(instancesRoot, configuredPath);
  }
  return undefined;
}

function resolveInstanceRootDir(instance: StorageInstanceRecord, instancesRoot: string): string {
  const configured = defaultResolveInstancePath(instance);
  if (configured) {
    return path.isAbsolute(configured) ? configured : path.resolve(instancesRoot, configured);
  }
  return path.join(instancesRoot, instance.id);
}

async function assertInstanceRootWithinInstancesRoot(
  rawRootDir: string,
  instancesRoot: string,
): Promise<string> {
  if (typeof rawRootDir !== 'string' || rawRootDir.length === 0) {
    throw new ApplicationError('invalid_request', 'storage_config_invalid_root_dir');
  }
  try {
    return await resolveContainedLocalPath(instancesRoot, rawRootDir);
  } catch (error) {
    const code = error instanceof Error ? error.message : 'storage_path_outside_instances_root';
    throw new ApplicationError('invalid_request', code);
  }
}

async function assertLocalInstancePathAllowed(
  instance: StorageInstanceRecord,
  dataRoot: string,
  instancesRoot: string,
  legacyV1Path: string,
): Promise<void> {
  if (instance.isRemote) return;
  if (isSqliteV1Instance(instance)) {
    const v1DbFile = await resolveV1DatabaseFilePath(instance, instancesRoot, legacyV1Path);
    const canonicalV1 = await resolveCanonicalPath(v1DbFile);
    const canonicalLegacy = await resolveCanonicalPath(legacyV1Path);
    if (canonicalV1 !== canonicalLegacy) {
      await assertInstanceRootWithinInstancesRoot(v1DbFile, dataRoot);
    }
    const configuredRoot = resolveConfiguredInstanceRoot(instance, instancesRoot);
    if (configuredRoot) {
      const canonicalConfigured = await resolveCanonicalPath(configuredRoot);
      const canonicalLegacyDir = await resolveCanonicalPath(path.dirname(legacyV1Path));
      if (canonicalConfigured !== canonicalLegacy && canonicalConfigured !== canonicalLegacyDir) {
        await assertInstanceRootWithinInstancesRoot(configuredRoot, dataRoot);
      }
    }
    return;
  }

  if (
    instance.format === 'sqlite' &&
    instance.formatVersion === 2 &&
    instance.config &&
    ('path' in instance.config || 'databasePath' in instance.config)
  ) {
    throw new ApplicationError('invalid_request', 'storage_config_unsupported_path_key');
  }
  const rootDir = resolveInstanceRootDir(instance, instancesRoot);
  await assertInstanceRootWithinInstancesRoot(rootDir, instancesRoot);
}

async function validateStorageInstanceConfig(
  registration: StorageFormatRegistration,
  config: Readonly<Record<string, JsonValue>>,
  instancesRoot: string,
  legacyV1Path: string,
): Promise<void> {
  if (registration.format === 'sqlite' && registration.formatVersion === 2) {
    if ('path' in config || 'databasePath' in config) {
      throw new ApplicationError('invalid_request', 'storage_config_unsupported_path_key');
    }
    if ('rootDir' in config && config['rootDir'] !== undefined) {
      if (typeof config['rootDir'] !== 'string' || config['rootDir'].length === 0) {
        throw new ApplicationError('invalid_request', 'storage_config_invalid_root_dir');
      }
      await assertInstanceRootWithinInstancesRoot(config['rootDir'], instancesRoot);
    }
    return;
  }

  if (registration.format === 'sqlite' && registration.formatVersion === 1) {
    const canonicalLegacy = await resolveCanonicalPath(legacyV1Path);
    for (const key of ['databasePath', 'rootDir', 'path'] as const) {
      if (!(key in config) || config[key] === undefined) continue;
      const value = config[key];
      if (typeof value !== 'string' || value.length === 0) {
        throw new ApplicationError('invalid_request', `storage_config_invalid_${key}`);
      }
      const resolved = path.isAbsolute(value) ? value : path.resolve(instancesRoot, value);
      const canonicalValue = await resolveCanonicalPath(resolved);
      if (canonicalValue !== canonicalLegacy) {
        await assertInstanceRootWithinInstancesRoot(value, instancesRoot);
      }
    }
    return;
  }

  for (const key of ['rootDir', 'path', 'databasePath'] as const) {
    if (!(key in config) || config[key] === undefined) continue;
    const value = config[key];
    if (typeof value !== 'string' || value.length === 0) {
      throw new ApplicationError('invalid_request', `storage_config_invalid_${key}`);
    }
    await assertInstanceRootWithinInstancesRoot(value, instancesRoot);
  }
}

/**
 * Unified SQLite v1 file path resolution mirroring `SqliteV1Backend`'s exact rule:
 * 1. `config.databasePath` if set;
 * 2. else if `config.rootDir` (or `config.path`) ends with `.sqlite` or is an existing regular file, that path;
 * 3. else `path.join(rootDir, 'pa.sqlite')`;
 * 4. else `fallbackLegacyV1Path`.
 */
async function resolveV1DatabaseFilePath(
  instance: StorageInstanceRecord,
  instancesRoot: string,
  fallbackLegacyV1Path: string,
): Promise<string> {
  const configuredDb = instance.config?.['databasePath'];
  if (typeof configuredDb === 'string' && configuredDb.length > 0) {
    return path.isAbsolute(configuredDb) ? configuredDb : path.resolve(instancesRoot, configuredDb);
  }
  const configuredRoot = resolveConfiguredInstanceRoot(instance, instancesRoot);
  if (configuredRoot) {
    if (configuredRoot.endsWith('.sqlite') || (await isLocalRegularFile(configuredRoot))) {
      return configuredRoot;
    }
    return path.join(configuredRoot, 'pa.sqlite');
  }
  return fallbackLegacyV1Path;
}

function resolveV1DatabaseFilePathSync(
  instance: StorageInstanceRecord,
  instancesRoot: string,
  fallbackLegacyV1Path: string,
): string {
  const configuredDb = instance.config?.['databasePath'];
  if (typeof configuredDb === 'string' && configuredDb.length > 0) {
    return path.isAbsolute(configuredDb) ? configuredDb : path.resolve(instancesRoot, configuredDb);
  }
  const configuredRoot = resolveConfiguredInstanceRoot(instance, instancesRoot);
  if (configuredRoot) {
    if (configuredRoot.endsWith('.sqlite')) {
      return configuredRoot;
    }
    return path.join(configuredRoot, 'pa.sqlite');
  }
  return fallbackLegacyV1Path;
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function resolveProofCapturedAt(capturedAt: string, birthtimeMs: number | undefined): string {
  const parsedRequested = Date.parse(capturedAt);
  const floorMs = Math.max(
    Number.isFinite(parsedRequested) ? parsedRequested : 0,
    birthtimeMs !== undefined ? Math.ceil(birthtimeMs) : 0,
    Date.now(),
  );
  return new Date(floorMs).toISOString();
}

async function captureOwnedCleanupProof(
  targetDir: string,
  capturedAt: string,
): Promise<StorageInstanceCleanupProof | undefined> {
  try {
    const identity = await identifyPrivatePath(targetDir);
    if (identity.kind !== 'directory' || !identity.cleanupFileKey) {
      return undefined;
    }
    return {
      kind: 'directory',
      targetPath: identity.location,
      fileKey: identity.cleanupFileKey,
      capturedAt: resolveProofCapturedAt(capturedAt, identity.birthtimeMs),
    };
  } catch {
    return undefined;
  }
}

async function captureOwnedFileCleanupProof(
  targetFile: string,
  capturedAt: string,
): Promise<StorageInstanceCleanupProof | undefined> {
  try {
    const identity = await identifyPrivatePath(targetFile);
    if (identity.kind !== 'file' || !identity.cleanupFileKey) {
      return undefined;
    }
    return {
      kind: 'file',
      targetPath: identity.location,
      fileKey: identity.cleanupFileKey,
      capturedAt: resolveProofCapturedAt(capturedAt, identity.birthtimeMs),
    };
  } catch {
    return undefined;
  }
}

async function readV1MigrationIntent(intentPath: string): Promise<V1MigrationIntent | null> {
  const raw = await readOptionalTextFile(intentPath);
  if (raw === null) return null;
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null;
    const obj = parsed as Record<string, unknown>;
    if (
      obj['version'] !== 1 ||
      typeof obj['runId'] !== 'string' ||
      obj['runId'].length === 0 ||
      typeof obj['targetDir'] !== 'string' ||
      obj['targetDir'].length === 0 ||
      typeof obj['targetId'] !== 'string' ||
      obj['targetId'].length === 0 ||
      typeof obj['sourceFilePath'] !== 'string' ||
      obj['sourceFilePath'].length === 0 ||
      typeof obj['sourceFileKey'] !== 'string' ||
      obj['sourceFileKey'].length === 0 ||
      typeof obj['startedAt'] !== 'string'
    ) {
      return null;
    }
    return {
      version: 1,
      runId: obj['runId'],
      targetDir: obj['targetDir'],
      targetId: obj['targetId'],
      sourceFilePath: obj['sourceFilePath'],
      sourceFileKey: obj['sourceFileKey'],
      startedAt: obj['startedAt'],
    };
  } catch {
    return null;
  }
}

async function readV1MigrationFailureMarker(
  markerPath: string,
): Promise<V1MigrationFailureMarker | null> {
  const raw = await readOptionalTextFile(markerPath);
  if (raw === null) return null;
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null;
    const obj = parsed as Record<string, unknown>;
    if (
      obj['version'] !== 1 ||
      typeof obj['failedAt'] !== 'string' ||
      obj['failedAt'].length === 0 ||
      typeof obj['reason'] !== 'string' ||
      obj['reason'].length === 0 ||
      typeof obj['sourceFilePath'] !== 'string' ||
      obj['sourceFilePath'].length === 0
    ) {
      return null;
    }
    const rawRetryAfter = obj['retryAfter'];
    let retryAfterMs: number;
    let retryAfterIso: string;
    if (typeof rawRetryAfter === 'number' && Number.isFinite(rawRetryAfter)) {
      retryAfterMs = rawRetryAfter;
      retryAfterIso = new Date(rawRetryAfter).toISOString();
    } else if (typeof rawRetryAfter === 'string' && rawRetryAfter.length > 0) {
      retryAfterMs = Date.parse(rawRetryAfter);
      retryAfterIso = rawRetryAfter;
    } else {
      return null;
    }
    if (!Number.isFinite(retryAfterMs)) return null;
    return {
      version: 1,
      failedAt: obj['failedAt'],
      retryAfter: retryAfterIso,
      retryAfterMs,
      reason: obj['reason'],
      sourceFilePath: obj['sourceFilePath'],
    };
  } catch {
    return null;
  }
}

function isRecoverableV1MigrationFailure(error: unknown): boolean {
  const msg = errorMessage(error);
  // Hijack-protection and configuration/unsupported errors MUST always fail closed.
  if (
    msg.includes('storage_migration_target_not_empty') ||
    msg.includes('storage_target_path_overlap') ||
    msg.includes('storage_v1_migration_unsupported')
  ) {
    return false;
  }
  if (error instanceof Error && error.name === 'AbortError') {
    return true;
  }
  if (
    error &&
    typeof error === 'object' &&
    'code' in error &&
    (error as { code?: unknown }).code === 'ABORT_ERR'
  ) {
    return true;
  }
  return (
    msg.includes('storage_insufficient_disk_space') || msg.includes('storage_creation_interrupted')
  );
}

async function readV2MetaMigrationIdentity(
  rootDir: string,
): Promise<V2MetaMigrationIdentity | null> {
  const metaPath = path.join(path.resolve(rootDir), 'v2-meta.json');
  const raw = await readOptionalTextFile(metaPath);
  if (raw === null) return null;
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null;
    const obj = parsed as Record<string, unknown>;
    const migrationRunId =
      typeof obj['migrationRunId'] === 'string' && obj['migrationRunId'].length > 0
        ? obj['migrationRunId']
        : undefined;
    const sourceFileKey =
      typeof obj['sourceFileKey'] === 'string' && obj['sourceFileKey'].length > 0
        ? obj['sourceFileKey']
        : undefined;
    return {
      ...(migrationRunId ? { migrationRunId } : {}),
      ...(sourceFileKey ? { sourceFileKey } : {}),
    };
  } catch {
    return null;
  }
}

async function assertNoLiveInstanceOverlap(
  targetDir: string,
  candidateId: string,
  layout: StorageTopologyLayout,
  instancesRoot: string,
  fallbackLegacyV1Path: string,
): Promise<void> {
  const canonicalTarget = await resolveCanonicalPath(targetDir);
  for (const other of layout.instances) {
    if (other.id === candidateId) continue;
    const isLive =
      other.id === layout.primaryStorageId ||
      (other.state !== 'retired' && other.state !== 'cleaned');
    if (!isLive) continue;

    const pathsToCheck: string[] = [];
    if (!other.isRemote) {
      if (isSqliteV1Instance(other)) {
        const v1DbFile = await resolveV1DatabaseFilePath(
          other,
          instancesRoot,
          fallbackLegacyV1Path,
        );
        pathsToCheck.push(v1DbFile, `${v1DbFile}-wal`, `${v1DbFile}-shm`);
      } else {
        pathsToCheck.push(resolveInstanceRootDir(other, instancesRoot));
      }
    }
    if (other.cleanupProof?.targetPath) {
      pathsToCheck.push(other.cleanupProof.targetPath);
    }
    for (const livePath of pathsToCheck) {
      const canonicalOther = await resolveCanonicalPath(livePath);
      if (privatePathsOverlap(canonicalTarget, canonicalOther)) {
        throw new ApplicationError('conflict', 'storage_target_path_overlap');
      }
    }
  }
}

async function assertOwnedReplaceAuthorized(
  candidate: StorageInstanceRecord,
  targetDir: string,
  layout: StorageTopologyLayout,
  instancesRoot: string,
  fallbackLegacyV1Path: string,
): Promise<void> {
  if (candidate.owned !== true) {
    throw new ApplicationError('conflict', 'storage_replace_requires_owned_instance');
  }
  await assertNoLiveInstanceOverlap(
    targetDir,
    candidate.id,
    layout,
    instancesRoot,
    fallbackLegacyV1Path,
  );
  if (await isLocalDirectoryEmptyOrMissing(targetDir)) {
    return;
  }
  const proof = candidate.cleanupProof;
  if (!proof || !proof.fileKey) {
    throw new ApplicationError('conflict', 'storage_replace_proof_missing');
  }
  let identity;
  try {
    identity = await identifyPrivatePath(targetDir);
  } catch {
    throw new ApplicationError('conflict', 'storage_replace_proof_mismatch');
  }
  if (
    identity.kind !== 'directory' ||
    verifyCleanupProofIdentity(identity, proof.fileKey, proof.capturedAt) !== undefined
  ) {
    throw new ApplicationError('conflict', 'storage_replace_proof_mismatch');
  }
}

async function cleanupStagingDirs(
  plugins: readonly StoragePluginRegistration[],
  directories: readonly string[],
): Promise<void> {
  const uniqueDirs = [...new Set(directories)];
  for (const plugin of plugins) {
    if (typeof plugin.cleanupAbandonedStaging !== 'function') continue;
    for (const dir of uniqueDirs) {
      await plugin.cleanupAbandonedStaging(dir).catch(() => undefined);
    }
  }
}

interface MigrationProgressBridge {
  notifyPhaseStart(phase?: RuntimeStartupMigrationProgress['phase']): Promise<void>;
  readonly onProgress: (event: StorageMigrationProgressEvent) => void;
  runWithHeartbeat<T>(
    signal: AbortSignal | undefined,
    fn: (effectiveSignal: AbortSignal) => Promise<T>,
  ): Promise<T>;
  flush(): Promise<void>;
}

function createMigrationProgressBridge(
  report: OpenRuntimeStorageOptions['reportStartupMigration'],
  assertCurrent: OpenRuntimeStorageOptions['assertStartupMigrationCurrent'],
  heartbeatIntervalMs = DEFAULT_MIGRATION_HEARTBEAT_INTERVAL_MS,
): MigrationProgressBridge {
  let chain: Promise<void> = Promise.resolve();
  let firstError: unknown;
  let latestProgress: RuntimeStartupMigrationProgress = { phase: 'schema' };

  const enqueue = (progress: RuntimeStartupMigrationProgress): void => {
    if (!report) return;
    chain = chain.then(async () => {
      if (firstError !== undefined) return;
      try {
        await report(progress);
      } catch (error) {
        firstError ??= error;
      }
    });
  };

  return {
    async notifyPhaseStart(phase = 'schema') {
      assertCurrent?.();
      latestProgress = { phase };
      if (!report) return;
      enqueue({ phase, atMs: Math.round(performance.now()) });
      await chain;
      if (firstError !== undefined) {
        const err = firstError;
        firstError = undefined;
        throw err;
      }
    },
    onProgress(event) {
      assertCurrent?.();
      const converted = toRuntimeMigrationProgress(event);
      latestProgress = {
        phase: converted.phase,
        ...(converted.completed !== undefined ? { completed: converted.completed } : {}),
        ...(converted.total !== undefined ? { total: converted.total } : {}),
      };
      enqueue(converted);
    },
    async runWithHeartbeat<T>(
      signal: AbortSignal | undefined,
      fn: (effectiveSignal: AbortSignal) => Promise<T>,
    ): Promise<T> {
      const migrationAbort = new AbortController();
      const onOuterAbort = () => migrationAbort.abort(signal?.reason);
      if (signal) {
        if (signal.aborted) {
          migrationAbort.abort(signal.reason);
        } else {
          signal.addEventListener('abort', onOuterAbort, { once: true });
        }
      }

      const intervalMs = Math.max(10, heartbeatIntervalMs);
      const timer = setInterval(() => {
        try {
          assertCurrent?.();
        } catch (error) {
          firstError ??= error;
          migrationAbort.abort(error);
          return;
        }
        enqueue({
          ...latestProgress,
          atMs: Math.round(performance.now()),
        });
      }, intervalMs);
      timer.unref?.();

      try {
        return await fn(migrationAbort.signal);
      } finally {
        clearInterval(timer);
        if (signal) {
          signal.removeEventListener('abort', onOuterAbort);
        }
      }
    },
    async flush() {
      await chain;
      if (firstError !== undefined) {
        const err = firstError;
        firstError = undefined;
        throw err;
      }
      assertCurrent?.();
    },
  };
}

/**
 * Opens the runtime storage subsystem backed by `StorageManager` and installed `kind: 'storage'`
 * plugins:
 * 1. Loads storage plugins fail-closed via `installedPlugins.storages()`.
 * 2. Acquires the per-`dataRoot` exclusive process lock (`<dataRoot>/.storage.lock`) when `exclusive: true`.
 * 3. Resolves startup action (`init_empty` | `migrate_v1` | `open_v1` | `fail_v1` | `load_layout`).
 * 4. Runs any encapsulated offline `v1 -> v2` / `v2 -> v2` migrations or pending offline primary switches.
 * 5. Mounts `StorageManager` and its `StorageInstancesController`.
 */
export async function openRuntimeStorage(
  options: OpenRuntimeStorageOptions,
): Promise<RuntimeStorageHandle> {
  if (!path.isAbsolute(options.dataRoot)) {
    throw new Error('dataRoot must be an absolute directory');
  }
  if (
    options.migratedV1PeerDualWriteHours !== undefined &&
    (!Number.isInteger(options.migratedV1PeerDualWriteHours) ||
      options.migratedV1PeerDualWriteHours < 0)
  ) {
    throw new ApplicationError(
      'invalid_request',
      'migratedV1PeerDualWriteHours must be a non-negative integer',
    );
  }
  if (
    options.migratedV1PeerRetainHours !== undefined &&
    (!Number.isInteger(options.migratedV1PeerRetainHours) || options.migratedV1PeerRetainHours < 1)
  ) {
    throw new ApplicationError(
      'invalid_request',
      'migratedV1PeerRetainHours must be an integer of at least 1 hour',
    );
  }
  const dataRoot = path.resolve(options.dataRoot);
  const exclusive = options.exclusive ?? true;
  const nowMs = options.nowMs ?? (() => Date.now());
  const nowIso = options.now ?? (() => new Date(nowMs()).toISOString());

  // 1. Fail-closed plugin loading before acquiring lock or touching storage files.
  const storagePlugins =
    options.storagePlugins ?? (await options.installedPlugins.storages(options.isPluginEnabled));
  if (storagePlugins.length === 0) {
    throw new ApplicationError('unavailable', 'storage_plugins_unavailable');
  }

  const pluginByFormat = new Map<string, StoragePluginRegistration>();
  for (const plugin of storagePlugins) {
    const key = formatKey(plugin.storageFormat.format, plugin.storageFormat.formatVersion);
    if (pluginByFormat.has(key)) {
      throw new ApplicationError('conflict', `Duplicate storage format registration: ${key}`);
    }
    pluginByFormat.set(key, plugin);
  }

  const v2Plugin = pluginByFormat.get('sqlite@2');
  const v1Plugin = pluginByFormat.get('sqlite@1');

  // 2. Acquire per-dataRoot exclusive process lock when exclusive mode is enabled.
  const releaseLock = exclusive ? await acquireStorageProcessLock(dataRoot) : undefined;
  const openedBackends: StorageBackend[] = [];

  try {
    const dbRoot = path.join(dataRoot, 'db');
    const instancesRoot = path.join(dbRoot, 'instances');
    const layoutPath = path.join(dbRoot, 'db.json');
    const legacyV1Path = options.databasePath
      ? path.resolve(options.databasePath)
      : path.join(dbRoot, 'pa.sqlite');

    const openInstanceBackend = async (
      instance: StorageInstanceRecord,
      openOptions: { readonly existingOnly?: boolean } = {},
    ): Promise<StorageBackend> => {
      const key = formatKey(instance.format, instance.formatVersion);
      const plugin = pluginByFormat.get(key);
      if (!plugin) {
        throw new ApplicationError('unavailable', `storage_plugin_missing: ${key}`);
      }
      await assertLocalInstancePathAllowed(instance, dataRoot, instancesRoot, legacyV1Path);
      let rootDir: string;
      let backendOptions: Readonly<Record<string, unknown>> | undefined = instance.config;
      if (isSqliteV1Instance(instance)) {
        const v1DbFile = await resolveV1DatabaseFilePath(instance, instancesRoot, legacyV1Path);
        rootDir = resolveConfiguredInstanceRoot(instance, instancesRoot) ?? path.dirname(v1DbFile);
        backendOptions = {
          ...(options.legacyScope ? { legacyScope: options.legacyScope } : {}),
          ...(options.legacyWorkspaceId ? { legacyWorkspaceId: options.legacyWorkspaceId } : {}),
          ...(instance.config ?? {}),
          databasePath: v1DbFile,
        };
      } else {
        rootDir = resolveInstanceRootDir(instance, instancesRoot);
      }
      const backend = await plugin.storageFormat.factory.open({
        instanceId: instance.id,
        rootDir,
        format: instance.format,
        formatVersion: instance.formatVersion,
        exclusive,
        ...(openOptions.existingOnly ? { existingOnly: true } : {}),
        ...(backendOptions ? { options: backendOptions } : {}),
      });
      openedBackends.push(backend);
      return backend;
    };

    const stagingCleanupDirs: string[] = [dbRoot, instancesRoot];

    const existingLayout = await TopologyCoordinator.loadLayout(layoutPath);
    const hasLayout = existingLayout !== null;
    const hasLegacyV1 = !hasLayout && (await isLocalRegularFile(legacyV1Path));
    const action = resolveStartupAction({
      hasLayout,
      hasLegacyV1,
      ...(options.legacyV1Policy ? { legacyV1Policy: options.legacyV1Policy } : {}),
    });

    const progressBridge = createMigrationProgressBridge(
      options.reportStartupMigration,
      options.assertStartupMigrationCurrent,
      options.migrationHeartbeatIntervalMs,
    );

    const v1MigrationIntentPath = path.join(dbRoot, V1_MIGRATION_INTENT_FILENAME);
    const v1MigrationFailedPath = path.join(dbRoot, V1_MIGRATION_FAILED_FILENAME);
    const dirtyMarkerPath = path.join(dbRoot, PEER_DIRTY_MARKER_FILENAME);

    let coordinator!: TopologyCoordinator;
    let startup!: 'initialized' | 'migrated' | 'ready';
    let databasePath = layoutPath;
    let schemaVersion = 2;
    let readOnlyControlPlane = false;

    const openLegacyV1Direct = async (): Promise<void> => {
      if (!v1Plugin) {
        throw new Error('storage_legacy_v1_plugin_missing');
      }
      const v1Record: StorageInstanceRecord = {
        id: LEGACY_V1_INSTANCE_ID,
        type: v1Plugin.storageFormat.type ?? 'standard',
        format: v1Plugin.storageFormat.format,
        formatVersion: v1Plugin.storageFormat.formatVersion,
        config: {
          databasePath: legacyV1Path,
        },
        state: 'active',
        owned: false,
        updatedAt: nowIso(),
      };
      // Mount v1 directly without creating db.json; control-plane mutations are rejected.
      readOnlyControlPlane = true;
      coordinator = new TopologyCoordinator(
        {
          configRevision: 1,
          primaryStorageId: v1Record.id,
          instances: [v1Record],
          legacyV1Policy: 'ignore',
        },
        { now: nowIso },
      );
      const v1Backend = await openInstanceBackend(v1Record, { existingOnly: true });
      coordinator.registerBackend(v1Backend);
      databasePath = legacyV1Path;
      schemaVersion = v1Plugin.storageFormat.formatVersion;
      startup = 'ready';
    };

    switch (action) {
      case 'fail_v1': {
        throw new Error('storage_legacy_v1_policy_required');
      }

      case 'init_empty': {
        const primaryPlugin = v2Plugin ?? storagePlugins[0]!;
        const primaryType = primaryPlugin.storageFormat.type ?? 'standard';
        const primaryId = formatStorageInstanceName(
          primaryType,
          primaryPlugin.storageFormat.format,
          primaryPlugin.storageFormat.formatVersion,
          1,
        );
        const rootDir = path.join(instancesRoot, primaryId);
        await createPrivateDirectory(rootDir);

        const createdAt = nowIso();
        const primaryInstanceBase: StorageInstanceRecord = {
          id: primaryId,
          type: primaryType,
          format: primaryPlugin.storageFormat.format,
          formatVersion: primaryPlugin.storageFormat.formatVersion,
          config: { rootDir },
          state: 'active',
          owned: true,
          updatedAt: createdAt,
        };

        // Initialize the default backend FIRST so its files exist on disk BEFORE db.json is
        // persisted with state: 'active' (preventing a mid-init crash from leaving an active
        // db.json pointing at a missing/uninitialized directory).
        const primaryBackend = await openInstanceBackend(primaryInstanceBase, {
          existingOnly: false,
        });
        const cleanupProof = await captureOwnedCleanupProof(rootDir, createdAt);
        const primaryInstance: StorageInstanceRecord = {
          ...primaryInstanceBase,
          ...(cleanupProof ? { cleanupProof } : {}),
        };

        const initialLayout: StorageTopologyLayout = {
          configRevision: 1,
          primaryStorageId: primaryId,
          instances: [primaryInstance],
          ...(options.legacyV1Policy ? { legacyV1Policy: options.legacyV1Policy } : {}),
        };

        coordinator = await TopologyCoordinator.load({
          layoutPath,
          initialLayout,
          persistInitialLayout: true,
          now: nowIso,
        });
        coordinator.registerBackend(primaryBackend);
        schemaVersion = primaryPlugin.storageFormat.formatVersion;
        startup = 'initialized';
        break;
      }

      case 'migrate_v1': {
        const canonicalSourcePath = await resolveCanonicalPath(legacyV1Path);

        // If a previous recoverable migration failure recorded a retry backoff for this exact
        // legacy source file, skip retrying until retryAfter expires and boot directly in v1 mode.
        if (options.fallbackToV1OnMigrationFailure === true && v1Plugin) {
          const priorFailure = await readV1MigrationFailureMarker(v1MigrationFailedPath);
          if (
            priorFailure &&
            nowMs() < priorFailure.retryAfterMs &&
            (await resolveCanonicalPath(priorFailure.sourceFilePath)) === canonicalSourcePath
          ) {
            await openLegacyV1Direct();
            break;
          }
        }

        if (!v2Plugin || typeof v2Plugin.migrateFromV1 !== 'function') {
          throw new ApplicationError('unavailable', 'storage_v1_migration_unsupported');
        }
        const rootDir = path.join(instancesRoot, DEFAULT_V2_INSTANCE_ID);
        await createPrivateDirectory(instancesRoot);
        await recoverInterruptedDirectorySwap(rootDir);

        const canonicalRootDir = await resolveCanonicalPath(rootDir);
        const sourceIdentity = await identifyPrivatePath(canonicalSourcePath).catch(
          () => undefined,
        );
        const currentSourceFileKey =
          sourceIdentity?.kind === 'file' ? sourceIdentity.fileKey : undefined;

        // Crash recovery: ONLY accept an already-published v2 target directory as an interrupted
        // migration if .v1-migration-intent.json and target v2-meta.json carry the exact same
        // migrationRunId AND sourceFileKey matching the currently configured pa.sqlite.
        let recoveredPrimaryBackend: StorageBackend | undefined;
        const existingIntent = await readV1MigrationIntent(v1MigrationIntentPath);
        if (
          existingIntent &&
          typeof currentSourceFileKey === 'string' &&
          currentSourceFileKey.length > 0 &&
          existingIntent.sourceFileKey === currentSourceFileKey &&
          (await resolveCanonicalPath(existingIntent.targetDir)) === canonicalRootDir &&
          (await resolveCanonicalPath(existingIntent.sourceFilePath)) === canonicalSourcePath &&
          (await isLocalRegularFile(path.join(rootDir, 'shared.sqlite')))
        ) {
          const v2Meta = await readV2MetaMigrationIdentity(rootDir);
          if (
            v2Meta &&
            v2Meta.migrationRunId === existingIntent.runId &&
            v2Meta.sourceFileKey === currentSourceFileKey
          ) {
            let candidateBackend: StorageBackend | undefined;
            try {
              candidateBackend = await v2Plugin.storageFormat.factory.open({
                instanceId: existingIntent.targetId,
                rootDir,
                format: v2Plugin.storageFormat.format,
                formatVersion: v2Plugin.storageFormat.formatVersion,
                exclusive,
                existingOnly: true,
              });
              const health = await candidateBackend.health();
              if (health.ok) {
                openedBackends.push(candidateBackend);
                recoveredPrimaryBackend = candidateBackend;
              } else {
                await candidateBackend.close().catch(() => undefined);
              }
            } catch {
              await candidateBackend?.close().catch(() => undefined);
            }
          }
        }

        if (!recoveredPrimaryBackend) {
          // Hijack protection: NEVER fall back to open_v1 on non-empty target directory.
          if (!(await isLocalDirectoryEmptyOrMissing(rootDir))) {
            throw new ApplicationError('conflict', 'storage_migration_target_not_empty');
          }

          const runId = randomUUID();
          const intent: V1MigrationIntent = {
            version: 1,
            runId,
            targetDir: canonicalRootDir,
            targetId: DEFAULT_V2_INSTANCE_ID,
            sourceFilePath: canonicalSourcePath,
            sourceFileKey: currentSourceFileKey ?? '',
            startedAt: nowIso(),
          };
          await writePrivateTextFile(v1MigrationIntentPath, `${JSON.stringify(intent, null, 2)}\n`);

          try {
            await progressBridge.notifyPhaseStart('schema');
            await progressBridge.runWithHeartbeat(options.signal, (effectiveSignal) =>
              v2Plugin.migrateFromV1!({
                sourceFilePath: legacyV1Path,
                targetDir: rootDir,
                mode: 'initialize',
                migrationRunId: runId,
                ...(currentSourceFileKey ? { sourceFileKey: currentSourceFileKey } : {}),
                ...(options.legacyScope ? { legacyScope: options.legacyScope } : {}),
                ...(options.legacyWorkspaceId
                  ? { legacyWorkspaceId: options.legacyWorkspaceId }
                  : {}),
                ...(options.minFreeSpaceHeadroomBytes !== undefined
                  ? { minFreeSpaceHeadroomBytes: options.minFreeSpaceHeadroomBytes }
                  : {}),
                signal: effectiveSignal,
                onProgress: progressBridge.onProgress,
              }),
            );
            await progressBridge.flush();
          } catch (migrationError) {
            if (
              options.fallbackToV1OnMigrationFailure === true &&
              v1Plugin &&
              isRecoverableV1MigrationFailure(migrationError)
            ) {
              const failedAtMs = nowMs();
              const retryAfterMs = failedAtMs + DEFAULT_V1_MIGRATION_RETRY_BACKOFF_MS;
              const markerPayload = {
                version: 1,
                failedAt: new Date(failedAtMs).toISOString(),
                retryAfter: new Date(retryAfterMs).toISOString(),
                reason: errorMessage(migrationError),
                sourceFilePath: canonicalSourcePath,
              };
              await writePrivateTextFile(
                v1MigrationFailedPath,
                `${JSON.stringify(markerPayload, null, 2)}\n`,
              );
              await syncPrivateFile(v1MigrationFailedPath).catch(() => undefined);
              await removePrivateFile(v1MigrationIntentPath).catch(() => undefined);
              await openLegacyV1Direct();
              break;
            }
            throw migrationError;
          }
        }

        const createdAt = nowIso();
        const cleanupProof = await captureOwnedCleanupProof(rootDir, createdAt);
        const instances: StorageInstanceRecord[] = [
          {
            id: DEFAULT_V2_INSTANCE_ID,
            type: v2Plugin.storageFormat.type ?? 'standard',
            format: v2Plugin.storageFormat.format,
            formatVersion: v2Plugin.storageFormat.formatVersion,
            config: { rootDir },
            state: 'active',
            owned: true,
            ...(cleanupProof ? { cleanupProof } : {}),
            updatedAt: createdAt,
          },
        ];
        const dualWriteHours =
          options.migratedV1PeerDualWriteHours ?? defaultStorageRetirementSchedule.delayHours;
        const retainHours =
          options.migratedV1PeerRetainHours ?? defaultStorageRetirementSchedule.retainHours;
        const fileProof = await captureOwnedFileCleanupProof(legacyV1Path, createdAt);
        const migratedAtMs = nowMs();
        const enableV1DualWrite = Boolean(v1Plugin) && dualWriteHours > 0;
        const retireAt = enableV1DualWrite ? migratedAtMs + dualWriteHours * HOUR_MS : migratedAtMs;
        const cleanupAt = retireAt + retainHours * HOUR_MS;
        instances.push({
          id: LEGACY_V1_INSTANCE_ID,
          type: v1Plugin?.storageFormat.type ?? 'standard',
          format: v1Plugin?.storageFormat.format ?? 'sqlite',
          formatVersion: v1Plugin?.storageFormat.formatVersion ?? 1,
          config: {
            databasePath: legacyV1Path,
          },
          state: enableV1DualWrite ? 'active' : 'retired',
          owned: Boolean(fileProof),
          ...(fileProof ? { cleanupProof: fileProof } : {}),
          retireAt,
          retainHours,
          cleanupAt,
          updatedAt: createdAt,
        });

        const initialLayout: StorageTopologyLayout = {
          configRevision: 1,
          primaryStorageId: DEFAULT_V2_INSTANCE_ID,
          instances,
          legacyV1Policy: 'migrate',
        };
        coordinator = await TopologyCoordinator.load({
          layoutPath,
          initialLayout,
          persistInitialLayout: true,
          now: nowIso,
        });
        await removePrivateFile(v1MigrationIntentPath).catch(() => undefined);
        await removePrivateFile(v1MigrationFailedPath).catch(() => undefined);

        const primaryBackend =
          recoveredPrimaryBackend ??
          (await openInstanceBackend(instances[0]!, { existingOnly: true }));
        coordinator.registerBackend(primaryBackend);

        for (const peer of instances.slice(1)) {
          if (peer.state !== 'active') continue;
          try {
            const peerBackend = await openInstanceBackend(peer, { existingOnly: true });
            coordinator.registerBackend(peerBackend);
          } catch (error) {
            await coordinator.markNeedsRebuild(peer.id, errorMessage(error));
          }
        }

        schemaVersion = v2Plugin.storageFormat.formatVersion;
        startup = 'migrated';
        break;
      }

      case 'open_v1': {
        await openLegacyV1Direct();
        break;
      }

      case 'load_layout': {
        await removePrivateFile(v1MigrationIntentPath).catch(() => undefined);
        await removePrivateFile(v1MigrationFailedPath).catch(() => undefined);
        coordinator = await TopologyCoordinator.load({ layoutPath, now: nowIso });
        const initial = coordinator.getLayout();

        // Dirty-peer crash recovery: if `.peer-dirty.json` survived from an unclean shutdown,
        // mark every non-primary `active` peer as `needs_rebuild` (`unclean_shutdown`) before
        // removing the marker, so stale peers can never accept online/offline primary promotion.
        const dirtyRecoveredPeerIds = new Set<string>();
        if (await isLocalRegularFile(dirtyMarkerPath)) {
          const activePeerIds = initial.instances
            .filter((item) => item.id !== initial.primaryStorageId && item.state === 'active')
            .map((item) => item.id);
          if (activePeerIds.length > 0) {
            const activePeerSet = new Set(activePeerIds);
            await coordinator.mutateLayout(null, (current, mutatedAt) => {
              const nextInstances = current.instances.map((item) =>
                activePeerSet.has(item.id)
                  ? {
                      ...item,
                      state: 'needs_rebuild' as const,
                      error: 'unclean_shutdown',
                      updatedAt: mutatedAt,
                    }
                  : item,
              );
              return {
                layout: {
                  ...current,
                  instances: nextInstances,
                },
                result: undefined,
              };
            });
            for (const peerId of activePeerIds) {
              dirtyRecoveredPeerIds.add(peerId);
            }
          }
          await removePrivateFile(dirtyMarkerPath).catch(() => undefined);
        }

        // Recover any cleanupPending: true flags left over from an interrupted cleanup crash.
        // Never blindly clear cleanupPending; verify disk state against persisted cleanupProof.
        for (const candidate of coordinator.getLayout().instances) {
          if (candidate.state !== 'retired' || candidate.cleanupPending !== true) continue;
          if (candidate.isRemote || candidate.owned !== true) {
            await coordinator.mutateLayout(null, (current, mutatedAt) => {
              const index = current.instances.findIndex((item) => item.id === candidate.id);
              if (index === -1) return { layout: current, result: undefined };
              const {
                cleanupPending: _clearedPending,
                cleanupBlockedReason: _clearedReason,
                ...rest
              } = current.instances[index]!;
              const nextInstances = current.instances.slice();
              nextInstances[index] = { ...rest, state: 'cleaned', updatedAt: mutatedAt };
              return { layout: { ...current, instances: nextInstances }, result: undefined };
            });
            continue;
          }
          const proof = candidate.cleanupProof;
          let recoveredAction: 'cleaned' | 'retired' | 'blocked' = 'blocked';
          let blockedReason: string | undefined;
          if (!proof || !proof.targetPath || !proof.fileKey) {
            recoveredAction = 'blocked';
            blockedReason = 'missing_file_key';
          } else {
            try {
              const identity = await identifyPrivatePath(proof.targetPath);
              const expectedKind = proof.kind ?? 'directory';
              if (
                identity.kind === expectedKind &&
                verifyCleanupProofIdentity(identity, proof.fileKey, proof.capturedAt) === undefined
              ) {
                recoveredAction = 'retired';
              } else {
                recoveredAction = 'blocked';
                blockedReason = 'cleanup_recovery_proof_mismatch';
              }
            } catch (error) {
              if ((error as NodeJS.ErrnoException)?.code === 'ENOENT') {
                try {
                  await cleanupAbandonedStagedCleanupTarget({
                    targetPath: proof.targetPath,
                    expectedKind: proof.kind ?? 'directory',
                    expectedFileKey: proof.fileKey,
                    capturedAt: proof.capturedAt,
                  });
                  recoveredAction = 'cleaned';
                } catch {
                  recoveredAction = 'blocked';
                  blockedReason = 'cleanup_recovery_staged_delete_failed';
                }
              } else {
                recoveredAction = 'blocked';
                blockedReason = 'cleanup_recovery_proof_mismatch';
              }
            }
          }
          await coordinator.mutateLayout(null, (current, mutatedAt) => {
            const index = current.instances.findIndex((item) => item.id === candidate.id);
            if (index === -1) return { layout: current, result: undefined };
            const {
              cleanupPending: _clearedPending,
              cleanupBlockedReason: _clearedReason,
              ...rest
            } = current.instances[index]!;
            const nextInstances = current.instances.slice();
            nextInstances[index] =
              recoveredAction === 'cleaned'
                ? { ...rest, state: 'cleaned', updatedAt: mutatedAt }
                : recoveredAction === 'retired'
                  ? { ...rest, state: 'retired', updatedAt: mutatedAt }
                  : {
                      ...rest,
                      state: 'retired',
                      cleanupBlockedReason: blockedReason ?? 'cleanup_recovery_proof_mismatch',
                      updatedAt: mutatedAt,
                    };
            return { layout: { ...current, instances: nextInstances }, result: undefined };
          });
        }

        // Step A & B: Recover any interrupted directory swap per local directory instance BEFORE
        // running cleanupProof authorization, offline migrations, or abandoned staging cleanup.
        // Only refresh cleanupProof when the trusted swap journal proves previousTargetFileKey -> stagingFileKey.
        for (const candidate of coordinator.getLayout().instances) {
          if (
            candidate.isRemote ||
            isSqliteV1Instance(candidate) ||
            candidate.state === 'cleaned'
          ) {
            continue;
          }
          try {
            await assertLocalInstancePathAllowed(candidate, dataRoot, instancesRoot, legacyV1Path);
          } catch {
            continue;
          }
          const targetDir = resolveInstanceRootDir(candidate, instancesRoot);
          stagingCleanupDirs.push(path.dirname(targetDir));
          const recovery = await recoverInterruptedDirectorySwap(targetDir);
          if (
            recovery.recovered === true &&
            (recovery.action === 'completed_swap' || recovery.action === 'cleaned_backup') &&
            candidate.cleanupProof?.fileKey &&
            extractPrivatePathInode(recovery.previousTargetFileKey) !== undefined &&
            extractPrivatePathInode(recovery.previousTargetFileKey) ===
              extractPrivatePathInode(candidate.cleanupProof.fileKey) &&
            recovery.stagingFileKey &&
            extractPrivatePathInode(recovery.currentTargetFileKey) ===
              extractPrivatePathInode(recovery.stagingFileKey)
          ) {
            const refreshedFileKey = recovery.currentTargetFileKey!;
            const refreshedIdentity = await identifyPrivatePath(targetDir).catch(() => undefined);
            await coordinator.mutateLayout(null, (current, mutatedAt) => {
              const index = current.instances.findIndex((item) => item.id === candidate.id);
              if (index === -1) return { layout: current, result: undefined };
              const existing = current.instances[index]!;
              if (!existing.cleanupProof) return { layout: current, result: undefined };
              const nextInstances = current.instances.slice();
              nextInstances[index] = {
                ...existing,
                cleanupProof: {
                  ...existing.cleanupProof,
                  fileKey: refreshedFileKey,
                  capturedAt: resolveProofCapturedAt(mutatedAt, refreshedIdentity?.birthtimeMs),
                },
                updatedAt: mutatedAt,
              };
              return { layout: { ...current, instances: nextInstances }, result: undefined };
            });
          }
        }

        // Clear stale reboot-induced cleanupBlockedReason (`file_key_mismatch` / `unstable_file_key`)
        // on retired owned instances whose target now verifies cleanly under unified (inode, capturedAt) checks.
        for (const candidate of coordinator.getLayout().instances) {
          if (
            candidate.isRemote ||
            candidate.state !== 'retired' ||
            candidate.owned !== true ||
            !candidate.cleanupProof?.targetPath ||
            !candidate.cleanupProof.fileKey ||
            (candidate.cleanupBlockedReason !== 'file_key_mismatch' &&
              candidate.cleanupBlockedReason !== 'unstable_file_key')
          ) {
            continue;
          }
          try {
            await assertLocalInstancePathAllowed(candidate, dataRoot, instancesRoot, legacyV1Path);
            const identity = await identifyPrivatePath(candidate.cleanupProof.targetPath);
            const expectedKind = candidate.cleanupProof.kind ?? 'directory';
            if (
              identity.kind === expectedKind &&
              verifyCleanupProofIdentity(
                identity,
                candidate.cleanupProof.fileKey,
                candidate.cleanupProof.capturedAt,
              ) === undefined
            ) {
              await coordinator.mutateLayout(null, (current, mutatedAt) => {
                const index = current.instances.findIndex((item) => item.id === candidate.id);
                if (index === -1) return { layout: current, result: undefined };
                const { cleanupBlockedReason: _cleared, ...rest } = current.instances[index]!;
                const nextInstances = current.instances.slice();
                nextInstances[index] = { ...rest, updatedAt: mutatedAt };
                return { layout: { ...current, instances: nextInstances }, result: undefined };
              });
            }
          } catch {
            // Keep existing blocked state when path or identity cannot be verified.
          }
        }

        const recoveredLayout = coordinator.getLayout();
        let hadOfflineMigration = false;
        const primaryRecord = recoveredLayout.instances.find(
          (item) => item.id === recoveredLayout.primaryStorageId,
        );
        if (!primaryRecord) {
          throw new ApplicationError(
            'unavailable',
            `Primary storage instance "${recoveredLayout.primaryStorageId}" missing from layout`,
          );
        }

        // Step C: Run pending offline provisioning / interrupted syncing / needs_rebuild v2 migrations
        // before opening backends.
        for (const candidate of recoveredLayout.instances) {
          if (candidate.id === primaryRecord.id) continue;
          if (dirtyRecoveredPeerIds.has(candidate.id)) continue;
          if (
            candidate.state !== 'provisioning' &&
            candidate.state !== 'syncing' &&
            candidate.state !== 'needs_rebuild'
          ) {
            continue;
          }
          // Failed provisioning waits for an explicit retryCreate or retire rather than re-running or escalating.
          if (candidate.state === 'provisioning' && candidate.error !== undefined) {
            continue;
          }

          const isTargetV2 = candidate.format === 'sqlite' && candidate.formatVersion === 2;
          if (!isTargetV2 || !v2Plugin) continue;

          const targetDir = resolveInstanceRootDir(candidate, instancesRoot);
          const isOwned = candidate.owned === true;
          const mode: 'initialize' | 'replace' =
            isOwned && candidate.state !== 'provisioning' ? 'replace' : 'initialize';

          try {
            await assertLocalInstancePathAllowed(candidate, dataRoot, instancesRoot, legacyV1Path);
            if (mode === 'replace') {
              await assertOwnedReplaceAuthorized(
                candidate,
                targetDir,
                coordinator.getLayout(),
                instancesRoot,
                legacyV1Path,
              );
            } else {
              await assertNoLiveInstanceOverlap(
                targetDir,
                candidate.id,
                coordinator.getLayout(),
                instancesRoot,
                legacyV1Path,
              );
            }

            if (candidate.state !== 'syncing') {
              await coordinator.updateInstanceState(
                candidate.id,
                coordinator.configRevision,
                'syncing',
                { clearError: true },
              );
            }

            if (
              primaryRecord.format === 'sqlite' &&
              primaryRecord.formatVersion === 2 &&
              typeof v2Plugin.migrateFromV2 === 'function'
            ) {
              const sourceDir = resolveInstanceRootDir(primaryRecord, instancesRoot);
              await progressBridge.notifyPhaseStart('schema');
              await progressBridge.runWithHeartbeat(options.signal, (effectiveSignal) =>
                v2Plugin.migrateFromV2!({
                  sourceDir,
                  targetDir,
                  mode,
                  ...(options.minFreeSpaceHeadroomBytes !== undefined
                    ? { minFreeSpaceHeadroomBytes: options.minFreeSpaceHeadroomBytes }
                    : {}),
                  signal: effectiveSignal,
                  onProgress: progressBridge.onProgress,
                }),
              );
              await progressBridge.flush();
            } else if (
              primaryRecord.format === 'sqlite' &&
              primaryRecord.formatVersion === 1 &&
              typeof v2Plugin.migrateFromV1 === 'function'
            ) {
              const sourceFilePath = await resolveV1DatabaseFilePath(
                primaryRecord,
                instancesRoot,
                legacyV1Path,
              );
              await progressBridge.notifyPhaseStart('schema');
              await progressBridge.runWithHeartbeat(options.signal, (effectiveSignal) =>
                v2Plugin.migrateFromV1!({
                  sourceFilePath,
                  targetDir,
                  mode,
                  ...(options.legacyScope ? { legacyScope: options.legacyScope } : {}),
                  ...(options.legacyWorkspaceId
                    ? { legacyWorkspaceId: options.legacyWorkspaceId }
                    : {}),
                  ...(options.minFreeSpaceHeadroomBytes !== undefined
                    ? { minFreeSpaceHeadroomBytes: options.minFreeSpaceHeadroomBytes }
                    : {}),
                  signal: effectiveSignal,
                  onProgress: progressBridge.onProgress,
                }),
              );
              await progressBridge.flush();
            } else {
              throw new ApplicationError(
                'unavailable',
                `storage_offline_migration_unsupported: ${primaryRecord.format}@${primaryRecord.formatVersion} -> ${candidate.format}@${candidate.formatVersion}`,
              );
            }

            const proofCapturedAt = nowIso();
            const cleanupProof = await captureOwnedCleanupProof(targetDir, proofCapturedAt);
            await coordinator.mutateLayout(null, (current, mutatedAt) => {
              const index = current.instances.findIndex((item) => item.id === candidate.id);
              if (index === -1) return { layout: current, result: undefined };
              const existing = current.instances[index]!;
              const { error: _clearedError, ...rest } = existing;
              const updated: StorageInstanceRecord = {
                ...rest,
                config: { ...(existing.config ?? {}), rootDir: targetDir },
                state: 'active',
                owned: true,
                ...(cleanupProof ? { cleanupProof } : {}),
                updatedAt: mutatedAt,
              };
              const nextInstances = current.instances.slice();
              nextInstances[index] = updated;
              return { layout: { ...current, instances: nextInstances }, result: undefined };
            });
            hadOfflineMigration = true;
          } catch (error) {
            const failureMessage = errorMessage(error);
            if (isOwned) {
              await coordinator
                .markNeedsRebuild(candidate.id, failureMessage)
                .catch(() => undefined);
            } else {
              // Unowned failed provisioning MUST NEVER escalate to needs_rebuild (which would authorize replace).
              await coordinator
                .mutateLayout(null, (current, mutatedAt) => {
                  const index = current.instances.findIndex((item) => item.id === candidate.id);
                  if (index === -1) return { layout: current, result: undefined };
                  const existing = current.instances[index]!;
                  const updated: StorageInstanceRecord = {
                    ...existing,
                    state: 'provisioning',
                    owned: false,
                    error: failureMessage,
                    updatedAt: mutatedAt,
                  };
                  const nextInstances = current.instances.slice();
                  nextInstances[index] = updated;
                  return { layout: { ...current, instances: nextInstances }, result: undefined };
                })
                .catch(() => undefined);
            }
            if (
              options.signal?.aborted ||
              (error instanceof Error && error.message === 'storage_creation_interrupted')
            ) {
              throw error;
            }
          }
        }

        // Apply pending offline primary switch ONLY AFTER opening with existingOnly and verifying health + proof.
        let promotedPrimaryBackend: StorageBackend | undefined;
        const failedPromotionIds = new Set<string>();
        const postRebuildLayout = coordinator.getLayout();
        if (
          postRebuildLayout.pendingPrimaryStorageId &&
          postRebuildLayout.pendingPrimaryStorageId !== postRebuildLayout.primaryStorageId
        ) {
          const pendingTarget = postRebuildLayout.instances.find(
            (item) => item.id === postRebuildLayout.pendingPrimaryStorageId,
          );
          if (pendingTarget?.state === 'active' && pendingTarget.type !== 'auxiliary') {
            let candidateBackend: StorageBackend | undefined;
            try {
              if (!pendingTarget.isRemote && pendingTarget.cleanupProof) {
                const expectedKind = pendingTarget.cleanupProof.kind ?? 'directory';
                const targetPath =
                  expectedKind === 'file' || isSqliteV1Instance(pendingTarget)
                    ? await resolveV1DatabaseFilePath(pendingTarget, instancesRoot, legacyV1Path)
                    : resolveInstanceRootDir(pendingTarget, instancesRoot);
                const identity = await identifyPrivatePath(targetPath);
                const proof = pendingTarget.cleanupProof;
                if (
                  identity.kind !== expectedKind ||
                  verifyCleanupProofIdentity(identity, proof.fileKey, proof.capturedAt) !==
                    undefined
                ) {
                  throw new ApplicationError(
                    'conflict',
                    'storage_primary_promotion_proof_mismatch',
                  );
                }
              }
              candidateBackend = await openInstanceBackend(pendingTarget, { existingOnly: true });
              const health = await candidateBackend.health();
              if (!health.ok) {
                throw new ApplicationError(
                  'unavailable',
                  `storage_primary_promotion_unhealthy: ${health.detail ?? 'health_check_failed'}`,
                );
              }

              await coordinator.mutateLayout(null, (current, mutatedAt) => {
                const { pendingPrimaryStorageId: _cleared, ...rest } = current;
                const nextInstances = current.instances.map((item) => {
                  if (item.id !== pendingTarget.id) return item;
                  const {
                    retireAt: _omittedRetireAt,
                    cleanupAt: _omittedCleanupAt,
                    retainHours: _omittedRetainHours,
                    retainPermanently: _omittedRetainPermanently,
                    ...itemRest
                  } = item;
                  return { ...itemRest, updatedAt: mutatedAt };
                });
                return {
                  layout: {
                    ...rest,
                    primaryStorageId: pendingTarget.id,
                    instances: nextInstances,
                  },
                  result: undefined,
                };
              });
              promotedPrimaryBackend = candidateBackend;
              hadOfflineMigration = true;
            } catch (error) {
              if (candidateBackend) {
                const openedIndex = openedBackends.indexOf(candidateBackend);
                if (openedIndex !== -1) openedBackends.splice(openedIndex, 1);
                await candidateBackend.close().catch(() => undefined);
              }
              failedPromotionIds.add(pendingTarget.id);
              const rejectionError = `offline_primary_promotion_failed: ${errorMessage(error)}`;
              await coordinator.mutateLayout(null, (current, mutatedAt) => {
                const { pendingPrimaryStorageId: _cleared, ...rest } = current;
                const nextInstances = current.instances.map((item) =>
                  item.id === pendingTarget.id
                    ? {
                        ...item,
                        ...(item.owned === true ? { state: 'needs_rebuild' as const } : {}),
                        error: rejectionError,
                        updatedAt: mutatedAt,
                      }
                    : item,
                );
                return {
                  layout: {
                    ...rest,
                    instances: nextInstances,
                  },
                  result: undefined,
                };
              });
            }
          }
        }

        const activeLayout = coordinator.getLayout();
        const activePrimary = activeLayout.instances.find(
          (item) => item.id === activeLayout.primaryStorageId,
        );
        if (!activePrimary) {
          throw new ApplicationError(
            'unavailable',
            `Primary storage instance "${activeLayout.primaryStorageId}" missing from layout`,
          );
        }

        const primaryBackend =
          promotedPrimaryBackend ??
          (await openInstanceBackend(activePrimary, { existingOnly: true }));
        coordinator.registerBackend(primaryBackend);

        const currentStartupMs = nowMs();
        for (const instance of activeLayout.instances) {
          if (instance.id === activePrimary.id) continue;
          if (instance.state !== 'active') continue;
          if (failedPromotionIds.has(instance.id)) continue;
          if (instance.retireAt !== undefined && currentStartupMs >= instance.retireAt) continue;
          try {
            const peerBackend = await openInstanceBackend(instance, { existingOnly: true });
            coordinator.registerBackend(peerBackend);
          } catch (error) {
            await coordinator.markNeedsRebuild(instance.id, errorMessage(error));
          }
        }

        schemaVersion = activePrimary.formatVersion;
        startup = hadOfflineMigration ? 'migrated' : 'ready';
        break;
      }
    }

    // Step D: Clean abandoned staging directories ONLY AFTER all swap recoveries and offline migrations finish.
    await cleanupStagingDirs(storagePlugins, stagingCleanupDirs);

    const storage = new StorageManager({
      topology: coordinator,
      exclusive,
      peerQueueOptions: {
        queueDir: path.join(dbRoot, '.queue'),
        ...(options.dirtyClearDelayMs !== undefined
          ? { dirtyClearDelayMs: options.dirtyClearDelayMs }
          : {}),
        onDirtyStateChange: async (dirty) => {
          if (dirty) {
            const payload = `${JSON.stringify(
              { version: 1, markedAt: nowIso(), pid: process.pid },
              null,
              2,
            )}\n`;
            await writePrivateTextFile(dirtyMarkerPath, payload);
            await syncPrivateFile(dirtyMarkerPath);
          } else {
            await removePrivateFile(dirtyMarkerPath).catch(() => undefined);
          }
        },
      },
      now: nowIso,
      nowMs,
    });

    const resolvePath = (instance: StorageInstanceRecord) => {
      if (instance.isRemote) return undefined;
      if (isSqliteV1Instance(instance)) {
        return resolveV1DatabaseFilePathSync(instance, instancesRoot, legacyV1Path);
      }
      return resolveInstanceRootDir(instance, instancesRoot);
    };

    const retirement = createStorageRetirementManager({
      topology: storage.topology,
      peerQueue: storage.peerQueue,
      resolveInstancePath: resolvePath,
      nowMs,
      nowIso,
    });
    await retirement.executeDueRetirements(nowMs()).catch(() => undefined);

    const reconcileIntervalMs =
      options.retirementReconcileIntervalMs ?? DEFAULT_RETIREMENT_RECONCILE_INTERVAL_MS;
    let isClosing = false;
    let inFlightReconcile: Promise<void> | null = null;
    const retirementReconcileTimer =
      reconcileIntervalMs > 0
        ? setInterval(() => {
            if (isClosing || inFlightReconcile !== null) return;
            const run = retirement
              .executeDueRetirements(nowMs())
              .then(
                () => undefined,
                () => undefined,
              )
              .finally(() => {
                if (inFlightReconcile === run) {
                  inFlightReconcile = null;
                }
              });
            inFlightReconcile = run;
          }, reconcileIntervalMs)
        : undefined;
    retirementReconcileTimer?.unref?.();

    const inspectInstance = async (instance: StorageInstanceRecord) => {
      try {
        await assertLocalInstancePathAllowed(instance, dataRoot, instancesRoot, legacyV1Path);
      } catch {
        return undefined;
      }
      const targetPath = resolvePath(instance);
      if (!targetPath) return undefined;
      const listing = await listLocalSqliteFiles(targetPath);
      if (!listing) return undefined;
      let tableCount = 0;
      for (const filePath of listing.sqliteFiles) {
        // Yield between files so read-only schema inspection never monopolizes the event loop.
        await new Promise<void>((resolve) => setImmediate(resolve));
        let db: DatabaseSync | undefined;
        try {
          db = new DatabaseSync(filePath, { readOnly: true });
          db.exec('PRAGMA busy_timeout = 100;');
          const row = db
            .prepare(
              "SELECT COUNT(*) AS count FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%'",
            )
            .get();
          tableCount += Number(row?.['count'] ?? 0);
        } catch {
          // Skip transient/unreadable files so a single busy handle never blocks inspection.
        } finally {
          db?.close();
        }
      }
      return {
        directoryPath: listing.directoryPath,
        stats: {
          databaseCount: listing.sqliteFiles.length,
          tableCount,
          totalBytes: listing.totalBytes,
        },
      };
    };

    const controller = createStorageInstancesController({
      manager: storage,
      formats: storagePlugins.map((plugin) => plugin.storageFormat),
      retirement,
      resolveInstancePath: resolvePath,
      inspectInstance,
      validateConfig: (registration, config) =>
        validateStorageInstanceConfig(registration, config, instancesRoot, legacyV1Path),
      ...(readOnlyControlPlane
        ? {
            readOnly: true,
            readOnlyReason: 'storage_control_readonly_in_legacy_ignore_mode',
          }
        : {}),
      nowMs,
      nowIso,
    });

    let closing: Promise<void> | undefined;
    const close = (): Promise<void> => {
      closing ??= (async () => {
        isClosing = true;
        if (retirementReconcileTimer !== undefined) {
          clearInterval(retirementReconcileTimer);
        }
        if (inFlightReconcile !== null) {
          await inFlightReconcile.catch(() => undefined);
        }
        try {
          await storage.close({
            localTimeoutMs: DEFAULT_CLOSE_LOCAL_TIMEOUT_MS,
            remoteTimeoutMs: DEFAULT_CLOSE_REMOTE_TIMEOUT_MS,
          });
        } finally {
          await releaseLock?.();
        }
      })();
      return closing;
    };

    return {
      storage,
      controller,
      databasePath,
      schemaVersion,
      startup,
      close,
    };
  } catch (error) {
    for (const backend of openedBackends) {
      await backend.close().catch(() => undefined);
    }
    await releaseLock?.().catch(() => undefined);
    throw error;
  }
}

export async function closeRuntimeStorage(
  handle: Pick<RuntimeStorageHandle, 'close'>,
): Promise<void> {
  await handle.close();
}
