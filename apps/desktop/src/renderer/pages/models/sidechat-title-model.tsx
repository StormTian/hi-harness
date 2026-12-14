import {
  outputReviewModelKey,
  type SidechatTitleSettings,
  type OutputReviewModelOption,
} from '@hi-harness/contracts';
import { useEffect, useState } from 'react';
import { desktopIdentity } from '../../host/account-client.js';
import { client } from '../../host/chat-client.js';
import { t } from '../../i18n/locale.js';
import { FeedbackToast } from '../../ui/result-toast.js';
import { SettingsChoice } from '../settings/settings-choice.js';
import { SettingsFormRow } from '../settings/settings-form-row.js';

// Reopening Settings waits for the previous instance’s save before reading its value.
let pending:
  | { identity: ReturnType<typeof desktopIdentity>; write: Promise<SidechatTitleSettings> }
  | undefined;

export function SidechatTitleModelSetting({ catalogRevision }: { catalogRevision: number }) {
  const [settings, setSettings] = useState<SidechatTitleSettings>();
  const [models, setModels] = useState<OutputReviewModelOption[]>([]);
  const [catalogFailed, setCatalogFailed] = useState(false);
  const [loadFailed, setLoadFailed] = useState(false);
  const [saving, setSaving] = useState(false);
  const [saveFailed, setSaveFailed] = useState(false);
  const [retry, setRetry] = useState(0);

  useEffect(() => {
    let active = true;
    setLoadFailed(false);
    setSettings(undefined);
    async function read() {
      if (pending && pending.identity === desktopIdentity())
        await Promise.allSettled([pending.write]);
      if (!active) return;
      try {
        const result = await client.sidechatTitleSettings();
        if (active) setSettings(result);
      } catch {
        if (active) setLoadFailed(true);
      }
    }
    void read();
    return () => {
      active = false;
    };
  }, [retry]);
  useEffect(() => {
    let active = true;
    setCatalogFailed(false);
    client.outputReviewModels().then(
      (catalog) => {
        if (active) {
          setModels(catalog.options);
          setCatalogFailed(catalog.incomplete);
        }
      },
      () => {
        if (active) setCatalogFailed(true);
      },
    );
    return () => {
      active = false;
    };
  }, [catalogRevision, retry]);

  async function save(key: string) {
    const identity = desktopIdentity();
    if (
      !settings ||
      key === outputReviewModelKey(settings.model) ||
      (pending && pending.identity === identity)
    )
      return;
    const model = models.find(
      ({ selection }) => outputReviewModelKey(selection) === key,
    )?.selection;
    if (!model && key !== 'auto') return;
    setSaving(true);
    setSaveFailed(false);
    const write = client.saveSidechatTitleSettings({ model: model ?? null });
    pending = { identity, write };
    try {
      setSettings(await write);
    } catch {
      setSaveFailed(true);
      setSettings(undefined);
      setRetry((attempt) => attempt + 1);
    } finally {
      if (pending?.write === write) pending = undefined;
      setSaving(false);
    }
  }

  const options = models.map(({ selection, label }) => ({
    value: outputReviewModelKey(selection),
    label,
  }));
  const saved = settings?.model;
  const key = outputReviewModelKey(saved ?? null);
  if (saved && !options.some((choice) => choice.value === key))
    options.push({ value: key, label: saved.model });
  return (
    <SettingsFormRow
      label={t('settings.models.sidechatTitle')}
      description={t('settings.models.sidechatTitleHint')}
      action={
        <SettingsChoice
          label={t('settings.models.sidechatTitle')}
          value={settings ? key : ''}
          placeholder={t('desktop.action.loading')}
          options={[{ value: 'auto', label: t('settings.models.firstTurnModel') }, ...options]}
          disabled={!settings || saving || (!saved && !options.length)}
          onChange={(value) => void save(value)}
        />
      }
    >
      {(loadFailed || catalogFailed) && (
        <FeedbackToast
          tone="danger"
          timeout={0}
          action={{
            children: t('settings.connections.retry'),
            onPress: () => setRetry((attempt) => attempt + 1),
          }}
        >
          {t(
            loadFailed ? 'settings.models.sidechatTitleLoadFailed' : 'settings.output.modelsFailed',
          )}
        </FeedbackToast>
      )}
      {saveFailed && (
        <FeedbackToast tone="danger">{t('settings.models.sidechatTitleSaveFailed')}</FeedbackToast>
      )}
    </SettingsFormRow>
  );
}
