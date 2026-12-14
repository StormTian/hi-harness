import { Button } from '@heroui/react/button';
import { Card } from '@heroui/react/card';
import { Disclosure } from '@heroui/react/disclosure';
import { Label } from '@heroui/react/label';
import { ListBox } from '@heroui/react/list-box';
import { ProgressBar } from '@heroui/react/progress-bar';
import { Select } from '@heroui/react/select';
import { FeedbackToast } from '../../ui/result-toast.js';
import { OverlayPresence } from '../../ui/overlay-presence.js';
import {
  desktopBridge,
  desktopCodexBridge,
  windowsHost,
  windowsCodexBridge,
} from '../../host/desktop-bridge.js';
import { CodexAccount } from './codex-account.js';
import { DshSetupCard } from './dsh-setup-card.js';
import { CliCode } from '../../ui/cli-code.js';
import { ModelSettingsPanel } from '../models/model-settings.js';
import { t } from '../../i18n/locale.js';
import type { MessageKey } from '../../i18n/locale-messages.js';
import {
  HarnessSetupProgress,
  setupHarness,
  setupLabel,
  useHarnessSetup,
} from './harness-setup-progress.js';
import { LoadingLabel } from '../../ui/loading.js';
import {
  Fragment,
  startTransition,
  useEffect,
  useRef,
  useState,
  useSyncExternalStore,
  type ReactNode,
} from 'react';
import {
  dataScopeKey,
  runtimeKinds,
  isInstallableHarnessKind,
  type ChatProfile,
  type DataScope,
  type InstallableHarnessKind,
  type RuntimeKind,
  type RuntimeModelSelection,
} from '@hi-harness/contracts';
import { desktopIdentity } from '../../host/account-client.js';
import { client, runtimeConnection } from '../../host/chat-client.js';
import { Drawer, Icon } from '../../ui/components.js';
import { createPortal } from 'react-dom';
import { RuntimeModelList } from '../models/runtime-models.js';
import { SettingsFormDialog } from '../settings/settings-form-dialog.js';
import { SettingsListRow } from '../settings/settings-list-row.js';
import type { CodexCliAvailability, CodexLoginStatus } from '@hi-harness/contracts';
import { codexReleaseLabel, codexStatusSummary } from './codex-status.js';

export const harnessLabels = {
  dsh: 'DeepSeek Harness',
  pi: 'Pi',
  codex: 'Codex',
  'claude-code': 'Claude Code',
  openclaw: 'OpenClaw',
  opencode: 'OpenCode',
  antigravity: 'Antigravity',
};

export const runtimeIcons = {
  dsh: './source-deepseek.svg',
  pi: './source-pi.svg',
  codex: './source-codex.png',
  'claude-code': './source-claude.svg',
  openclaw: './source-openclaw.svg',
  opencode: './source-opencode.png',
  antigravity: './source-antigravity.svg',
};

const descriptions = {
  pi: 'settings.harnessSettings.hhIncludesThisRuntimeSelect',
  'claude-code': 'settings.harnessSettings.usesYourConfiguredClaudeCode',
  openclaw: 'settings.harnessSettings.startsADedicatedGatewayWith',
  opencode: 'settings.harnessSettings.startsADedicatedServiceWith',
  antigravity: 'settings.harnessSettings.usesYourConfiguredAntigravity',
} as const;
export type CodexCliStatus = {
  accountManageable?: boolean;
  preferLocalAccount?: boolean;
  localAccountKey?: string;
  accountChangePending?: boolean;
  browserLoginPending?: boolean;
  runningPath?: string;
  candidates?: string[];
  pendingPath?: string;
  cliAvailability?: CodexCliAvailability;
  loginStatus?: CodexLoginStatus;
  currentVersion?: string | null;
  recommendedVersion: string | null;
  latestVersionIsCached: boolean;
  canUpdate: boolean;
  canRepair: boolean;
  helperFailures: string[];
  restartRequired: boolean;
  canApplyCodex?: boolean;
  devCodexRestartPending?: boolean;
};
export type CodexCliProgress =
  | { phase: 'checking' | 'verifying' | 'installing' | 'activating' }
  | { phase: 'downloading'; receivedBytes: number; totalBytes: number };

const codexUpdateLabel = {
  checking: 'settings.harnessSettings.checkingForCodexUpdates',
  downloading: 'settings.harnessSettings.downloadingCodexCli',
  verifying: 'settings.harnessSettings.verifyingDownload',
  installing: 'settings.harnessSettings.installingAndCheckingCodexCli',
  activating: 'settings.onboarding.activatingCodex',
} as const;
type Feedback = { state: 'success' | 'error'; message: MessageKey; dismissed?: boolean };
const configFailure = 'settings.harnessSettings.couldNotLoadLocalConfiguration';

// Keep only the current identity's settings snapshot, including reads still in flight.
type SettingsRead<T> = { value?: T | undefined; pending?: Promise<T>; failed?: boolean };
function refreshSettingsRead<T>(entry: SettingsRead<T>, load: () => Promise<T>): Promise<T> {
  if (entry.pending) return entry.pending;
  const pending = load()
    .then(
      (value) => {
        entry.value = value;
        entry.failed = false;
        return value;
      },
      (error: unknown) => {
        entry.failed = true;
        throw error;
      },
    )
    .finally(() => {
      delete entry.pending;
    });
  entry.pending = pending;
  return pending;
}
type RuntimeSettingsCache = {
  scope: string;
  connectionRevision?: number;
  identity: string | null;
  profiles: Partial<Record<RuntimeKind, SettingsRead<ChatProfile[]>>>;
  installed: SettingsRead<{
    harnessSetupAvailable?: boolean;
    settingsAvailable?: boolean;
    harnessSetupKinds?: string[];
  }>;
  local: SettingsRead<Awaited<ReturnType<typeof client.harnessInstallation>>>;
  codex: SettingsRead<CodexCliStatus>;
};
let settingsCache: RuntimeSettingsCache | undefined;
function runtimeSettingsCache(scope: DataScope): RuntimeSettingsCache {
  const key = dataScopeKey(scope);
  const identity = desktopIdentity();
  if (!settingsCache || settingsCache.scope !== key || settingsCache.identity !== identity) {
    settingsCache = { scope: key, identity, profiles: {}, installed: {}, local: {}, codex: {} };
  }
  return settingsCache;
}
window.addEventListener('hh-identity-changed', () => {
  settingsCache = undefined;
});

export type RuntimeSelection = {
  currentProfileId: string;
  currentModel: RuntimeModelSelection | undefined;
  pendingProfile: ChatProfile | null;
  selectionLocked: boolean;
  desktopMain?: boolean;
  onSelectProfile(profile: ChatProfile, checkReady: () => Promise<boolean>): void;
};

function RuntimeModelCatalog({ children }: { children: ReactNode }) {
  const trigger = useRef<HTMLButtonElement>(null);
  const [open, setOpen] = useState(false);
  return (
    <>
      <Button
        ref={trigger}
        variant="ghost"
        fullWidth
        className="cr-navigation cr-catalog"
        aria-haspopup="dialog"
        onPress={() => setOpen(true)}
      >
        <span>{t('settings.codexAccount.list')}</span>
        <Icon name="chevron" />
      </Button>
      <OverlayPresence>
        {open && trigger.current && (
          <SettingsFormDialog
            title={t('settings.codexAccount.models')}
            className="cr-model-dialog"
            returnFocusTo={trigger.current}
            onClose={() => setOpen(false)}
          >
            {children}
          </SettingsFormDialog>
        )}
      </OverlayPresence>
    </>
  );
}

export function HarnessSettingsPanel({
  scope,
  codexWarning,
  initiallyExpandCodex,
  codexProgress: hostProgress,
  onProfilesChanged,
  onConfigureModel,
  onModelsChanged,
  modelSettingsRevision,
  selection,
  countSlot,
  defaultConnectionRevision = 0,
  onDefaultConnectionChanged,
}: {
  scope: DataScope;
  codexWarning: string | undefined;
  initiallyExpandCodex: boolean;
  codexProgress: CodexCliProgress | null | undefined;
  onProfilesChanged?(): void;
  onConfigureModel(): void;
  onModelsChanged(): void;
  modelSettingsRevision: number;
  selection: RuntimeSelection;
  countSlot: HTMLSpanElement | null;
  defaultConnectionRevision?: number;
  onDefaultConnectionChanged?(): void;
}) {
  const bridge = useRef(desktopBridge()).current;
  const windows = Boolean(windowsHost());
  const hasWindowsCodex = windows && window.__hhWindowsCodex === true;
  const codexBridge = useRef(desktopCodexBridge()).current;
  const platformName = windows
    ? 'Windows'
    : (
        [
          ['Android', 'Android'],
          ['iPhone', 'iOS'],
          ['iPad', 'iPadOS'],
          ['Windows', 'Windows'],
          ['Macintosh', 'macOS'],
          ['Linux', 'Linux'],
        ] as const
      ).find(([marker]) => navigator.userAgent.includes(marker))?.[1];
  const [windowsProgress, setWindowsProgress] = useState<CodexCliProgress | null>(null);
  const [loggingIn, setLoggingIn] = useState(false);
  const cancelledWindowsLogin = useRef(false);
  const codexProgress = hostProgress ?? windowsProgress;
  useEffect(() => {
    const receive = (event: Event) =>
      setWindowsProgress((event as CustomEvent<CodexCliProgress>).detail);
    window.addEventListener('hh-windows-codex-progress', receive);
    return () => window.removeEventListener('hh-windows-codex-progress', receive);
  }, []);
  const { reconnecting, revision: connectionRevision } = useSyncExternalStore(
    runtimeConnection.subscribe,
    runtimeConnection.getSnapshot,
  );
  const [cache] = useState(() => runtimeSettingsCache(scope));
  const [profiles, setProfiles] = useState<Partial<Record<RuntimeKind, ChatProfile[] | null>>>(() =>
    Object.fromEntries(
      runtimeKinds.map((kind) => [
        kind,
        cache.profiles[kind]?.value ?? (cache.profiles[kind]?.failed ? null : undefined),
      ]),
    ),
  );
  const [profileErrors, setProfileErrors] = useState<Partial<Record<RuntimeKind, boolean>>>(() =>
    Object.fromEntries(runtimeKinds.map((kind) => [kind, cache.profiles[kind]?.failed])),
  );

  const [settingsAvailable, setSettingsAvailable] = useState(
    cache.installed.value?.settingsAvailable === true,
  );
  const [configError, setConfigError] = useState<{ message: typeof configFailure } | undefined>(
    () => (cache.installed.failed ? { message: configFailure } : undefined),
  );
  const [revision, setRevision] = useState(0);
  const [dshRevision, setDshRevision] = useState(0);
  const setup = useHarnessSetup();
  const [feedback, setFeedback] = useState<Partial<Record<InstallableHarnessKind, Feedback>>>({});
  const [localHarnesses, setLocalHarnesses] = useState<
    Awaited<ReturnType<typeof client.harnessInstallation>> | null | undefined
  >(cache.local.value ?? (cache.local.failed ? null : undefined));
  const [localError, setLocalError] = useState(cache.local.failed === true);
  const [selectedKind, setSelectedKind] = useState<RuntimeKind | null>(null);
  useEffect(() => {
    if (initiallyExpandCodex) setSelectedKind('codex');
  }, [initiallyExpandCodex]);
  const [codex, setCodex] = useState<CodexCliStatus | null | undefined>(
    cache.codex.value ?? (cache.codex.failed ? null : undefined),
  );
  const [advancedCodex, setAdvancedCodex] = useState(false);
  const cliTrigger = useRef<HTMLButtonElement>(null);
  const [cliPortal, setCliPortal] = useState<HTMLDialogElement>();

  const [codexHealthError, setCodexHealthError] = useState(false);
  const [codexCheck, setCodexCheck] = useState(0);
  const [readingCodex, setReadingCodex] = useState(false);
  const [updatingCodex, setUpdatingCodex] = useState(false);
  const [codexUpdateError, setCodexUpdateError] = useState<{ message: MessageKey }>();
  const reportCodexError = (message: MessageKey) => setCodexUpdateError({ message });
  const [retryingDefault, setRetryingDefault] = useState(false);
  const { tenantId, accountId, agentId } = scope;
  const codexBusy =
    updatingCodex ||
    Boolean(codexProgress || codex?.accountChangePending || codex?.browserLoginPending);
  function recheckCodex() {
    setReadingCodex(true);
    setCodexUpdateError(undefined);
    setCodexCheck((value) => value + 1);
  }
  const lastKnownVersion = codex === null ? cache.codex.value?.currentVersion : undefined;
  const currentCodexVersion = lastKnownVersion ?? codex?.currentVersion;
  const codexDescription = !localHarnesses?.canManage
    ? t(windows ? 'settings.codex.windowsDevStatus' : 'settings.codex.desktopStatus')
    : codex === undefined
      ? t('settings.codex.checkingStatus')
      : codexStatusSummary(codex);

  useEffect(() => {
    if (cache.connectionRevision === connectionRevision) return;
    cache.connectionRevision = connectionRevision;
    // Reads started against the previous worker must not satisfy the new baseline.
    cache.local = { value: cache.local.value };
    cache.codex = { value: cache.codex.value };
    for (const kind of runtimeKinds) cache.profiles[kind] = { value: cache.profiles[kind]?.value };
  }, [connectionRevision, cache]);

  useEffect(() => {
    let active = true;
    const timers = new Map<RuntimeKind, ReturnType<typeof setTimeout>>();
    const load = (kind: RuntimeKind) => {
      if (!active) return;
      const entry = (cache.profiles[kind] ??= {});
      const current = () => active && cache.profiles[kind] === entry;
      const request =
        selection.desktopMain && kind === 'codex'
          ? client.profiles(kind, true)
          : refreshSettingsRead(entry, () => client.profiles(kind));
      void request.then(
        (items) => {
          if (!current()) return;
          if (selection.desktopMain && kind === 'codex') cache.profiles.codex = { value: items };
          startTransition(() => {
            setProfiles((current) => ({ ...current, [kind]: items }));
            setProfileErrors((current) => ({ ...current, [kind]: false }));
          });
          if (items.some((item) => item.recovering || item.desktopDefaultConnection))
            timers.set(
              kind,
              setTimeout(() => load(kind), 3000),
            );
        },
        () => {
          if (!current()) return;
          setProfiles((current) => ({ ...current, [kind]: current[kind] ?? null }));
          setProfileErrors((current) => ({
            ...current,
            [kind]: cache.profiles[kind]?.value === undefined,
          }));
          if (selection.desktopMain && kind === 'codex')
            timers.set(
              kind,
              setTimeout(() => load(kind), 3000),
            );
        },
      );
    };
    runtimeKinds.forEach(load);
    return () => {
      active = false;
      for (const timer of timers.values()) clearTimeout(timer);
    };
  }, [
    revision,
    modelSettingsRevision,
    defaultConnectionRevision,
    connectionRevision,
    setup.revision,
    selection.desktopMain,
    tenantId,
    accountId,
    agentId,
  ]);

  useEffect(() => {
    if (!bridge) return;
    let active = true;
    void refreshSettingsRead(cache.installed, () =>
      bridge.postMessage({ method: 'installedStatus', identity: desktopIdentity() }),
    )
      .then((value) => {
        const status = value as {
          harnessSetupAvailable?: boolean;
          settingsAvailable?: boolean;
          harnessSetupKinds?: string[];
        };
        if (!active) return;

        setSettingsAvailable(status.settingsAvailable === true);
        setConfigError(undefined);
      })
      .catch(() => {
        if (active) setConfigError({ message: configFailure });
      });
    return () => {
      active = false;
    };
  }, [bridge, revision, tenantId, accountId, agentId]);

  useEffect(() => {
    let active = true;
    void refreshSettingsRead(cache.local, () => client.harnessInstallations()).then(
      (value) => {
        if (!active) return;
        startTransition(() => {
          setLocalHarnesses(value);
          setLocalError(false);
        });
      },
      () => {
        if (!active) return;
        setLocalHarnesses((current) => current ?? null);
        setLocalError(true);
      },
    );
    return () => {
      active = false;
    };
  }, [revision, connectionRevision, setup.revision, tenantId, accountId, agentId]);

  useEffect(() => {
    let active = true;
    if (!localHarnesses?.canManage) {
      setCodex(undefined);
      setCodexHealthError(false);
      setReadingCodex(false);
      return;
    }
    setReadingCodex(true);
    void refreshSettingsRead(cache.codex, () => client.codexInstallation()).then(
      (value) => {
        if (!active) return;
        setCodex(value);
        setCodexHealthError(false);
        setReadingCodex(false);
      },
      () => {
        if (!active) return;
        setCodex((current) => current ?? null);
        setCodexHealthError(true);
        setReadingCodex(false);
      },
    );
    return () => {
      active = false;
    };
  }, [
    localHarnesses?.canManage,
    codexBridge,
    codexCheck,
    revision,
    connectionRevision,
    tenantId,
    accountId,
    agentId,
  ]);

  useEffect(() => {
    const refresh = () => {
      cache.codex = { value: cache.codex.value };
      cache.profiles.codex = { value: cache.profiles.codex?.value };
      setRevision((value) => value + 1);
    };
    window.addEventListener('hh-codex-cli-applied', refresh);
    window.addEventListener('hh-codex-health-changed', refresh);
    return () => {
      window.removeEventListener('hh-codex-cli-applied', refresh);
      window.removeEventListener('hh-codex-health-changed', refresh);
    };
  }, []);

  async function updateCodex() {
    if (!codex || codexBusy) return;
    const repair = codex.canRepair;
    if (!repair && (!codex.canUpdate || !codex.recommendedVersion)) return;
    setUpdatingCodex(true);
    setCodexUpdateError(undefined);
    try {
      if (repair) await client.installHarness('codex');
      else await client.updateCodex(codex.recommendedVersion!);
      cache.codex = { value: { ...codex, canUpdate: false, canRepair: false } };
      cache.profiles.codex = { value: cache.profiles.codex?.value };
      setCodex(cache.codex.value);
      setRevision((value) => value + 1);
    } catch (failure) {
      const code = failure instanceof Error ? failure.message : String(failure);
      if (code.includes('codex_repair_required')) {
        setRevision((value) => value + 1);
        return;
      }
      if (code.includes('codex_release_changed')) {
        reportCodexError('settings.harnessSettings.theLatestStableVersionChanged');
        setCodex({ ...codex, canUpdate: false });
        setRevision((value) => value + 1);
        return;
      }
      if (code.includes('codex_release_unavailable'))
        reportCodexError('settings.harnessSettings.couldNotCheckTheLatest');
      else if (code.includes('codex_download_failed'))
        reportCodexError('settings.harnessSettings.couldNotDownloadCodexCli');
      else if (code.includes('codex_update_integrity'))
        reportCodexError('settings.harnessSettings.theDownloadCouldNotBe');
      else if (code.includes('codex_update_configuration_changed'))
        reportCodexError('settings.harnessSettings.codexConfigurationChangedDuringThe');
      else if (code.includes('conflict'))
        reportCodexError('settings.harnessSettings.codexSetupIsInProgress');
      else
        reportCodexError(
          repair
            ? 'settings.harnessSettings.couldNotRepairCodexCheck'
            : 'settings.harnessSettings.theUpdateResultIsUnconfirmed',
        );
    } finally {
      setUpdatingCodex(false);
      setWindowsProgress(null);
    }
  }

  function selectProfile(profile: ChatProfile) {
    selection.onSelectProfile(profile, async () => {
      if (selection.desktopMain && profile.desktopDefaultConnection) {
        if (profile.availability === 'ready') return true;
        const identity = desktopIdentity();
        const status = await client.startDesktopDefault(false);
        if (identity !== desktopIdentity()) return false;
        setProfiles((current) => ({
          ...current,
          codex: current.codex?.map((item) =>
            item.profileId === status.profileId ? status : item,
          ) ?? [status],
        }));
        return status.availability === 'ready';
      }
      if (selection.desktopMain && profile.kind === 'pi') return profile.availability === 'ready';
      const kind = profile.kind;
      const items = await refreshSettingsRead((cache.profiles[kind] ??= {}), () =>
        client.profiles(kind),
      ).catch((error: unknown) => {
        setProfileErrors((current) => ({ ...current, [kind]: true }));
        throw error;
      });
      setProfiles((current) => ({ ...current, [kind]: items }));
      setProfileErrors((current) => ({ ...current, [kind]: false }));
      return items.some(
        (item) => item.profileId === profile.profileId && item.availability === 'ready',
      );
    });
  }

  async function retryDefaultConnection() {
    const identity = desktopIdentity();
    setRetryingDefault(true);
    try {
      const status = await client.startDesktopDefault(true);
      if (identity !== desktopIdentity()) return;
      setProfiles((current) => ({
        ...current,
        codex: current.codex?.map((profile) =>
          profile.profileId === status.profileId ? status : profile,
        ) ?? [status],
      }));
      onDefaultConnectionChanged?.();
    } catch {
      if (identity === desktopIdentity())
        setProfileErrors((current) => ({ ...current, codex: true }));
    } finally {
      if (identity === desktopIdentity()) setRetryingDefault(false);
    }
  }

  function openLocalConfiguration() {
    setAdvancedCodex(true);
    setSelectedKind('codex');
  }

  async function recheckCli(kind: 'dsh' | 'antigravity' | 'claude-code') {
    const local = cache.local;
    const profile: SettingsRead<ChatProfile[]> = { value: cache.profiles[kind]?.value };
    cache.profiles[kind] = profile;
    const current = () =>
      settingsCache === cache && cache.local === local && cache.profiles[kind] === profile;
    setProfiles((previous) => ({ ...previous, [kind]: undefined }));
    setProfileErrors((previous) => ({ ...previous, [kind]: false }));
    try {
      const discovery = client.harnessInstallation(kind);
      const profiles = refreshSettingsRead(profile, async () => {
        await discovery;
        return client.profiles(kind);
      });
      const [status, items] = await Promise.all([discovery, profiles]);
      if (!current()) return;
      const next = { ...local.value, ...status };
      if (!(kind in status)) delete next[kind];
      local.value = next;
      setLocalHarnesses(next);
      setLocalError(false);
      setProfiles((previous) => ({ ...previous, [kind]: items }));
      if (kind === 'dsh') setDshRevision((value) => value + 1);
      onProfilesChanged?.();
    } catch {
      if (!current()) return;
      setProfiles((previous) => ({ ...previous, [kind]: profile.value ?? null }));
      setProfileErrors((previous) => ({ ...previous, [kind]: true }));
    }
  }

  async function connect(kind: InstallableHarnessKind) {
    if (setup.active[kind]) return;
    const report = (state: 'success' | 'error', message: MessageKey) =>
      setFeedback((current) => ({ ...current, [kind]: { state, message } }));
    setFeedback((current) => ({ ...current, [kind]: undefined }));
    try {
      const result = await setupHarness(kind, !!localHarnesses?.[kind]);
      const [items, status] = await Promise.all([
        client.profiles(kind),
        kind === 'dsh' || kind === 'antigravity' || kind === 'claude-code'
          ? client.harnessInstallation(kind).catch(() => undefined)
          : undefined,
      ]);
      cache.profiles[kind] = { value: items };
      if (status) {
        const next = { ...cache.local.value, ...status };
        cache.local.value = next;
        setLocalHarnesses(next);
      }
      setProfiles((current) => ({ ...current, [kind]: items }));
      onProfilesChanged?.();
      if (
        result &&
        !items.some((item) => item.profileId === result.profileId && item.availability === 'ready')
      )
        throw new Error('harness_start_failed');
      report(
        'success',
        (kind === 'dsh' || kind === 'antigravity') &&
          !items.some((item) => item.availability === 'ready')
          ? 'settings.harnessSettings.cliInstalled'
          : 'settings.harnessSettings.connectedYouCanNowSelect',
      );
    } catch (failure) {
      const code = failure instanceof Error ? failure.message : String(failure);
      report(
        'error',
        code === 'harness_install_failed'
          ? 'settings.harnessSettings.installFailed'
          : code.includes('harness_cli_missing')
            ? 'settings.harnessSettings.cliUnavailable'
            : code.includes('harness_connect_timeout')
              ? 'settings.harnessSettings.setupIsStillInProgress'
              : 'settings.harnessSettings.connectionFailed',
      );
    } finally {
      cache.profiles[kind] = { value: cache.profiles[kind]?.value };
      cache.local = { value: cache.local.value };
      setRevision((value) => value + 1);
    }
  }

  return (
    <section
      className="harness-settings"
      aria-label={t('settings.harnessSettings.runtimeConnections')}
    >
      {reconnecting && <p role="status">{t('desktop.chat.reconnecting')}</p>}
      {countSlot &&
        runtimeKinds.every((kind) => profiles[kind] != null && !profileErrors[kind]) &&
        createPortal(
          t('settings.harnessSettings.availableCount', {
            count: runtimeKinds.filter((kind) =>
              profiles[kind]?.some((profile) => profile.availability === 'ready'),
            ).length,
          }),
          countSlot,
        )}
      <div className="settings-group connection-list">
        {runtimeKinds.map((kind) => {
          const result = profiles[kind];
          const configured = result ?? [];
          const readyProfiles = configured.filter((profile) => profile.availability === 'ready');
          const ready = readyProfiles.length > 0;
          const isDsh = kind === 'dsh';
          const isClaudeCode = kind === 'claude-code';
          if (
            (isDsh || isClaudeCode) &&
            result &&
            !configured.length &&
            localHarnesses &&
            !(kind in localHarnesses)
          )
            return null;
          const catalog = ready && !isDsh && !profileErrors[kind] && (
            <RuntimeModelCatalog>
              {readyProfiles.map((profile) => {
                const current = profile.profileId === selection.currentProfileId;
                return (
                  <RuntimeModelList
                    key={profile.profileId}
                    revision={modelSettingsRevision}
                    profileId={profile.profileId}
                    showProfileName={configured.length > 1}
                    current={current}
                    selected={current ? selection.currentModel : undefined}
                    showUnlistedSelection={kind !== 'codex'}
                    showSavedConfigurations={kind === 'pi'}
                  />
                );
              })}
            </RuntimeModelCatalog>
          );
          const recovering = configured.some((profile) => profile.recovering);
          const pendingDefault = selection.desktopMain
            ? configured.find(
                (profile) => profile.desktopDefaultConnection && profile.availability !== 'ready',
              )
            : undefined;
          const startableDefault =
            pendingDefault && !pendingDefault.recovering && !pendingDefault.connectionFailure
              ? pendingDefault
              : undefined;
          const local = isInstallableHarnessKind(kind);
          const isAntigravity = kind === 'antigravity';
          const installed = local ? localHarnesses?.[kind] : undefined;
          const activity = local ? feedback[kind] : undefined;
          const progress = setup.active[kind];
          const status =
            result === null ? (
              t('settings.harnessSettings.unknown')
            ) : result === undefined ? (
              <LoadingLabel>{t('settings.harnessSettings.loading')}</LoadingLabel>
            ) : ready ? (
              t('settings.harnessSettings.available')
            ) : recovering ? (
              t('settings.harnessSettings.preparing')
            ) : configured.length ? (
              t('settings.harnessSettings.unavailable')
            ) : (
              t('settings.harnessSettings.disconnected')
            );
          const needsAttention =
            kind === 'codex' && (Boolean(codexWarning) || codex?.cliAvailability === 'unavailable');
          const cliAvailabilityInHeader =
            kind === 'codex' &&
            localHarnesses?.canManage &&
            localHarnesses.codex &&
            codex?.cliAvailability === 'available';
          const statusText = needsAttention
            ? t('settings.harnessSettings.actionNeeded')
            : progress
              ? setupLabel(progress)
              : status;
          const showConnect =
            local &&
            !isClaudeCode &&
            (!isDsh || result !== undefined) &&
            !ready &&
            !recovering &&
            (localHarnesses?.canManage || installed) &&
            (installed === false ||
              ((kind === 'openclaw' || kind === 'opencode') && !!result && !ready));
          const installLabel = t(
            installed === false
              ? 'settings.harnessSettings.installCli'
              : 'settings.harnessSettings.connect',
          );
          const setupUnavailable = reconnecting || !localHarnesses || !(kind in localHarnesses);
          const installCodex =
            kind === 'codex' && codex?.canRepair && codex.currentVersion === null;
          const connectAction = showConnect && (
            <button
              className="channel-connect"
              aria-label={`${isDsh ? installLabel : t('settings.harnessSettings.connect')} ${harnessLabels[kind]}`}
              disabled={!!progress || setupUnavailable}
              onClick={() => {
                setSelectedKind(kind);
                void connect(kind);
              }}
            >
              {progress ? <LoadingLabel>{setupLabel(progress)}</LoadingLabel> : installLabel}
            </button>
          );
          const selectable = ready && !profileErrors[kind] && !needsAttention && !installCodex;
          const current =
            selectable &&
            readyProfiles.some((profile) => profile.profileId === selection.currentProfileId);
          const switching = selection.pendingProfile?.kind === kind;
          function describeRuntime() {
            if (kind === 'codex') return codexDescription;
            if (kind !== 'dsh') return t(descriptions[kind]);
            const runtime = harnessLabels[kind];
            if (reconnecting) return t('desktop.chat.reconnecting');
            if (progress) return t('settings.harnessSettings.cliInstalling', { runtime });
            if (switching) return t('settings.harnessSettings.cliSwitching', { runtime });
            if (profileErrors[kind])
              return t('settings.harnessSettings.couldNotLoadConnectionStatus');
            if (current) return t('settings.harnessSettings.cliCurrent', { runtime });
            if (ready) return t('settings.harnessSettings.cliReady', { runtime });
            if (recovering) return t('settings.harnessSettings.preparing');
            if (localError || result === null)
              return t('settings.harnessSettings.couldNotDetectCliTools');
            if (result === undefined || localHarnesses === undefined)
              return t('settings.harnessSettings.lookingForAvailableCliTools');
            if (installed === false) {
              if (activity?.state === 'error') return t(activity.message, { runtime });
              return t(
                localHarnesses?.canManage
                  ? 'settings.harnessSettings.cliMissing'
                  : 'settings.harnessSettings.cliNeedsAdmin',
                { runtime },
              );
            }
            if (installed)
              return t(
                configured.length
                  ? 'settings.harnessSettings.cliProfileUnavailable'
                  : 'settings.harnessSettings.cliNeedsProfile',
                { runtime },
              );
            return t('settings.harnessSettings.setupUnavailable');
          }
          const description = describeRuntime();
          const chooseLabel = t('settings.harnessSettings.setRuntime');
          const currentLabel = t('settings.harnessSettings.currentRuntime');
          const selectAction = (selectable ||
            (startableDefault && !needsAttention && !installCodex)) &&
            !current && (
              <button
                className="channel-connect"
                disabled={reconnecting || selection.selectionLocked}
                onClick={() =>
                  startableDefault
                    ? selectProfile(startableDefault)
                    : readyProfiles.length === 1
                      ? selectProfile(readyProfiles[0]!)
                      : setSelectedKind(kind)
                }
              >
                {chooseLabel}
              </button>
            );
          return (
            <Fragment key={kind}>
              <SettingsListRow
                name={harnessLabels[kind]}
                logo={runtimeIcons[kind]}
                description={
                  kind === 'codex' && hasWindowsCodex
                    ? t('settings.codex.statusAndUpdates', { status: description })
                    : description
                }
                ready={!current && ready && !needsAttention && !profileErrors[kind]}
                current={current}
                status={
                  current ? (
                    <>
                      <span aria-hidden="true">✓ </span>
                      {currentLabel}
                    </>
                  ) : profileErrors[kind] && result == null ? (
                    t('settings.harnessSettings.unknown')
                  ) : (
                    statusText
                  )
                }
                action={
                  (switching && (
                    <span className="runtime-switch-pending" role="status">
                      <LoadingLabel>{t('settings.harnessSettings.switchingRuntime')}</LoadingLabel>
                    </span>
                  )) ||
                  (pendingDefault && !startableDefault && (
                    <button
                      className="channel-connect"
                      disabled={retryingDefault || recovering}
                      onClick={() => void retryDefaultConnection()}
                    >
                      {t(
                        retryingDefault || recovering
                          ? 'settings.harnessSettings.preparing'
                          : 'settings.connections.retryConnection',
                      )}
                    </button>
                  )) ||
                  selectAction ||
                  connectAction ||
                  (installCodex ? (
                    <button
                      className="channel-connect"
                      disabled={codexBusy}
                      onClick={() => {
                        setSelectedKind(kind);
                        void updateCodex();
                      }}
                    >
                      {t('settings.version.downloadNow')}
                    </button>
                  ) : !ready && result && kind === 'pi' ? (
                    <button className="channel-connect" onClick={onConfigureModel}>
                      {t('settings.nav.models')}
                    </button>
                  ) : !ready && result && kind === 'codex' && settingsAvailable ? (
                    <button className="channel-connect" onClick={openLocalConfiguration}>
                      {t('settings.harnessSettings.connect')}
                    </button>
                  ) : undefined)
                }
                onOpen={() => setSelectedKind(kind)}
              />
              <OverlayPresence>
                {selectedKind === kind && (
                  <Drawer
                    className={'channel-drawer' + (kind === 'codex' ? ' cr-drawer' : '')}
                    title={t(
                      kind === 'codex'
                        ? 'settings.codexAccount.settings'
                        : 'settings.harnessSettings.connectionDetails',
                    )}
                    onClose={() => setSelectedKind(null)}
                  >
                    <div className="channel-detail-scroll">
                      <div className="channel-detail-identity">
                        <span className="channel-logo">
                          <img src={runtimeIcons[kind]} alt="" />
                        </span>
                        <div>
                          <h2>{harnessLabels[kind]}</h2>
                          <span
                            className={
                              'settings-list-status' + (ready && !needsAttention ? ' ready' : '')
                            }
                          >
                            {kind === 'codex' && codex
                              ? t(
                                  codex.pendingPath
                                    ? 'settings.codexAccount.pendingRestart'
                                    : codex.cliAvailability === 'available'
                                      ? 'settings.codexAccount.ready'
                                      : codex.currentVersion === null
                                        ? 'settings.codexAccount.absent'
                                        : 'settings.codexAccount.broken',
                                )
                              : isDsh && current
                                ? currentLabel
                                : statusText}
                          </span>
                        </div>
                      </div>
                      {progress ? (
                        <HarnessSetupProgress progress={progress} />
                      ) : (
                        kind !== 'codex' && <p>{description}</p>
                      )}
                      {(profileErrors[kind] || (kind === 'codex' && codexHealthError)) && (
                        <FeedbackToast blocking>
                          {t('settings.harnessSettings.couldNotLoadConnectionStatus')}
                        </FeedbackToast>
                      )}
                      {configured.length > 1 && (
                        <ul>
                          {configured.map((profile) => (
                            <li key={profile.profileId}>
                              {profile.profileId} ·{' '}
                              {selectable && profile.availability === 'ready' ? (
                                profile.profileId === selection.currentProfileId ? (
                                  currentLabel
                                ) : (
                                  <button
                                    className="runtime-profile-action"
                                    disabled={reconnecting || selection.selectionLocked}
                                    onClick={() => {
                                      setSelectedKind(null);
                                      selectProfile(profile);
                                    }}
                                  >
                                    {chooseLabel}
                                  </button>
                                )
                              ) : profile.availability === 'ready' ? (
                                statusText
                              ) : (
                                t('settings.harnessSettings.unavailable')
                              )}
                            </li>
                          ))}
                        </ul>
                      )}
                      {kind === 'codex' && localHarnesses?.canManage && (
                        <div className="grouped-settings cr-groups">
                          <Card className="settings-group cr-account-group">
                            {codexBridge &&
                              (hasWindowsCodex || settingsAvailable) &&
                              codex?.accountManageable &&
                              codex.cliAvailability === 'available' && (
                                <CodexAccount
                                  bridge={codexBridge}
                                  status={codex}
                                  busy={codexBusy || selection.selectionLocked}
                                  checking={readingCodex}
                                  refresh={recheckCodex}
                                  manualRestart={hasWindowsCodex && !codex.canApplyCodex}
                                />
                              )}
                            {catalog}
                            {hasWindowsCodex && !codex?.accountManageable && loggingIn && (
                              <Button
                                size="sm"
                                variant="secondary"
                                className="cr-windows-login"
                                onPress={() => {
                                  cancelledWindowsLogin.current = true;
                                  void windowsCodexBridge
                                    .postMessage({
                                      method: 'cancelCodexLogin',
                                      identity: desktopIdentity(),
                                    })
                                    .catch(() =>
                                      reportCodexError('settings.codex.windowsLoginFailed'),
                                    );
                                }}
                              >
                                {t('settings.codexAccount.cancel')}
                              </Button>
                            )}
                            {hasWindowsCodex &&
                              !codex?.accountManageable &&
                              !loggingIn &&
                              codex?.cliAvailability === 'available' && (
                                <Button
                                  size="sm"
                                  variant="secondary"
                                  className="cr-windows-login"
                                  isDisabled={loggingIn || codexBusy}
                                  onPress={async () => {
                                    setLoggingIn(true);
                                    cancelledWindowsLogin.current = false;
                                    setCodexUpdateError(undefined);
                                    try {
                                      await windowsCodexBridge.postMessage({
                                        method: 'loginCodex',
                                        identity: desktopIdentity(),
                                      });
                                    } catch {
                                      if (!cancelledWindowsLogin.current)
                                        reportCodexError('settings.codex.windowsLoginFailed');
                                    } finally {
                                      setLoggingIn(false);
                                      setCodexCheck((v) => v + 1);
                                    }
                                  }}
                                >
                                  {t('settings.codex.windowsLogin')}
                                </Button>
                              )}
                          </Card>
                          <Card
                            role="region"
                            aria-label={t('settings.codexAccount.cli')}
                            className="settings-group cr-section cr-release"
                          >
                            <div className="cr-row">
                              <div className="cr-copy">
                                <h3>{t('settings.codexAccount.cli')}</h3>
                                <p>
                                  {t(
                                    lastKnownVersion
                                      ? 'settings.codex.lastKnownVersion'
                                      : codex?.devCodexRestartPending
                                        ? 'settings.codex.installedVersion'
                                        : 'settings.harnessSettings.currentVersion',
                                  )}{' '}
                                  {currentCodexVersion != null ? (
                                    <CliCode inline>{currentCodexVersion}</CliCode>
                                  ) : codex?.currentVersion === null ? (
                                    t(
                                      codex.pendingPath
                                        ? 'settings.codexAccount.pendingRestart'
                                        : 'settings.harnessSettings.notInstalled',
                                    )
                                  ) : codex === undefined ? (
                                    <LoadingLabel>
                                      {t('settings.harnessSettings.loading2')}
                                    </LoadingLabel>
                                  ) : (
                                    t('settings.harnessSettings.unavailable2')
                                  )}
                                  {codex?.recommendedVersion && <> · {codexReleaseLabel(codex)}</>}
                                </p>
                              </div>
                              <div className="cr-row-actions">
                                <Button
                                  size="sm"
                                  variant="secondary"
                                  isDisabled={readingCodex || codexBusy}
                                  onPress={recheckCodex}
                                >
                                  {t(
                                    readingCodex
                                      ? 'settings.version.checkingUpdate'
                                      : 'settings.version.check',
                                  )}
                                </Button>
                                {codex && (codex.canRepair || codex.canUpdate || codexBusy) && (
                                  <Button
                                    size="sm"
                                    variant="secondary"
                                    isDisabled={codexBusy || readingCodex}
                                    onPress={() => void updateCodex()}
                                  >
                                    {codex.canRepair
                                      ? codexBusy
                                        ? t('settings.harnessSettings.installing')
                                        : codex.currentVersion === null
                                          ? t('settings.version.downloadNow')
                                          : t('settings.harnessSettings.repairOrReinstallCodex')
                                      : codexBusy
                                        ? t('settings.harnessSettings.updating')
                                        : t('settings.harnessSettings.updateNow')}
                                  </Button>
                                )}
                              </div>
                            </div>
                            {codex?.devCodexRestartPending && (
                              <FeedbackToast>{t('settings.codex.devRestartPending')}</FeedbackToast>
                            )}
                            {codexWarning && !(codex?.canRepair && codex.helperFailures.length) && (
                              <FeedbackToast blocking>{codexWarning}</FeedbackToast>
                            )}
                            {codex?.canRepair && codex.helperFailures.length > 0 && (
                              <>
                                <FeedbackToast blocking>
                                  {t(
                                    'settings.harnessSettings.codexInstallationIsIncompleteRepair',
                                  )}
                                </FeedbackToast>
                                <Disclosure>
                                  <Disclosure.Heading>
                                    <Disclosure.Trigger className="cr-navigation">
                                      <span>{t('settings.harnessSettings.technicalDetails')}</span>
                                      <Disclosure.Indicator />
                                    </Disclosure.Trigger>
                                  </Disclosure.Heading>
                                  <Disclosure.Content>
                                    <Disclosure.Body>
                                      {t('settings.harnessSettings.componentsThatFailedToStart')}
                                      {codex.helperFailures.join('、')}
                                    </Disclosure.Body>
                                  </Disclosure.Content>
                                </Disclosure>
                              </>
                            )}
                            {codex?.restartRequired && (
                              <p role="status">
                                {codex.canApplyCodex
                                  ? t('settings.harnessSettings.hhWillSwitchCodexVersions')
                                  : t('settings.harnessSettings.hhWillSwitchCodexVersions2')}
                              </p>
                            )}
                            {codexBusy && (
                              <div className="codex-update-progress">
                                <p role="status">
                                  {t(codexUpdateLabel[codexProgress?.phase ?? 'checking'])}
                                </p>
                                {codexProgress?.phase === 'downloading' && (
                                  <ProgressBar
                                    size="sm"
                                    aria-label={t(
                                      'settings.harnessSettings.codexCliDownloadProgress',
                                    )}
                                    value={codexProgress.receivedBytes}
                                    maxValue={codexProgress.totalBytes}
                                  >
                                    <ProgressBar.Output />
                                    <ProgressBar.Track>
                                      <ProgressBar.Fill />
                                    </ProgressBar.Track>
                                  </ProgressBar>
                                )}
                              </div>
                            )}
                            {codex === null && (
                              <FeedbackToast tone="danger">
                                {t('settings.harnessSettings.couldNotCheckForUpdates2')}
                              </FeedbackToast>
                            )}
                            {codexUpdateError && (
                              <FeedbackToast
                                event={codexUpdateError}
                                tone="danger"
                                onDismiss={() =>
                                  setCodexUpdateError((current) =>
                                    current === codexUpdateError ? undefined : current,
                                  )
                                }
                              >
                                {t(codexUpdateError.message)}
                              </FeedbackToast>
                            )}
                          </Card>
                          <Disclosure
                            className="settings-group cr-advanced"
                            isExpanded={advancedCodex}
                            onExpandedChange={setAdvancedCodex}
                          >
                            <Disclosure.Heading>
                              <Disclosure.Trigger className="cr-navigation">
                                <span>{t('settings.codexAccount.advanced')}</span>
                                <Disclosure.Indicator />
                              </Disclosure.Trigger>
                            </Disclosure.Heading>
                            <Disclosure.Content>
                              <Disclosure.Body>
                                <div className="cr-row cr-path">
                                  <div className="cr-copy">
                                    <span>{t('settings.codexAccount.cliPath')}</span>
                                    <CliCode>{codex?.runningPath || '—'}</CliCode>
                                  </div>
                                </div>
                                {codex?.pendingPath && (
                                  <div className="cr-row cr-path">
                                    <div className="cr-copy">
                                      <span>{t('settings.codexAccount.nextCliPath')}</span>
                                      <CliCode>{codex.pendingPath}</CliCode>
                                    </div>
                                  </div>
                                )}
                                {codex?.candidates && codex.candidates.length > 1 && (
                                  <Select
                                    fullWidth
                                    variant="secondary"
                                    className="cr-cli-picker"
                                    value={codex.pendingPath ?? codex.runningPath ?? null}
                                    onOpenChange={(open) => {
                                      if (open)
                                        setCliPortal(
                                          cliTrigger.current?.closest('dialog') ?? undefined,
                                        );
                                    }}
                                    onChange={async (path) => {
                                      if (typeof path !== 'string') return;
                                      try {
                                        await client.selectCodexEntry(path);
                                        cache.codex = {};
                                        recheckCodex();
                                      } catch {
                                        reportCodexError('settings.codexAccount.chooseFailed');
                                      }
                                    }}
                                  >
                                    <Label>{t('settings.onboarding.chooseCodexCli')}</Label>
                                    <Select.Trigger ref={cliTrigger}>
                                      <Select.Value />
                                      <Select.Indicator />
                                    </Select.Trigger>
                                    <Select.Popover
                                      className="cr-cli-options"
                                      placement="bottom start"
                                      isNonModal
                                      {...(cliPortal && {
                                        boundaryElement: cliPortal,
                                        UNSTABLE_portalContainer: cliPortal,
                                      })}
                                    >
                                      <ListBox>
                                        {codex.candidates.map((path) => (
                                          <ListBox.Item key={path} id={path} textValue={path}>
                                            {path}
                                            <ListBox.ItemIndicator />
                                          </ListBox.Item>
                                        ))}
                                      </ListBox>
                                    </Select.Popover>
                                  </Select>
                                )}
                              </Disclosure.Body>
                            </Disclosure.Content>
                          </Disclosure>
                        </div>
                      )}
                      {local &&
                        !isDsh &&
                        !isAntigravity &&
                        !isClaudeCode &&
                        !activity &&
                        !progress &&
                        !cliAvailabilityInHeader && (
                          <p>
                            {localHarnesses === undefined
                              ? t('settings.harnessSettings.lookingForAvailableCliTools')
                              : localHarnesses === null
                                ? t('settings.harnessSettings.couldNotDetectCliTools')
                                : localHarnesses[kind]
                                  ? t('settings.harnessSettings.foundAUsableCli')
                                  : t('settings.harnessSettings.installACompatibleCliThen')}
                          </p>
                        )}
                      {isClaudeCode && !progress && (
                        <>
                          {localHarnesses?.[kind] === false ? (
                            <p>{t('settings.harnessSettings.claudeCodeInstallHint')}</p>
                          ) : (
                            <p>{t('settings.harnessSettings.claudeCodeSignIn')}</p>
                          )}
                          <Button
                            variant="secondary"
                            isDisabled={reconnecting || result === undefined}
                            onPress={() => void recheckCli('claude-code')}
                          >
                            {t('settings.connections.checkAgain')}
                          </Button>
                        </>
                      )}
                      {isAntigravity && (ready || localHarnesses?.[kind]) && !progress && (
                        <p>{t('settings.harnessSettings.antigravitySignIn')}</p>
                      )}
                      {isAntigravity && !progress && (
                        <Button
                          variant="secondary"
                          isDisabled={reconnecting || result === undefined}
                          onPress={() => void recheckCli('antigravity')}
                        >
                          {t('settings.connections.checkAgain')}
                        </Button>
                      )}
                      {isDsh && (ready || localHarnesses?.[kind]) && !progress && (
                        <DshSetupCard
                          kind={kind}
                          revision={revision + dshRevision}
                          disabled={reconnecting || switching || result === undefined}
                          onRefreshed={() => {
                            void recheckCli(kind);
                            onModelsChanged();
                            onProfilesChanged?.();
                          }}
                        />
                      )}
                      {isDsh && !progress && (
                        <Button
                          variant="secondary"
                          isDisabled={reconnecting || switching || result === undefined}
                          onPress={() => void recheckCli(kind)}
                        >
                          {t('settings.connections.checkAgain')}
                        </Button>
                      )}
                      {local &&
                        !isDsh &&
                        !isAntigravity &&
                        !isClaudeCode &&
                        !ready &&
                        setupUnavailable && <p>{t('settings.harnessSettings.setupUnavailable')}</p>}
                      {local && localError && localHarnesses && (
                        <FeedbackToast blocking>
                          {t('settings.harnessSettings.couldNotDetectCliTools')}
                        </FeedbackToast>
                      )}
                      {isInstallableHarnessKind(kind) &&
                        activity &&
                        !activity.dismissed &&
                        !progress && (
                          <FeedbackToast
                            event={activity}
                            tone={activity.state === 'error' ? 'danger' : 'default'}
                            onDismiss={() =>
                              setFeedback((current) =>
                                current[kind] === activity
                                  ? { ...current, [kind]: { ...activity, dismissed: true } }
                                  : current,
                              )
                            }
                          >
                            {t(activity.message, { runtime: harnessLabels[kind] })}
                          </FeedbackToast>
                        )}
                      {kind === 'pi' && (
                        <ModelSettingsPanel
                          actionsOnly
                          protocols={['responses', 'chat-completions']}
                          onChanged={onModelsChanged}
                        />
                      )}
                      {(kind !== 'codex' || !localHarnesses?.canManage) && catalog && (
                        <div className="grouped-settings cr-groups">
                          <Card className="settings-group cr-account-group">{catalog}</Card>
                        </div>
                      )}
                    </div>
                    {!progress && (
                      <footer className="channel-detail-footer">
                        {connectAction ||
                          ((isDsh || isAntigravity) &&
                            configured.length === 1 &&
                            ready &&
                            selectAction)}
                      </footer>
                    )}
                  </Drawer>
                )}
              </OverlayPresence>
            </Fragment>
          );
        })}
      </div>
      <p className="runtime-help">{t('desktop.chat.runtimeAppliesNext')}</p>
      {!localHarnesses?.canManage && !codexBridge && (
        <p className="runtime-help">
          {t(
            platformName
              ? 'settings.harnessSettings.platformSetupUnavailable'
              : 'settings.harnessSettings.externalSetupUnavailable',
            { platform: platformName ?? '' },
          )}
        </p>
      )}
      {configError && (
        <FeedbackToast
          event={configError}
          tone="danger"
          onDismiss={() =>
            setConfigError((current) => (current === configError ? undefined : current))
          }
        >
          {t(configError.message)}
        </FeedbackToast>
      )}
    </section>
  );
}
