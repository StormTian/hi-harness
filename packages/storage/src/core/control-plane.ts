import {
  ApplicationError,
  formatStorageInstanceName,
  parseStorageInstanceSequence,
  type JsonValue,
  type StorageFormatView,
  type StorageInstanceAction,
  type StorageInstancePeerStatus,
  type StorageInstanceStats,
  type StorageInstanceType,
  type StorageInstancesCommand,
  type StorageInstancesController,
  type StorageInstancesResult,
  type StorageInstancesSnapshot,
  type StorageInstanceView,
} from '@hi-harness/contracts';
import type { StorageFormatRegistration } from './backend.js';
import {
  createStorageRetirementManager,
  type ResolveStorageInstancePath,
  type StorageRetirementManager,
} from './retirement.js';
import { SerialQueue } from './serial-queue.js';
import type { StorageManager } from './storage-manager.js';
import { appendOperationReceipt, type StorageInstanceRecord } from './topology.js';

const MAX_IDEMPOTENCY_RECORDS = 256;

export interface StorageInstanceInspection {
  readonly directoryPath?: string;
  readonly stats?: StorageInstanceStats;
}

export type InspectStorageInstance = (
  instance: StorageInstanceRecord,
) => Promise<StorageInstanceInspection | undefined>;

export interface StorageInstancesControllerOptions {
  readonly manager: StorageManager;
  readonly formats: readonly StorageFormatRegistration[];
  readonly retirement?: StorageRetirementManager;
  readonly resolveInstancePath?: ResolveStorageInstancePath;
  readonly inspectInstance?: InspectStorageInstance;
  readonly allocateInstanceId?: (
    format: string,
    formatVersion: number,
    type?: StorageInstanceType,
  ) => string;
  readonly validateConfig?: (
    registration: StorageFormatRegistration,
    config: Readonly<Record<string, JsonValue>>,
  ) => void | Promise<void>;
  /** When true, rejects all mutating control-plane commands with `forbidden`. */
  readonly readOnly?: boolean;
  readonly readOnlyReason?: string;
  readonly nowMs?: () => number;
  readonly nowIso?: () => string;
}

interface OperationReceipt {
  readonly fingerprint: string;
  readonly result: StorageInstancesResult;
}

function canonicalStringify(value: unknown): string {
  if (value === null || typeof value !== 'object') {
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) {
    return `[${value.map((item) => canonicalStringify(item)).join(',')}]`;
  }
  const keys = Object.keys(value as Record<string, unknown>).sort();
  const entries = keys
    .filter((key) => (value as Record<string, unknown>)[key] !== undefined)
    .map(
      (key) =>
        `${JSON.stringify(key)}:${canonicalStringify((value as Record<string, unknown>)[key])}`,
    );
  return `{${entries.join(',')}}`;
}

function formatKey(format: string, formatVersion: number): string {
  return `${format}@${formatVersion}`;
}

function instanceGroupKey(
  type: StorageInstanceType,
  format: string,
  formatVersion: number,
): string {
  return `${type}:${format}@${formatVersion}`;
}

function resolveInstanceType(
  instance: Pick<StorageInstanceRecord, 'type' | 'format' | 'formatVersion'>,
  formatMap: ReadonlyMap<string, StorageFormatRegistration>,
): StorageInstanceType {
  return (
    instance.type ??
    formatMap.get(formatKey(instance.format, instance.formatVersion))?.type ??
    'standard'
  );
}

function computeCanonicalInstanceNames(
  instances: readonly StorageInstanceRecord[],
  formatMap: ReadonlyMap<string, StorageFormatRegistration>,
): ReadonlyMap<string, string> {
  const usedByGroup = new Map<string, Set<number>>();
  const names = new Map<string, string>();
  const remaining: {
    readonly instance: StorageInstanceRecord;
    readonly type: StorageInstanceType;
  }[] = [];

  for (const instance of instances) {
    const type = resolveInstanceType(instance, formatMap);
    const groupKey = instanceGroupKey(type, instance.format, instance.formatVersion);
    let used = usedByGroup.get(groupKey);
    if (!used) {
      used = new Set<number>();
      usedByGroup.set(groupKey, used);
    }
    const seq = parseStorageInstanceSequence(
      instance.id,
      type,
      instance.format,
      instance.formatVersion,
    );
    if (seq !== null) {
      used.add(seq);
      names.set(instance.id, instance.id);
    } else {
      remaining.push({ instance, type });
    }
  }

  for (const { instance, type } of remaining) {
    const groupKey = instanceGroupKey(type, instance.format, instance.formatVersion);
    let used = usedByGroup.get(groupKey);
    if (!used) {
      used = new Set<number>();
      usedByGroup.set(groupKey, used);
    }
    let nextSeq = 1;
    while (used.has(nextSeq)) {
      nextSeq += 1;
    }
    used.add(nextSeq);
    names.set(
      instance.id,
      formatStorageInstanceName(type, instance.format, instance.formatVersion, nextSeq),
    );
  }

  return names;
}

function allocateSequentialInstanceId(
  instances: readonly StorageInstanceRecord[],
  formatMap: ReadonlyMap<string, StorageFormatRegistration>,
  type: StorageInstanceType,
  format: string,
  formatVersion: number,
  highWaterByGroup: Map<string, number>,
): string {
  const canonicalNames = computeCanonicalInstanceNames(instances, formatMap);
  const groupKey = instanceGroupKey(type, format, formatVersion);
  let maxSeq = highWaterByGroup.get(groupKey) ?? 0;
  for (const instance of instances) {
    const instanceType = resolveInstanceType(instance, formatMap);
    if (
      instanceType !== type ||
      instance.format !== format ||
      instance.formatVersion !== formatVersion
    ) {
      continue;
    }
    const name = canonicalNames.get(instance.id) ?? instance.id;
    const seq = parseStorageInstanceSequence(name, type, format, formatVersion);
    if (seq !== null && seq > maxSeq) maxSeq = seq;
  }
  const existingIds = new Set(instances.map((item) => item.id));
  let nextSeq = maxSeq + 1;
  while (existingIds.has(formatStorageInstanceName(type, format, formatVersion, nextSeq))) {
    nextSeq += 1;
  }
  highWaterByGroup.set(groupKey, nextSeq);
  return formatStorageInstanceName(type, format, formatVersion, nextSeq);
}

function cloneResult(result: StorageInstancesResult): StorageInstancesResult {
  return structuredClone(result);
}

/**
 * Clean-room storage control plane implementing `StorageInstancesController` over
 * `StorageManager` + registered `StorageFormatRegistration[]`, with `operationId` idempotency,
 * `expectedRevision` CAS against `db.json`, online/offline primary switching, and
 * proof-based delayed retirement & cleanup.
 */
export function createStorageInstancesController(
  options: StorageInstancesControllerOptions,
): StorageInstancesController {
  const { manager } = options;
  const nowMs = options.nowMs ?? (() => Date.now());
  const nowIso = options.nowIso ?? (() => new Date(nowMs()).toISOString());

  const formatMap = new Map<string, StorageFormatRegistration>();
  for (const registration of options.formats) {
    const key = formatKey(registration.format, registration.formatVersion);
    if (formatMap.has(key)) {
      throw new ApplicationError('conflict', `Duplicate storage format registration: ${key}`);
    }
    formatMap.set(key, registration);
  }

  const retirement =
    options.retirement ??
    createStorageRetirementManager({
      topology: manager.topology,
      peerQueue: manager.peerQueue,
      ...(options.resolveInstancePath ? { resolveInstancePath: options.resolveInstancePath } : {}),
      nowMs,
      nowIso,
    });

  const highWaterByGroup = new Map<string, number>();
  const allocateInstanceId =
    options.allocateInstanceId ??
    ((format: string, formatVersion: number, type: StorageInstanceType = 'standard') =>
      allocateSequentialInstanceId(
        manager.topology.getLayout().instances,
        formatMap,
        type,
        format,
        formatVersion,
        highWaterByGroup,
      ));

  const INSPECTION_CACHE_TTL_MS = 30_000;
  const inspectionCache = new Map<
    string,
    { readonly inspectedAt: number; readonly inspection: StorageInstanceInspection | undefined }
  >();
  const operations = new Map<string, OperationReceipt>();
  const executionQueue = new SerialQueue();

  function rememberOperation(
    operationId: string,
    fingerprint: string,
    result: StorageInstancesResult,
  ): void {
    operations.set(operationId, { fingerprint, result: cloneResult(result) });
    if (operations.size > MAX_IDEMPOTENCY_RECORDS) {
      const oldestKey = operations.keys().next().value;
      if (oldestKey !== undefined) {
        operations.delete(oldestKey);
      }
    }
  }

  async function buildSnapshot(
    snapshotOptions: { readonly refreshStats?: boolean } = {},
  ): Promise<StorageInstancesSnapshot> {
    const layout = manager.topology.getLayout();
    const queueStats = manager.peerQueueStats();
    const currentMs = nowMs();
    const canonicalNames = computeCanonicalInstanceNames(layout.instances, formatMap);

    const formats: StorageFormatView[] = [...formatMap.values()]
      .filter((registration) => registration.creatable !== false)
      .map((registration) => ({
        format: registration.format,
        formatVersion: registration.formatVersion,
        type: registration.type ?? 'standard',
        displayName:
          registration.displayName ?? `${registration.format} v${registration.formatVersion}`,
      }));

    const inspections = await Promise.all(
      layout.instances.map(async (instance) => {
        if (instance.isRemote || instance.state === 'cleaned' || !options.inspectInstance) {
          inspectionCache.delete(instance.id);
          return undefined;
        }
        const cached = inspectionCache.get(instance.id);
        if (
          !snapshotOptions.refreshStats &&
          cached &&
          currentMs - cached.inspectedAt < INSPECTION_CACHE_TTL_MS
        ) {
          return cached.inspection;
        }
        try {
          const inspection = await options.inspectInstance(instance);
          inspectionCache.set(instance.id, { inspectedAt: currentMs, inspection });
          return inspection;
        } catch {
          return cached?.inspection;
        }
      }),
    );

    const instances: StorageInstanceView[] = layout.instances.map((instance, index) => {
      const isPrimary = instance.id === layout.primaryStorageId;
      const isRemote = Boolean(instance.isRemote);
      const type = resolveInstanceType(instance, formatMap);
      const name = canonicalNames.get(instance.id) ?? instance.id;
      const inspection = inspections[index];

      let peerStatus: StorageInstancePeerStatus | undefined;
      let peerLag: number | undefined;
      if (!isPrimary) {
        if (instance.state === 'needs_rebuild') {
          peerStatus = 'failed';
        } else if (instance.state === 'active') {
          const peerStat = queueStats.peers[instance.id];
          if (peerStat) {
            peerLag = peerStat.lag;
            peerStatus = peerStat.lag === 0 && !peerStat.retrying ? 'caught_up' : 'catching_up';
          } else {
            peerStatus = 'catching_up';
          }
        }
      }

      const onlinePrimaryAvailable =
        !isPrimary &&
        type === 'standard' &&
        instance.state === 'active' &&
        Boolean(manager.topology.getBackend(instance.id)) &&
        manager.peerQueue.hasPeer(instance.id);

      const actions: StorageInstanceAction[] = [];
      if (!isPrimary) {
        switch (instance.state) {
          case 'active':
            if (type === 'standard') actions.push('requestPrimary');
            actions.push('updateSchedule', 'retire');
            break;
          case 'provisioning':
          case 'syncing':
            actions.push('retryCreate', 'retire');
            break;
          case 'needs_rebuild':
            actions.push('retryCreate', 'updateSchedule', 'retire');
            break;
          case 'retiring':
            actions.push('updateSchedule', 'retire');
            break;
          case 'retired':
            actions.push('updateSchedule');
            if (
              instance.retainPermanently !== true &&
              (instance.cleanupAt === undefined || currentMs >= instance.cleanupAt) &&
              !retirement.isBackendDrainPending(instance.id)
            ) {
              actions.push('cleanup');
            }
            break;
          case 'cleaned':
            actions.push('dismissCleaned');
            break;
        }
      }

      return {
        id: instance.id,
        name,
        type,
        format: instance.format,
        formatVersion: instance.formatVersion,
        state: instance.state,
        isPrimary,
        isRemote,
        ...(peerStatus !== undefined ? { peerStatus } : {}),
        ...(peerLag !== undefined ? { peerLag } : {}),
        actions,
        ...(onlinePrimaryAvailable ? { onlinePrimaryAvailable: true } : {}),
        ...(instance.retireAt !== undefined ? { retireAt: instance.retireAt } : {}),
        ...(instance.cleanupAt !== undefined ? { cleanupAt: instance.cleanupAt } : {}),
        ...(instance.retainHours !== undefined ? { retainHours: instance.retainHours } : {}),
        ...(instance.retainPermanently === true ? { retainPermanently: true } : {}),
        ...(instance.cleanupBlockedReason !== undefined
          ? { cleanupBlockedReason: instance.cleanupBlockedReason }
          : {}),
        ...(inspection?.directoryPath !== undefined
          ? { directoryPath: inspection.directoryPath }
          : {}),
        ...(inspection?.stats !== undefined ? { stats: inspection.stats } : {}),
        ...(instance.config !== undefined
          ? { config: structuredClone(instance.config) as Readonly<Record<string, JsonValue>> }
          : {}),
        ...(instance.error !== undefined ? { error: instance.error } : {}),
        updatedAt: instance.updatedAt,
      };
    });

    return {
      configRevision: layout.configRevision,
      primaryStorageId: layout.primaryStorageId,
      ...(layout.pendingPrimaryStorageId !== undefined
        ? { pendingPrimaryStorageId: layout.pendingPrimaryStorageId }
        : {}),
      formats,
      instances,
    };
  }

  function assertExpectedRevision(expectedRevision: number): void {
    const actual = manager.topology.configRevision;
    if (actual !== expectedRevision) {
      throw new ApplicationError(
        'conflict',
        `Topology configRevision mismatch: expected ${expectedRevision}, actual ${actual}`,
      );
    }
  }

  async function executeMutation(
    command: Exclude<StorageInstancesCommand, { action: 'list' }>,
  ): Promise<StorageInstancesResult> {
    const initialLayout = manager.topology.getLayout();
    if (
      options.readOnly ||
      (initialLayout.legacyV1Policy === 'ignore' && !manager.topology.isPersisted)
    ) {
      throw new ApplicationError(
        'forbidden',
        options.readOnlyReason ?? 'storage_control_readonly_in_legacy_ignore_mode',
      );
    }

    const fingerprint = canonicalStringify(command);
    const previous = operations.get(command.operationId);
    if (previous) {
      if (previous.fingerprint !== fingerprint) {
        throw new ApplicationError(
          'conflict',
          `operationId "${command.operationId}" was already used with different parameters`,
        );
      }
      return cloneResult(previous.result);
    }

    const persistedReceipt = initialLayout.operationReceipts?.find(
      (entry) => entry.operationId === command.operationId,
    );
    if (persistedReceipt) {
      if (persistedReceipt.fingerprint !== fingerprint) {
        throw new ApplicationError(
          'conflict',
          `operationId "${command.operationId}" was already used with different parameters`,
        );
      }
      const replayed: StorageInstancesResult = {
        snapshot: await buildSnapshot(),
        ...(persistedReceipt.restartRequired ? { restartRequired: true as const } : {}),
        ...(persistedReceipt.storageStartupOperationId
          ? { storageStartupOperationId: persistedReceipt.storageStartupOperationId }
          : {}),
      };
      rememberOperation(command.operationId, fingerprint, replayed);
      return cloneResult(replayed);
    }

    assertExpectedRevision(command.expectedRevision);

    let result: StorageInstancesResult;

    switch (command.action) {
      case 'create': {
        const key = formatKey(command.format.format, command.format.formatVersion);
        const registration = formatMap.get(key);
        if (!registration) {
          throw new ApplicationError('invalid_request', `Unsupported storage format: ${key}`);
        }
        if (registration.creatable === false) {
          throw new ApplicationError('invalid_request', `format_not_creatable: ${key}`);
        }
        const instanceType: StorageInstanceType = command.type ?? registration.type ?? 'standard';
        if (registration.type === 'auxiliary' && instanceType === 'standard') {
          throw new ApplicationError(
            'invalid_request',
            `Auxiliary storage format "${key}" cannot be created as standard storage`,
          );
        }
        if (instanceType === 'auxiliary' && command.makePrimary === true) {
          throw new ApplicationError(
            'invalid_request',
            'Auxiliary storage instances cannot be set as primary storage',
          );
        }
        await options.validateConfig?.(registration, command.config);

        const instanceId = allocateInstanceId(
          registration.format,
          registration.formatVersion,
          instanceType,
        );
        await manager.topology.mutateLayout(command.expectedRevision, (layout, mutatedAt) => {
          if (layout.instances.some((item) => item.id === instanceId)) {
            throw new ApplicationError(
              'conflict',
              `Allocated storage instance id "${instanceId}" already exists`,
            );
          }
          const created: StorageInstanceRecord = {
            id: instanceId,
            type: instanceType,
            format: registration.format,
            formatVersion: registration.formatVersion,
            config: structuredClone(command.config),
            state: 'provisioning',
            owned: false,
            updatedAt: mutatedAt,
          };
          return {
            layout: {
              ...layout,
              ...(command.makePrimary ? { pendingPrimaryStorageId: instanceId } : {}),
              operationReceipts: appendOperationReceipt(layout.operationReceipts, {
                operationId: command.operationId,
                fingerprint,
                resultSnapshotRevision: layout.configRevision + 1,
                restartRequired: true,
                storageStartupOperationId: command.operationId,
                recordedAt: mutatedAt,
              }),
              instances: [...layout.instances, created],
            },
            result: created,
          };
        });

        result = {
          snapshot: await buildSnapshot(),
          restartRequired: true,
          storageStartupOperationId: command.operationId,
        };
        break;
      }

      case 'retryCreate': {
        await manager.topology.mutateLayout(command.expectedRevision, (layout, mutatedAt) => {
          const index = layout.instances.findIndex((item) => item.id === command.targetId);
          if (index === -1) {
            throw new ApplicationError(
              'not_found',
              `Storage instance "${command.targetId}" not found`,
            );
          }
          const target = layout.instances[index]!;
          if (
            target.id === layout.primaryStorageId ||
            (target.state !== 'provisioning' &&
              target.state !== 'syncing' &&
              target.state !== 'needs_rebuild')
          ) {
            throw new ApplicationError(
              'conflict',
              `Cannot retry creation for storage instance "${command.targetId}" in state "${target.state}"`,
            );
          }
          const { error: _clearedError, ...rest } = target;
          const updated: StorageInstanceRecord = {
            ...rest,
            state: target.owned === true ? 'needs_rebuild' : 'provisioning',
            updatedAt: mutatedAt,
          };
          const nextInstances = layout.instances.slice();
          nextInstances[index] = updated;
          return {
            layout: {
              ...layout,
              operationReceipts: appendOperationReceipt(layout.operationReceipts, {
                operationId: command.operationId,
                fingerprint,
                resultSnapshotRevision: layout.configRevision + 1,
                restartRequired: true,
                storageStartupOperationId: command.operationId,
                recordedAt: mutatedAt,
              }),
              instances: nextInstances,
            },
            result: updated,
          };
        });

        result = {
          snapshot: await buildSnapshot(),
          restartRequired: true,
          storageStartupOperationId: command.operationId,
        };
        break;
      }

      case 'requestPrimary': {
        const layout = manager.topology.getLayout();
        const target = layout.instances.find((item) => item.id === command.targetId);
        if (!target) {
          throw new ApplicationError(
            'not_found',
            `Storage instance "${command.targetId}" not found`,
          );
        }
        if (resolveInstanceType(target, formatMap) === 'auxiliary') {
          throw new ApplicationError(
            'conflict',
            `Cannot promote auxiliary storage instance "${command.targetId}" to primary`,
          );
        }
        if (target.id === layout.primaryStorageId) {
          result = { snapshot: await buildSnapshot() };
          break;
        }
        if (
          target.state === 'retiring' ||
          target.state === 'retired' ||
          target.state === 'cleaned'
        ) {
          throw new ApplicationError(
            'conflict',
            `Cannot promote storage instance "${command.targetId}" in state "${target.state}"`,
          );
        }

        if (command.online === true) {
          if (target.state !== 'active') {
            throw new ApplicationError(
              'conflict',
              `Online primary switch requires target "${command.targetId}" to be "active" (current: "${target.state}")`,
            );
          }
          await manager.switchPrimary(command.targetId, {
            expectedRevision: command.expectedRevision,
            operationReceipt: {
              operationId: command.operationId,
              fingerprint,
            },
          });
          result = { snapshot: await buildSnapshot() };
        } else {
          await manager.topology.mutateLayout(command.expectedRevision, (current, mutatedAt) => ({
            layout: {
              ...current,
              pendingPrimaryStorageId: command.targetId,
              operationReceipts: appendOperationReceipt(current.operationReceipts, {
                operationId: command.operationId,
                fingerprint,
                resultSnapshotRevision: current.configRevision + 1,
                restartRequired: true,
                storageStartupOperationId: command.operationId,
                recordedAt: mutatedAt,
              }),
            },
            result: undefined,
          }));
          result = {
            snapshot: await buildSnapshot(),
            restartRequired: true,
            storageStartupOperationId: command.operationId,
          };
        }
        break;
      }

      case 'retire': {
        await retirement.scheduleRetirement(command.targetId, {
          expectedRevision: command.expectedRevision,
          operationReceipt: {
            operationId: command.operationId,
            fingerprint,
          },
          ...(command.delayed !== undefined ? { delayed: command.delayed } : {}),
          ...(command.schedule !== undefined ? { schedule: command.schedule } : {}),
        });
        result = { snapshot: await buildSnapshot() };
        break;
      }

      case 'updateSchedule': {
        await retirement.updateSchedule(command.targetId, {
          expectedRevision: command.expectedRevision,
          operationReceipt: {
            operationId: command.operationId,
            fingerprint,
          },
          ...(command.delayHours !== undefined ? { delayHours: command.delayHours } : {}),
          ...(command.retainHours !== undefined ? { retainHours: command.retainHours } : {}),
          ...(command.retainPermanently !== undefined
            ? { retainPermanently: command.retainPermanently }
            : {}),
        });
        result = { snapshot: await buildSnapshot() };
        break;
      }

      case 'cleanup': {
        const outcome = await retirement.cleanupRetiredInstance(command.targetId, {
          expectedRevision: command.expectedRevision,
          operationReceipt: {
            operationId: command.operationId,
            fingerprint,
          },
        });
        if (outcome.status === 'blocked') {
          throw new ApplicationError(
            'conflict',
            `Storage cleanup blocked for "${command.targetId}": ${outcome.reason ?? 'blocked'}`,
          );
        }
        result = { snapshot: await buildSnapshot() };
        break;
      }

      case 'dismissCleaned': {
        await retirement.dismissCleaned(command.targetId, {
          expectedRevision: command.expectedRevision,
          operationReceipt: {
            operationId: command.operationId,
            fingerprint,
          },
        });
        result = { snapshot: await buildSnapshot() };
        break;
      }
    }

    rememberOperation(command.operationId, fingerprint, result);
    return cloneResult(result);
  }

  return {
    async execute(command: StorageInstancesCommand): Promise<StorageInstancesResult> {
      if (command.action === 'list') {
        return { snapshot: await buildSnapshot({ refreshStats: true }) };
      }
      return executionQueue.run(() => executeMutation(command));
    },
  };
}
