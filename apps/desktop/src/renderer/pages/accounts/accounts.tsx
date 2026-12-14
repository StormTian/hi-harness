import { useScreenView } from '../../host/analytics.js';
import { warnOnboardingStyle } from '../settings/assistant-style.js';
import { Input } from '@heroui/react/input';
import { SetupProgress, WelcomeStory } from '../onboarding/setup-frame.js';
import { transitionSetup } from '../onboarding/setup-transition.js';
import { desktopBridge, installedWindows } from '../../host/desktop-bridge.js';
import { FeedbackToast, useResultToast } from '../../ui/result-toast.js';
import { hasSetup, presentation } from '../../app/desktop-presentation.js';
import { OverlayPresence } from '../../ui/overlay-presence.js';
import { desktopAgentName, t } from '../../i18n/locale.js';
import { FirstLogin } from '../../app/desktop-presentation.js';
import { onboardingKey, readOnboarding } from '../onboarding/onboarding-state.js';
import { LanguageSettings } from '../settings/language-settings.js';
import { LoadingLabel } from '../../ui/loading.js';
import { useLaunchContent } from '../../app/launch-content.js';
import { useEffect, useRef, useState, type ReactNode } from 'react';
import type { AccountSessionView, AccountView, AgentView } from '@hi-harness/contracts';
import {
  accountRequest,
  desktopIdentity,
  rememberIdentity,
  reloadIdentity,
  type DesktopAccountStatus,
} from '../../host/account-client.js';
import { client } from '../../host/chat-client.js';
import { Drawer, Icon, IconButton } from '../../ui/components.js';
import { SettingsFormDialog } from '../settings/settings-form-dialog.js';
import { AccountAvatar, accountDisplayName, prepareAccountAvatar } from './account-avatar.js';
import { PetAvatar as Avatar } from '../pets/pet-avatar.js';

import {
  AccountForm,
  LocalNameForm,
  rememberLoginAccount,
  accountErrorText as errorText,
  type AccountLoginProvider,
} from './account-form.js';

export async function changeIdentity(
  action:
    | 'local'
    | 'login'
    | 'register'
    | 'logout'
    | 'selectAgent'
    | 'changePassword'
    | 'externalLogin',
  input?: unknown,
  restartOnboarding = false,
) {
  const receipt = await accountRequest(action, input);
  if (receipt.replyStyleUnconfirmed) warnOnboardingStyle(true);
  try {
    if (
      restartOnboarding ||
      action === 'local' ||
      action === 'externalLogin' ||
      action === 'register'
    ) {
      const { session } = await accountRequest('session');
      if (
        session &&
        (restartOnboarding ||
          action === 'local' ||
          action === 'register' ||
          hasSetup(session.account.providerId))
      ) {
        const key = onboardingKey(session);
        const stage = readOnboarding(localStorage, key);
        if (restartOnboarding) {
          localStorage.removeItem(key + ':kind');
          localStorage.removeItem(key + ':profile');
        }
        if (restartOnboarding || !stage || (action === 'register' && stage === 'welcome'))
          localStorage.setItem(key, hasSetup(session.account.providerId) ? 'connectors' : 'agent');
      }
    }
  } finally {
    client.close();
    reloadIdentity();
  }
}

export function useAccountLoginOptions() {
  const [options, setOptions] = useState<{
    items: AccountLoginProvider[];
    transferGuest?: string;
  }>();
  const [error, setError] = useState('');
  useEffect(() => {
    let active = true;
    void accountRequest('providers')
      .then((value) => {
        if (active) setOptions(value);
      })
      .catch((failure) => {
        if (active) setError(errorText(failure));
      });
    return () => {
      active = false;
    };
  }, []);
  return { options, error };
}

function SignInPage() {
  const [restartOnboarding, setRestartOnboarding] = useState(false);
  const { options, error } = useAccountLoginOptions();
  const [busy, setBusy] = useState(false);
  useScreenView(options || error ? 'sign_in' : undefined);
  if (!options && !error) return <p role="status">{t('settings.accounts.preparingSignIn')}</p>;
  const { items: providers = [], transferGuest } = options ?? {};
  const localFirstRun = !presentation && (desktopBridge() || installedWindows());
  const form = localFirstRun ? (
    <LocalNameForm
      transferGuest={transferGuest}
      emailError={error}
      submitEmail={
        providers.some((provider) => provider.exclusive)
          ? undefined
          : ({ action, input }) => changeIdentity(action, input, restartOnboarding)
      }
      submit={(displayName, voice) =>
        changeIdentity('local', { displayName, ...(voice ? { voice } : {}) }, restartOnboarding)
      }
      onBusyChange={setBusy}
    />
  ) : (
    <AccountForm
      transferGuest={transferGuest}
      providers={providers}
      onExternalLogin={(providerId) => changeIdentity('externalLogin', { providerId })}
      onBusyChange={setBusy}
      onSubmit={({ action, input }) => changeIdentity(action, input, restartOnboarding)}
    >
      {error && <FeedbackToast tone="danger">{error}</FeedbackToast>}
    </AccountForm>
  );
  const language = <LanguageSettings login disabled={busy} />;
  if (localFirstRun)
    return (
      <main className="onboarding setup-layout signed-out-welcome">
        <WelcomeStory agentName={desktopAgentName()} intro />
        {language}
        <section className="onboarding-panel setup-stage-panel">
          {restartOnboarding && <SetupProgress step={1} languageInShell />}
          <div className="setup-step-body">{form}</div>
          {!restartOnboarding && (
            <button
              type="button"
              className="account-link restart-onboarding-link"
              disabled={busy}
              onClick={() => transitionSetup(() => setRestartOnboarding(true))}
            >
              {t('setup.restartOnboarding')}
            </button>
          )}
        </section>
      </main>
    );
  if (providers.some((p) => hasSetup(p.id)))
    return (
      <FirstLogin tools={language} name={desktopAgentName()}>
        {form}
      </FirstLogin>
    );
  return (
    <main className="account-welcome">
      {language}
      <div className="account-card">
        <Avatar />
        {form}
      </div>
    </main>
  );
}

export function AccountGate({
  children,
}: {
  children: (
    session: AccountSessionView,
    onUpdated: (updated: AccountSessionView) => void,
  ) => ReactNode;
}) {
  const [status, setStatus] = useState<DesktopAccountStatus>();
  const [error, setError] = useState('');
  const [retry, setRetry] = useState(0);
  useEffect(() => {
    let active = true;
    let pending = false;
    let lastCheck = 0;
    let refreshSession = false;
    let timer: number | undefined;
    setError('');
    async function check(initial = false, force = false) {
      if (!active || pending) return;
      if (
        !initial &&
        !force &&
        (!refreshSession || document.hidden || Date.now() - lastCheck < 30_000)
      )
        return;
      pending = true;
      lastCheck = Date.now();
      const identity = desktopIdentity();
      let verifyProviderAfterInitial = false;
      try {
        const value = await accountRequest(
          'session',
          initial ? { verifyProvider: false } : undefined,
        );
        if (!active || desktopIdentity() !== identity) return;
        if (initial) {
          rememberIdentity(value);
          rememberLoginAccount(value.session?.account);
          setStatus(value);
          refreshSession = hasSetup(value.session?.account.providerId);
          verifyProviderAfterInitial = Boolean(value.session?.account.providerId);
          if (refreshSession)
            timer = window.setInterval(() => void check(), presentation!.sessionRefreshMs);
        } else if (!value.session || value.revision !== identity) {
          client.close();
          reloadIdentity();
        } else if (value.session.account.avatarDataUrl) {
          setStatus((current) =>
            current?.session && !current.session.account.avatarDataUrl ? value : current,
          );
        }
      } catch (failure) {
        if (active && initial) setError(errorText(failure));
      } finally {
        pending = false;
        if (verifyProviderAfterInitial && active) void check(false, true);
      }
    }
    const verify = () => void check(false, true);
    const focus = () => void check();
    // A feature can reject its own authorization while the hi harness account is still signed in.
    window.addEventListener('hh-session-expired', verify);
    window.addEventListener('hh-verify-provider-session', verify);
    window.addEventListener('focus', focus);
    void check(true);
    return () => {
      active = false;
      window.clearInterval(timer);
      window.removeEventListener('hh-session-expired', verify);
      window.removeEventListener('hh-verify-provider-session', verify);
      window.removeEventListener('focus', focus);
    };
  }, [retry]);
  useLaunchContent(Boolean(error || (status && !status.session)));
  if (status?.session) {
    const identity = status.revision;
    return children(status.session, (session) => {
      setStatus((current) => {
        if (
          !current?.session ||
          current.revision !== identity ||
          desktopIdentity() !== identity ||
          current.session.account.tenantId !== session.account.tenantId ||
          current.session.account.accountId !== session.account.accountId
        )
          return current;
        return { ...current, session };
      });
    });
  }
  if (status && !error) return <SignInPage />;
  return (
    <main className="account-welcome">
      <LanguageSettings login />
      <div className="account-card">
        <Avatar />
        {error ? (
          <>
            <FeedbackToast tone="danger">{error}</FeedbackToast>
            <button className="pill" onClick={() => setRetry(retry + 1)}>
              {t('settings.accounts.reconnect')}
            </button>
          </>
        ) : (
          <p>
            <LoadingLabel>{t('settings.accounts.connectingToTheLocalService')}</LoadingLabel>
          </p>
        )}
      </div>
    </main>
  );
}

export function AccountPanel({
  session,
  onAccountChange,
  onAgentChange,
  onClose,
}: {
  session: AccountSessionView;
  onAccountChange(account: AccountView): void;
  onAgentChange(agent: AgentView): void;
  onClose(): void;
}) {
  const [agents, setAgents] = useState<AgentView[]>([]);
  const [name, setName] = useState('');
  const creationAttempt = useRef<{ name: string; key: string } | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [editingName, setEditingName] = useState<string>();
  const [draftName, setDraftName] = useState('');
  const [nameError, setNameError] = useState('');
  const nameTrigger = useRef<HTMLButtonElement | null>(null);
  const { toast, showToast } = useResultToast();
  const [profileError, setProfileError] = useState('');
  const [dialog, setDialog] = useState<'create-agent' | 'password' | null>(null);
  const [createError, setCreateError] = useState('');
  const [currentPassword, setCurrentPassword] = useState('');
  const [newPassword, setNewPassword] = useState('');
  const [confirmation, setConfirmation] = useState('');
  const [passwordError, setPasswordError] = useState('');
  useEffect(() => {
    let stale = false;
    void client
      .agents()
      .then((value) => {
        if (!stale) setAgents(value.items);
      })
      .catch((failure) => {
        if (!stale) setError(errorText(failure));
      });
    return () => {
      stale = true;
    };
  }, []);
  async function select(agentId: string) {
    setBusy(true);
    setError('');
    try {
      await changeIdentity('selectAgent', { agentId });
    } catch (failure) {
      setError(errorText(failure));
      setBusy(false);
    }
  }
  function finishName() {
    setEditingName(undefined);
    setNameError('');
    requestAnimationFrame(() => nameTrigger.current?.focus());
  }
  function nameField(agent?: AgentView) {
    const id = agent ? agent.agentId : 'account';
    const value = agent ? desktopAgentName(agent) : session.account.displayName;
    const label = agent ? value : accountDisplayName(value);
    const editing = editingName === id;
    const editLabel = t(
      agent ? 'settings.accounts.editAgentName' : 'settings.accounts.editNickname',
    );
    const saveLabel = t(agent ? 'settings.accounts.saveName' : 'settings.accounts.saveNickname');
    const next = draftName.trim();
    const canSave = !busy && Boolean(next) && next !== value;
    return (
      <>
        <button
          type="button"
          className="account-edit-name"
          data-ui-tooltip={editLabel}
          aria-label={label + ' · ' + editLabel}
          disabled={busy || (editingName !== undefined && !editing)}
          hidden={editing}
          onClick={(event) => {
            nameTrigger.current = event.currentTarget;
            setDraftName(value);
            setNameError('');
            setEditingName(id);
          }}
        >
          <span>{label}</span>
          <Icon name="edit" />
        </button>
        {editing && (
          <div className="account-name-editing">
            <form
              className="account-nickname-editor"
              onSubmit={async (event) => {
                event.preventDefault();
                if (!canSave) return;
                setBusy(true);
                setNameError('');
                try {
                  if (agent) {
                    const renamed = await client.renameAgent(agent.agentId, next);
                    setAgents((items) =>
                      items.map((item) => (item.agentId === renamed.agentId ? renamed : item)),
                    );
                    if (renamed.agentId === session.agent.agentId) onAgentChange(renamed);
                  } else {
                    const updated = await accountRequest('updateProfile', { displayName: next });
                    onAccountChange(updated.account);
                  }
                  showToast(
                    t(
                      agent
                        ? 'settings.accounts.agentNameSaved'
                        : 'settings.accounts.nicknameSaved',
                    ),
                  );
                  finishName();
                } catch {
                  setNameError(
                    t(
                      agent
                        ? 'settings.accounts.couldNotSaveTheName'
                        : 'settings.accounts.couldNotSaveTheNickname',
                    ),
                  );
                } finally {
                  setBusy(false);
                }
              }}
              onKeyDownCapture={(event) => {
                if (event.key === 'Escape' && !event.nativeEvent.isComposing) {
                  event.preventDefault();
                  event.stopPropagation();
                  if (!busy) finishName();
                }
                if (event.key === 'Enter' && event.nativeEvent.isComposing) event.preventDefault();
              }}
            >
              <Input
                variant="secondary"
                autoFocus
                aria-label={t(
                  agent ? 'settings.accounts.newPaName' : 'settings.accounts.displayNickname',
                )}
                name={agent ? 'agentName' : 'displayName'}
                autoComplete={agent ? 'off' : 'nickname'}
                required
                maxLength={agent ? 120 : 80}
                disabled={busy}
                value={draftName}
                onChange={(event) => {
                  setDraftName(event.target.value);
                  setNameError('');
                }}
              />
              <IconButton icon="check" label={saveLabel} type="submit" disabled={!canSave} />
              <IconButton
                icon="close"
                label={t('desktop.action.cancel')}
                disabled={busy}
                onClick={finishName}
              />
            </form>
            {nameError && <FeedbackToast tone="danger">{nameError}</FeedbackToast>}
          </div>
        )}
      </>
    );
  }
  async function uploadAvatar(file: File) {
    const identity = desktopIdentity();
    setBusy(true);
    setProfileError('');
    let avatarDataUrl: string;
    try {
      avatarDataUrl = await prepareAccountAvatar(file);
    } catch {
      setProfileError(t('settings.accounts.avatarInvalid'));
      setBusy(false);
      return;
    }
    try {
      if (identity !== desktopIdentity()) return;
      const updated = await accountRequest('updateProfile', { avatarDataUrl });
      if (identity !== desktopIdentity()) return;
      onAccountChange(updated.account);
      showToast(t('settings.accounts.avatarSaved'));
    } catch {
      setProfileError(t('settings.accounts.avatarSaveFailed'));
    } finally {
      setBusy(false);
    }
  }
  async function createAgent() {
    setBusy(true);
    setCreateError('');
    try {
      const agentName = name.trim();
      if (creationAttempt.current?.name !== agentName)
        creationAttempt.current = { name: agentName, key: crypto.randomUUID() };
      const agent = await client.createAgent(agentName, creationAttempt.current.key);
      setAgents((current) =>
        current.some((item) => item.agentId === agent.agentId) ? current : [...current, agent],
      );
      setName('');
      creationAttempt.current = null;
      setDialog(null);
      await select(agent.agentId);
    } catch (failure) {
      setCreateError(
        t(
          failure instanceof Error && failure.message === 'invalid_request'
            ? 'settings.accounts.invalidAgentName'
            : 'settings.accounts.createAgentFailed',
        ),
      );
      setBusy(false);
    }
  }
  async function changePassword() {
    if (newPassword !== confirmation) {
      setPasswordError(t('settings.accounts.theNewPasswordsDoNot'));
      return;
    }
    if (new TextEncoder().encode(newPassword).length > 256) {
      setPasswordError(t('settings.accounts.theNewPasswordCanBe'));
      return;
    }
    setBusy(true);
    setPasswordError('');
    try {
      await changeIdentity('changePassword', { currentPassword, newPassword });
    } catch (failure) {
      setPasswordError(errorText(failure) + ' ' + t('settings.accounts.ifTheUpdateIsUnconfirmed'));
      setBusy(false);
    }
  }
  const accountIdLabel = t(
    session.account.kind === 'registered'
      ? session.account.username.includes('@')
        ? 'settings.accounts.signInEmail'
        : 'settings.accounts.signInAccount'
      : session.account.kind === 'external'
        ? 'settings.accounts.signInId'
        : 'settings.accounts.localAccount',
  );
  return (
    <Drawer
      title={t('settings.accounts.accountAndPa')}
      className="prd-dialog account-settings-panel"
      focusTitleOnOpen
      onClose={() => {
        if (!busy) onClose();
      }}
    >
      <section
        className="account-settings-section"
        aria-label={t('settings.accounts.accountSettings')}
      >
        <div className="account-avatar-editor">
          <div className="account-avatar-upload">
            <AccountAvatar account={session.account} />
            <span className="account-avatar-pencil" aria-hidden="true">
              <Icon name="edit" />
            </span>
            <input
              type="file"
              disabled={busy}
              accept="image/png,image/jpeg,image/webp,image/gif"
              aria-label={t('settings.accounts.uploadAvatar')}
              data-ui-tooltip={
                t('settings.accounts.uploadAvatar') + ' · ' + t('settings.accounts.avatarHint')
              }
              onChange={(event) => {
                const file = event.currentTarget.files?.[0];
                event.currentTarget.value = '';
                if (file) void uploadAvatar(file);
              }}
            />
          </div>
          <div className="account-profile-text">
            {nameField()}
            <p className="account-login-id">
              <span className="visually-hidden">{accountIdLabel} </span>
              {session.account.username}
            </p>
          </div>
        </div>
        {toast}
        {profileError && <FeedbackToast tone="danger">{profileError}</FeedbackToast>}
      </section>
      <section className="account-agent-section" aria-label={t('settings.accounts.personalAgents')}>
        <header>
          <h3>{t('settings.accounts.personalAgents')}</h3>
          <button
            className="pill account-add-agent"
            type="button"
            disabled={busy}
            onClick={() => {
              setCreateError('');
              setDialog('create-agent');
            }}
          >
            <Icon name="plus" />
            {t('settings.accounts.createPa')}
          </button>
        </header>
        <div className="pa-list">
          {agents.map((agent) => (
            <div
              className={'pa-option' + (agent.agentId === session.agent.agentId ? ' selected' : '')}
              key={agent.agentId}
            >
              {nameField(agent)}
              {agent.agentId === session.agent.agentId ? (
                <small>
                  <Icon name="check" />
                  {t('settings.accounts.currentPa')}
                </small>
              ) : (
                <button
                  className="account-switch-agent"
                  type="button"
                  disabled={busy}
                  aria-label={t('settings.accounts.switchToAgent', {
                    name: desktopAgentName(agent),
                  })}
                  onClick={() => void select(agent.agentId)}
                >
                  {t('settings.accounts.switch')}
                </button>
              )}
            </div>
          ))}
        </div>
      </section>
      <section className="account-actions" aria-label={t('settings.accounts.accountOptions')}>
        {session.account.kind === 'registered' && (
          <button
            type="button"
            disabled={busy}
            onClick={() => {
              setPasswordError('');
              setDialog('password');
            }}
          >
            {t('settings.accounts.changePassword')}
            <Icon name="chevron" />
          </button>
        )}
        <button
          type="button"
          disabled={busy}
          onClick={() => {
            setBusy(true);
            void changeIdentity('logout').catch((failure) => {
              setError(errorText(failure));
              setBusy(false);
            });
          }}
        >
          {t('settings.accounts.signOut')}
          <Icon name="logout" />
        </button>
      </section>
      {error && <FeedbackToast tone="danger">{error}</FeedbackToast>}
      {dialog === 'create-agent' && (
        <SettingsFormDialog
          title={t('settings.accounts.createPa')}
          onClose={() => {
            setName('');
            setCreateError('');
            setDialog(null);
          }}
          onSubmit={createAgent}
          submitLabel={t('settings.accounts.createPa')}
          submitDisabled={!name.trim()}
          busy={busy}
        >
          <label className="settings-form-field">
            {t('settings.accounts.newPaName')}
            <Input
              variant="secondary"
              name="agentName"
              placeholder={t('settings.accounts.forExampleWorkAssistantOr')}
              required
              maxLength={120}
              disabled={busy}
              value={name}
              onChange={(event) => {
                setName(event.target.value);
                setCreateError('');
              }}
            />
          </label>
          {createError && <FeedbackToast tone="danger">{createError}</FeedbackToast>}
        </SettingsFormDialog>
      )}
      {dialog === 'password' && (
        <SettingsFormDialog
          title={t('settings.accounts.changePassword')}
          onClose={() => {
            setDialog(null);
            setCurrentPassword('');
            setNewPassword('');
            setConfirmation('');
          }}
          onSubmit={changePassword}
          submitLabel={t('settings.accounts.updatePassword')}
          submitDisabled={!currentPassword || !newPassword || !confirmation}
          busy={busy}
        >
          <input
            type="text"
            name="username"
            autoComplete="username"
            value={session.account.username}
            readOnly
            hidden
          />
          <label className="settings-form-field">
            {t('settings.accounts.currentPassword')}
            <Input
              variant="secondary"
              name="currentPassword"
              type="password"
              autoComplete="current-password"
              required
              maxLength={256}
              disabled={busy}
              value={currentPassword}
              onChange={(event) => {
                setCurrentPassword(event.target.value);
                setPasswordError('');
              }}
            />
          </label>
          <label className="settings-form-field">
            {t('settings.accounts.newPassword')}
            <Input
              variant="secondary"
              name="newPassword"
              type="password"
              autoComplete="new-password"
              required
              minLength={10}
              maxLength={256}
              disabled={busy}
              value={newPassword}
              onChange={(event) => {
                setNewPassword(event.target.value);
                setPasswordError('');
              }}
            />
          </label>
          <label className="settings-form-field">
            {t('settings.accounts.confirmNewPassword')}
            <Input
              variant="secondary"
              name="confirmNewPassword"
              type="password"
              autoComplete="new-password"
              required
              minLength={10}
              maxLength={256}
              disabled={busy}
              value={confirmation}
              onChange={(event) => {
                setConfirmation(event.target.value);
                setPasswordError('');
              }}
            />
          </label>
          <p className="account-hint">{t('settings.accounts.useAtLeast10Characters')}</p>
          {passwordError && <FeedbackToast tone="danger">{passwordError}</FeedbackToast>}
        </SettingsFormDialog>
      )}
    </Drawer>
  );
}

export function AccountMenu({
  account,
  onConfigure,
}: {
  account: AccountView;
  onConfigure(): void;
}) {
  const [open, setOpen] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const container = useRef<HTMLDivElement>(null);
  const trigger = useRef<HTMLButtonElement>(null);
  const options = useRef<HTMLDivElement>(null);
  const label = accountDisplayName(account.displayName);
  // WebKit can mark restored focus as visible even after a pointer-opened menu.
  // Show the avatar ring when the user explicitly navigates with the keyboard.
  useEffect(() => {
    const button = trigger.current!;
    const keyboard = (event: KeyboardEvent) => {
      if (event.key === 'Tab' || event.key.startsWith('Arrow'))
        button.setAttribute('data-keyboard-navigation', '');
    };
    const pointer = () => button.removeAttribute('data-keyboard-navigation');
    document.addEventListener('keydown', keyboard, true);
    document.addEventListener('pointerdown', pointer, true);
    return () => {
      document.removeEventListener('keydown', keyboard, true);
      document.removeEventListener('pointerdown', pointer, true);
    };
  }, []);
  useEffect(() => {
    if (!open) return;
    const outside = (event: PointerEvent) => {
      if (!container.current?.contains(event.target as Node)) setOpen(false);
    };
    document.addEventListener('pointerdown', outside);
    return () => document.removeEventListener('pointerdown', outside);
  }, [open]);
  return (
    <div
      className="account-menu"
      ref={container}
      onBlur={(event) => {
        if (!event.currentTarget.contains(event.relatedTarget)) setOpen(false);
      }}
      onKeyDown={(event) => {
        if (event.key === 'Escape') {
          event.stopPropagation();
          setOpen(false);
          trigger.current?.focus();
        }
      }}
    >
      <button
        type="button"
        className="account-switch"
        ref={trigger}
        aria-label={t('settings.accounts.accountMenu') + ': ' + label}
        aria-haspopup="menu"
        aria-expanded={open}
        aria-controls="account-dropdown"
        onClick={() => setOpen((value) => !value)}
        onKeyDown={(event) => {
          if (!['ArrowDown', 'ArrowUp'].includes(event.key)) return;
          event.preventDefault();
          setOpen(true);
          requestAnimationFrame(() => options.current?.querySelector('button')?.focus());
        }}
      >
        <AccountAvatar account={account} />
      </button>
      <OverlayPresence>
        {open && (
          <div className="account-dropdown" data-overlay-surface>
            <div className="account-dropdown-card">
              <div className="account-dropdown-profile">
                <AccountAvatar account={account} />
                <strong data-ui-tooltip={label}>{label}</strong>
              </div>
              <div
                className="account-dropdown-options"
                id="account-dropdown"
                role="menu"
                aria-label={t('settings.accounts.accountOptions')}
                ref={options}
                onKeyDown={(event) => {
                  if (!['ArrowDown', 'ArrowUp', 'Home', 'End'].includes(event.key)) return;
                  event.preventDefault();
                  const buttons = [
                    ...event.currentTarget.querySelectorAll<HTMLButtonElement>(
                      'button:not(:disabled)',
                    ),
                  ];
                  const index = buttons.indexOf(document.activeElement as HTMLButtonElement);
                  const next =
                    event.key === 'Home'
                      ? 0
                      : event.key === 'End'
                        ? buttons.length - 1
                        : (index + (event.key === 'ArrowDown' ? 1 : buttons.length - 1)) %
                          buttons.length;
                  buttons[next]?.focus();
                }}
              >
                <button
                  type="button"
                  role="menuitem"
                  disabled={busy}
                  onClick={() => {
                    trigger.current?.focus({ preventScroll: true });
                    setOpen(false);
                    onConfigure();
                  }}
                >
                  <Icon name="sliders" />
                  {t('settings.title')}
                </button>
                <button
                  type="button"
                  role="menuitem"
                  disabled={busy}
                  onClick={() => {
                    setBusy(true);
                    setError('');
                    void changeIdentity('logout').catch((failure) => {
                      setError(errorText(failure));
                      setBusy(false);
                    });
                  }}
                >
                  <Icon name="logout" />
                  {busy ? (
                    <LoadingLabel>{t('settings.accounts.signingOut')}</LoadingLabel>
                  ) : (
                    t('settings.accounts.signOut')
                  )}
                </button>
              </div>
              {error && <FeedbackToast tone="danger">{error}</FeedbackToast>}
            </div>
          </div>
        )}
      </OverlayPresence>
    </div>
  );
}
