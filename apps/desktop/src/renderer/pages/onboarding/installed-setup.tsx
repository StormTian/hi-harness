import { useScreenView } from '../../host/analytics.js';
import { warnOnboardingStyle } from '../settings/assistant-style.js';
import type { ReplyVoice } from '@hi-harness/contracts';
import { Button } from '@heroui/react/button';
import { FeedbackToast } from '../../ui/result-toast.js';
import { transitionSetup } from './setup-transition.js';
import { useDesktopLanguage } from '../../i18n/locale.js';
import { SetupPrimaryLabel, SetupProgress, WelcomeStory } from './setup-frame.js';
import { hasSetup } from '../../app/desktop-presentation.js';
import { desktopBridge } from '../../host/desktop-bridge.js';
import { desktopAgentName, desktopLanguage, t } from '../../i18n/locale.js';
import { FirstLogin, FirstRunFrame } from '../../app/desktop-presentation.js';
import { LanguageSettings } from '../settings/language-settings.js';
import { LoadingLabel } from '../../ui/loading.js';
import { CliCode } from '../../ui/cli-code.js';
import { useLaunchContent } from '../../app/launch-content.js';
import { useEffect, useRef, useState } from 'react';
import {
  AccountForm,
  LocalNameForm,
  accountErrorText,
  rememberLoginAccount,
  type AccountLoginProvider,
  type AccountSubmission,
} from '../accounts/account-form.js';
import {
  runtimeKinds,
  type AccountSessionView,
  type DesktopDecisionContribution,
} from '@hi-harness/contracts';
import type { DesktopAccountStatus } from '../../host/account-client.js';
import { Icon } from '../../ui/components.js';
import { onboardingKey, readOnboarding } from './onboarding-state.js';
import {
  harnessLabels,
  runtimeIcons,
  type CodexCliProgress,
} from '../harnesses/harness-settings.js';
import { codexLoginLabel, type CodexLoginStatus } from '../harnesses/codex-status.js';

interface Decision {
  enabled: boolean;
  provider: string;
  endpoint: string;
  model: string;
  tokenEnv: string;
  headers?: Record<string, string>;
  timeoutMs?: number;
  maxOutputTokens?: number;
}
interface Settings {
  version: number;
  codexPath: string;
  isolatedCodexHome?: boolean;
  decision: Decision;
}
interface SetupState {
  accountStatus: DesktopAccountStatus;
  providers: { items: AccountLoginProvider[]; transferGuest?: string };
  settings: Settings;
  defaults: Decision;
  decisionProviders: DesktopDecisionContribution[];
  codex: {
    state: 'ready' | 'login' | 'missing' | 'failed';
    canRepair?: boolean;
    detail?: string;
    loginStatus?: CodexLoginStatus;
    version?: string;
    reused?: boolean;
  };
}
async function call<T = SetupState>(action: string, input?: unknown): Promise<T> {
  const bridge = desktopBridge();
  if (!bridge) throw new Error(t('settings.installedSetup.openTheHhDesktopApp'));
  return bridge.postMessage({
    method: 'installedSetup',
    action,
    ...(input ? { input } : {}),
  }) as Promise<T>;
}
// React StrictMode and window focus may ask concurrently; there is only one native inspection.
let checking: Promise<SetupState> | undefined;
const inspect = () =>
  (checking ??= call('inspect').finally(() => {
    checking = undefined;
  }));
const failureText = (error: unknown) => {
  const message = error instanceof Error ? error.message : String(error);
  return /^[a-z_]+$/.test(message) ? accountErrorText(error) : message;
};

export function EnvironmentProgress({ progress }: { progress: CodexCliProgress }) {
  const phase = {
    checking: 'settings.installedSetup.checkingTheCodexEnvironment',
    downloading: 'settings.harnessSettings.downloadingCodexCli',
    verifying: 'settings.harnessSettings.verifyingDownload',
    installing: 'settings.harnessSettings.installingAndCheckingCodexCli',
    activating: 'settings.onboarding.activatingCodex',
  } as const;
  const label = t(phase[progress.phase]);
  const downloading = progress.phase === 'downloading' && progress.totalBytes > 0;
  return (
    <div className="codex-update-progress" role="status">
      <p>{label}</p>
      <progress
        aria-label={label}
        style={{ width: '100%' }}
        value={downloading ? progress.receivedBytes : undefined}
        max={downloading ? progress.totalBytes : undefined}
      />
      {downloading && (
        <span>
          {Math.floor((progress.receivedBytes / progress.totalBytes) * 100)}%{' '}
          {(progress.receivedBytes / 1_000_000).toFixed(1)} /{' '}
          {(progress.totalBytes / 1_000_000).toFixed(1)} MB
        </span>
      )}
    </div>
  );
}

export function InstalledSetupView() {
  useDesktopLanguage();
  const settingsOnly = location.hash === '#setup-settings';
  const autoEnterStarted = useRef(false);
  const loginProvider = useRef<string>(undefined);
  const [step, setStep] = useState<'account' | 'configure'>(settingsOnly ? 'configure' : 'account');
  const [account, setAccount] = useState<AccountSessionView>();
  const [state, setState] = useState<SetupState>();
  const [loginOptions, setLoginOptions] =
    useState<Pick<SetupState, 'accountStatus' | 'providers'>>();
  const [settings, setSettings] = useState<Settings>();
  const [busy, setBusy] = useState('');
  const [signingIn, setSigningIn] = useState(false);
  const [error, setError] = useState('');
  const [detecting, setDetecting] = useState(true);
  const [scanResults, setScanResults] = useState<Record<string, string>>({});
  useEffect(() => {
    if (settingsOnly) return;
    let active = true;
    void call<{ loginStatus: string; currentVersion?: string } | null>('scanResult', {
      kind: 'codex',
    })
      .then((value) => {
        if (!active || !value) return;
        const label = !value.currentVersion
          ? 'settings.onboarding.notInstalled'
          : ['unknown', 'signedOut'].includes(value.loginStatus)
            ? 'settings.onboarding.needsConfiguration'
            : 'settings.codexAccount.signedIn';
        setScanResults((previous) => ({ ...previous, codex: label }));
      })
      .catch(() => {
        if (active)
          setScanResults((previous) => ({ ...previous, codex: 'settings.onboarding.unverified' }));
      });
    void call<Record<string, boolean> | null>('scanResult', { kind: 'others' })
      .then((value) => {
        if (!active || !value) return;
        setScanResults((previous) => ({
          ...previous,
          ...Object.fromEntries(
            Object.entries(value).map(([kind, installed]) => [
              kind,
              installed
                ? 'settings.onboarding.needsConfiguration'
                : 'settings.onboarding.notInstalled',
            ]),
          ),
        }));
      })
      .catch(() => {
        if (active)
          setScanResults((previous) => ({
            ...previous,
            ...Object.fromEntries(
              runtimeKinds
                .filter((kind) => kind !== 'codex')
                .map((kind) => [kind, 'settings.onboarding.unverified']),
            ),
          }));
      });
    return () => {
      active = false;
    };
  }, [settingsOnly]);

  const [codexProgress, setCodexProgress] = useState<CodexCliProgress | null>(null);
  useEffect(() => {
    const onProgress = (event: Event) =>
      setCodexProgress((event as CustomEvent<CodexCliProgress | null>).detail);
    window.addEventListener('hh-codex-cli-progress', onProgress);
    return () => window.removeEventListener('hh-codex-cli-progress', onProgress);
  }, []);
  const transferGuest = state?.providers.transferGuest ?? loginOptions?.providers.transferGuest;
  const loginProviders =
    state?.providers.items ??
    (loginOptions && !loginOptions.accountStatus.session
      ? loginOptions.providers.items
      : undefined);
  const contentReady = Boolean(state || error || loginProviders || account);
  useLaunchContent(contentReady);
  useScreenView(contentReady ? 'setup_' + step : undefined);
  function accept(value: SetupState) {
    setState(value);
    if (value.accountStatus.session) {
      setAccount(value.accountStatus.session);
      transitionSetup(() => setStep('configure'), false, true);
    }
    setSettings((previous) =>
      previous ? { ...previous, codexPath: value.settings.codexPath } : value.settings,
    );
  }
  useEffect(() => {
    let active = true;
    const check = () => {
      setDetecting(true);
      const inspectAfterLogin = async () => {
        if (!settingsOnly) {
          const value = await call<Pick<SetupState, 'accountStatus' | 'providers'>>('loginOptions');
          if (!active) return;
          setLoginOptions(value);
          if (!value.accountStatus.session) return;
          setAccount(value.accountStatus.session);
          transitionSetup(() => setStep('configure'), false, true);
          if (!autoEnterStarted.current) {
            autoEnterStarted.current = true;
            await prepareAfterLogin(value.accountStatus.session);
          }
          return;
        }
        return inspect();
      };
      void inspectAfterLogin()
        .then((value) => {
          if (active && value) {
            accept(value);
          }
        })
        .catch((error) => {
          if (active) setError(failureText(error));
        })
        .finally(() => {
          if (active) setDetecting(false);
        });
    };
    check();

    return () => {
      active = false;
    };
  }, [settingsOnly]);
  async function action(name: string) {
    setBusy(name);
    setError('');
    try {
      const result = await call(name);
      if (name === 'loginCodex' || name === 'repairCodex') accept(result);
    } catch (error) {
      setError(failureText(error));
    } finally {
      setBusy('');
    }
  }
  async function signIn(
    action: 'login' | 'register' | 'externalLogin' | 'local',
    input?:
      | AccountSubmission['input']
      | { providerId: string }
      | { displayName: string; voice?: ReplyVoice },
  ) {
    autoEnterStarted.current = true;
    const result = await call<DesktopAccountStatus>('signIn', {
      action,
      ...(input ? { input } : {}),
    });
    if (!result.session) throw new Error('unauthenticated');
    if (result.replyStyleUnconfirmed) warnOnboardingStyle();
    rememberLoginAccount(result.session.account);
    setAccount(result.session);
    setError('');
    // Keep the submitted form visible until the real agent page is ready.
    // Do not insert a second, non-interactive copy of the agent list during handoff.
    loginProvider.current = input && 'providerId' in input ? input.providerId : undefined;
    await prepareAfterLogin(result.session);
  }
  async function prepareAfterLogin(session: AccountSessionView) {
    setDetecting(true);
    setError('');
    try {
      await inspectAndSave(session);
    } catch (error) {
      setError(failureText(error));
    } finally {
      setDetecting(false);
    }
  }
  async function inspectAndSave(session: AccountSessionView) {
    const inspected =
      await call<Pick<SetupState, 'settings' | 'decisionProviders' | 'defaults'>>(
        'firstRunSettings',
      );
    const currentSettings = settings ?? inspected.settings;
    const presets =
      loginProvider.current && currentSettings.decision.provider === inspected.defaults.provider
        ? inspected.decisionProviders.filter(
            (plugin) => plugin.loginProviderId === loginProvider.current,
          )
        : [];
    const preset =
      presets.find((plugin) => plugin.providerId === currentSettings.decision.provider) ??
      presets[0];
    const configured = preset
      ? {
          ...currentSettings,
          decision: {
            ...currentSettings.decision,
            provider: preset.providerId,
            model: preset.defaultModel,
          },
        }
      : currentSettings;
    if (preset) {
      setSettings(configured);
    }
    await save(configured, session);
  }
  const agentName = desktopAgentName(account?.agent);
  const ready = state?.codex.state === 'ready';
  const cliAvailable = ready || state?.codex.state === 'login';
  async function save(configured = settings, firstAccount = account) {
    if (!configured) return;
    setBusy('save');
    setError('');
    try {
      if (!settingsOnly && firstAccount) {
        const key = onboardingKey(firstAccount);
        if (!readOnboarding(localStorage, key))
          localStorage.setItem(
            key,
            hasSetup(firstAccount.account.providerId) ? 'connectors' : 'agent',
          );
      }
      await call('save', {
        settings: configured,
        token: '',
      });
      if (settingsOnly) setAccount(undefined);
    } catch (error) {
      setError(failureText(error));
    } finally {
      setBusy('');
    }
  }
  if (
    !settingsOnly &&
    (loginProviders?.some((p) => hasSetup(p.id)) || hasSetup(account?.account.providerId))
  ) {
    if (step === 'account')
      return (
        <FirstLogin
          name={agentName}
          tools={<LanguageSettings login disabled={signingIn || Boolean(busy)} />}
        >
          <AccountForm
            transferGuest={transferGuest}
            providers={loginProviders ?? []}
            onBusyChange={setSigningIn}
            onExternalLogin={(providerId) => signIn('externalLogin', { providerId })}
            onSubmit={({ action, input }) => signIn(action, input)}
          />
          {error && <FeedbackToast tone="danger">{error}</FeedbackToast>}
        </FirstLogin>
      );
    return (
      <FirstRunFrame step={1}>
        <h1>
          {t(
            codexProgress || (error && !settings)
              ? 'settings.installedSetup.prepareEnvironment'
              : 'first.apps',
          )}
        </h1>
        {error ? (
          <>
            <FeedbackToast tone="danger">{error}</FeedbackToast>
            <button
              className="hh-first-start"
              disabled={detecting || Boolean(busy) || !account}
              onClick={() => {
                if (settings) void save();
                else if (account) void prepareAfterLogin(account);
              }}
            >
              {t('first.retry')}
            </button>
          </>
        ) : codexProgress ? (
          <EnvironmentProgress progress={codexProgress} />
        ) : (
          <LoadingLabel>{t('first.loading')}</LoadingLabel>
        )}
      </FirstRunFrame>
    );
  }
  return (
    <main className="onboarding setup-layout setup-fixed-shell">
      <WelcomeStory
        agentName={agentName}
        step={step === 'account' ? 1 : 2}
        intro={step === 'account'}
      />
      {!settingsOnly && <LanguageSettings login disabled={signingIn || Boolean(busy)} />}
      <section
        className="onboarding-panel setup-stage-panel"
        aria-label={
          step === 'account' ? t('setup.askName') : t('settings.installedSetup.setUpYourAgent')
        }
      >
        {!settingsOnly && <SetupProgress step={step === 'account' ? 1 : 2} languageInShell />}
        {step === 'account' ? (
          !loginProviders ? (
            error ? null : (
              <p role="status">{t('settings.installedSetup.preparingSignIn')}</p>
            )
          ) : (
            <div className="setup-step-body">
              <LocalNameForm
                transferGuest={transferGuest}
                submitEmail={
                  loginProviders.some((provider) => provider.exclusive)
                    ? undefined
                    : ({ action, input }) => signIn(action, input)
                }
                onBusyChange={setSigningIn}
                submit={(displayName, voice) =>
                  signIn('local', { displayName, ...(voice ? { voice } : {}) })
                }
              />
            </div>
          )
        ) : !settingsOnly ? (
          <div
            className="setup-form harness-pick setup-step-body"
            aria-busy={detecting || Boolean(busy)}
          >
            <div className="auth-title setup-enter-0">
              <h2>
                {agentName}
                {desktopLanguage().startsWith('zh') ? '' : ' '}
                {t('settings.onboarding.chooseYourMainChatAgent')}
              </h2>
            </div>
            <div
              className="harness-pick-list setup-enter-1"
              role="radiogroup"
              aria-label={t('settings.onboarding.mainChatAgent')}
            >
              {runtimeKinds.map((kind) => (
                <div key={kind} className="harness-pick-row off" aria-busy={!scanResults[kind]}>
                  <img src={runtimeIcons[kind]} alt="" />
                  <strong>{harnessLabels[kind]}</strong>
                  <small role="status">
                    {scanResults[kind] ? (
                      t(scanResults[kind] as Parameters<typeof t>[0])
                    ) : (
                      <LoadingLabel>{t('settings.onboarding.checking')}</LoadingLabel>
                    )}
                  </small>
                </div>
              ))}
            </div>
            {codexProgress && (
              <div className="codex-update-progress" role="status">
                <p>
                  {t(
                    codexProgress.phase === 'downloading'
                      ? 'settings.harnessSettings.downloadingCodexCli'
                      : codexProgress.phase === 'verifying'
                        ? 'settings.harnessSettings.verifyingDownload'
                        : codexProgress.phase === 'installing'
                          ? 'settings.harnessSettings.installingAndCheckingCodexCli'
                          : 'settings.installedSetup.checkingTheCodexEnvironment',
                  )}
                </p>
                {codexProgress.phase === 'downloading' && (
                  <div>
                    <progress
                      aria-label={t('settings.harnessSettings.codexCliDownloadProgress')}
                      value={codexProgress.receivedBytes}
                      max={codexProgress.totalBytes}
                    />
                    <span>
                      {Math.floor((codexProgress.receivedBytes / codexProgress.totalBytes) * 100)}%{' '}
                      {(codexProgress.receivedBytes / 1_000_000).toFixed(1)} /{' '}
                      {(codexProgress.totalBytes / 1_000_000).toFixed(1)} MB
                    </span>
                  </div>
                )}
              </div>
            )}
            {error && <FeedbackToast tone="danger">{error}</FeedbackToast>}
            <Button
              className="pill primary auth-submit setup-enter-3"
              type="button"
              variant="primary"
              isDisabled={!error || detecting || Boolean(busy)}
              onPress={() => {
                if (account) void prepareAfterLogin(account);
              }}
            >
              <SetupPrimaryLabel>
                {error ? t('first.retry') : t('settings.accountForm.next')}
              </SetupPrimaryLabel>
            </Button>
          </div>
        ) : (
          <form
            className="setup-form"
            onSubmit={async (event) => {
              event.preventDefault();
              await save();
            }}
          >
            <div className="auth-title">
              <h2>{t('settings.installedSetup.modelsAndConnections')}</h2>
              <p>{t('settings.installedSetup.codexUpdateLocation')}</p>
            </div>
            <div className={`codex-readiness ${cliAvailable ? 'ready' : ''}`} role="status">
              <span className="readiness-icon">
                <Icon name={cliAvailable ? 'check' : 'computer'} />
              </span>
              <div>
                <strong>
                  {!state
                    ? detecting
                      ? t('settings.installedSetup.checkingTheCodexEnvironment')
                      : t('settings.codex.cliUnknown')
                    : cliAvailable
                      ? t('settings.codex.cliAvailable')
                      : state.codex.state === 'failed'
                        ? t('settings.installedSetup.codexNeedsRepair')
                        : t('settings.installedSetup.codexWasNotFound')}
                </strong>
                {state?.codex.loginStatus && <p>{codexLoginLabel(state.codex.loginStatus)}</p>}
                {state?.codex.detail && <p>{state.codex.detail}</p>}
                {ready && (
                  <small>{t('settings.installedSetup.hhSelectsAModelAutomatically')}</small>
                )}
              </div>
            </div>
            {state?.codex.reused && (
              <button
                type="button"
                className="account-link"
                disabled={Boolean(busy)}
                onClick={() => void action('loginCodex')}
              >
                {busy === 'loginCodex' ? (
                  <LoadingLabel>
                    {t('settings.installedSetup.waitingForBrowserSignIn')}
                  </LoadingLabel>
                ) : (
                  t('settings.installedSetup.signInToChatgptSeparately')
                )}
              </button>
            )}
            {state && !ready && (
              <div className="setup-help-actions">
                {state.codex.state === 'login' ? (
                  <button
                    type="button"
                    className="pill primary"
                    disabled={Boolean(busy)}
                    onClick={() => void action('loginCodex')}
                  >
                    {busy === 'loginCodex' ? (
                      <LoadingLabel>
                        {t('settings.installedSetup.waitingForBrowserSignIn')}
                      </LoadingLabel>
                    ) : (
                      t('settings.installedSetup.signInToChatgpt')
                    )}
                  </button>
                ) : (
                  <>
                    {state.codex.canRepair && (
                      <button
                        type="button"
                        className="pill primary"
                        disabled={Boolean(busy)}
                        onClick={() => void action('repairCodex')}
                      >
                        {busy === 'repairCodex' ? (
                          <LoadingLabel>
                            {t('settings.installedSetup.installingCodex')}
                          </LoadingLabel>
                        ) : state.codex.state === 'failed' ? (
                          t('settings.installedSetup.repairOrReinstallCodex')
                        ) : (
                          t('settings.installedSetup.installCodex')
                        )}
                      </button>
                    )}
                    <button
                      type="button"
                      className="account-link"
                      onClick={() => void action('instructions')}
                    >
                      {t('settings.installedSetup.installationInstructions')}
                    </button>
                  </>
                )}
                <small>{t('settings.installedSetup.youCanEnterHhAnd')}</small>
              </div>
            )}
            {settings?.codexPath && (
              <details className="codex-path ui-disclosure">
                <summary>{t('settings.installedSetup.showCodexPath')}</summary>
                <CliCode>{settings.codexPath}</CliCode>
              </details>
            )}
            <div className="setup-channels">
              <span>
                <Icon name="apps" />
              </span>
              <p>
                {t('settings.installedSetup.connectSourcesAsNeeded')}
                <small>{t('settings.installedSetup.openConnectionsInHhTo')}</small>
              </p>
            </div>
            {error && <FeedbackToast tone="danger">{error}</FeedbackToast>}
            <button
              className="pill primary auth-submit"
              type="submit"
              disabled={!settings || Boolean(busy)}
            >
              {busy === 'save' ? (
                <LoadingLabel>{t('settings.installedSetup.saving')}</LoadingLabel>
              ) : (
                t('settings.installedSetup.saveSettings')
              )}
            </button>
            <div className="setup-footer">
              <button
                type="button"
                className="account-link"
                disabled={Boolean(busy)}
                onClick={() => void action('openLog')}
              >
                {t('settings.installedSetup.runtimeLogs')}
              </button>
            </div>
          </form>
        )}
        {step === 'account' && error && <FeedbackToast tone="danger">{error}</FeedbackToast>}
      </section>
    </main>
  );
}
