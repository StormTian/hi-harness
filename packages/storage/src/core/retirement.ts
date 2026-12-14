import {
  ApplicationError,
  defaultStorageRetirementSchedule,
  type StorageRetirementSchedule,
} from '@hi-harness/contracts';
import { verifyAndCleanupPrivateDirectory, verifyAndCleanupPrivateFile } from '@hi-harness/fs';
import type { HybridPeerQueue } from './hybrid-peer-queue.js';
import {
  appendOperationReceipt,
  StorageClosedError,
  type StorageInstanceRecord,
  type StorageOperationReceiptInput,
  type StorageTopologyLayout,
  type TopologyCoordinator,
} from './topology.js';

const HOUR_MS = 60 * 60 * 1000;

export type ResolveStorageInstancePath = (instance: StorageInstanceRecord) => string | undefined;

export interface StorageRetirementManagerOptions {
  readonly topology: TopologyCoordinator;
  readonly peerQueue?: HybridPeerQueue;
  readonly resolveInstancePath?: ResolveStorageInstancePath;
  readonly nowMs?: () => number;
  readonly nowIso?: () => string;
}

export interface ScheduleRetirementOptions {
  readonly expectedRevision?: number;
  readonly delayed?: boolean;
  readonly schedule?: StorageRetirementSchedule;
  readonly now?: number;
  readonly operationReceipt?: StorageOperationReceiptInput;
}

export interface UpdateScheduleOptions {
  readonly expectedRevision?: number;
  readonly delayHours?: number;
  readonly retainHours?: number;
  readonly retainPermanently?: boolean;
  readonly now?: number;
  readonly operationReceipt?: StorageOperationReceiptInput;
}

export interface CleanupRetiredInstanceOptions {
  readonly expectedRevision?: number;
  readonly now?: number;
  readonly operationReceipt?: StorageOperationReceiptInput;
}

export interface CleanupRetiredInstanceResult {
  readonly status: 'cleaned' | 'missing' | 'blocked';
  readonly reason?: string;
  readonly instance: StorageInstanceRecord;
}

export interface DismissCleanedOptions {
  readonly expectedRevision?: number;
  readonly operationReceipt?: StorageOperationReceiptInput;
}

export interface StorageRetirementManager {
  scheduleRetirement(
    targetId: string,
    options?: ScheduleRetirementOptions,
  ): Promise<StorageInstanceRecord>;
  updateSchedule(targetId: string, options?: UpdateScheduleOptions): Promise<StorageInstanceRecord>;
  executeDueRetirements(now?: number): Promise<readonly StorageInstanceRecord[]>;
  cleanupRetiredInstance(
    targetId: string,
    options?: CleanupRetiredInstanceOptions,
  ): Promise<CleanupRetiredInstanceResult>;
  dismissCleaned(targetId: string, options?: DismissCleanedOptions): Promise<void>;
  /** Returns true while a detached backend for `targetId` still has a pending quarantined write or close. */
  isBackendDrainPending(targetId: string): boolean;
}

export function defaultResolveInstancePath(instance: StorageInstanceRecord): string | undefined {
  const rootDir = instance.config?.['rootDir'];
  if (typeof rootDir === 'string' && rootDir.length > 0) return rootDir;
  const configuredPath = instance.config?.['path'];
  if (typeof configuredPath === 'string' && configuredPath.length > 0) return configuredPath;
  const databasePath = instance.config?.['databasePath'];
  if (typeof databasePath === 'string' && databasePath.length > 0) return databasePath;
  return undefined;
}

function hasDiskCleanupAuthorization(instance: StorageInstanceRecord): boolean {
  return !instance.isRemote && instance.owned === true;
}

function collectActiveProtectedPaths(
  layout: StorageTopologyLayout,
  excludeTargetId: string,
  resolvePath: ResolveStorageInstancePath,
): string[] {
  const protectedPaths: string[] = [];
  for (const instance of layout.instances) {
    if (instance.id === excludeTargetId) continue;
    const isProtected =
      instance.id === layout.primaryStorageId ||
      (instance.state !== 'retired' && instance.state !== 'cleaned');
    if (!isProtected) continue;
    const resolved = resolvePath(instance);
    if (resolved) protectedPaths.push(resolved);
    if (instance.cleanupProof?.targetPath && instance.cleanupProof.targetPath !== resolved) {
      protectedPaths.push(instance.cleanupProof.targetPath);
    }
  }
  return protectedPaths;
}

function omitCleanupTransientFields(record: StorageInstanceRecord): StorageInstanceRecord {
  const { cleanupBlockedReason: _omittedReason, cleanupPending: _omittedPending, ...rest } = record;
  return rest;
}

function omitRetentionScheduleFields(record: StorageInstanceRecord): StorageInstanceRecord {
  const {
    cleanupBlockedReason: _omittedReason,
    cleanupPending: _omittedPending,
    cleanupAt: _omittedCleanupAt,
    retainHours: _omittedRetainHours,
    retainPermanently: _omittedRetainPermanently,
    ...rest
  } = record;
  return rest;
}

function withOptionalReceipt(
  layout: StorageTopologyLayout,
  receipt: StorageOperationReceiptInput | undefined,
  mutatedAt: string,
): Pick<StorageTopologyLayout, 'operationReceipts'> {
  if (!receipt) {
    return layout.operationReceipts !== undefined
      ? { operationReceipts: layout.operationReceipts }
      : {};
  }
  return {
    operationReceipts: appendOperationReceipt(layout.operationReceipts, {
      operationId: receipt.operationId,
      fingerprint: receipt.fingerprint,
      resultSnapshotRevision: layout.configRevision + 1,
      ...(receipt.restartRequired ? { restartRequired: true as const } : {}),
      ...(receipt.storageStartupOperationId
        ? { storageStartupOperationId: receipt.storageStartupOperationId }
        : {}),
      recordedAt: mutatedAt,
    }),
  };
}

export function createStorageRetirementManager(
  options: StorageRetirementManagerOptions,
): StorageRetirementManager {
  const { topology, peerQueue } = options;
  const resolvePath = options.resolveInstancePath ?? defaultResolveInstancePath;
  const nowMs = options.nowMs ?? (() => Date.now());

  const pendingDetachedCloses = new Map<string, Promise<void>>();

  function isBackendDrainPending(targetId: string): boolean {
    return (
      pendingDetachedCloses.has(targetId) || peerQueue?.getPeerQuarantine(targetId) !== undefined
    );
  }

  function assertNotClosed(): void {
    if (topology.isClosed) {
      throw new StorageClosedError('storage_closed');
    }
  }

  async function detachBackend(targetId: string): Promise<void> {
    if (peerQueue?.hasPeer(targetId)) {
      await peerQueue.unregisterPeer(targetId);
    }
    const backend = topology.getBackend(targetId);
    if (backend) {
      topology.unregisterBackend(targetId);
      const quarantine = peerQueue?.getPeerQuarantine(targetId);
      const closePromise = (quarantine ? quarantine.catch(() => undefined) : Promise.resolve())
        .then(() => backend.close().catch(() => undefined))
        .finally(() => {
          if (pendingDetachedCloses.get(targetId) === closePromise) {
            pendingDetachedCloses.delete(targetId);
          }
        });
      pendingDetachedCloses.set(targetId, closePromise);
      if (!quarantine) {
        await closePromise;
      }
    }
  }

  async function finalizeDetachedRetirement(
    targetId: string,
    timestampMs: number,
    retainPermanently: boolean,
    retainHours: number | undefined,
    operationReceipt: StorageOperationReceiptInput | undefined,
    preserveExistingRetireAt: boolean,
  ): Promise<StorageInstanceRecord> {
    return topology.mutateLayout(null, (layout, mutatedAt) => {
      const index = layout.instances.findIndex((item) => item.id === targetId);
      if (index === -1) {
        throw new ApplicationError('not_found', `Storage instance "${targetId}" not found`);
      }
      const target = layout.instances[index]!;
      const diskAuthorized = hasDiskCleanupAuthorization(target);
      const updated: StorageInstanceRecord = {
        ...omitRetentionScheduleFields(target),
        state: diskAuthorized ? 'retired' : 'cleaned',
        retireAt: preserveExistingRetireAt ? (target.retireAt ?? timestampMs) : timestampMs,
        ...(retainPermanently
          ? { retainPermanently: true }
          : { cleanupAt: timestampMs + retainHours! * HOUR_MS, retainHours: retainHours! }),
        updatedAt: mutatedAt,
      };
      const nextInstances = layout.instances.slice();
      nextInstances[index] = updated;
      const { pendingPrimaryStorageId, ...layoutRest } = layout;
      return {
        layout: {
          ...layoutRest,
          ...(pendingPrimaryStorageId && pendingPrimaryStorageId !== targetId
            ? { pendingPrimaryStorageId }
            : {}),
          ...withOptionalReceipt(layout, operationReceipt, mutatedAt),
          instances: nextInstances,
        },
        result: updated,
      };
    });
  }

  return {
    async scheduleRetirement(
      targetId: string,
      opts: ScheduleRetirementOptions = {},
    ): Promise<StorageInstanceRecord> {
      const retainPermanently = opts.schedule?.retainPermanently === true;
      if (retainPermanently && opts.schedule?.retainHours !== undefined) {
        throw new ApplicationError(
          'invalid_request',
          'Cannot specify both retainPermanently=true and retainHours',
        );
      }

      let delayHours: number;
      let retainHours: number | undefined;
      if (opts.delayed === false) {
        if (opts.schedule && opts.schedule.delayHours > 0) {
          throw new ApplicationError(
            'invalid_request',
            'Cannot combine delayed=false with a positive delayHours schedule',
          );
        }
        delayHours = 0;
        retainHours = retainPermanently
          ? undefined
          : (opts.schedule?.retainHours ?? defaultStorageRetirementSchedule.retainHours);
      } else {
        delayHours = opts.schedule?.delayHours ?? defaultStorageRetirementSchedule.delayHours;
        retainHours = retainPermanently
          ? undefined
          : (opts.schedule?.retainHours ?? defaultStorageRetirementSchedule.retainHours);
      }

      if (!Number.isInteger(delayHours) || delayHours < 0) {
        throw new ApplicationError('invalid_request', 'delayHours must be a non-negative integer');
      }
      if (!retainPermanently && (!Number.isInteger(retainHours) || retainHours! < 1)) {
        throw new ApplicationError(
          'invalid_request',
          'retainHours must be an integer of at least 1 hour',
        );
      }

      const timestampMs = opts.now ?? nowMs();
      const immediate = delayHours === 0;
      const retireAt = immediate ? timestampMs : timestampMs + delayHours * HOUR_MS;
      const estimatedCleanupAt = retainPermanently ? undefined : retireAt + retainHours! * HOUR_MS;

      // Step 1: Serialize with switchPrimary / close / cleanup via topology.runLifecycle,
      // enforce CAS, and reserve 'retiring' in db.json BEFORE any irreversible backend detachment.
      // Never capture a fresh cleanupProof lazily at retirement time; ownership/proof is minted only on provisioning.
      return topology.runLifecycle(async () => {
        assertNotClosed();
        const reserved = await topology.mutateLayout(
          opts.expectedRevision ?? null,
          (layout, mutatedAt) => {
            if (targetId === layout.primaryStorageId) {
              throw new ApplicationError(
                'conflict',
                `Cannot retire active primary storage instance "${targetId}"`,
              );
            }
            const index = layout.instances.findIndex((item) => item.id === targetId);
            if (index === -1) {
              throw new ApplicationError('not_found', `Storage instance "${targetId}" not found`);
            }
            const target = layout.instances[index]!;
            if (target.state === 'retired' || target.state === 'cleaned') {
              throw new ApplicationError(
                'conflict',
                `Storage instance "${targetId}" is already "${target.state}"`,
              );
            }

            const updated: StorageInstanceRecord = {
              ...omitRetentionScheduleFields(target),
              state: 'retiring',
              retireAt,
              ...(retainPermanently
                ? { retainPermanently: true }
                : { cleanupAt: estimatedCleanupAt!, retainHours: retainHours! }),
              updatedAt: mutatedAt,
            };
            const nextInstances = layout.instances.slice();
            nextInstances[index] = updated;
            const { pendingPrimaryStorageId, ...layoutRest } = layout;
            return {
              layout: {
                ...layoutRest,
                ...(pendingPrimaryStorageId && pendingPrimaryStorageId !== targetId
                  ? { pendingPrimaryStorageId }
                  : {}),
                ...(!immediate
                  ? withOptionalReceipt(layout, opts.operationReceipt, mutatedAt)
                  : {}),
                instances: nextInstances,
              },
              result: updated,
            };
          },
        );

        if (!immediate) {
          return reserved;
        }

        // Step 2: Detach peer & close backend only after CAS reservation succeeded.
        await detachBackend(targetId);

        // Step 3: Finalize immediate retirement (metadata-only -> 'cleaned' if unowned/remote; else 'retired').
        return finalizeDetachedRetirement(
          targetId,
          timestampMs,
          retainPermanently,
          retainHours,
          opts.operationReceipt,
          false,
        );
      });
    },

    async updateSchedule(
      targetId: string,
      opts: UpdateScheduleOptions = {},
    ): Promise<StorageInstanceRecord> {
      if (
        opts.delayHours === undefined &&
        opts.retainHours === undefined &&
        opts.retainPermanently === undefined
      ) {
        throw new ApplicationError(
          'invalid_request',
          'updateSchedule requires at least one of delayHours, retainHours, or retainPermanently',
        );
      }
      if (opts.retainPermanently === true && opts.retainHours !== undefined) {
        throw new ApplicationError(
          'invalid_request',
          'Cannot specify both retainPermanently=true and retainHours',
        );
      }
      if (opts.retainPermanently === false && opts.retainHours === undefined) {
        throw new ApplicationError(
          'invalid_request',
          'retainHours must be provided when disabling permanent retention',
        );
      }
      if (
        opts.delayHours !== undefined &&
        (!Number.isInteger(opts.delayHours) || opts.delayHours < 0)
      ) {
        throw new ApplicationError('invalid_request', 'delayHours must be a non-negative integer');
      }
      if (
        opts.retainHours !== undefined &&
        (!Number.isInteger(opts.retainHours) || opts.retainHours < 1)
      ) {
        throw new ApplicationError(
          'invalid_request',
          'retainHours must be an integer of at least 1 hour',
        );
      }

      const timestampMs = opts.now ?? nowMs();

      type UpdateSchedulePlan =
        | {
            readonly immediateDetach: false;
            readonly record: StorageInstanceRecord;
          }
        | {
            readonly immediateDetach: true;
            readonly record: StorageInstanceRecord;
            readonly effectiveRetainPermanently: boolean;
            readonly effectiveRetainHours?: number;
          };

      return topology.runLifecycle(async () => {
        assertNotClosed();
        const plan = await topology.mutateLayout<UpdateSchedulePlan>(
          opts.expectedRevision ?? null,
          (layout, mutatedAt) => {
            if (targetId === layout.primaryStorageId) {
              throw new ApplicationError(
                'conflict',
                `Cannot update retirement schedule for active primary storage instance "${targetId}"`,
              );
            }
            const index = layout.instances.findIndex((item) => item.id === targetId);
            if (index === -1) {
              throw new ApplicationError('not_found', `Storage instance "${targetId}" not found`);
            }
            const target = layout.instances[index]!;
            if (
              target.state === 'cleaned' ||
              target.state === 'provisioning' ||
              target.state === 'syncing'
            ) {
              throw new ApplicationError(
                'conflict',
                `Cannot update retirement schedule for storage instance "${targetId}" in state "${target.state}"`,
              );
            }
            if (target.cleanupPending === true) {
              throw new ApplicationError(
                'conflict',
                `Cannot update retirement schedule for storage instance "${targetId}" while cleanup is in progress`,
              );
            }

            const effectiveRetainPermanently =
              opts.retainPermanently !== undefined
                ? opts.retainPermanently
                : opts.retainHours !== undefined
                  ? false
                  : target.retainPermanently === true;
            const effectiveRetainHours = effectiveRetainPermanently
              ? undefined
              : (opts.retainHours ??
                Math.max(1, target.retainHours ?? defaultStorageRetirementSchedule.retainHours));

            if (target.state === 'retired') {
              if (opts.delayHours !== undefined) {
                throw new ApplicationError(
                  'conflict',
                  `Storage instance "${targetId}" is already detached from dual-write`,
                );
              }
              const updated: StorageInstanceRecord = {
                ...omitRetentionScheduleFields(target),
                state: 'retired',
                ...(effectiveRetainPermanently
                  ? { retainPermanently: true }
                  : {
                      retainHours: effectiveRetainHours!,
                      cleanupAt: timestampMs + effectiveRetainHours! * HOUR_MS,
                    }),
                updatedAt: mutatedAt,
              };
              const nextInstances = layout.instances.slice();
              nextInstances[index] = updated;
              return {
                layout: {
                  ...layout,
                  ...withOptionalReceipt(layout, opts.operationReceipt, mutatedAt),
                  instances: nextInstances,
                },
                result: { immediateDetach: false as const, record: updated },
              };
            }

            if (opts.delayHours === 0) {
              const updated: StorageInstanceRecord = {
                ...omitRetentionScheduleFields(target),
                state: 'retiring',
                retireAt: timestampMs,
                ...(effectiveRetainPermanently
                  ? { retainPermanently: true }
                  : {
                      retainHours: effectiveRetainHours!,
                      cleanupAt: timestampMs + effectiveRetainHours! * HOUR_MS,
                    }),
                updatedAt: mutatedAt,
              };
              const nextInstances = layout.instances.slice();
              nextInstances[index] = updated;
              const { pendingPrimaryStorageId, ...layoutRest } = layout;
              return {
                layout: {
                  ...layoutRest,
                  ...(pendingPrimaryStorageId && pendingPrimaryStorageId !== targetId
                    ? { pendingPrimaryStorageId }
                    : {}),
                  instances: nextInstances,
                },
                result: {
                  immediateDetach: true as const,
                  record: updated,
                  effectiveRetainPermanently,
                  ...(effectiveRetainHours !== undefined ? { effectiveRetainHours } : {}),
                },
              };
            }

            let updated: StorageInstanceRecord;
            if (opts.delayHours !== undefined && opts.delayHours > 0) {
              const retireAt = timestampMs + opts.delayHours * HOUR_MS;
              updated = {
                ...omitRetentionScheduleFields(target),
                state: target.state,
                retireAt,
                ...(effectiveRetainPermanently
                  ? { retainPermanently: true }
                  : {
                      retainHours: effectiveRetainHours!,
                      cleanupAt: retireAt + effectiveRetainHours! * HOUR_MS,
                    }),
                updatedAt: mutatedAt,
              };
            } else {
              const baseRetireAt = target.retireAt ?? timestampMs;
              updated = {
                ...omitRetentionScheduleFields(target),
                state: target.state,
                ...(effectiveRetainPermanently
                  ? { retainPermanently: true }
                  : {
                      retainHours: effectiveRetainHours!,
                      cleanupAt: baseRetireAt + effectiveRetainHours! * HOUR_MS,
                    }),
                updatedAt: mutatedAt,
              };
            }

            const nextInstances = layout.instances.slice();
            nextInstances[index] = updated;
            return {
              layout: {
                ...layout,
                ...withOptionalReceipt(layout, opts.operationReceipt, mutatedAt),
                instances: nextInstances,
              },
              result: { immediateDetach: false as const, record: updated },
            };
          },
        );

        if (!plan.immediateDetach) {
          return plan.record;
        }

        await detachBackend(targetId);

        return finalizeDetachedRetirement(
          targetId,
          timestampMs,
          plan.effectiveRetainPermanently,
          plan.effectiveRetainHours,
          opts.operationReceipt,
          false,
        );
      });
    },

    async executeDueRetirements(now?: number): Promise<readonly StorageInstanceRecord[]> {
      if (topology.isClosed) return [];
      const timestampMs = now ?? nowMs();
      const layout = topology.getLayout();
      const dueDetachIds = layout.instances
        .filter(
          (instance) =>
            instance.id !== layout.primaryStorageId &&
            (instance.state === 'active' ||
              instance.state === 'retiring' ||
              instance.state === 'needs_rebuild') &&
            instance.retireAt !== undefined &&
            timestampMs >= instance.retireAt,
        )
        .map((instance) => instance.id);

      const processed: StorageInstanceRecord[] = [];
      for (const candidateId of dueDetachIds) {
        if (topology.isClosed) break;
        const record = await topology.runLifecycle(async () => {
          if (topology.isClosed) return null;
          const currentSnapshot = topology.getLayout();
          const currentTarget = currentSnapshot.instances.find((item) => item.id === candidateId);
          if (
            !currentTarget ||
            currentTarget.id === currentSnapshot.primaryStorageId ||
            (currentTarget.state !== 'active' &&
              currentTarget.state !== 'retiring' &&
              currentTarget.state !== 'needs_rebuild') ||
            currentTarget.retireAt === undefined ||
            timestampMs < currentTarget.retireAt
          ) {
            return null;
          }

          const reserved = await topology.mutateLayout<{
            readonly proceed: boolean;
            readonly retainPermanently: boolean;
            readonly retainHours?: number;
          }>(null, (current, mutatedAt) => {
            const index = current.instances.findIndex((item) => item.id === candidateId);
            if (index === -1) {
              return { layout: current, result: { proceed: false, retainPermanently: false } };
            }
            const target = current.instances[index]!;
            if (
              target.id === current.primaryStorageId ||
              (target.state !== 'active' &&
                target.state !== 'retiring' &&
                target.state !== 'needs_rebuild') ||
              target.retireAt === undefined ||
              timestampMs < target.retireAt
            ) {
              return { layout: current, result: { proceed: false, retainPermanently: false } };
            }
            const retainPermanently = target.retainPermanently === true;
            const retainHours = retainPermanently
              ? undefined
              : Math.max(1, target.retainHours ?? defaultStorageRetirementSchedule.retainHours);
            const updated: StorageInstanceRecord = {
              ...omitRetentionScheduleFields(target),
              state: 'retiring',
              retireAt: target.retireAt,
              ...(retainPermanently
                ? { retainPermanently: true }
                : { cleanupAt: timestampMs + retainHours! * HOUR_MS, retainHours: retainHours! }),
              updatedAt: mutatedAt,
            };
            const nextInstances = current.instances.slice();
            nextInstances[index] = updated;
            const { pendingPrimaryStorageId, ...layoutRest } = current;
            return {
              layout: {
                ...layoutRest,
                ...(pendingPrimaryStorageId && pendingPrimaryStorageId !== target.id
                  ? { pendingPrimaryStorageId }
                  : {}),
                instances: nextInstances,
              },
              result: {
                proceed: true,
                retainPermanently,
                ...(retainHours !== undefined ? { retainHours } : {}),
              },
            };
          });

          if (!reserved.proceed) {
            return null;
          }

          await detachBackend(candidateId);

          // Measure retention window from actual detachment time, never from an earlier scheduled retireAt.
          return finalizeDetachedRetirement(
            candidateId,
            timestampMs,
            reserved.retainPermanently,
            reserved.retainHours,
            undefined,
            true,
          );
        });
        if (record) processed.push(record);
      }

      // Step 2: Automatically clean up retired instances whose retention window has elapsed.
      // Outer loop intentionally does NOT hold topology.runLifecycle because cleanupRetiredInstance acquires it.
      if (topology.isClosed) return processed;
      const postDetachLayout = topology.getLayout();
      const dueCleanup = postDetachLayout.instances.filter(
        (instance) =>
          instance.id !== postDetachLayout.primaryStorageId &&
          instance.state === 'retired' &&
          instance.cleanupPending !== true &&
          instance.retainPermanently !== true &&
          instance.cleanupAt !== undefined &&
          timestampMs >= instance.cleanupAt &&
          !instance.cleanupBlockedReason &&
          !isBackendDrainPending(instance.id),
      );
      for (const candidate of dueCleanup) {
        if (topology.isClosed) break;
        try {
          const outcome = await this.cleanupRetiredInstance(candidate.id, { now: timestampMs });
          processed.push(outcome.instance);
        } catch (error) {
          if (error instanceof StorageClosedError) break;
          // Concurrent state transition or transient error: leave for next reconciliation pass.
        }
      }

      return processed;
    },

    async cleanupRetiredInstance(
      targetId: string,
      opts: CleanupRetiredInstanceOptions = {},
    ): Promise<CleanupRetiredInstanceResult> {
      const timestampMs = opts.now ?? nowMs();

      type CleanupPreparation =
        | { readonly kind: 'metadata_cleaned'; readonly instance: StorageInstanceRecord }
        | {
            readonly kind: 'blocked';
            readonly reason: string;
            readonly instance: StorageInstanceRecord;
          }
        | {
            readonly kind: 'reserved';
            readonly proofKind: 'directory' | 'file';
            readonly targetPath: string;
            readonly expectedFileKey: string;
            readonly capturedAt: string;
            readonly activeProtectedPaths: readonly string[];
          };

      return topology.runLifecycle(async () => {
        assertNotClosed();

        // Step 1: Enforce CAS and reserve cleanupPending BEFORE performing any disk deletion.
        const preparation = await topology.mutateLayout<CleanupPreparation>(
          opts.expectedRevision ?? null,
          (current, mutatedAt) => {
            if (targetId === current.primaryStorageId) {
              throw new ApplicationError(
                'conflict',
                `Cannot clean up active primary storage instance "${targetId}"`,
              );
            }
            const index = current.instances.findIndex((item) => item.id === targetId);
            if (index === -1) {
              throw new ApplicationError('not_found', `Storage instance "${targetId}" not found`);
            }
            const target = current.instances[index]!;
            if (target.state !== 'retired') {
              throw new ApplicationError(
                'conflict',
                `Storage instance "${targetId}" must be in "retired" state before cleanup (current: "${target.state}")`,
              );
            }
            if (target.cleanupPending === true) {
              throw new ApplicationError(
                'conflict',
                `Storage instance "${targetId}" cleanup is already in progress`,
              );
            }
            if (target.retainPermanently === true) {
              throw new ApplicationError(
                'conflict',
                `Storage instance "${targetId}" is configured to retain files permanently`,
              );
            }
            if (target.cleanupAt !== undefined && timestampMs < target.cleanupAt) {
              throw new ApplicationError(
                'conflict',
                `Storage instance "${targetId}" retention period has not elapsed until ${new Date(target.cleanupAt).toISOString()}`,
              );
            }

            // Unowned or remote instances only permit metadata-only transition to 'cleaned' (never touch disk).
            if (!hasDiskCleanupAuthorization(target)) {
              const cleanedInstance: StorageInstanceRecord = {
                ...omitCleanupTransientFields(target),
                state: 'cleaned',
                updatedAt: mutatedAt,
              };
              const nextInstances = current.instances.slice();
              nextInstances[index] = cleanedInstance;
              return {
                layout: {
                  ...current,
                  ...withOptionalReceipt(current, opts.operationReceipt, mutatedAt),
                  instances: nextInstances,
                },
                result: { kind: 'metadata_cleaned' as const, instance: cleanedInstance },
              };
            }

            // Defer destructive disk cleanup until any quarantined peer write and deferred backend.close() finish.
            // Never wait under topology.runLifecycle so unrelated control-plane operations stay responsive.
            if (isBackendDrainPending(targetId)) {
              throw new ApplicationError(
                'conflict',
                `Storage instance "${targetId}" cannot be cleaned while its detached backend is still draining or closing`,
              );
            }

            // Owned local instance without a persisted cleanupProof cannot authorize disk deletion.
            const proof = target.cleanupProof;
            if (!proof || !proof.targetPath || !proof.fileKey) {
              const reason = 'missing_file_key';
              const blockedInstance: StorageInstanceRecord = {
                ...omitCleanupTransientFields(target),
                cleanupBlockedReason: reason,
                updatedAt: mutatedAt,
              };
              const nextInstances = current.instances.slice();
              nextInstances[index] = blockedInstance;
              return {
                layout: { ...current, instances: nextInstances },
                result: { kind: 'blocked' as const, reason, instance: blockedInstance },
              };
            }

            const reservedInstance: StorageInstanceRecord = {
              ...omitCleanupTransientFields(target),
              cleanupPending: true,
              updatedAt: mutatedAt,
            };
            const nextInstances = current.instances.slice();
            nextInstances[index] = reservedInstance;
            const activeProtectedPaths = collectActiveProtectedPaths(
              current,
              targetId,
              resolvePath,
            );
            return {
              layout: { ...current, instances: nextInstances },
              result: {
                kind: 'reserved' as const,
                proofKind: proof.kind ?? 'directory',
                targetPath: proof.targetPath,
                expectedFileKey: proof.fileKey,
                capturedAt: proof.capturedAt,
                activeProtectedPaths,
              },
            };
          },
        );

        if (preparation.kind === 'metadata_cleaned') {
          return { status: 'cleaned', instance: preparation.instance };
        }
        if (preparation.kind === 'blocked') {
          return {
            status: 'blocked',
            reason: preparation.reason,
            instance: preparation.instance,
          };
        }

        // Step 2: Execute verified disk cleanup only after cleanupPending was durably reserved under CAS.
        let outcome: {
          readonly status: 'cleaned' | 'missing' | 'blocked';
          readonly reason?: string;
        };
        try {
          outcome =
            preparation.proofKind === 'file'
              ? await verifyAndCleanupPrivateFile({
                  targetPath: preparation.targetPath,
                  expectedFileKey: preparation.expectedFileKey,
                  capturedAt: preparation.capturedAt,
                  activeProtectedPaths: preparation.activeProtectedPaths,
                })
              : await verifyAndCleanupPrivateDirectory({
                  targetPath: preparation.targetPath,
                  expectedFileKey: preparation.expectedFileKey,
                  capturedAt: preparation.capturedAt,
                  activeProtectedPaths: preparation.activeProtectedPaths,
                });
        } catch (error) {
          if ((error as NodeJS.ErrnoException)?.code === 'ENOENT') {
            outcome = { status: 'missing' };
          } else {
            const reason = error instanceof Error ? error.message : String(error);
            outcome = { status: 'blocked', reason: reason || 'cleanup_failed' };
          }
        }

        if (outcome.status === 'blocked') {
          const reason = outcome.reason ?? 'cleanup_blocked';
          const blockedInstance = await topology.mutateLayout(null, (current, mutatedAt) => {
            const index = current.instances.findIndex((item) => item.id === targetId);
            if (index === -1) {
              throw new ApplicationError('not_found', `Storage instance "${targetId}" not found`);
            }
            const updated: StorageInstanceRecord = {
              ...omitCleanupTransientFields(current.instances[index]!),
              cleanupBlockedReason: reason,
              updatedAt: mutatedAt,
            };
            const nextInstances = current.instances.slice();
            nextInstances[index] = updated;
            return {
              layout: { ...current, instances: nextInstances },
              result: updated,
            };
          });
          return { status: 'blocked', reason, instance: blockedInstance };
        }

        const cleanedInstance = await topology.mutateLayout(null, (current, mutatedAt) => {
          const index = current.instances.findIndex((item) => item.id === targetId);
          if (index === -1) {
            throw new ApplicationError('not_found', `Storage instance "${targetId}" not found`);
          }
          const updated: StorageInstanceRecord = {
            ...omitCleanupTransientFields(current.instances[index]!),
            state: 'cleaned',
            updatedAt: mutatedAt,
          };
          const nextInstances = current.instances.slice();
          nextInstances[index] = updated;
          return {
            layout: {
              ...current,
              ...withOptionalReceipt(current, opts.operationReceipt, mutatedAt),
              instances: nextInstances,
            },
            result: updated,
          };
        });
        return { status: outcome.status, instance: cleanedInstance };
      });
    },

    async dismissCleaned(targetId: string, opts: DismissCleanedOptions = {}): Promise<void> {
      await topology.runLifecycle(async () => {
        assertNotClosed();
        await topology.mutateLayout(opts.expectedRevision ?? null, (current, mutatedAt) => {
          if (targetId === current.primaryStorageId) {
            throw new ApplicationError(
              'conflict',
              `Cannot dismiss active primary storage instance "${targetId}"`,
            );
          }
          const index = current.instances.findIndex((item) => item.id === targetId);
          if (index === -1) {
            throw new ApplicationError('not_found', `Storage instance "${targetId}" not found`);
          }
          if (current.instances[index]!.state !== 'cleaned') {
            throw new ApplicationError(
              'conflict',
              `Storage instance "${targetId}" must be "cleaned" before dismissal`,
            );
          }
          const nextInstances = current.instances.filter((item) => item.id !== targetId);
          const { pendingPrimaryStorageId, ...rest } = current;
          return {
            layout: {
              ...rest,
              ...(pendingPrimaryStorageId && pendingPrimaryStorageId !== targetId
                ? { pendingPrimaryStorageId }
                : {}),
              ...withOptionalReceipt(current, opts.operationReceipt, mutatedAt),
              instances: nextInstances,
            },
            result: undefined,
          };
        });
      });
    },

    isBackendDrainPending,
  };
}
