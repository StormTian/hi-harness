import { Button } from '@heroui/react/button';
import { SettingsChoice } from '../settings-choice.js';
import { SettingsFormRow } from '../settings-form-row.js';
import { Input } from '@heroui/react/input';
import { OverlayPresence } from '../../../ui/overlay-presence.js';
import { windowsHost } from '../../../host/desktop-bridge.js';
import { hasChatGptLogin } from '../../../host/account-client.js';
import { SetupModelStatus } from '../../onboarding/setup-model-card.js';
import { OllamaDecisionFields } from './ollama-decision-fields.js';
import { hasSetup } from '../../../app/desktop-presentation.js';
import { desktopLanguage, t } from '../../../i18n/locale.js';
import { LoadingLabel } from '../../../ui/loading.js';
import { useEffect, useState } from 'react';
import type {
  DecisionModelConfiguration,
  EventProcessingSettings,
  SaveEventProcessingSettings,
  DesktopDecisionContribution,
  SaveDecisionModelConfiguration,
} from '@hi-harness/contracts';
import { client } from '../../../host/chat-client.js';
import { UiSelect } from '../../../ui/ui-select.js';
import { SettingsFieldGroup } from '../settings-field-group.js';
import { SettingsFormDialog } from '../settings-form-dialog.js';
import { FeedbackToast, useResultToast } from '../../../ui/result-toast.js';

function failure(error: unknown) {
  const code = error instanceof Error ? error.message : '';
  return code === 'conflict'
    ? t('settings.decisionSettings.theConfigurationChangedReopenModel')
    : code === 'unauthenticated'
      ? t('settings.decisionSettings.signInAgainToConfigure')
      : code === 'invalid_request'
        ? t('settings.decisionSettings.checkTheServiceUrlModel')
        : t('settings.decisionSettings.theActionDidNotComplete');
}
function testFailure(result: { reason?: string; httpStatus?: number }, account: boolean) {
  if (result.httpStatus === 401)
    return account
      ? t('settings.decisionSettings.thisAccountCouldNotAuthorize')
      : t('settings.decisionSettings.theApiKeyIsInvalid');
  if (result.httpStatus === 403)
    return t('settings.decisionSettings.theCurrentCredentialLacksAccess');
  if (result.httpStatus === 402 || result.httpStatus === 429)
    return t('settings.decisionSettings.rateLimitOrQuotaReached');
  if (result.reason === 'timeout' || result.reason === 'connection_error')
    return t('settings.decisionSettings.connectionFailedCheckYourNetwork');
  if (result.reason === 'invalid_response')
    return t('settings.decisionSettings.theResponseFormatIsIncompatible');
  return t('settings.decisionSettings.theDecisionServiceIsUnavailable');
}

function providerLabel(provider: string, selected?: DesktopDecisionContribution) {
  return provider === 'deployment'
    ? t('settings.decisionSettings.deployment')
    : (selected?.labels?.[desktopLanguage()] ?? selected?.label ?? provider);
}

export function DecisionSettingsPanel({
  onDraft,
}: { onDraft?(input: SaveEventProcessingSettings | undefined): void } = {}) {
  const onboarding = Boolean(onDraft);
  const [draftMode, setDraftMode] = useState<EventProcessingSettings['mode']>();
  const [saved, setSaved] = useState<DecisionModelConfiguration>();
  const [providers, setProviders] = useState<readonly DesktopDecisionContribution[]>([]);
  const [chatGpt, setChatGpt] = useState(false);
  const [editing, setEditing] = useState(false);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const { showToast, toast } = useResultToast();

  async function refresh() {
    setLoading(true);
    setError('');
    try {
      const [value, items, loggedIn] = await Promise.all([
        client.decisionSettings(),
        client.decisionProviders(),
        client
          .codexInstallation(true)
          .then((status) => !['unknown', 'signedOut'].includes(status.loginStatus))
          .catch(() => (windowsHost() ? hasChatGptLogin().catch(() => false) : false)),
      ]);
      setChatGpt(loggedIn);
      setProviders(items);
      setSaved(value);
    } catch (cause) {
      setError(failure(cause));
    } finally {
      setLoading(false);
    }
  }
  useEffect(() => {
    void refresh();
  }, []);

  const selected = providers.find((p) => p.providerId === saved?.provider);
  const title = t('events.processing');
  const prefs = saved?.processing;
  const mode = draftMode ?? prefs?.mode;
  const recommended =
    providers.find((p) => p.providerId === (chatGpt ? 'openai-decisions' : 'jev')) ??
    providers.find((p) => p.providerId === (chatGpt ? 'jev' : 'openai-decisions'));
  const initialProvider = saved?.inherited && !saved.dedicatedConfigured ? recommended : undefined;
  async function change(
    mode: EventProcessingSettings['mode'],
    intervalMinutes = prefs?.intervalMinutes,
  ) {
    if (!prefs || !intervalMinutes) return;
    if (mode === 'dedicated' && !saved?.dedicatedConfigured) {
      setEditing(true);
      return;
    }
    const input = { mode, intervalMinutes, expectedRevision: prefs.revision };
    setError('');
    if (onDraft) {
      setDraftMode(mode);
      onDraft(mode === prefs.mode ? undefined : input);
      return;
    }
    setLoading(true);
    try {
      setSaved(await client.saveEventProcessing(input));
    } catch (cause) {
      if (mode === 'dedicated' && cause instanceof Error && cause.message === 'invalid_request')
        setEditing(true);
      else setError(failure(cause));
    } finally {
      setLoading(false);
    }
  }
  const configure = saved && (mode === 'dedicated' || !prefs) && (
    <Button
      variant="ghost"
      size="sm"
      aria-haspopup="dialog"
      isDisabled={loading}
      onPress={() => setEditing(true)}
    >
      {t('settings.decisionSettings.configure')}
    </Button>
  );
  const modeOptions = (['main', 'dedicated', 'collect'] as const).map((value) => ({
    value,
    label: t(`events.mode.${value}`),
  }));
  const hint =
    mode === 'main'
      ? saved?.mainUnavailable
        ? t(
            saved.mainUnavailable === 'model_unselected'
              ? 'events.modelRequired'
              : 'events.unavailable',
          )
        : onboarding
          ? t('events.mainOnboardingHint')
          : prefs && t('events.mainHint', { minutes: prefs.intervalMinutes })
      : mode === 'collect'
        ? t('events.collectHint')
        : saved &&
          [providerLabel(saved.provider, selected), saved.model].filter(Boolean).join(' · ');
  const modeChange = (value: string) => void change(value as EventProcessingSettings['mode']);
  const content = (
    <>
      {prefs &&
        mode &&
        (onboarding ? (
          <>
            <UiSelect
              label={title}
              appearance="compact"
              value={mode}
              disabled={loading}
              options={modeOptions}
              onChange={modeChange}
            />
            <p className="setup-model-description">{hint}</p>
          </>
        ) : (
          <>
            <SettingsFormRow
              label={t('settings.models.eventMode')}
              description={mode !== 'main' || saved?.mainUnavailable ? hint : undefined}
              action={
                <div className="settings-inline-actions">
                  {configure}
                  <SettingsChoice
                    label={t('settings.models.eventMode')}
                    value={mode}
                    options={modeOptions}
                    disabled={loading}
                    onChange={modeChange}
                  />
                </div>
              }
            />
            {mode === 'main' && (
              <SettingsFormRow
                label={t('events.interval')}
                description={saved?.mainUnavailable ? undefined : hint}
                action={
                  <SettingsChoice
                    label={t('events.interval')}
                    value={String(prefs.intervalMinutes)}
                    disabled={loading}
                    options={[5, 15, 30, 60].map((minutes) => ({
                      value: String(minutes),
                      label: t('events.minutes', { minutes }),
                    }))}
                    onChange={(value) =>
                      void change(mode, Number(value) as EventProcessingSettings['intervalMinutes'])
                    }
                  />
                }
              />
            )}
          </>
        ))}
      {!onboarding && saved && !prefs && (
        <SettingsFormRow label={t('settings.models.eventMode')} action={configure} />
      )}
      {error && <FeedbackToast tone="danger">{error}</FeedbackToast>}
      {!saved &&
        (loading ? (
          <LoadingLabel>{t('settings.decisionSettings.loadingDecisionSettings')}</LoadingLabel>
        ) : (
          <button type="button" className="pill" onClick={() => void refresh()}>
            {t('settings.decisionSettings.reload')}
          </button>
        ))}
      <OverlayPresence>
        {editing && saved && (
          <DecisionSettingsEditor
            saved={saved}
            initialProvider={initialProvider}
            providers={providers}
            onClose={(reload) => {
              setEditing(false);
              if (reload) void refresh();
            }}
            onSaved={(value) => {
              setSaved(value);
              setDraftMode(undefined);
              onDraft?.(undefined);
              setEditing(false);
              if (!onboarding) showToast(t('settings.decisionSettings.savedTheNextEventWill'));
            }}
          />
        )}
      </OverlayPresence>
      {toast}
    </>
  );
  return onboarding ? (
    <section className="setup-suite setup-main-picker setup-enter-2" aria-label={title}>
      <header>
        <strong>{title}</strong>
        {configure}
        <SetupModelStatus ready={Boolean(saved && (mode !== 'main' || !saved.mainUnavailable))} />
      </header>
      {content}
    </section>
  ) : (
    <SettingsFieldGroup
      title={t('settings.models.eventGroup')}
      cardClassName="decision-model-settings settings-form-group settings-rows-card"
    >
      {content}
    </SettingsFieldGroup>
  );
}

function DecisionSettingsEditor({
  saved,
  initialProvider,
  providers,
  onSaved,
  onClose,
}: {
  saved: DecisionModelConfiguration;
  initialProvider: DesktopDecisionContribution | undefined;
  providers: readonly DesktopDecisionContribution[];
  onSaved(value: DecisionModelConfiguration): void;
  onClose(reload: boolean): void;
}) {
  const [draft, setDraft] = useState<SaveDecisionModelConfiguration>({
    enabled: true,
    provider: initialProvider?.providerId ?? saved.provider,
    model: initialProvider?.defaultModel ?? saved.model,
    endpoint: initialProvider ? (initialProvider.defaultEndpoint ?? '') : saved.endpoint,
    expectedRevision: saved.revision,
  });
  const [key, setKey] = useState('');
  const [editingKey, setEditingKey] = useState(false);
  const [busy, setBusy] = useState(false);
  const [testing, setTesting] = useState(false);
  const [error, setError] = useState('');
  const [reload, setReload] = useState(false);
  const { showToast, toast } = useResultToast();
  const selected = providers.find((p) => p.providerId === draft.provider);
  const account = selected?.authentication === 'account';
  const [modelReady, setModelReady] = useState(false);
  const ollama = selected?.providerId === 'ollama';
  const deployment = draft.provider === 'deployment';
  const needsKey = selected?.authentication === 'token' && !deployment;
  const useSavedKey =
    saved.hasApiKey &&
    saved.provider === draft.provider &&
    saved.endpoint === draft.endpoint &&
    !editingKey;

  function update(value: Partial<SaveDecisionModelConfiguration>) {
    setDraft((current) => ({ ...current, ...value }));
    setError('');
  }
  async function submit(test: boolean) {
    if (needsKey && !useSavedKey && !key.trim()) {
      setError(t('settings.decisionSettings.enterAnApiKey'));
      return;
    }
    if (busy) return;
    setTesting(test);
    setBusy(true);
    setError('');
    const input = {
      ...draft,
      ...(needsKey && !useSavedKey ? { apiKey: key.trim() } : {}),
    };
    try {
      if (test) {
        const result = await client.testDecisionSettings(input);
        if (result.ok)
          showToast(t('settings.decisionSettings.connectedTheDecisionServiceReturned'));
        else {
          if (
            hasSetup(selected?.loginProviderId) &&
            (result.httpStatus === 401 || result.httpStatus === 403)
          )
            window.dispatchEvent(new Event('hh-verify-provider-session'));
          setError(
            ollama &&
              (result.httpStatus === 400 ||
                result.httpStatus === 404 ||
                result.reason === 'invalid_response')
              ? t('settings.ollama.verifyFailed')
              : testFailure(result, Boolean(account)),
          );
        }
      } else onSaved(await client.saveDecisionSettings(input));
    } catch (cause) {
      if (!test || (cause instanceof Error && cause.message === 'conflict')) setReload(true);
      setError(
        ollama && cause instanceof Error && cause.message !== 'conflict'
          ? t('settings.ollama.verifyFailed')
          : failure(cause),
      );
    } finally {
      setTesting(false);
      setBusy(false);
    }
  }
  return (
    <SettingsFormDialog
      title={t('settings.decisionSettings.eventDecisionModel')}
      onClose={() => onClose(reload)}
      onSubmit={() => submit(false)}
      submitLabel={t(ollama ? 'settings.ollama.enable' : 'desktop.action.save')}
      busy={busy}
      submitDisabled={!selected || (ollama && !modelReady)}
    >
      <p>{t('settings.decisionSettings.decideWhetherNewMessagesNeed')}</p>
      <UiSelect
        label={t('settings.decisionSettings.decisionService')}
        value={draft.provider}
        disabled={busy}
        options={providers.map((p) => ({
          value: p.providerId,
          label: providerLabel(p.providerId, p),
        }))}
        onChange={(provider) => {
          const p = providers.find((item) => item.providerId === provider)!;
          update({ provider, endpoint: p.defaultEndpoint ?? '', model: p.defaultModel });
          setKey('');
          setEditingKey(false);
        }}
      />
      {account ? (
        <p>{t('settings.decisionSettings.usesTheCurrentAccountAuthorization')}</p>
      ) : deployment ? (
        <p>{t('settings.decisionSettings.usesDeploymentSettingsSelectAnother')}</p>
      ) : ollama ? (
        <OllamaDecisionFields
          onReady={setModelReady}
          endpoint={draft.endpoint}
          model={draft.model}
          busy={busy}
          update={update}
        />
      ) : (
        <>
          {needsKey && (
            <label className="settings-form-field">
              <span className="settings-key-heading">
                {t('settings.decisionSettings.apiKey')}{' '}
                {draft.provider === 'openai-decisions' && (
                  <a
                    className="settings-key-link"
                    href="https://platform.openai.com/api-keys"
                    target="_blank"
                    rel="noreferrer"
                  >
                    {t('setup.openAiKeyLink')}
                  </a>
                )}
              </span>
              <Input
                variant="secondary"
                type="password"
                autoComplete="off"
                value={useSavedKey ? '••••••••••••' : key}
                required={!useSavedKey}
                disabled={busy}
                placeholder={t('settings.decisionSettings.enterApiKey')}
                onFocus={(e) => {
                  if (useSavedKey) e.currentTarget.select();
                }}
                onChange={(e) => {
                  setKey(useSavedKey ? e.target.value.replaceAll('•', '') : e.target.value);
                  setEditingKey(true);
                  setError('');
                }}
              />
            </label>
          )}

          <label className="settings-form-field">
            {t('settings.decisionSettings.decisionModel')}
            <Input
              variant="secondary"
              value={draft.model}
              readOnly={draft.provider === 'openai-decisions'}
              required={!selected?.modelOptional}
              disabled={busy}
              onChange={(e) => update({ model: e.target.value })}
            />
          </label>
          <label className="settings-form-field">
            {t('settings.decisionSettings.endpoint')}
            <Input
              variant="secondary"
              type="url"
              value={draft.endpoint}
              required
              disabled={busy}
              onChange={(e) => {
                update({ endpoint: e.target.value });
                setKey('');
                setEditingKey(false);
              }}
            />
          </label>
        </>
      )}
      {!ollama && (
        <div className="decision-test">
          <button
            type="button"
            className="pill"
            disabled={busy || !selected}
            onClick={(event) => {
              if (event.currentTarget.form?.reportValidity()) void submit(true);
            }}
          >
            {testing ? (
              <LoadingLabel>{t('settings.decisionSettings.testing')}</LoadingLabel>
            ) : (
              t('settings.decisionSettings.testConnection')
            )}
          </button>
          <small>{t('settings.decisionSettings.testingSendsASyntheticExample')}</small>
        </div>
      )}
      {error && <FeedbackToast tone="danger">{error}</FeedbackToast>}
      {toast}
    </SettingsFormDialog>
  );
}
