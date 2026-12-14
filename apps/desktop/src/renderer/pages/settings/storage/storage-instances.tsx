import { useCallback, useEffect, useRef, useState } from 'react';
import type {
  StorageFormatView,
  StorageInstancesCommand,
  StorageInstancesResult,
  StorageInstancesSnapshot,
  StorageInstanceView,
} from '@hi-harness/contracts';
import { desktopIdentity } from '../../../host/account-client.js';
import { desktopBridge, installedWindows, windowsRequest } from '../../../host/desktop-bridge.js';
import { desktopLanguage, t, useDesktopLanguage } from '../../../i18n/locale.js';
import { Icon } from '../../../ui/components.js';
import { LoadingLabel } from '../../../ui/loading.js';
import { FeedbackToast } from '../../../ui/result-toast.js';
import { SettingsFormDialog } from '../settings-form-dialog.js';

type StatusChip = {
  label: string;
  tone: 'primary' | 'success' | 'info' | 'warning' | 'danger' | 'neutral';
};

type ScheduleDialogState = {
  instance: StorageInstanceView;
  delayHours: string;
  retainHours: string;
  retainPermanently: boolean;
};

function extractErrorCode(error: unknown): string {
  if (typeof error === 'string') return error;
  if (error instanceof Error) return error.message;
  if (error && typeof error === 'object' && 'message' in error && typeof error.message === 'string')
    return error.message;
  return '';
}

function isStorageUnmanagedError(error: unknown): boolean {
  const code = extractErrorCode(error);
  return code === 'unavailable' || code.includes('storage_not_managed');
}

async function requestStorageInstances(
  command: StorageInstancesCommand,
): Promise<StorageInstancesResult> {
  const input = {
    method: 'storageInstances' as const,
    identity: desktopIdentity(),
    command,
  };
  const bridge = desktopBridge();
  if (installedWindows()) {
    const response = await windowsRequest('storageInstances', JSON.stringify(input));
    if (response === null) throw new Error('invalid_response');
    return JSON.parse(response) as StorageInstancesResult;
  }
  if (!bridge) throw new Error('storage_not_managed');
  return (await bridge.postMessage(input)) as StorageInstancesResult;
}

async function openStorageDirectory(directoryPath: string): Promise<'opened' | 'copied'> {
  const bridge = desktopBridge();
  if (bridge) {
    await bridge.postMessage({
      method: 'openLocalFile',
      identity: desktopIdentity(),
      path: directoryPath,
    });
    return 'opened';
  }
  await navigator.clipboard.writeText(directoryPath);
  return 'copied';
}

function formatBytes(bytes: number): string {
  if (bytes >= 1024 ** 3) return `${(bytes / 1024 ** 3).toFixed(2)} GiB`;
  if (bytes >= 1024 ** 2) return `${(bytes / 1024 ** 2).toFixed(1)} MiB`;
  if (bytes >= 1024) return `${Math.round(bytes / 1024)} KiB`;
  return `${bytes} B`;
}

function formatDisplayName(
  instance: Pick<StorageInstanceView, 'format' | 'formatVersion'>,
  formats: readonly StorageFormatView[],
): string {
  const matched = formats.find(
    (item) => item.format === instance.format && item.formatVersion === instance.formatVersion,
  );
  if (matched) return matched.displayName;
  if (instance.format === 'sqlite') return `SQLite v${instance.formatVersion}`;
  return `${instance.format} v${instance.formatVersion}`;
}

function instanceDisplayName(instance: Pick<StorageInstanceView, 'id' | 'name'>): string {
  return instance.name || instance.id;
}

function formatTimestamp(ms: number): string {
  return new Intl.DateTimeFormat(desktopLanguage(), {
    dateStyle: 'medium',
    timeStyle: 'short',
  }).format(new Date(ms));
}

function parseInteger(raw: string, min: number): number | null {
  const trimmed = raw.trim();
  if (!/^\d+$/.test(trimmed)) return null;
  const value = Number(trimmed);
  if (!Number.isSafeInteger(value) || value < min) return null;
  return value;
}

function defaultDelayHoursInput(instance: StorageInstanceView): string {
  if (instance.retireAt === undefined) return '24';
  const remainingMs = instance.retireAt - Date.now();
  return String(Math.max(0, Math.ceil(remainingMs / (60 * 60 * 1000))));
}

function defaultRetainHoursInput(instance: StorageInstanceView): string {
  return String(Math.max(1, instance.retainHours ?? 72));
}

function instanceStatusChip(instance: StorageInstanceView): StatusChip | null {
  if (instance.isPrimary) return null;
  switch (instance.state) {
    case 'active':
      if (instance.peerStatus === 'catching_up') {
        return { label: t('settings.storageInstances.statusCatchingUp'), tone: 'info' };
      }
      if (instance.peerStatus === 'failed') {
        return { label: t('settings.storageInstances.statusNeedsRebuild'), tone: 'danger' };
      }
      return { label: t('settings.storageInstances.statusDualWriting'), tone: 'success' };
    case 'retiring':
      return { label: t('settings.storageInstances.statusDualWriting'), tone: 'warning' };
    case 'retired':
      return instance.retainPermanently
        ? { label: t('settings.storageInstances.statusRetainedPermanently'), tone: 'info' }
        : { label: t('settings.storageInstances.statusRetained'), tone: 'warning' };
    case 'needs_rebuild':
      return { label: t('settings.storageInstances.statusNeedsRebuild'), tone: 'danger' };
    case 'cleaned':
      return { label: t('settings.storageInstances.statusCleaned'), tone: 'neutral' };
    case 'provisioning':
      return { label: t('settings.storageInstances.statusProvisioning'), tone: 'info' };
    case 'syncing':
      return { label: t('settings.storageInstances.statusCatchingUp'), tone: 'info' };
  }
}

export function StorageInstancesSection({ active }: { active: boolean }) {
  useDesktopLanguage();
  const [snapshot, setSnapshot] = useState<StorageInstancesSnapshot>();
  const [unavailable, setUnavailable] = useState(false);
  const [loading, setLoading] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  const [switchTarget, setSwitchTarget] = useState<StorageInstanceView>();
  const [scheduleDialog, setScheduleDialog] = useState<ScheduleDialogState>();
  const [cleanupTarget, setCleanupTarget] = useState<StorageInstanceView>();
  const mounted = useRef(true);
  const inFlight = useRef(false);
  const awaitingRestart = useRef(false);
  const pendingRestartEvent = useRef<string | undefined>(undefined);
  const flushRestartEvent = () => {
    const status = pendingRestartEvent.current;
    pendingRestartEvent.current = undefined;
    if (status && mounted.current)
      window.dispatchEvent(new CustomEvent('hh-storage-restart', { detail: { status } }));
  };

  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);

  const loadSnapshot = useCallback(async (clearFeedback = true) => {
    if (inFlight.current) return;
    inFlight.current = true;
    setLoading(true);
    if (clearFeedback) {
      setError('');
      setNotice('');
    }
    try {
      const result = await requestStorageInstances({ action: 'list' });
      if (!mounted.current) return;
      setSnapshot(result.snapshot);
      setUnavailable(false);
    } catch (caught) {
      if (!mounted.current) return;
      if (isStorageUnmanagedError(caught)) {
        setUnavailable(true);
      } else {
        setError(t('settings.storageInstances.loadError'));
      }
    } finally {
      inFlight.current = false;
      if (mounted.current) setLoading(false);
      flushRestartEvent();
    }
  }, []);

  useEffect(() => {
    if (active && !snapshot && !unavailable) void loadSnapshot();
  }, [active, snapshot, unavailable, loadSnapshot]);

  useEffect(() => {
    const onStorageRestart = (event: Event) => {
      const status = (event as CustomEvent<{ status?: string }>).detail?.status;
      if (status !== 'ready' && status !== 'recovered') return;
      if (inFlight.current) {
        pendingRestartEvent.current = status;
        return;
      }
      const wasAwaiting = awaitingRestart.current;
      awaitingRestart.current = false;
      if (status === 'recovered') {
        setNotice('');
        setError(t('settings.storageInstances.restartRecoveredError'));
      } else if (wasAwaiting) {
        setError('');
        setNotice(t('settings.storageInstances.restartCompleted'));
      }
      void loadSnapshot(false);
    };
    window.addEventListener('hh-storage-restart', onStorageRestart);
    return () => window.removeEventListener('hh-storage-restart', onStorageRestart);
  }, [loadSnapshot]);

  const runMutation = useCallback(
    async (
      command: Exclude<StorageInstancesCommand, { action: 'list' }>,
      successMessage: (result: StorageInstancesResult) => string,
    ): Promise<boolean> => {
      if (inFlight.current) return false;
      inFlight.current = true;
      setBusy(true);
      setError('');
      setNotice('');
      try {
        const result = await requestStorageInstances(command);
        if (!mounted.current) return false;
        if (result.restartRequired) awaitingRestart.current = true;
        setSnapshot(result.snapshot);
        setNotice(successMessage(result));
        return true;
      } catch (caught) {
        if (!mounted.current) return false;
        const code = extractErrorCode(caught);
        if (code.includes('identity_changed')) {
          setError(t('settings.storageInstances.actionFailed'));
        } else if (code.includes('conflict')) {
          setError(t('settings.storageInstances.conflictError'));
          try {
            const refreshed = await requestStorageInstances({ action: 'list' });
            if (mounted.current) setSnapshot(refreshed.snapshot);
          } catch {
            // Keep the conflict notice visible if refresh also fails.
          }
        } else if (code.includes('forbidden')) {
          setError(t('settings.storageInstances.forbiddenError'));
        } else if (isStorageUnmanagedError(caught)) {
          setUnavailable(true);
        } else {
          setError(t('settings.storageInstances.actionFailed'));
        }
        return false;
      } finally {
        inFlight.current = false;
        if (mounted.current) setBusy(false);
        flushRestartEvent();
      }
    },
    [],
  );

  const handleOpenFolder = useCallback(async (directoryPath: string) => {
    setError('');
    setNotice('');
    try {
      const outcome = await openStorageDirectory(directoryPath);
      if (mounted.current && outcome === 'copied') {
        setNotice(t('settings.storageInstances.folderCopied'));
      }
    } catch {
      if (mounted.current) {
        setError(t('settings.storageInstances.openFolderFailed'));
      }
    }
  }, []);

  if (unavailable) return null;

  const scheduleShowsDelay =
    scheduleDialog !== undefined &&
    (scheduleDialog.instance.state === 'active' ||
      scheduleDialog.instance.state === 'retiring' ||
      scheduleDialog.instance.state === 'needs_rebuild');
  const parsedDelayHours =
    scheduleDialog && scheduleShowsDelay ? parseInteger(scheduleDialog.delayHours, 0) : null;
  const parsedRetainHours =
    scheduleDialog && !scheduleDialog.retainPermanently
      ? parseInteger(scheduleDialog.retainHours, 1)
      : null;
  const delayInvalid = scheduleShowsDelay && parsedDelayHours === null;
  const retainInvalid =
    scheduleDialog !== undefined && !scheduleDialog.retainPermanently && parsedRetainHours === null;
  const stopDualWriteLabel = !scheduleDialog
    ? t('settings.storageInstances.stopDualWriteNow')
    : scheduleDialog.retainPermanently
      ? t('settings.storageInstances.stopDualWriteNowPermanent')
      : parsedRetainHours !== null
        ? t('settings.storageInstances.stopDualWriteNowWithHours', { hours: parsedRetainHours })
        : t('settings.storageInstances.stopDualWriteNow');

  return (
    <>
      <section
        className="storage-instances grouped-settings"
        aria-labelledby="storage-instances-title"
      >
        <div className="settings-group">
          <div className="storage-cleanup-heading">
            <h3 id="storage-instances-title">{t('settings.storageInstances.title')}</h3>
            <button
              type="button"
              className="storage-cleanup-action"
              disabled={loading || busy}
              onClick={() => void loadSnapshot()}
            >
              {loading && !snapshot ? (
                <LoadingLabel>{t('settings.storageInstances.loading')}</LoadingLabel>
              ) : (
                t('settings.storageInstances.refresh')
              )}
            </button>
          </div>
          {loading && !snapshot && (
            <p className="storage-instances-empty" role="status">
              <LoadingLabel>{t('settings.storageInstances.loading')}</LoadingLabel>
            </p>
          )}
          {snapshot && snapshot.instances.length === 0 && (
            <p className="storage-instances-empty">{t('settings.storageInstances.empty')}</p>
          )}
          {snapshot?.instances.map((instance) => {
            const formatLabel = formatDisplayName(instance, snapshot.formats);
            const nameLabel = instanceDisplayName(instance);
            const statusChip = instanceStatusChip(instance);
            const showRetireAt =
              instance.retireAt !== undefined &&
              (instance.state === 'active' || instance.state === 'retiring');
            const showPermanentRetention =
              instance.retainPermanently === true &&
              (instance.state === 'active' ||
                instance.state === 'retiring' ||
                instance.state === 'retired' ||
                instance.state === 'needs_rebuild');
            const showCleanupAt =
              !showPermanentRetention &&
              instance.cleanupAt !== undefined &&
              (instance.state === 'active' ||
                instance.state === 'retiring' ||
                instance.state === 'retired' ||
                instance.state === 'needs_rebuild');
            const canSwitchPrimary =
              !instance.isPrimary &&
              instance.type !== 'auxiliary' &&
              instance.actions.includes('requestPrimary');
            const canOpenFolder =
              Boolean(instance.directoryPath) && !instance.isRemote && instance.state !== 'cleaned';
            const canUpdateSchedule =
              !instance.isPrimary && instance.actions.includes('updateSchedule');
            const canCleanup =
              instance.retainPermanently !== true && instance.actions.includes('cleanup');
            const canDismiss = instance.actions.includes('dismissCleaned');
            const hasHeaderActions = canSwitchPrimary || canOpenFolder || canDismiss;
            const hasSecondaryActions = canUpdateSchedule || canCleanup;
            return (
              <div className="storage-instance-row" key={instance.id}>
                <div className="storage-instance-top">
                  <div className="storage-instance-header">
                    <strong className="storage-instance-name">{nameLabel}</strong>
                    <div className="storage-instance-chips">
                      {instance.isPrimary && (
                        <span className="storage-instance-chip" data-tone="primary">
                          {t('settings.storageInstances.badgePrimary')}
                        </span>
                      )}
                      {instance.type === 'auxiliary' && (
                        <span className="storage-instance-chip" data-tone="neutral">
                          {t('settings.storageInstances.badgeAuxiliary')}
                        </span>
                      )}
                      {snapshot.pendingPrimaryStorageId === instance.id && (
                        <span className="storage-instance-chip" data-tone="warning">
                          {t('settings.storageInstances.badgePendingPrimary')}
                        </span>
                      )}
                      {statusChip && (
                        <span className="storage-instance-chip" data-tone={statusChip.tone}>
                          {statusChip.label}
                        </span>
                      )}
                    </div>
                  </div>
                  {hasHeaderActions && (
                    <div className="storage-instance-head-actions">
                      {canSwitchPrimary && (
                        <button
                          type="button"
                          className="storage-cleanup-action"
                          aria-haspopup="dialog"
                          disabled={busy}
                          onClick={() => setSwitchTarget(instance)}
                        >
                          {instance.onlinePrimaryAvailable
                            ? t('settings.storageInstances.switchPrimaryOnline')
                            : t('settings.storageInstances.switchPrimaryOffline')}
                        </button>
                      )}
                      {canOpenFolder && (
                        <button
                          type="button"
                          className="storage-cleanup-action storage-instance-folder-action"
                          title={t('settings.storageInstances.openFolder')}
                          aria-label={t('settings.storageInstances.openFolder')}
                          disabled={busy}
                          onClick={() => void handleOpenFolder(instance.directoryPath!)}
                        >
                          <Icon name="folder" />
                        </button>
                      )}
                      {canDismiss && (
                        <button
                          type="button"
                          className="storage-cleanup-action"
                          disabled={busy}
                          onClick={() =>
                            void runMutation(
                              {
                                action: 'dismissCleaned',
                                operationId: crypto.randomUUID(),
                                expectedRevision: snapshot.configRevision,
                                targetId: instance.id,
                              },
                              () => t('settings.storageInstances.dismissedNotice'),
                            )
                          }
                        >
                          {t('settings.storageInstances.dismissAction')}
                        </button>
                      )}
                    </div>
                  )}
                </div>
                <div className="storage-instance-info">
                  <div className="storage-instance-stats">
                    <span>{formatLabel}</span>
                    {instance.stats && (
                      <>
                        <span className="storage-instance-sep" aria-hidden="true">
                          ·
                        </span>
                        <span>
                          {t('settings.storageInstances.statsDatabases', {
                            count: instance.stats.databaseCount,
                          })}
                        </span>
                        <span className="storage-instance-sep" aria-hidden="true">
                          ·
                        </span>
                        <span>
                          {t('settings.storageInstances.statsTables', {
                            count: instance.stats.tableCount,
                          })}
                        </span>
                        <span className="storage-instance-sep" aria-hidden="true">
                          ·
                        </span>
                        <span>
                          {t('settings.storageInstances.statsSize', {
                            size: formatBytes(instance.stats.totalBytes),
                          })}
                        </span>
                      </>
                    )}
                  </div>
                  {showRetireAt && (
                    <p className="storage-instance-meta">
                      {t('settings.storageInstances.dualWriteUntil', {
                        date: formatTimestamp(instance.retireAt!),
                      })}
                    </p>
                  )}
                  {showPermanentRetention && (
                    <p className="storage-instance-meta">
                      {t('settings.storageInstances.retainedPermanently')}
                    </p>
                  )}
                  {showCleanupAt && (
                    <p className="storage-instance-meta">
                      {t('settings.storageInstances.scheduledCleanup', {
                        date: formatTimestamp(instance.cleanupAt!),
                      })}
                    </p>
                  )}
                  {instance.cleanupBlockedReason && (
                    <p className="storage-instance-meta storage-instance-warning">
                      {t('settings.storageInstances.cleanupBlocked', {
                        reason: instance.cleanupBlockedReason,
                      })}
                    </p>
                  )}
                </div>
                {hasSecondaryActions && (
                  <div className="storage-instance-actions">
                    {canUpdateSchedule && (
                      <button
                        type="button"
                        className="storage-cleanup-action"
                        aria-haspopup="dialog"
                        disabled={busy}
                        onClick={() =>
                          setScheduleDialog({
                            instance,
                            delayHours: defaultDelayHoursInput(instance),
                            retainHours: defaultRetainHoursInput(instance),
                            retainPermanently: Boolean(instance.retainPermanently),
                          })
                        }
                      >
                        {instance.state === 'retired'
                          ? t('settings.storageInstances.adjustCleanupSchedule')
                          : t('settings.storageInstances.adjustSchedule')}
                      </button>
                    )}
                    {canCleanup && (
                      <button
                        type="button"
                        className="storage-cleanup-action"
                        aria-haspopup="dialog"
                        disabled={busy}
                        onClick={() => setCleanupTarget(instance)}
                      >
                        {t('settings.storageInstances.cleanupAction')}
                      </button>
                    )}
                  </div>
                )}
              </div>
            );
          })}
        </div>
      </section>
      {notice && <FeedbackToast onDismiss={() => setNotice('')}>{notice}</FeedbackToast>}
      {error && (
        <FeedbackToast tone="danger" onDismiss={() => setError('')}>
          {error}
        </FeedbackToast>
      )}

      {switchTarget && snapshot && (
        <SettingsFormDialog
          title={t('settings.storageInstances.switchPrimaryTitle')}
          onClose={() => setSwitchTarget(undefined)}
          busy={busy}
          submitLabel={
            busy ? (
              <LoadingLabel>{t('settings.storageInstances.switchingPrimary')}</LoadingLabel>
            ) : (
              t('settings.storageInstances.confirmSwitchPrimary')
            )
          }
          onSubmit={async () => {
            const target = switchTarget;
            const online = Boolean(target.onlinePrimaryAvailable);
            const ok = await runMutation(
              {
                action: 'requestPrimary',
                operationId: crypto.randomUUID(),
                expectedRevision: snapshot.configRevision,
                targetId: target.id,
                online,
              },
              (result) =>
                result.restartRequired
                  ? t('settings.storageInstances.restartingForPrimary')
                  : t('settings.storageInstances.switchedPrimary'),
            );
            if (ok) setSwitchTarget(undefined);
          }}
        >
          <p>
            {switchTarget.onlinePrimaryAvailable
              ? t('settings.storageInstances.switchPrimaryOnlineDetail', {
                  name: instanceDisplayName(switchTarget),
                  format: formatDisplayName(switchTarget, snapshot.formats),
                })
              : t('settings.storageInstances.switchPrimaryOfflineDetail', {
                  name: instanceDisplayName(switchTarget),
                  format: formatDisplayName(switchTarget, snapshot.formats),
                })}
          </p>
        </SettingsFormDialog>
      )}

      {scheduleDialog && snapshot && (
        <SettingsFormDialog
          title={
            scheduleShowsDelay
              ? t('settings.storageInstances.scheduleDialogTitle')
              : t('settings.storageInstances.scheduleDialogCleanupTitle')
          }
          description={t('settings.storageInstances.scheduleDialogDescription', {
            name: instanceDisplayName(scheduleDialog.instance),
            format: formatDisplayName(scheduleDialog.instance, snapshot.formats),
          })}
          onClose={() => setScheduleDialog(undefined)}
          busy={busy}
          submitDisabled={delayInvalid || retainInvalid}
          submitLabel={
            busy ? (
              <LoadingLabel>{t('settings.storageInstances.saving')}</LoadingLabel>
            ) : (
              t('settings.storageInstances.saveSchedule')
            )
          }
          leadingAction={
            scheduleShowsDelay ? (
              <button
                type="button"
                className="pill storage-instance-stop-dual-write"
                disabled={busy || retainInvalid}
                onClick={async () => {
                  if (retainInvalid) return;
                  const target = scheduleDialog.instance;
                  const permanent = scheduleDialog.retainPermanently;
                  const ok = await runMutation(
                    {
                      action: 'updateSchedule',
                      operationId: crypto.randomUUID(),
                      expectedRevision: snapshot.configRevision,
                      targetId: target.id,
                      delayHours: 0,
                      ...(permanent
                        ? { retainPermanently: true }
                        : { retainHours: parsedRetainHours! }),
                    },
                    () =>
                      permanent
                        ? t('settings.storageInstances.dualWriteStoppedPermanent')
                        : t('settings.storageInstances.dualWriteStoppedWithHours', {
                            hours: parsedRetainHours!,
                          }),
                  );
                  if (ok) setScheduleDialog(undefined);
                }}
              >
                {stopDualWriteLabel}
              </button>
            ) : undefined
          }
          onSubmit={async () => {
            if (retainInvalid) return;
            if (scheduleShowsDelay && parsedDelayHours === null) return;
            const target = scheduleDialog.instance;
            const permanent = scheduleDialog.retainPermanently;
            const ok = await runMutation(
              {
                action: 'updateSchedule',
                operationId: crypto.randomUUID(),
                expectedRevision: snapshot.configRevision,
                targetId: target.id,
                ...(scheduleShowsDelay && parsedDelayHours !== null
                  ? { delayHours: parsedDelayHours }
                  : {}),
                ...(permanent
                  ? { retainPermanently: true }
                  : { retainHours: parsedRetainHours!, retainPermanently: false }),
              },
              () =>
                scheduleShowsDelay && parsedDelayHours === 0
                  ? permanent
                    ? t('settings.storageInstances.dualWriteStoppedPermanent')
                    : t('settings.storageInstances.dualWriteStoppedWithHours', {
                        hours: parsedRetainHours!,
                      })
                  : t('settings.storageInstances.scheduleUpdated'),
            );
            if (ok) setScheduleDialog(undefined);
          }}
        >
          {scheduleShowsDelay && (
            <label className="settings-form-field">
              <span>{t('settings.storageInstances.delayHoursLabel')}</span>
              <input
                type="number"
                inputMode="numeric"
                min={0}
                step={1}
                value={scheduleDialog.delayHours}
                disabled={busy}
                onChange={(event) =>
                  setScheduleDialog((previous) =>
                    previous ? { ...previous, delayHours: event.target.value } : previous,
                  )
                }
              />
              <small className="storage-instance-field-hint">
                {t('settings.storageInstances.delayHoursHint')}
              </small>
              {delayInvalid && (
                <p role="alert">{t('settings.storageInstances.delayHoursInvalid')}</p>
              )}
            </label>
          )}
          <div className="settings-form-field">
            <div className="storage-instance-field-header">
              <label htmlFor="storage-instance-retain-hours">
                {t('settings.storageInstances.retainHoursLabel')}
              </label>
              <button
                type="button"
                className="storage-instance-permanent-toggle"
                aria-pressed={scheduleDialog.retainPermanently}
                data-active={scheduleDialog.retainPermanently ? 'true' : undefined}
                disabled={busy}
                onClick={() =>
                  setScheduleDialog((previous) =>
                    previous
                      ? { ...previous, retainPermanently: !previous.retainPermanently }
                      : previous,
                  )
                }
              >
                {t('settings.storageInstances.retainPermanentlyToggle')}
              </button>
            </div>
            <input
              id="storage-instance-retain-hours"
              type="number"
              inputMode="numeric"
              min={1}
              step={1}
              value={scheduleDialog.retainHours}
              disabled={busy || scheduleDialog.retainPermanently}
              onChange={(event) =>
                setScheduleDialog((previous) =>
                  previous ? { ...previous, retainHours: event.target.value } : previous,
                )
              }
            />
            <small className="storage-instance-field-hint">
              {scheduleDialog.retainPermanently
                ? t('settings.storageInstances.retainPermanentlyHint')
                : scheduleShowsDelay
                  ? t('settings.storageInstances.retainHoursHint')
                  : t('settings.storageInstances.retainHoursRetiredHint')}
            </small>
            {retainInvalid && (
              <p role="alert">{t('settings.storageInstances.retainHoursInvalid')}</p>
            )}
          </div>
        </SettingsFormDialog>
      )}

      {cleanupTarget && snapshot && (
        <SettingsFormDialog
          title={t('settings.storageInstances.cleanupTitle')}
          onClose={() => setCleanupTarget(undefined)}
          busy={busy}
          submitLabel={
            busy ? (
              <LoadingLabel>{t('settings.storageInstances.cleaning')}</LoadingLabel>
            ) : (
              t('settings.storageInstances.confirmCleanup')
            )
          }
          onSubmit={async () => {
            const target = cleanupTarget;
            const ok = await runMutation(
              {
                action: 'cleanup',
                operationId: crypto.randomUUID(),
                expectedRevision: snapshot.configRevision,
                targetId: target.id,
              },
              () => t('settings.storageInstances.cleanedNotice'),
            );
            if (ok) setCleanupTarget(undefined);
          }}
        >
          <p>
            {t('settings.storageInstances.cleanupDetail', {
              name: instanceDisplayName(cleanupTarget),
              format: formatDisplayName(cleanupTarget, snapshot.formats),
            })}
          </p>
        </SettingsFormDialog>
      )}
    </>
  );
}
