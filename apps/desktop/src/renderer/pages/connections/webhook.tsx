import { useEffect, useRef, useState } from 'react';
import { Input } from '@heroui/react/input';
import type {
  ChannelConnectionView,
  ChannelIdentity,
  ChannelPresentation,
} from '@hi-harness/contracts';
import { client } from '../../host/chat-client.js';
import { t } from '../../i18n/locale.js';
import { IconButton } from '../../ui/components.js';
import { FeedbackToast } from '../../ui/result-toast.js';
import { prepareAccountAvatar } from '../accounts/account-avatar.js';
import { copyRequest } from '../chat/event-reference.js';
import { SettingsFormDialog } from '../settings/settings-form-dialog.js';
import { SettingsFormLabel } from '../settings/settings-form-row.js';
import './webhook.css';

export function WebhookForm({
  app,
  editing,
  onClose,
  onSave,
}: {
  app: ChannelPresentation;
  editing?: ChannelConnectionView | undefined;
  onClose(): void;
  onSave(identity: ChannelIdentity): Promise<void>;
}) {
  const [name, setName] = useState(editing?.identity?.name ?? '');
  const [logo, setLogo] = useState(editing?.identity?.logo);
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const picker = useRef<HTMLInputElement>(null);

  async function upload(file: File) {
    setBusy(true);
    setError('');
    try {
      setLogo(await prepareAccountAvatar(file));
    } catch {
      setError(t('settings.accounts.avatarInvalid'));
    } finally {
      setBusy(false);
    }
  }

  async function submit() {
    setBusy(true);
    setError('');
    try {
      await onSave({ name: name.trim(), ...(logo ? { logo } : {}) });
    } catch {
      setError(t('settings.connections.couldNotCompleteTheAction'));
    } finally {
      setBusy(false);
    }
  }

  return (
    <SettingsFormDialog
      title={t(editing ? 'webhook.edit' : 'webhook.create', { app: app.name })}
      className="webhook-dialog"
      onClose={onClose}
      onSubmit={submit}
      submitLabel={t(editing ? 'desktop.action.save' : 'webhook.submit')}
      submitDisabled={!name.trim()}
      busy={busy}
    >
      <label className="settings-form-field">
        <SettingsFormLabel>{t('webhook.name')}</SettingsFormLabel>
        <Input
          variant="secondary"
          value={name}
          maxLength={80}
          required
          disabled={busy}
          aria-label={t('webhook.name')}
          onChange={(e) => setName(e.target.value)}
        />
      </label>
      <div className="settings-form-field">
        <SettingsFormLabel>{t('webhook.icon')}</SettingsFormLabel>
        <div className="webhook-line">
          <img src={logo ?? app.logo} alt="" />
          <input
            type="file"
            ref={picker}
            hidden
            accept="image/png,image/jpeg,image/webp,image/gif"
            onChange={(e) => {
              const file = e.currentTarget.files?.[0];
              e.currentTarget.value = '';
              if (file) void upload(file);
            }}
          />
          <button type="button" disabled={busy} onClick={() => picker.current?.click()}>
            {t('webhook.choose')}
          </button>
          {logo && (
            <button type="button" disabled={busy} onClick={() => setLogo(undefined)}>
              {t('settings.appearance.reset')}
            </button>
          )}
        </div>
      </div>
      {error && <FeedbackToast tone="danger">{error}</FeedbackToast>}
    </SettingsFormDialog>
  );
}

export function IngressAddress({ connectionId }: { connectionId: string }) {
  const [url, setUrl] = useState('');
  const [visible, setVisible] = useState(false);
  const [failed, setFailed] = useState(false);
  const [retry, setRetry] = useState(0);
  const [notice, setNotice] = useState<'copied' | 'failed'>();

  useEffect(() => {
    let active = true;
    void client.channelIngressUrl(connectionId).then(
      (result) => {
        if (active) setUrl(result.url);
      },
      () => {
        if (active) setFailed(true);
      },
    );
    return () => {
      active = false;
    };
  }, [connectionId, retry]);

  async function copy() {
    try {
      await copyRequest(url);
      setNotice('copied');
    } catch {
      setNotice('failed');
    }
  }
  return (
    <section className="settings-form-field">
      <div className="webhook-line">
        <SettingsFormLabel>{t('connection.ingressUrl')}</SettingsFormLabel>
        {url && (
          <>
            <button className="webhook-end" type="button" onClick={() => setVisible(!visible)}>
              {t(visible ? 'settings.accountForm.hide' : 'settings.accountForm.show')}
            </button>
            <IconButton icon="copy" label={t('connection.copyUrl')} onClick={() => void copy()} />
          </>
        )}
      </div>
      {failed ? (
        <p role="alert">
          {t('webhook.unavailable')}{' '}
          <button
            type="button"
            onClick={() => {
              setFailed(false);
              setRetry((n) => n + 1);
            }}
          >
            {t('market.retry')}
          </button>
        </p>
      ) : (
        <textarea
          readOnly
          spellCheck={false}
          aria-label={t('connection.ingressUrl')}
          className="webhook-url"
          rows={visible ? 4 : 2}
          value={
            !url
              ? t('desktop.action.loading')
              : visible
                ? url
                : new URL(url).origin + '/v1/connections/••••/ingest?key=••••••••'
          }
        />
      )}
      {notice === 'copied' && <FeedbackToast>{t('connection.urlCopied')}</FeedbackToast>}
      {notice === 'failed' && (
        <FeedbackToast tone="danger">{t('connection.copyFailed')}</FeedbackToast>
      )}
    </section>
  );
}

export function WebhookDetail({
  item,
  onEdit,
  onDisconnect,
  onClose,
}: {
  item: ChannelConnectionView;
  onEdit(): void;
  onDisconnect(): Promise<void>;
  onClose(): void;
}) {
  const [confirm, setConfirm] = useState(false);
  const [busy, setBusy] = useState(false);
  const [failed, setFailed] = useState(false);
  async function disconnect() {
    setBusy(true);
    try {
      await onDisconnect();
    } catch {
      setFailed(true);
      setBusy(false);
    }
  }
  return (
    <SettingsFormDialog title={t('webhook.details')} className="webhook-dialog" onClose={onClose}>
      <div className="webhook-line">
        <img src={item.identity?.logo ?? item.presentation.logo} alt="" />
        <div className="webhook-title">
          <strong>{item.identity?.name ?? item.presentation.name}</strong>
          {item.identity && <span>{item.presentation.name}</span>}
        </div>
        <IconButton
          className="webhook-end"
          icon="edit"
          label={t('desktop.action.edit')}
          onClick={onEdit}
        />
      </div>
      <IngressAddress connectionId={item.connectionId} />
      <details>
        <summary>{t('webhook.example')}</summary>
        <pre className="request-original">{`curl --json '{"title":"Hello","text":"Ready"}' \\\n  "$WEBHOOK_URL"`}</pre>
      </details>
      {confirm ? (
        <>
          <p>{t('webhook.stop')}</p>
          <div className="webhook-line">
            <button disabled={busy} onClick={() => setConfirm(false)}>
              {t('desktop.action.cancel')}
            </button>
            <button
              className="webhook-disconnect webhook-end"
              disabled={busy}
              onClick={() => void disconnect()}
            >
              {t('settings.connections.confirmDisconnection')}
            </button>
          </div>
        </>
      ) : (
        <div className="webhook-line">
          <button className="webhook-disconnect webhook-end" onClick={() => setConfirm(true)}>
            {t('settings.connections.disconnect')}
          </button>
        </div>
      )}
      {failed && (
        <FeedbackToast tone="danger">
          {t('settings.connections.couldNotCompleteTheAction')}
        </FeedbackToast>
      )}
    </SettingsFormDialog>
  );
}
