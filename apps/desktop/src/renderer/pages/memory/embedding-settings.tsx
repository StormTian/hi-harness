import { FeedbackToast } from '../../ui/result-toast.js';
import { Input } from '@heroui/react/input';
import { useCallback, useEffect, useState } from 'react';
import type { ReactNode } from 'react';
import type {
  DesktopEmbeddingChange,
  DesktopEmbeddingMode,
  DesktopEmbeddingStatus,
} from '@hi-harness/contracts';
import { memoryClient } from '../../host/chat-client.js';
import { t } from '../../i18n/locale.js';
import { SettingsFieldGroup } from '../settings/settings-field-group.js';
import { SettingsFormDialog } from '../settings/settings-form-dialog.js';
import { UiSelect } from '../../ui/ui-select.js';
import { LoadingLabel } from '../../ui/loading.js';
import { isMissingMemorySettings, MemorySettingsLoadError } from './memory-settings-load.js';

const mib = (bytes: number) => (bytes / 1048576).toFixed(1);

export function EmbeddingSettings({ children }: { children?: ReactNode }) {
  const [status, setStatus] = useState<DesktopEmbeddingStatus | null>();
  const [loadFailed, setLoadFailed] = useState(false);
  const [loadAttempt, setLoadAttempt] = useState(0);
  const [choosing, setChoosing] = useState<'custom' | 'keyword'>();
  const [saving, setSaving] = useState<DesktopEmbeddingChange['mode']>();
  const busy = Boolean(saving);
  const [verified, setVerified] = useState(false);
  const [customValid, setCustomValid] = useState(false);
  const checkCustomForm = useCallback((fields: HTMLFieldSetElement | null) => {
    if (fields) {
      const model = fields.elements.namedItem('model') as HTMLInputElement;
      setCustomValid(Boolean(fields.form?.matches(':valid') && model.value.trim()));
    }
  }, []);
  const [rebuilding, setRebuilding] = useState(false);
  const [error, setError] = useState('');
  const downloading = status?.download?.state === 'downloading';

  useEffect(() => {
    let mounted = true;
    const refresh = () => {
      void memoryClient.embeddingSettings().then(
        (value) => {
          if (!mounted) return;
          setStatus(value);
          setLoadFailed(false);
        },
        (failure: unknown) => {
          if (!mounted) return;
          if (isMissingMemorySettings(failure)) {
            setStatus(null);
            setLoadFailed(false);
          } else {
            setLoadFailed(true);
          }
        },
      );
    };
    const host = window.chrome?.webview;
    const onReady = (event: Event) => {
      if ((event as MessageEvent).data?.embeddingReady) refresh();
    };
    host?.addEventListener('message', onReady);
    refresh();
    const timer = downloading ? window.setInterval(refresh, 1000) : undefined;
    return () => {
      host?.removeEventListener('message', onReady);
      mounted = false;
      if (timer !== undefined) window.clearInterval(timer);
    };
  }, [downloading, loadAttempt]);

  useEffect(() => {
    let mounted = true;
    const refresh = () => {
      void memoryClient.status().then(
        (value) => {
          if (mounted) setRebuilding(value.embedding.state === 'rebuilding');
        },
        () => {},
      );
    };
    refresh();
    const timer = rebuilding ? window.setInterval(refresh, 2000) : undefined;
    return () => {
      mounted = false;
      if (timer !== undefined) window.clearInterval(timer);
    };
  }, [rebuilding, status]);

  async function update(change: DesktopEmbeddingChange) {
    setSaving(change.mode);
    setError('');
    try {
      const updated = await memoryClient.setEmbeddingSettings(change);
      setStatus(updated);
      if (change.mode === 'validate-custom') {
        setVerified(true);
      } else {
        setChoosing(undefined);
      }
    } catch {
      setError(
        t(
          change.mode === 'account'
            ? 'settings.embedding.accountError'
            : change.mode === 'custom' || change.mode === 'validate-custom'
              ? 'settings.embedding.saveError'
              : 'settings.embedding.modeSaveError',
        ),
      );
    } finally {
      setSaving(undefined);
    }
  }

  function choose(value: string) {
    const option = choices.find((item) => item.value === value);
    if (!option || option.value === 'disabled') return;
    setError('');
    setVerified(false);
    switch (option.value) {
      case 'custom':
      case 'keyword':
        setChoosing(option.value);
        break;
      case 'account':
        void update({ mode: 'account', consent: true });
        break;
      case 'local':
      case 'configured':
        void update({ mode: option.value });
        break;
    }
  }

  function closeDialog() {
    setError('');
    setVerified(false);
    setChoosing(undefined);
  }

  function saveCustom(form: HTMLFormElement) {
    const data = new FormData(form);
    const apiKey = String(data.get('apiKey') ?? '').trim();
    return update({
      mode: verified ? 'custom' : 'validate-custom',
      consent: true,
      endpoint: String(data.get('endpoint')).trim(),
      model: String(data.get('model')).trim(),
      dimensions: Number(data.get('dimensions')),
      ...(apiKey ? { apiKey } : {}),
    });
  }

  const enabledModes = status
    ? ([
        ...(status.accountAvailable ? ['account' as const] : []),
        'local',
        'custom',
        'keyword',
        ...(status.configuredAvailable ? ['configured' as const] : []),
      ] as DesktopEmbeddingMode[])
    : [];
  const choices = status
    ? [...new Set([status.selected, ...enabledModes])].map((mode) => ({
        value: mode,
        label: t(`settings.embedding.mode.${mode}`),
        detail:
          mode === 'local' && status.localAvailable && !status.localReady
            ? t('settings.embedding.localDownloadDetail', { size: mib(status.localDownloadBytes) })
            : t(`settings.embedding.detail.${mode}`),
      }))
    : [];
  const activeDetail =
    status?.active === 'account' && status.activeModel
      ? t('settings.embedding.activeOnline', { model: status.activeModel })
      : status?.active === 'custom' && status.activeModel && status.activeEndpoint
        ? t('settings.embedding.activeCustom', {
            model: status.activeModel,
            host: new URL(status.activeEndpoint).host,
          })
        : status && t(`settings.embedding.detail.${status.active}`);
  const selection = saving === 'account' || saving === 'local' ? saving : status?.selected;
  const detail =
    status && selection !== status.active
      ? t('settings.embedding.stillUsing', { mode: t(`settings.embedding.mode.${status.active}`) })
      : activeDetail;
  const accountIssue = selection === 'account' && !saving ? status?.accountCheck : undefined;
  const downloadedBytes = status?.download?.bytes ?? 0;
  const checkingLocal = downloading && downloadedBytes >= (status?.localDownloadBytes ?? Infinity);

  return (
    <SettingsFieldGroup title={t('settings.embedding.title')} cardClassName="memory-settings">
      {children}
      {loadFailed ? (
        <MemorySettingsLoadError
          message={t('settings.embedding.loadError')}
          retry={() => {
            setLoadFailed(false);
            setLoadAttempt((attempt) => attempt + 1);
          }}
        />
      ) : status === null ? (
        <p className="memory-settings-hint" role="status">
          {t('settings.embedding.managementUnavailable')}
        </p>
      ) : status === undefined ? (
        <LoadingLabel>{t('settings.embedding.loadingSettings')}</LoadingLabel>
      ) : null}
      {status && (
        <>
          <div className="memory-settings-row">
            <UiSelect
              label={t('settings.embedding.retrievalMode')}
              {...(detail ? { fieldDescription: detail } : {})}
              value={selection ?? status.selected}
              options={choices}
              selectFromMenuOnly
              disabled={busy || loadFailed || status.active === 'disabled'}
              onChange={choose}
            />
          </div>
          {selection === 'custom' && (
            <div className="memory-settings-actions">
              <button
                type="button"
                className="embedding-action"
                disabled={busy}
                onClick={() => choose('custom')}
              >
                {t('settings.embedding.editCustom')}
              </button>
            </div>
          )}

          {downloading && (
            <div className="embedding-download-row">
              <div className="embedding-download-info">
                <div className="embedding-download-meter-label">
                  <span role="status">
                    {t(
                      checkingLocal
                        ? 'settings.embedding.checkingLocal'
                        : 'settings.embedding.downloadingLocal',
                    )}
                  </span>
                  <span>
                    {mib(downloadedBytes)} / {mib(status.localDownloadBytes)} MiB
                  </span>
                </div>
                <progress
                  aria-label={t('settings.embedding.downloadProgress')}
                  max={status.localDownloadBytes}
                  value={Math.min(downloadedBytes, status.localDownloadBytes)}
                />
              </div>
              <button
                type="button"
                className="embedding-download-cancel"
                disabled={busy || checkingLocal}
                onClick={() => void update({ mode: 'cancel' })}
              >
                {t('settings.embedding.cancelDownload')}
              </button>
            </div>
          )}
          {selection === 'local' && !downloading && status.active !== 'local' && (
            <div className="embedding-download-row">
              {!status.localAvailable ? (
                <FeedbackToast blocking>{t('settings.embedding.localUnsupported')}</FeedbackToast>
              ) : status.download?.state === 'failed' ? (
                <FeedbackToast blocking>{t('settings.embedding.download.failed')}</FeedbackToast>
              ) : (
                <p className="memory-settings-hint" role="status">
                  {t(
                    status.download?.state === 'cancelled'
                      ? 'settings.embedding.download.cancelled'
                      : 'settings.embedding.localWaiting',
                  )}
                </p>
              )}
              {status.localAvailable && saving !== 'local' && (
                <button
                  type="button"
                  className="embedding-download-button"
                  disabled={busy}
                  onClick={() => void update({ mode: 'local' })}
                >
                  {t('settings.embedding.retryLocal')}
                </button>
              )}
            </div>
          )}

          {accountIssue && (
            <div className="embedding-download-row">
              <FeedbackToast blocking>
                {t(
                  accountIssue === 'quota'
                    ? 'settings.embedding.accountQuota'
                    : 'settings.embedding.accountError',
                )}
              </FeedbackToast>
              <button
                type="button"
                className="embedding-download-button"
                disabled={busy}
                onClick={() => void update({ mode: 'account', consent: true })}
              >
                {t('settings.embedding.retryAccount')}
              </button>
            </div>
          )}

          {choosing === 'custom' && (
            <SettingsFormDialog
              title={t('settings.embedding.editCustom')}
              submitLabel={t(
                saving
                  ? 'settings.embedding.working'
                  : verified
                    ? 'settings.embedding.switchCustom'
                    : 'settings.embedding.verifyOnly',
              )}
              busy={busy}
              onClose={closeDialog}
              onSubmit={saveCustom}
              submitDisabled={!customValid}
            >
              <fieldset
                ref={checkCustomForm}
                disabled={busy}
                className="memory-settings-api-fields"
                onChange={(event) => {
                  checkCustomForm(event.currentTarget);
                  setVerified(false);
                  setError('');
                }}
              >
                <label className="settings-form-field">
                  {t('settings.embedding.endpoint')}
                  <Input
                    variant="secondary"
                    name="endpoint"
                    type="url"
                    spellCheck={false}
                    defaultValue={status.custom?.endpoint}
                    placeholder="https://example.com/v1/embeddings"
                    required
                  />
                </label>
                <label className="settings-form-field">
                  {t('settings.embedding.model')}
                  <Input
                    variant="secondary"
                    name="model"
                    maxLength={256}
                    defaultValue={status.custom?.model}
                    required
                  />
                </label>
                <label className="settings-form-field">
                  {t('settings.embedding.dimensions')}
                  <Input
                    variant="secondary"
                    name="dimensions"
                    type="number"
                    min={1}
                    max={8192}
                    step={1}
                    defaultValue={status.custom?.dimensions}
                    required
                  />
                </label>
                <label className="settings-form-field">
                  {t('settings.embedding.key')}
                  <Input
                    variant="secondary"
                    name="apiKey"
                    type="password"
                    autoComplete="off"
                    maxLength={4096}
                  />
                </label>
              </fieldset>
              <p className="memory-settings-hint">{t('settings.embedding.consentCustom')}</p>
              {verified && <FeedbackToast>{t('settings.embedding.verified')}</FeedbackToast>}
              {error && <FeedbackToast tone="danger">{error}</FeedbackToast>}
            </SettingsFormDialog>
          )}
          {choosing === 'keyword' && (
            <SettingsFormDialog
              title={t('settings.embedding.switchKeyword')}
              submitLabel={t(
                saving ? 'settings.embedding.working' : 'settings.embedding.confirmSwitch',
              )}
              busy={busy}
              onClose={closeDialog}
              onSubmit={() => update({ mode: 'keyword' })}
            >
              <p>{t('settings.embedding.detail.keyword')}</p>
              {error && <FeedbackToast tone="danger">{error}</FeedbackToast>}
            </SettingsFormDialog>
          )}
        </>
      )}
      {rebuilding && (
        <p className="memory-settings-hint" role="status">
          {t('settings.embedding.rebuilding')}
        </p>
      )}
      {saving && !choosing && (
        <p className="memory-settings-hint" role="status">
          {t(
            saving === 'account'
              ? 'settings.embedding.checkingAccount'
              : 'settings.embedding.working',
          )}
        </p>
      )}
      {error && !choosing && <FeedbackToast tone="danger">{error}</FeedbackToast>}
    </SettingsFieldGroup>
  );
}
