import { FeedbackToast } from '../../ui/result-toast.js';
import { Input } from '@heroui/react/input';
import { OllamaDecisionFields } from '../settings/decisions/ollama-decision-fields.js';
import { hasSetup } from '../../app/desktop-presentation.js';
import { desktopLanguage, t } from '../../i18n/locale.js';
import { LoadingLabel } from '../../ui/loading.js';
import { useEffect, useState } from 'react';
import type {
  DecisionModelConfiguration,
  DesktopDecisionContribution,
  SaveDecisionModelConfiguration,
} from '@hi-harness/contracts';
import { client } from '../../host/chat-client.js';
import { UiSelect } from '../../ui/ui-select.js';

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

export function OnboardingDecisionSettings({
  onboarding = false,
  onSaved,
  onChange,
  onBusy,
  onSaveFailed,
}: {
  onboarding?: boolean;
  onSaved?(): void;
  onChange?(): void;
  onBusy?(busy: boolean): void;
  onSaveFailed?(): void;
} = {}) {
  const [saved, setSaved] = useState<DecisionModelConfiguration>();
  const [draft, setDraft] = useState<SaveDecisionModelConfiguration>();
  const [providers, setProviders] = useState<readonly DesktopDecisionContribution[]>([]);
  const [key, setKey] = useState('');
  const [editingKey, setEditingKey] = useState(false);
  const [busy, setBusy] = useState(false);
  const [testing, setTesting] = useState(false);
  const [feedback, setFeedback] = useState<{
    message: string;
    role: 'alert' | 'status';
    blocking?: boolean;
  }>();
  useEffect(() => {
    onBusy?.(busy);
  }, [busy, onBusy]);
  function load(value: DecisionModelConfiguration) {
    setSaved(value);
    setDraft({
      enabled: true,
      provider: value.provider,
      endpoint: value.endpoint,
      model: value.model,
      expectedRevision: value.revision,
    });
    setKey('');
    setEditingKey(false);
  }
  async function refresh() {
    setBusy(true);
    setFeedback(undefined);
    try {
      const [value, items] = await Promise.all([
        client.decisionSettings(),
        client.decisionProviders(),
      ]);
      setProviders(items);
      load(value);
      if (onboarding && value.inherited && !value.enabled) {
        const jev = items.find((item) => item.providerId === 'jev');
        if (jev)
          setDraft(
            (current) =>
              current && {
                ...current,
                provider: jev.providerId,
                endpoint: jev.defaultEndpoint ?? '',
                model: jev.defaultModel,
              },
          );
      }
    } catch (error) {
      onSaveFailed?.();
      setFeedback({ message: failure(error), role: 'alert' });
    } finally {
      setBusy(false);
    }
  }
  useEffect(() => {
    void refresh();
  }, []);
  function update(value: Partial<SaveDecisionModelConfiguration>) {
    onChange?.();
    setDraft((current) => current && { ...current, ...value });
    setFeedback(undefined);
  }
  const selected = providers.find((p) => p.providerId === draft?.provider);
  const account = selected?.authentication === 'account';
  const [modelReady, setModelReady] = useState(false);
  const ollama = selected?.providerId === 'ollama';
  const deployment = draft?.provider === 'deployment';
  const hasKey =
    saved?.hasApiKey && saved.provider === draft?.provider && saved.endpoint === draft?.endpoint;
  const needsKey = selected?.authentication === 'token' && !deployment;
  const useSavedKey = Boolean(hasKey && !editingKey);
  async function submit(test: boolean) {
    if (!draft) return;
    if (needsKey && !useSavedKey && !key.trim()) {
      onSaveFailed?.();
      setFeedback({
        role: 'alert',
        blocking: true,
        message: t('settings.decisionSettings.enterAnApiKey'),
      });
      return;
    }
    if (busy) return;
    setTesting(test);
    setBusy(true);
    setFeedback(undefined);
    const input = {
      ...draft,
      enabled: true,
      ...(needsKey && !useSavedKey ? { apiKey: key.trim() } : {}),
    };
    try {
      if (test) {
        const result = await client.testDecisionSettings(input);
        if (result.ok)
          setFeedback({
            role: 'status',
            message: t('settings.decisionSettings.connectedTheDecisionServiceReturned'),
          });
        else {
          if (
            hasSetup(selected?.loginProviderId) &&
            (result.httpStatus === 401 || result.httpStatus === 403)
          )
            window.dispatchEvent(new Event('hh-verify-provider-session'));
          setFeedback({
            role: 'alert',
            message:
              ollama &&
              (result.httpStatus === 400 ||
                result.httpStatus === 404 ||
                result.reason === 'invalid_response')
                ? t('settings.ollama.verifyFailed')
                : testFailure(result, Boolean(account)),
          });
        }
      } else {
        load(await client.saveDecisionSettings(input));
        onSaved?.();
        setFeedback(undefined);
      }
    } catch (error) {
      onSaveFailed?.();
      setFeedback({
        role: 'alert',
        message:
          ollama && error instanceof Error && error.message !== 'conflict'
            ? t('settings.ollama.verifyFailed')
            : failure(error),
      });
    } finally {
      setTesting(false);
      setBusy(false);
    }
  }
  return (
    <section
      className="decision-model-settings"
      aria-label={t('settings.decisionSettings.eventDecisionModel')}
    >
      <div className="model-settings-header">
        <div>
          <h2>{t('settings.decisionSettings.eventDecisionModel')}</h2>
          <p>
            {t(
              onboarding
                ? 'setup.eventHint'
                : 'settings.decisionSettings.decideWhetherNewMessagesNeed',
            )}
          </p>
        </div>
      </div>
      {!draft && feedback && <FeedbackToast tone="danger">{feedback.message}</FeedbackToast>}
      {!draft ? (
        <p className="run-muted">
          {busy ? (
            <LoadingLabel>{t('settings.decisionSettings.loadingDecisionSettings')}</LoadingLabel>
          ) : (
            t('settings.decisionSettings.decisionSettingsAreUnavailable')
          )}
        </p>
      ) : (
        <form
          className="model-settings-form"
          onSubmit={(e) => {
            e.preventDefault();
            void submit(false);
          }}
        >
          <UiSelect
            label={t('settings.decisionSettings.decisionService')}
            value={draft.provider}
            disabled={busy}
            options={providers.map((p) => ({
              value: p.providerId,
              label: p.labels?.[desktopLanguage()] ?? p.label,
            }))}
            onChange={(provider) => {
              const p = providers.find((item) => item.providerId === provider)!;
              update({ provider, endpoint: p.defaultEndpoint ?? '', model: p.defaultModel });
              setKey('');
              setEditingKey(false);
            }}
          />
          {account ? (
            <p className="run-muted">
              {t('settings.decisionSettings.usesTheCurrentAccountAuthorization')}
            </p>
          ) : deployment ? (
            <p className="run-muted">
              {t('settings.decisionSettings.usesDeploymentSettingsSelectAnother')}
            </p>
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
              <label>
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
              <label>
                {t('settings.decisionSettings.endpoint')}
                <Input
                  variant="secondary"
                  type="url"
                  value={draft.endpoint}
                  required
                  disabled={busy}
                  onChange={(e) => update({ endpoint: e.target.value })}
                />
              </label>
              {needsKey && (
                <label>
                  {t('settings.decisionSettings.apiKey')}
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
                      onChange?.();
                      setKey(useSavedKey ? e.target.value.replaceAll('•', '') : e.target.value);
                      setEditingKey(true);
                      setFeedback(undefined);
                    }}
                  />
                </label>
              )}
            </>
          )}
          <div className="model-settings-actions">
            {!ollama && (
              <button
                type="button"
                className="pill"
                disabled={busy || !selected}
                onClick={() => void submit(true)}
              >
                {testing ? (
                  <LoadingLabel>{t('settings.decisionSettings.testing')}</LoadingLabel>
                ) : (
                  t('settings.decisionSettings.testConnection')
                )}
              </button>
            )}
            <button
              type="submit"
              className="pill primary"
              disabled={busy || !selected || (ollama && !modelReady)}
            >
              {busy ? (
                <LoadingLabel>{t('settings.decisionSettings.working')}</LoadingLabel>
              ) : (
                t(
                  ollama
                    ? 'settings.ollama.enable'
                    : 'settings.decisionSettings.saveDecisionSettings',
                )
              )}
            </button>
            {feedback && (
              <FeedbackToast
                blocking={Boolean(feedback.blocking)}
                tone={feedback.role === 'alert' ? 'danger' : 'default'}
              >
                {feedback.message}
              </FeedbackToast>
            )}
          </div>
          {!ollama && <small>{t('settings.decisionSettings.testingSendsASyntheticExample')}</small>}
        </form>
      )}
    </section>
  );
}
