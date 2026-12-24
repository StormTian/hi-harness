import { Button } from '@heroui/react/button';
import { SettingsChoice } from '../settings/settings-choice.js';
import { SettingsFormRow } from '../settings/settings-form-row.js';
import { Input } from '@heroui/react/input';
import { OverlayPresence } from '../../ui/overlay-presence.js';
import { SetupModelCheck } from '../onboarding/setup-model-card.js';
import { FeedbackToast, useResultToast } from '../../ui/result-toast.js';
import { t } from '../../i18n/locale.js';
import { SettingsFormDialog } from '../settings/settings-form-dialog.js';
import { SettingsFieldGroup } from '../settings/settings-field-group.js';
import { useEffect, useRef, useState } from 'react';
import { Icon } from '../../ui/components.js';
import { HoverPopover, useRowPopover } from '../../ui/hover-popover.js';
import type { RuntimeModelConfiguration, RuntimeModelProtocol } from '@hi-harness/contracts';
import { client } from '../../host/chat-client.js';
import { GptModelImport } from './gpt-model-import.js';
import { UiSelect } from '../../ui/ui-select.js';

const failure = (error: unknown) => {
  const code = error instanceof Error ? error.message : '';
  return code === 'conflict'
    ? t('settings.modelSettings.theConfigurationChangedOrThe')
    : code === 'unauthenticated'
      ? t('settings.modelSettings.signInAgainToConfigure')
      : code === 'forbidden'
        ? t('settings.modelSettings.thisAccountLacksAccessTo')
        : code === 'invalid_request'
          ? t('settings.modelSettings.checkTheModelNameProtocol')
          : t('settings.modelSettings.theActionIsUnconfirmedReopen');
};
export function RuntimeConversationModels({
  goalTitle,
  kind,
  onModelsChanged,
  label,
  value,
  options,
  placeholder,
  disabled,
  busy,
  error,
  nextRunNote,
  onSave,
}: {
  goalTitle: string | undefined;
  kind: string;
  onModelsChanged(): void;
  label: string;
  value: string;
  options: readonly { value: string; label: string; detail?: string; disabled?: boolean }[];
  placeholder: string;
  disabled: boolean;
  busy: boolean;
  error: string;
  nextRunNote: string;
  onSave(key: string): Promise<boolean>;
}) {
  const [editing, setEditing] = useState(false);
  const { showToast, toast } = useResultToast();
  const supportsCustomModels = kind === 'codex' || kind === 'pi';
  if (!goalTitle && !supportsCustomModels) return null;
  const selected = goalTitle && options.find((option) => option.value === value);
  const customTitle = t('settings.modelSettings.customModels');
  return (
    <SettingsFieldGroup
      title={t('settings.models.conversationGroup')}
      cardClassName="settings-form-group settings-rows-card runtime-conversation-models"
    >
      {goalTitle && (
        <SettingsFormRow
          label={goalTitle}
          description={nextRunNote || t('settings.models.conversationHelp')}
          action={
            <SettingsChoice
              label={label}
              value={value}
              options={options}
              placeholder={placeholder}
              disabled={disabled || busy || !options.some((option) => !option.disabled)}
              leading={
                <SetupModelCheck ready={Boolean(selected && !selected.disabled && !error)} />
              }
              onChange={async (key) => {
                if (await onSave(key)) showToast(t('settings.modelSettings.modelSaved'));
              }}
            />
          }
        />
      )}
      {supportsCustomModels && (
        <Button
          variant="ghost"
          className="settings-navigation-row"
          aria-haspopup="dialog"
          onPress={() => setEditing(true)}
        >
          <span className="settings-form-label">{customTitle}</span>
          <span className="settings-navigation-action">{t('settings.models.manage')}</span>
        </Button>
      )}
      {goalTitle && error && <FeedbackToast tone="danger">{error}</FeedbackToast>}
      <OverlayPresence>
        {editing && (
          <SettingsFormDialog title={customTitle} onClose={() => setEditing(false)}>
            <ModelSettingsPanel
              protocols={kind === 'codex' ? ['responses'] : ['responses', 'chat-completions']}
              onChanged={onModelsChanged}
            />
          </SettingsFormDialog>
        )}
      </OverlayPresence>
      {toast}
    </SettingsFieldGroup>
  );
}

export function ModelSettingsPanel({
  protocols,
  onChanged,
  actionsOnly = false,
  dialog,
}: {
  protocols: readonly RuntimeModelProtocol[];
  onChanged(): void;
  actionsOnly?: boolean;
  dialog?: { onClose(): void };
}) {
  const [items, setItems] = useState<RuntimeModelConfiguration[]>([]);
  const [importing, setImporting] = useState(false);
  const [editing, setEditing] = useState<RuntimeModelConfiguration | null>();
  const [pendingDelete, setPendingDelete] = useState<RuntimeModelConfiguration>();
  const [managing, setManaging] = useState(false);
  const menuFor = useRowPopover();
  const addButton = useRef<HTMLButtonElement>(null);
  const [busy, setBusy] = useState(false),
    [error, setError] = useState('');
  const { showToast, toast } = useResultToast();
  async function refresh() {
    setError('');
    try {
      setItems(await client.modelConfigurations());
    } catch (e) {
      setError(failure(e));
    }
  }
  useEffect(() => {
    void refresh();
  }, []);
  async function remove(item: RuntimeModelConfiguration) {
    setBusy(true);
    setError('');
    try {
      await client.deleteModelConfiguration(item.id, item.revision);
      setItems((current) => current.filter((model) => model.id !== item.id));
      await refresh();
      onChanged();
      // The More button for the deleted model is gone when the dialog closes.
      requestAnimationFrame(() => addButton.current?.focus({ preventScroll: true }));
    } catch (e) {
      setError(failure(e));
    } finally {
      setBusy(false);
      setPendingDelete(undefined);
    }
  }
  const title = t(
    actionsOnly ? 'settings.runtimeModels.configured' : 'settings.modelSettings.customModels',
  );
  const configuredItems = items.filter((item) => protocols.includes(item.protocol));
  const showModels = !actionsOnly && (!dialog || managing);
  const actions = (
    <>
      {dialog && (configuredItems.length > 0 || managing) && (
        <button
          type="button"
          className="pill"
          aria-expanded={managing}
          disabled={busy}
          onClick={() => setManaging(!managing)}
        >
          {t(managing ? 'settings.App.back' : 'settings.modelSettings.manageModels')}
        </button>
      )}
      <button
        type="button"
        className="pill"
        disabled={busy}
        onClick={() => {
          setError('');
          setImporting(true);
        }}
      >
        {t('settings.modelSettings.importGpt')}
      </button>
      <button
        type="button"
        ref={addButton}
        className={actionsOnly ? 'pill' : 'pill primary'}
        disabled={busy}
        onClick={() => {
          setEditing(null);
          setError('');
        }}
      >
        {t('settings.modelSettings.addModel')}
      </button>
    </>
  );
  const content = (
    <>
      {error && <FeedbackToast blocking>{error}</FeedbackToast>}
      {toast}
      {importing && (
        <GptModelImport
          items={items}
          onCancel={() => setImporting(false)}
          onImported={async (count) => {
            setImporting(false);
            showToast(t('settings.modelSettings.importedGptCount', { count }));
            onChanged();
            await refresh();
          }}
        />
      )}
      {editing !== undefined && (
        <ModelForm
          key={editing?.id ?? 'new'}
          value={editing}
          protocols={protocols}
          onCancel={() => setEditing(undefined)}
          onSaved={async () => {
            setEditing(undefined);
            await refresh();
            showToast(t('settings.modelSettings.modelSaved'));
            onChanged?.();
          }}
        />
      )}
      {showModels && !error && configuredItems.length === 0 && (
        <p className="settings-empty">{t('settings.modelSettings.noCustomModelsYet')}</p>
      )}
      {showModels && (
        <div className="model-settings-list">
          {configuredItems.map((item) => {
            const menuLabel = t('settings.modelSettings.moreActions', { name: item.name });
            return (
              <article key={item.id} className="model-settings-row">
                <button
                  type="button"
                  className="model-row-edit"
                  aria-haspopup="dialog"
                  aria-label={t('settings.modelSettings.editNamedModel', { name: item.name })}
                  aria-describedby={`model-summary-${item.id}`}
                  disabled={busy}
                  onClick={(event) => {
                    event.currentTarget.focus({ preventScroll: true });
                    setError('');
                    setEditing(item);
                  }}
                >
                  <strong>{item.name}</strong>
                  <span id={`model-summary-${item.id}`}>
                    <span>
                      {item.model} /{' '}
                      {item.protocol === 'responses' ? 'Responses' : 'Chat Completions'}
                      {item.maxOutputTokens !== undefined &&
                        ' / ' +
                          t('settings.modelSettings.maxOutputTokensSummary', {
                            count: item.maxOutputTokens,
                          })}
                    </span>
                    <small>
                      {item.baseUrl}
                      {item.hasApiKey ? t('settings.modelSettings.savedApiKey') : ''}
                    </small>
                  </span>
                </button>
                <HoverPopover
                  {...menuFor(item.id)}
                  kind="menu"
                  label={menuLabel}
                  className="model-actions-popover"
                  trigger={
                    <button
                      type="button"
                      className="icon-button model-row-more"
                      aria-label={menuLabel}
                      disabled={busy}
                    >
                      <Icon name="more" />
                    </button>
                  }
                >
                  {(close) => (
                    <button
                      type="button"
                      role="menuitem"
                      onClick={() => {
                        close();
                        setError('');
                        setPendingDelete(item);
                      }}
                    >
                      <Icon name="trash" />
                      {t('settings.modelSettings.delete')}
                    </button>
                  )}
                </HoverPopover>
              </article>
            );
          })}
        </div>
      )}
      {pendingDelete && (
        <SettingsFormDialog
          className="model-delete-dialog"
          title={t('settings.modelSettings.confirmDeletion')}
          onClose={() => setPendingDelete(undefined)}
          submitLabel={t('settings.modelSettings.delete')}
          busy={busy}
          onSubmit={() => remove(pendingDelete)}
        >
          <p>{t('settings.modelSettings.deleteNamedModel', { name: pendingDelete.name })}</p>
        </SettingsFormDialog>
      )}
    </>
  );
  if (dialog) {
    return (
      <SettingsFormDialog
        className="setup-custom-model-dialog"
        title={managing ? t('settings.runtimeModels.configured') : title}
        description={managing ? undefined : t('settings.modelSettings.setupDescription')}
        footerActions={actions}
        onClose={dialog.onClose}
      >
        {content}
      </SettingsFormDialog>
    );
  }
  const actionGroup = <div className="model-settings-actions">{actions}</div>;
  return actionsOnly ? (
    <section className="model-settings embedded" aria-label={title}>
      <header className="model-settings-header">
        <h3>{title}</h3>
        {actionGroup}
      </header>
      {content}
    </section>
  ) : (
    <SettingsFieldGroup
      title={title}
      cardClassName="model-settings"
      headingInside
      actions={actionGroup}
    >
      {content}
    </SettingsFieldGroup>
  );
}
/** Blank leaves the provider default; invalid input returns undefined. */
export function parseMaxOutputTokens(raw: string): number | null | undefined {
  const value = raw.trim();
  if (!value) return null;
  if (!/^\d+$/.test(value)) return undefined;
  const parsed = Number(value);
  return Number.isSafeInteger(parsed) && parsed >= 1 ? parsed : undefined;
}

export function MaxOutputTokensField({
  protocol,
  value,
  disabled,
  onChange,
}: {
  protocol: RuntimeModelProtocol;
  value: string;
  disabled?: boolean;
  onChange(value: string): void;
}) {
  const supported = protocol === 'responses';
  return (
    <label className="settings-form-field">
      {t('settings.modelSettings.maxOutputTokens')}
      <Input
        variant="secondary"
        aria-label={t('settings.modelSettings.maxOutputTokens')}
        type="number"
        inputMode="numeric"
        min={1}
        step={1}
        value={supported ? value : ''}
        placeholder={t('settings.modelSettings.maxOutputTokensPlaceholder')}
        disabled={Boolean(disabled) || !supported}
        onChange={(event) => onChange(event.target.value)}
      />
      <small className="settings-form-description">
        {t(
          supported
            ? 'settings.modelSettings.maxOutputTokensHelp'
            : 'settings.modelSettings.maxOutputTokensUnsupported',
        )}
      </small>
    </label>
  );
}

function ModelForm({
  value,
  protocols,
  onSaved,
  onCancel,
}: {
  value: RuntimeModelConfiguration | null;
  protocols: readonly RuntimeModelProtocol[];
  onSaved(): Promise<void>;
  onCancel(): void;
}) {
  const [name, setName] = useState(value?.name ?? ''),
    [model, setModel] = useState(value?.model ?? ''),
    [baseUrl, setBaseUrl] = useState(value?.baseUrl ?? '');
  const [protocol, setProtocol] = useState<RuntimeModelProtocol>(value?.protocol ?? protocols[0]!);
  const [maxOutputTokens, setMaxOutputTokens] = useState(
    value?.maxOutputTokens === undefined ? '' : String(value.maxOutputTokens),
  );
  const [key, setKey] = useState(''),
    [editingKey, setEditingKey] = useState(false),
    [busy, setBusy] = useState(false),
    [error, setError] = useState('');
  const presets = [
    { name: 'OpenAI', url: 'https://api.openai.com/v1', protocol: 'responses' },
    { name: 'xAI', url: 'https://api.x.ai/v1', protocol: 'responses' },
    { name: 'DeepSeek', url: 'https://api.deepseek.com/v1', protocol: 'chat-completions' },
    { name: 'SiliconFlow', url: 'https://api.siliconflow.cn/v1', protocol: 'chat-completions' },
  ].filter((p) => protocols.some((protocol) => protocol === p.protocol));
  const [provider, setProvider] = useState(presets[0]?.url ?? 'custom');
  const [ids, setIds] = useState<string[]>();
  const url = provider === 'custom' ? baseUrl : provider;
  const [id] = useState(value?.id ?? crypto.randomUUID());
  const limitSupported = protocol === 'responses';
  const limitInvalid = limitSupported && parseMaxOutputTokens(maxOutputTokens) === undefined;
  async function submit() {
    if (busy) return;
    setBusy(true);
    setError('');
    try {
      await client.saveModelConfiguration({
        id,
        expectedRevision: value?.revision ?? null,
        name: name.trim(),
        model: model.trim(),
        protocol,
        baseUrl: !value ? url.trim() : baseUrl.trim(),
        maxOutputTokens: limitSupported ? (parseMaxOutputTokens(maxOutputTokens) ?? null) : null,
        ...(editingKey ? { apiKey: key.trim() || null } : {}),
      });
      await onSaved();
    } catch (e) {
      setError(failure(e));
    } finally {
      setBusy(false);
    }
  }
  if (!value)
    return (
      <SettingsFormDialog
        title={t('settings.modelSettings.addModel')}
        onClose={onCancel}
        busy={busy}
        onSubmit={async () => {
          if (ids) {
            await submit();
            return;
          }
          setBusy(true);
          setError('');
          try {
            const catalog = await client.discoverGptModels({ baseUrl: url, apiKey: key.trim() });
            if (catalog.length) setIds(catalog);
            else setError(t('settings.modelSettings.noAvailableModels'));
          } catch {
            setError(t('settings.modelSettings.gptDiscoveryFailed'));
          } finally {
            setBusy(false);
          }
        }}
        submitDisabled={!key.trim() || !url.trim() || Boolean(ids && !model) || limitInvalid}
        submitLabel={
          ids
            ? t('settings.modelSettings.saveModel')
            : t('settings.modelSettings.verifyKeyAndGetModels')
        }
      >
        <UiSelect
          label={t('settings.modelSettings.provider')}
          value={provider}
          disabled={busy}
          options={[
            ...presets.map((p) => ({ label: p.name, value: p.url })),
            { label: t('settings.modelSettings.customCompatibleService'), value: 'custom' },
          ]}
          onChange={(next) => {
            setProvider(next);
            setBaseUrl(next === 'custom' ? '' : next);
            setKey('');
            setModel('');
            setName('');
            setIds(undefined);
            setError('');
            setProtocol(
              (presets.find((p) => p.url === next)?.protocol as RuntimeModelProtocol) ??
                protocols[0]!,
            );
          }}
        />
        <label className="settings-form-field">
          <span className="settings-key-heading">
            {t('settings.decisionSettings.apiKey')}{' '}
            {provider === 'https://api.openai.com/v1' && (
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
            autoComplete="new-password"
            required
            disabled={busy}
            value={key}
            onChange={(e) => {
              setKey(e.target.value);
              setEditingKey(true);
              setIds(undefined);
              setModel('');
              setError('');
            }}
          />
        </label>

        {provider === 'custom' && (
          <>
            <label className="settings-form-field">
              {t('settings.modelSettings.serviceUrl')}
              <Input
                variant="secondary"
                type="url"
                required
                disabled={busy}
                value={baseUrl}
                onChange={(e) => {
                  setBaseUrl(e.target.value);
                  setIds(undefined);
                  setModel('');
                }}
              />
            </label>
            {protocols.length > 1 && (
              <UiSelect
                label={t('settings.modelSettings.protocol')}
                value={protocol}
                options={protocols.map((p) => ({ label: p, value: p }))}
                disabled={busy}
                onChange={(v) => setProtocol(v as RuntimeModelProtocol)}
              />
            )}
          </>
        )}
        {ids && (
          <UiSelect
            label={t('settings.modelSettings.modelId')}
            value={model}
            disabled={busy}
            options={ids.map((id) => ({ label: id, value: id }))}
            onChange={(id) => {
              setModel(id);
              setName(id);
            }}
          />
        )}
        <MaxOutputTokensField
          protocol={protocol}
          value={maxOutputTokens}
          disabled={busy}
          onChange={setMaxOutputTokens}
        />
        {error && <FeedbackToast tone="danger">{error}</FeedbackToast>}
      </SettingsFormDialog>
    );
  return (
    <SettingsFormDialog
      title={t(value ? 'settings.modelSettings.editModel' : 'settings.modelSettings.addModel')}
      onClose={onCancel}
      onSubmit={submit}
      submitLabel={t(busy ? 'settings.modelSettings.saving' : 'settings.modelSettings.saveModel')}
      submitDisabled={!name.trim() || !model.trim() || !baseUrl.trim() || limitInvalid}
      busy={busy}
    >
      <label className="settings-form-field">
        {t('settings.modelSettings.displayName')}
        <Input
          variant="secondary"
          aria-label={t('settings.modelSettings.modelDisplayName')}
          value={name}
          required
          maxLength={256}
          disabled={busy}
          onChange={(e) => setName(e.target.value)}
        />
      </label>
      {protocols.length > 1 && (
        <UiSelect
          label={t('settings.modelSettings.protocol')}
          accessibleLabel={t('settings.modelSettings.modelProtocol')}
          value={protocol}
          disabled={busy}
          onChange={(value) => setProtocol(value as RuntimeModelProtocol)}
          options={protocols.map((protocol) => ({
            value: protocol,
            label: protocol === 'responses' ? 'Responses' : 'Chat Completions',
          }))}
        />
      )}
      <label className="settings-form-field">
        {t('settings.modelSettings.serviceUrl')}
        <Input
          variant="secondary"
          aria-label={t('settings.modelSettings.modelServiceUrl')}
          value={baseUrl}
          type="url"
          placeholder="https://api.example.com/v1"
          required
          disabled={busy}
          onChange={(e) => setBaseUrl(e.target.value)}
        />
      </label>
      <label className="settings-form-field">
        {t('settings.modelSettings.modelId')}
        <Input
          variant="secondary"
          aria-label={t('settings.modelSettings.modelId')}
          value={model}
          required
          maxLength={256}
          placeholder={t('settings.modelSettings.modelIdFromTheProvider')}
          disabled={busy}
          onChange={(e) => setModel(e.target.value)}
        />
      </label>
      <label className="settings-form-field">
        {t('settings.decisionSettings.apiKey')}
        <Input
          variant="secondary"
          aria-label={t('settings.modelSettings.modelApiKey')}
          type="password"
          autoComplete="new-password"
          value={value?.hasApiKey && !editingKey ? '••••••••••••' : key}
          disabled={busy}
          placeholder={t('settings.decisionSettings.apiKey')}
          onFocus={(e) => {
            if (value?.hasApiKey && !editingKey) e.target.select();
          }}
          onChange={(e) => {
            setKey(!editingKey ? e.target.value.replaceAll('•', '') : e.target.value);
            setEditingKey(true);
          }}
        />
      </label>
      <MaxOutputTokensField
        protocol={protocol}
        value={maxOutputTokens}
        disabled={busy}
        onChange={setMaxOutputTokens}
      />
      {error && <FeedbackToast tone="danger">{error}</FeedbackToast>}
    </SettingsFormDialog>
  );
}
