import { FeedbackToast, useResultToast } from '../../ui/result-toast.js';
import { copyRequest } from '../chat/event-reference.js';
import { ConnectionDialog as Drawer } from './connection-dialog.js';
export { useChannelAuthorization } from './channel-authorization.js';
import { useFocusVisible } from 'react-aria';
import { Button } from '@heroui/react/button';
import { Chip } from '@heroui/react/chip';
import { connectionFailure as failure, useChannelAuthorization } from './channel-authorization.js';
import { presentation, hasSetup, setupHost } from '../../app/desktop-presentation.js';
import { OverlayPresence } from '../../ui/overlay-presence.js';
import { localizeChannelPresentation } from '@hi-harness/plugin-sdk/browser';
import { ApplicationPicker, ConnectionSettings } from './channel-settings.js';
import { ApplicationCard } from './application-directory.js';
import { macNotificationEntry } from './directory-entries.js';
import { CapabilityDirectory } from './channel-capabilities.js';
import { ConnectionState } from './connection-progress.js';
import { ConnectionFlowDialog, usesConnectionFlowDialog } from './connection-flow-dialog.js';
import { connectionAccountLabel, desktopLanguage, t } from '../../i18n/locale.js';
import { SettingsListCount } from '../settings/settings.js';
import { SettingsListRow } from '../settings/settings-list-row.js';
import { SettingsFormDialog } from '../settings/settings-form-dialog.js';
import { SettingsFormCopy } from '../settings/settings-form-row.js';
import { WebhookForm, WebhookDetail, IngressAddress } from './webhook.js';
import { onboardingApplications } from '../onboarding/onboarding-state.js';
import { installedWindows, windowsHost, windowsRequest } from '../../host/desktop-bridge.js';
import { useEffect, useRef, useState } from 'react';
import type {
  AccountSessionView,
  ChannelApplication,
  ChannelConnectionView,
  ChannelIdentity,
  ChannelIcon,
  PluginUiView,
} from '@hi-harness/contracts';
import { client } from '../../host/chat-client.js';
import { desktopIdentity } from '../../host/account-client.js';
import { Icon, type IconName } from '../../ui/components.js';
import { composePluginUi, PluginSurface, PluginTabs } from '../plugins/plugin-ui.js';
import { NotificationApplicationList } from '../settings/notification-subscriptions.js';
import {
  activateFileReference,
  nativeDesktop,
  notificationStatus,
  notificationSourcePicker,
  openNotificationPermissions,
  type DesktopStatus,
} from '../../host/native-channels.js';

import type { CliState } from '../../../setup-api.js';
import './connections-home.css';
import './feishu-connection-detail.css';

export function useConnectorCliStatus(connectionScope: string | undefined) {
  const [status, setStatus] = useState<CliState['status']>();
  const [check, setCheck] = useState(0);
  useEffect(() => {
    let active = true;
    setStatus(undefined);
    if (!presentation?.readCliStatus || !connectionScope) return;
    void presentation.readCliStatus(client, check > 0).then(
      (result) => {
        if (active) setStatus(result);
      },
      () => {
        if (active) setStatus({ state: 'unknown' });
      },
    );
    return () => {
      active = false;
    };
  }, [connectionScope, check]);
  return {
    status,
    needsAttention:
      status?.state === 'notInstalled' ||
      (status?.state === 'installed' && status.login === 'signedOut'),
    recheck: () => setCheck((value) => value + 1),
  };
}

const sourceIcons: Record<ChannelIcon, IconName> = {
  mail: 'mail',
  message: 'chat',
  calendar: 'calendar',
  document: 'file',
  notification: 'bell',
  computer: 'computer',
};
function sourceTime(value: string | number) {
  return new Date(value)
    .toLocaleString(desktopLanguage(), {
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      second: '2-digit',
      hourCycle: 'h23',
    })
    .replaceAll('/', '-');
}

function notificationDeviceState(desktop?: DesktopStatus) {
  const collector = desktop?.collector;
  return !desktop
    ? 'unknown'
    : desktop.notificationDatabase === 'unsupportedSchema'
      ? 'unsupported'
      : desktop.notificationDatabase !== 'readable'
        ? 'permission'
        : collector?.state === 'running' && Date.now() - Date.parse(collector.timestamp) < 15_000
          ? 'ready'
          : 'offline';
}

export type ConnectionStatusCache = {
  items?: ChannelConnectionView[];
  device?: { state: ReturnType<typeof notificationDeviceState>; selectedApplications: number };
};

type OnboardingConnections = {
  identity: ReturnType<typeof desktopIdentity>;
  items?: ChannelConnectionView[];
  applications?: ChannelApplication[];
  pending: Promise<void>;
};

let onboardingConnections: OnboardingConnections | undefined;
export function prefetchOnboardingConnections() {
  const identity = desktopIdentity();
  if (onboardingConnections?.identity === identity) return onboardingConnections;
  const snapshot: OnboardingConnections = {
    identity,
    pending: Promise.resolve(),
  };
  snapshot.pending = Promise.all([client.connections(), client.channelApplications()]).then(
    ([items, page]) => {
      snapshot.items = items;
      snapshot.applications = onboardingApplications(
        page.applications,
        notificationSourcePicker()?.pluginId,
      );
    },
  );
  // A failed preload must be retryable when the page is opened.
  void snapshot.pending.catch(() => {
    if (onboardingConnections === snapshot) onboardingConnections = undefined;
  });
  onboardingConnections = snapshot;
  return snapshot;
}

const chromeExtensionsUrl = 'chrome://extensions';

function isMacPlatform() {
  return (
    nativeDesktop ||
    (typeof navigator !== 'undefined' &&
      !windowsHost() &&
      /mac/i.test(navigator.platform || navigator.userAgent))
  );
}

type BrowserPairing = Awaited<ReturnType<typeof client.browserPairingState>>;
function browserPairingAction(state: BrowserPairing) {
  if (state.corrupt) return 'repair';
  if (state.authorized && !state.connected) return 'revoke';
  if (state.waiting) return 'approve';
  if (state.connected) return 'revoke';
  return state.ready ? 'wait' : 'connect';
}

function BrowserPairingRow({ owned }: { owned: boolean }) {
  const [state, setState] = useState<BrowserPairing>({
    available: true,
    connected: false,
    waiting: false,
    ready: false,
  });
  const [loaded, setLoaded] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<'read' | 'action'>();
  const [details, setDetails] = useState(false);
  const [pathCopied, setPathCopied] = useState(false);
  const { showToast, dismissToast, toast } = useResultToast();
  const busyRef = useRef(false);
  const mountedRef = useRef(true);
  const actionGeneration = useRef(0);
  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      actionGeneration.current += 1;
    };
  }, []);
  useEffect(() => {
    let active = true;
    let reading = false;
    async function refresh() {
      if (busyRef.current || reading || document.visibilityState !== 'visible') return;
      reading = true;
      try {
        const next = await client.browserPairingState();
        if (active) {
          setState({ available: true, ...next });
          setLoaded(true);
          setError((previous) => (previous === 'read' ? undefined : previous));
        }
      } catch {
        if (active) {
          setLoaded(true);
          setError((previous) => previous ?? 'read');
        }
      } finally {
        reading = false;
      }
    }
    void refresh();
    document.addEventListener('visibilitychange', refresh);
    window.addEventListener('focus', refresh);
    const timer =
      state.ready || state.waiting ? window.setInterval(() => void refresh(), 3000) : undefined;
    return () => {
      active = false;
      document.removeEventListener('visibilitychange', refresh);
      window.removeEventListener('focus', refresh);
      window.clearInterval(timer);
    };
  }, [state.ready, state.waiting]);
  if (
    state.available === false ||
    (owned && !details && !state.connected && !state.authorized && !state.waiting && !state.corrupt)
  )
    return null;

  const action = browserPairingAction(state);
  const restoreFailed = state.authorized && !state.connected;
  function openDetails() {
    actionGeneration.current += 1;
    setPathCopied(false);
    dismissToast();
    setDetails(true);
  }
  function closeDetails() {
    actionGeneration.current += 1;
    setDetails(false);
    setPathCopied(false);
    dismissToast();
  }
  async function activate() {
    if (busyRef.current || action === 'wait') return;
    if ((action === 'connect' || action === 'approve') && !details) openDetails();
    busyRef.current = true;
    setBusy(true);
    setError(undefined);
    try {
      // A stale Connect button must not authorize a different action. A known broken
      // connection can always be revoked without first restoring or refreshing it.
      if (!restoreFailed) {
        const latest = await client.browserPairingState();
        if (!mountedRef.current) return;
        if (latest.available === false || browserPairingAction(latest) !== action) {
          setState(latest);
          setLoaded(true);
          return;
        }
      }
      if (action === 'revoke' || action === 'repair') {
        await client.revokeBrowsers(action === 'repair');
      } else {
        await client.pairBrowser(desktopLanguage());
      }
      const next = await client.browserPairingState();
      if (mountedRef.current) {
        setState({ available: true, ...next });
        setLoaded(true);
      }
    } catch {
      if (mountedRef.current) setError('action');
    } finally {
      busyRef.current = false;
      if (mountedRef.current) setBusy(false);
    }
  }
  async function copyExtensionPath() {
    if (!state.extensionPath) return;
    const generation = ++actionGeneration.current;
    try {
      await copyRequest(state.extensionPath);
      if (mountedRef.current && actionGeneration.current === generation) {
        setPathCopied(true);
        showToast(t('browser.extensionPathCopied'));
      }
    } catch {
      if (mountedRef.current && actionGeneration.current === generation) {
        setPathCopied(false);
        showToast(t('browser.extensionPathCopyFailed'), 'danger');
      }
    }
  }
  async function revealExtensionFolder() {
    if (!state.extensionPath) return;
    const generation = ++actionGeneration.current;
    try {
      const outcome = await activateFileReference(state.extensionPath);
      if (mountedRef.current && actionGeneration.current === generation && outcome === 'copied') {
        setPathCopied(true);
        showToast(t('browser.extensionPathCopied'));
      }
    } catch {
      if (mountedRef.current && actionGeneration.current === generation) {
        showToast(t('browser.openExtensionFolderFailed'), 'danger');
      }
    }
  }
  async function copyExtensionsAddress() {
    const generation = ++actionGeneration.current;
    try {
      await copyRequest(chromeExtensionsUrl);
      if (mountedRef.current && actionGeneration.current === generation) {
        showToast(t('browser.extensionsAddressCopied'));
      }
    } catch {
      if (mountedRef.current && actionGeneration.current === generation) {
        showToast(t('browser.extensionsAddressCopyFailed'), 'danger');
      }
    }
  }
  const [status, instructions] = error
    ? [t('browser.connectionIssue'), t('browser.error')]
    : state.corrupt
      ? [t('browser.corruptLabel'), t('browser.corrupt')]
      : restoreFailed
        ? [t('browser.restoreFailedLabel'), t('browser.restoreFailed')]
        : state.waiting
          ? [t('browser.awaitingApproval'), t('browser.waiting')]
          : state.connected
            ? [t('browser.paired')]
            : action === 'wait'
              ? [t('browser.pending'), t('browser.hint')]
              : [];
  const title = t('browser.sideChat');
  const scope = t(state.connected ? 'browser.scope' : 'browser.scopeWithExtensionRequirement');
  const actionLabel = t(
    busy
      ? action === 'repair'
        ? 'browser.repairing'
        : action === 'revoke'
          ? 'browser.revoking'
          : 'settings.connections.connecting'
      : action === 'repair'
        ? 'browser.repair'
        : action === 'approve'
          ? 'browser.approve'
          : action === 'wait'
            ? 'browser.pending'
            : action === 'revoke'
              ? 'browser.revoke'
              : 'settings.connections.connect',
  );
  const button = (
    <Button
      className="channel-connect"
      variant="ghost"
      size="sm"
      isDisabled={busy || action === 'wait'}
      onPress={() => void activate()}
    >
      {actionLabel}
    </Button>
  );
  const loadTemplate = t(isMacPlatform() ? 'browser.installLoadMac' : 'browser.installLoadOther', {
    extensionsUrl: '{extensionsUrl}',
  });
  const [loadBefore, loadAfter = ''] = loadTemplate.split('{extensionsUrl}');
  return (
    <>
      <ApplicationCard
        name={title}
        logo={
          <span className="market-brand" title={scope}>
            <img src="./chrome.svg" alt="" />
          </span>
        }
        description={
          status && (!state.connected || state.waiting || error) ? status : t('browser.scope')
        }
        linked={state.connected && !state.waiting}
        notice={busy ? actionLabel : undefined}
        busy={busy}
        open={openDetails}
      />
      {details && (
        <Drawer title={title} className="browser-pairing-dialog" onClose={closeDetails}>
          {toast}
          <p>{t('browser.scopeDetail')}</p>
          <div className="browser-pairing-status">
            <strong>{status ?? t('browser.unpaired')}</strong>
            {instructions && <p>{instructions}</p>}
          </div>
          <ol className="browser-install-guide">
            <li className="browser-install-step">
              {state.extensionPath ? (
                <>
                  <span>{t('browser.installCopyStep')}</span>
                  <div className="browser-path-box">
                    <code className="browser-path-code">{state.extensionPath}</code>
                    <div className="browser-path-actions">
                      <Button
                        variant="secondary"
                        size="sm"
                        onPress={() => void copyExtensionPath()}
                      >
                        {t(
                          pathCopied ? 'browser.extensionPathCopied' : 'browser.copyExtensionPath',
                        )}
                      </Button>
                      {nativeDesktop && (
                        <Button
                          variant="ghost"
                          size="sm"
                          onPress={() => void revealExtensionFolder()}
                        >
                          {t('browser.showInFinder')}
                        </Button>
                      )}
                    </div>
                  </div>
                </>
              ) : !loaded ? (
                <span>{t('browser.installLoadingFolder')}</span>
              ) : error === 'read' ? (
                <span>{t('browser.installFolderUnavailable')}</span>
              ) : (
                <span>{t('browser.installMissingFolder')}</span>
              )}
            </li>
            <li className="browser-install-step">
              <span>
                {loadBefore}
                <button
                  type="button"
                  className="browser-inline-link"
                  onClick={() => void copyExtensionsAddress()}
                >
                  {chromeExtensionsUrl}
                </button>
                {loadAfter}
              </span>
            </li>
            <li>{t('browser.installPairStep')}</li>
          </ol>
          <div className="channel-detail-footer">{button}</div>
        </Drawer>
      )}
    </>
  );
}

export function ConnectionsPanel({
  cache,
  authorization,
  connectorCli,
  onboarding = false,
  session,
  plugins,
  navigate,
}: {
  onboarding?: boolean;
  cache: ConnectionStatusCache;
  authorization: ReturnType<typeof useChannelAuthorization>;
  connectorCli: ReturnType<typeof useConnectorCliStatus>;
  session: AccountSessionView;
  plugins: readonly PluginUiView[];
  navigate(pageId: string): void;
}) {
  const { isFocusVisible } = useFocusVisible();
  const [preloaded] = useState(() => (onboarding ? prefetchOnboardingConnections() : undefined));
  const [items, setItems] = useState(
    cache.items ??
      preloaded?.items?.map((item) => ({
        ...item,
        presentation: localizeChannelPresentation(item.presentation, desktopLanguage()),
      })),
  );
  const [suggestedApps, setSuggestedApps] = useState<ChannelApplication[]>(
    preloaded?.applications ?? [],
  );
  const [suggestionsFailed, setSuggestionsFailed] = useState(false);
  const [device, setDevice] = useState(cache.device);
  const deviceState = device?.state ?? 'unknown';
  const [selectedId, setSelectedId] = useState('');
  const [directory, setDirectory] = useState<'events' | 'tools'>();
  const [pluginPage, setPluginPage] = useState('');
  const [subscriptionRevision, setSubscriptionRevision] = useState(0);
  const [createdNotice, setCreatedNotice] = useState(false);
  const [marketOpen, setMarketOpen] = useState(false);
  const dialogVersion = useRef(0);
  const beforeSubmit = useRef<(() => Promise<void>) | undefined>(undefined);
  const [marketApp, setMarketApp] = useState<ChannelApplication>();
  const [webhookForm, setWebhookForm] = useState<{
    app: ChannelApplication;
    editing?: ChannelConnectionView;
  }>();
  const [error, setError] = useState('');
  const [catalogError, setCatalogError] = useState('');
  const [busy, setBusy] = useState(false);
  const [removal, setRemoval] = useState<{ id: string; name: string }>();
  const [confirmDisconnect, setConfirmDisconnect] = useState<false | 'disconnect' | 'revoke'>(
    false,
  );
  const [affectedAgents, setAffectedAgents] = useState<string[]>([]);
  const [revision, setRevision] = useState(0);
  useEffect(() => {
    if (onboarding) return;
    const refresh = () => setRevision((n) => n + 1);
    window.addEventListener('focus', refresh);
    return () => {
      dialogVersion.current++;
      window.removeEventListener('focus', refresh);
    };
  }, [onboarding]);
  useEffect(() => {
    let stopped = false;
    let timer: ReturnType<typeof setTimeout>;
    let failures = 0;
    async function refresh() {
      try {
        const initial = onboarding && !cache.items ? prefetchOnboardingConnections() : undefined;
        if (initial) await initial.pending;
        const catalog = initial?.items ?? (await client.connections());
        if (stopped) return;
        if (initial?.applications) setSuggestedApps(initial.applications);
        cache.items = catalog.map((item) => ({
          ...item,
          presentation: localizeChannelPresentation(item.presentation, desktopLanguage()),
        }));
        setItems(cache.items);
        failures = 0;
        setCatalogError('');
        try {
          if (
            installedWindows() &&
            catalog.some((item) => item.pluginId === notificationSourcePicker()?.pluginId)
          ) {
            const status = JSON.parse(
              (await windowsRequest('windowsNotificationStatus', desktopIdentity() ?? ''))!,
            );
            if (stopped) return;
            cache.device = { state: status.state, selectedApplications: status.count };
            setDevice(cache.device);
          }
          if (
            nativeDesktop &&
            catalog.some((item) => item.presentation.deviceCapability === 'system-notifications')
          ) {
            const status = await notificationStatus();
            if (stopped) return;
            cache.device = {
              state: notificationDeviceState(status),
              selectedApplications: status.selectedApplications,
            };
            setDevice(cache.device);
          }
        } catch {
          if (!stopped) {
            delete cache.device;
            setDevice(undefined);
          }
        }
      } catch {
        failures++;
        if (!stopped && (!onboarding || failures >= 2))
          setCatalogError(t('settings.connections.couldNotLoadConnectionStatus'));
      } finally {
        if (!stopped)
          timer = setTimeout(
            () => void refresh(),
            (onboarding && failures === 1) || (authorization.busyId && !authorization.authorizing)
              ? 800
              : 4000,
          );
      }
    }
    void refresh();
    return () => {
      stopped = true;
      clearTimeout(timer);
    };
  }, [
    authorization.version,
    authorization.busyId,
    authorization.authorizing,
    revision,
    cache,
    onboarding,
  ]);
  useEffect(() => {
    if (!onboarding) return;
    let active = true;
    let retry: ReturnType<typeof setTimeout>;
    let failures = 0;
    async function load() {
      try {
        const initial = revision === 0 ? prefetchOnboardingConnections() : undefined;
        if (initial) await initial.pending;
        const applications =
          initial?.applications ??
          onboardingApplications(
            (await client.channelApplications()).applications,
            notificationSourcePicker()?.pluginId,
          );
        if (!active) return;
        setSuggestionsFailed(false);
        setSuggestedApps(applications);
      } catch {
        if (!active) return;
        failures++;
        setSuggestionsFailed(failures >= 2);
        retry = setTimeout(load, failures === 1 ? 800 : 4000);
      }
    }
    void load();
    return () => {
      active = false;
      clearTimeout(retry);
    };
  }, [onboarding, revision]);
  const visibleItems = items?.filter(
    (item) => nativeDesktop || Boolean(windowsHost()) || !item.presentation.nativeOnly,
  );
  const manager = (id: string) =>
    composePluginUi('connections.manage.' + id, 'slot', [], plugins, desktopLanguage()).items[0];
  const selected = visibleItems?.find((item) => item.connectionId === selectedId);
  const channelApp =
    selected?.presentation.userCreated && selected.applicationId
      ? {
          pluginId: selected.pluginId,
          applicationId: selected.applicationId,
          presentation: selected.presentation,
        }
      : undefined;
  const management = selected && manager(selected.pluginId);
  const selectedError = authorization.errorId === selectedId ? authorization.error : '';
  const detailTabs = composePluginUi(
    'connections.detail.' + (selected?.pluginId ?? ''),
    'slot',
    [{ id: 'core.connection', label: t('settings.connections.details'), order: 0 }],
    plugins,
    desktopLanguage(),
  );
  const hasSetupTab =
    selected?.presentation.setupBeforeConnect && detailTabs.items.some((item) => item.plugin);
  const picker = notificationSourcePicker();
  const windowsDevice = (item: ChannelConnectionView) => item.pluginId === picker?.pluginId;
  const localDevice = (item: ChannelConnectionView) =>
    nativeDesktop && item.presentation.deviceCapability === 'system-notifications';
  const notificationDevice = (item: ChannelConnectionView) =>
    localDevice(item) || windowsDevice(item);
  const account = selected && connectionAccountLabel(selected, localDevice(selected));
  const needsPermission = (item: ChannelConnectionView) =>
    localDevice(item) && deviceState === 'permission';
  const signedIn = (item: ChannelConnectionView) => item.state === 'connected';
  const connected = (item: ChannelConnectionView) =>
    signedIn(item) &&
    (!notificationDevice(item) || (device?.state === 'ready' && device.selectedApplications > 0));
  const expired = !onboarding && selected?.state === 'reauthorization_required';
  const canDisconnect =
    selected && (expired || (windowsDevice(selected) ? signedIn(selected) : connected(selected)));
  const windowsSelection = t('settings.windowsNotifications.selected', {
    count: device?.selectedApplications ?? 0,
  });
  const [choosingSources, setChoosingSources] = useState(false);
  async function chooseWindowsSources() {
    if (!picker) return;
    setChoosingSources(true);
    setBusy(true);
    setError('');
    try {
      await picker.open();
    } catch {
      setError(t('settings.windowsNotifications.configureError'));
    } finally {
      setChoosingSources(false);
      setBusy(false);
      setRevision((value) => value + 1);
    }
  }
  // Only a successful user-initiated connection should open the native dialog.
  const setupWindowsSources =
    selected &&
    windowsDevice(selected) &&
    signedIn(selected) &&
    authorization.result?.id === selected.connectionId &&
    authorization.result.state === 'success';
  useEffect(() => {
    if (!setupWindowsSources) return;
    authorization.dismissResult();
    void chooseWindowsSources();
  }, [setupWindowsSources]);
  const label = (item: ChannelConnectionView) => {
    if (authorization.busyId === item.connectionId) return t('settings.connections.connecting');
    if (authorization.continueId === item.connectionId && !signedIn(item))
      return t('settings.connections.continueAuthorization');
    if (localDevice(item) || (windowsDevice(item) && signedIn(item))) {
      if (deviceState === 'unsupported') return t('settings.connections.unsupported');
      if (deviceState === 'permission') return t('settings.connections.permissionCheckNeeded');
      if (deviceState === 'unknown') return t('settings.connections.checking');
      if (device?.selectedApplications === 0) return t('settings.connections.chooseAnApp');
      if (item.state === 'connected' && deviceState === 'offline')
        return t('settings.connections.waitingForCollection');
    }
    return item.state === 'connected'
      ? t('settings.connections.connected')
      : item.state === 'reauthorization_required'
        ? t('settings.connections.reconnectRequired')
        : item.state === 'connecting'
          ? t('settings.connections.connecting')
          : t('settings.connections.disconnected');
  };
  async function connect(item: ChannelConnectionView) {
    setSelectedId(item.connectionId);
    setError('');
    if (
      manager(item.pluginId) ||
      (item.presentation.setupBeforeConnect && item.connectionId !== selectedId)
    ) {
      authorization.clearError();
      return;
    }
    if (item.presentation.deviceCapability && !windowsDevice(item)) {
      if (!nativeDesktop || deviceState === 'unsupported' || deviceState === 'unknown') return;
      if (needsPermission(item)) {
        await openNotificationPermissions();
        return;
      }
    }
    const submit = item.connectionId === selectedId && beforeSubmit.current;
    if (!submit) return authorization.begin(item);
    const version = dialogVersion.current;
    await authorization.begin(item, undefined, async () => {
      setBusy(true);
      try {
        await submit();
        return version === dialogVersion.current && submit === beforeSubmit.current;
      } catch {
        // The plugin reports validation errors in its form.
        return false;
      } finally {
        setBusy(false);
      }
    });
  }
  async function confirmRevoke(item: ChannelConnectionView) {
    const version = dialogVersion.current;
    setBusy(true);
    try {
      const { items: agents } = await client.agents();
      if (version !== dialogVersion.current) return;
      setAffectedAgents(
        agents
          .filter((a) => item.sharedAuthorizationAgentIds?.includes(a.agentId))
          .map((a) => a.name),
      );
      setConfirmDisconnect('revoke');
    } catch (error) {
      if (version === dialogVersion.current) setError(failure(error));
    } finally {
      setBusy(false);
    }
  }
  async function disconnect(
    item: ChannelConnectionView,
    source: 'details' | 'directory' = 'details',
  ) {
    if (busy) return;
    const version = dialogVersion.current;
    setBusy(true);
    setError('');
    authorization.clearError();
    try {
      await client.disconnectChannel(
        item.connectionId,
        source === 'directory' ||
          (confirmDisconnect === 'disconnect' && item.sharedAuthorizationAgentIds !== undefined),
      );
      if (onboarding) {
        authorization.dismissResult();
        setConfirmDisconnect(false);
      } else if (source === 'details' && version === dialogVersion.current) close();
      setRevision((value) => value + 1);
    } catch (error) {
      if (version === dialogVersion.current) setError(failure(error));
    } finally {
      if (source === 'directory') setRemoval(undefined);
      setBusy(false);
    }
  }
  const close = () => {
    dialogVersion.current++;
    setSelectedId('');
    setDirectory(undefined);
    setPluginPage('');
    setCreatedNotice(false);
    setMarketApp(undefined);
    authorization.dismissResult();
    authorization.clearError();
    setError('');
    setConfirmDisconnect(false);
  };
  const logo = (item: ChannelConnectionView) => (
    <span className="channel-logo">
      {item.presentation.logo ? <img src={item.presentation.logo} alt="" /> : <Icon name="apps" />}
    </span>
  );
  const connectLabel = (item: ChannelConnectionView, listAction: boolean) =>
    authorization.busyId === item.connectionId
      ? t('settings.connections.connecting')
      : authorization.continueId === item.connectionId
        ? t('settings.connections.continueAuthorization')
        : item.state === 'reauthorization_required'
          ? t('settings.connections.signInAgain')
          : item.lastError === 'unavailable'
            ? t('settings.connections.retryConnection')
            : t(onboarding && listAction ? 'setup.connect' : 'settings.connections.connect');
  const connectButton = (item: ChannelConnectionView, listAction = false) => (
    <Button
      className="channel-connect"
      variant={onboarding && !listAction ? 'primary' : 'ghost'}
      size="sm"
      isDisabled={
        busy ||
        Boolean(authorization.busyId) ||
        (Boolean(item.presentation.deviceCapability) &&
          !windowsDevice(item) &&
          (!nativeDesktop || deviceState === 'unsupported' || deviceState === 'unknown'))
      }
      onPress={() => void connect(item).catch((error) => setError(failure(error)))}
      aria-label={`${connectLabel(item, listAction)} ${item.presentation.name}`}
    >
      {connectLabel(item, listAction)}
    </Button>
  );
  const macEntry = (item: ChannelConnectionView) =>
    macNotificationEntry(device?.selectedApplications, connected(item));
  const accountRows = visibleItems?.filter((item) => {
    if (!onboarding && localDevice(item)) return macEntry(item) !== 'unconfigured';
    return (
      (onboarding &&
        (['dingtalk', 'feishu'].includes(item.pluginId) || notificationDevice(item))) ||
      item.state !== 'disconnected' ||
      (item.identity && item.presentation.userCreated && item.presentation.setupBeforeConnect) ||
      (authorization.error && authorization.errorId === item.connectionId) ||
      item.account ||
      authorization.busyId === item.connectionId ||
      authorization.continueId === item.connectionId ||
      (!onboarding && authorization.selection?.id === item.connectionId)
    );
  });
  const removing = removal && accountRows?.find((row) => row.connectionId === removal.id);
  const attention = ({ pluginId }: Pick<ChannelApplication, 'pluginId'>) =>
    presentation && pluginId === presentation.channelId && connectorCli.needsAttention ? (
      <span
        className="unread-dot connector-status-dot"
        role="img"
        aria-label={presentation.cliAttention(setupHost())}
      />
    ) : null;
  const accountRow = (item: ChannelConnectionView) => {
    const account = connectionAccountLabel(item, localDevice(item));
    const chooseSources = windowsDevice(item) && signedIn(item) && !connected(item);
    return (
      <SettingsListRow
        key={item.connectionId}
        name={
          <>
            {item.identity?.name ?? item.presentation.name}
            {attention(item)}
          </>
        }
        logo={
          item.presentation.deviceCapability === 'system-notifications' ? (
            <Icon name="computer" />
          ) : (
            (item.identity?.logo ?? item.presentation.logo)
          )
        }
        description={
          item.identity
            ? item.presentation.name
            : windowsDevice(item) && connected(item)
              ? windowsSelection
              : [account, label(item)].filter(Boolean).join(' · ')
        }
        ready={connected(item)}
        status={label(item)}
        arrowOnHover
        action={
          chooseSources ? (
            <Button
              className="channel-connect"
              variant="ghost"
              size="sm"
              isDisabled={busy}
              onPress={() => void chooseWindowsSources()}
            >
              {t('settings.windowsNotifications.choose')}
            </Button>
          ) : (
            (!signedIn(item) || needsPermission(item)) && connectButton(item, true)
          )
        }
        onOpen={() => {
          setSelectedId(item.connectionId);
          setConfirmDisconnect(false);
        }}
      />
    );
  };
  const matches = (app: ChannelApplication) =>
    visibleItems?.filter(
      (item) =>
        item.pluginId === app.pluginId &&
        (item.applicationId ?? item.pluginId) === app.applicationId,
    ) ?? [];
  async function saveWebhook(identity: ChannelIdentity) {
    if (!webhookForm) return;
    const { app, editing } = webhookForm;
    if (editing) {
      await client.configureChannel(editing.connectionId, { action: 'identity', identity });
      setItems((current) =>
        current?.map((row) =>
          row.connectionId === editing.connectionId ? { ...row, identity } : row,
        ),
      );
    } else {
      const connection = await client.addChannel(app, identity);
      setItems((current) => [
        ...(current ?? []).filter((row) => row.connectionId !== connection.connectionId),
        { ...connection, presentation: app.presentation },
      ]);
      if (marketOpen) setMarketOpen(false);
      setSelectedId(connection.connectionId);
    }
    setWebhookForm(undefined);
    setRevision((n) => n + 1);
  }
  async function addAccount(application: ChannelApplication) {
    if (application.presentation.userCreated) {
      setWebhookForm({ app: application });
      return;
    }
    const version = dialogVersion.current;
    const connection = await client.addChannel(application);
    if (version !== dialogVersion.current) {
      setRevision((n) => n + 1);
      return;
    }

    const item = visibleItems?.find((row) => row.connectionId === connection.connectionId) ?? {
      ...connection,
      presentation: application.presentation,
    };
    setItems((current) => [
      ...(current ?? []).filter((row) => row.connectionId !== item.connectionId),
      item,
    ]);
    setMarketApp(application);
    setConfirmDisconnect(false);
    setSelectedId(item.connectionId);
    setRevision((n) => n + 1);
    if (item.state !== 'connected' && !item.presentation.setupBeforeConnect)
      void connect(item).catch((cause) => setError(failure(cause)));
  }
  function connectionPage(item: ChannelConnectionView) {
    const app = item.presentation;
    const name = { app: app.name };
    const retry = (
      <button
        className="pill primary"
        disabled={Boolean(authorization.busyId)}
        onClick={() => void connect(item).catch((cause) => setError(failure(cause)))}
      >
        {t(
          authorization.result?.id === item.connectionId &&
            authorization.result.state === 'cancelled'
            ? 'settings.accounts.reconnect'
            : 'settings.connections.retryConnection',
        )}
      </button>
    );
    if (authorization.busyId === item.connectionId) {
      const browser = authorization.authorizing && !authorization.cancelling;
      const phase = item.preparation?.phase;
      return (
        <ConnectionState
          app={app}
          tone="busy"
          title={t(
            authorization.cancelling
              ? 'settings.connections.cancelling'
              : browser
                ? 'connection.browser'
                : 'connection.preparing',
            name,
          )}
          description={
            authorization.cancelling
              ? ''
              : selectedError ||
                t(
                  browser
                    ? 'connection.browserHelp'
                    : phase === 'downloading'
                      ? 'connection.downloading'
                      : phase === 'installing'
                        ? 'connection.installing'
                        : 'connection.preparingHelp',
                  name,
                )
          }
          percent={
            !browser && !authorization.cancelling && item.preparation?.phase === 'downloading'
              ? item.preparation.percent
              : undefined
          }
        >
          {!authorization.cancelling && (
            <button className="pill" onClick={authorization.cancel}>
              {t('settings.connections.cancelConnection')}
            </button>
          )}
        </ConnectionState>
      );
    }
    if (authorization.result?.id === item.connectionId && !item.canCopyIngressUrl) {
      if (authorization.result.state === 'cancelled')
        return (
          <ConnectionState
            app={app}
            tone="cancelled"
            title={t('connection.cancelled')}
            description={t('connection.cancelledHelp', name)}
          >
            {retry}
          </ConnectionState>
        );
      return (
        <ConnectionState
          app={app}
          tone="success"
          title={t('connection.success', name)}
          description={t('connection.successHelp')}
        >
          <button
            className="pill primary"
            disabled={!signedIn(item)}
            onClick={authorization.dismissResult}
          >
            {t('connection.view')}
          </button>
        </ConnectionState>
      );
    }
    if (authorization.selection?.id === item.connectionId) {
      const { label, choices } = authorization.selection;
      const names = choices.map((c) =>
        c.label.endsWith(' · ' + c.id) ? c.label.slice(0, -c.id.length - 3) : c.label,
      );
      return (
        <ConnectionState app={app} title={t('connection.choose')} description={label}>
          {choices.map((c, i) => (
            <button
              className="pill"
              key={c.id}
              onClick={() => void authorization.begin(item, c.id)}
            >
              {names.indexOf(names[i] ?? c.label) === names.lastIndexOf(names[i] ?? c.label)
                ? names[i]
                : c.label}
            </button>
          ))}
        </ConnectionState>
      );
    }
    if (authorization.continueId === item.connectionId && !signedIn(item))
      return (
        <ConnectionState
          app={app}
          title={t('connection.next', name)}
          description={t('connection.nextHelp')}
        >
          {connectButton(item)}
        </ConnectionState>
      );
    if (app.setupBeforeConnect && !signedIn(item) && !hasSetupTab && !management)
      return (
        <ConnectionState
          app={app}
          title={app.name}
          description={t('settings.pluginUi.pluginUiIsUnavailableReconnecting')}
        />
      );
    if (selectedError && !hasSetupTab)
      return (
        <ConnectionState
          app={app}
          tone="error"
          title={t('connection.failed', name)}
          description={selectedError}
        >
          {retry}
        </ConnectionState>
      );
    if (!signedIn(item) && management) {
      return (
        <ConnectionState
          app={app}
          title={app.name}
          description={
            item.state === 'reauthorization_required'
              ? t('connection.managedAuthorizationRejected')
              : app.description
          }
        >
          <PluginSurface
            item={management}
            session={session}
            navigate={navigate}
            connectionId={item.connectionId}
          />
        </ConnectionState>
      );
    }
    if (
      !signedIn(item) &&
      !expired &&
      !app.deviceCapability &&
      detailTabs.items.length <= 1 &&
      !(presentation?.channelId === item.pluginId && hasSetup(session.account.providerId))
    ) {
      const failed = Boolean(item.lastError || item.state === 'reauthorization_required');
      if (failed) {
        const message =
          item.lastError === 'insufficient_scope'
            ? t('connection.scopeMissing')
            : item.state === 'reauthorization_required'
              ? t('connection.authorizationRejected')
              : t('settings.connections.couldNotCompleteTheAction');
        return (
          <ConnectionState
            app={app}
            title={t('connection.failed', name)}
            tone="error"
            description={message}
          >
            {retry}
          </ConnectionState>
        );
      }
      return (
        <ConnectionState app={app} title={app.name} description={app.description}>
          {connectButton(item)}
        </ConnectionState>
      );
    }
  }
  const statePage = selected && connectionPage(selected);
  const macNotifications = selected && localDevice(selected);
  const isFeishuDetail = selected?.pluginId === 'feishu';
  const feishuGroup = isFeishuDetail ? 'settings-form-group feishu-detail-group' : undefined;
  const feishuStatusColor =
    !isFeishuDetail || authorization.busyId === selected.connectionId
      ? 'default'
      : connected(selected)
        ? 'success'
        : selected.state === 'reauthorization_required' ||
            authorization.continueId === selected.connectionId
          ? 'warning'
          : 'default';
  const connectedApp = selected?.state === 'connected' && !selected.presentation.deviceCapability;
  const contributions = [
    ...(management ? [management] : []),
    ...detailTabs.items.filter((item) => item.plugin && item.id !== 'core.connection'),
  ];
  const currentPanel = contributions.find((item) => item.id === pluginPage);
  const connectedCount = visibleItems?.filter(connected).length ?? 0;
  function hasDetail(item: ChannelConnectionView) {
    return Boolean(
      item.state !== 'disconnected' ||
        (!onboarding && item.account) ||
        item.lastError ||
        item.presentation.deviceCapability ||
        manager(item.pluginId) ||
        (!onboarding && pending.includes(item.connectionId)) ||
        (!onboarding && item.connectionId === authorization.errorId && authorization.error) ||
        composePluginUi(
          'connections.detail.' + item.pluginId,
          'slot',
          [],
          plugins,
          desktopLanguage(),
        ).items.length,
    );
  }
  const pending = [
    authorization.busyId,
    authorization.continueId,
    authorization.selection?.id ?? '',
  ].filter(Boolean);
  function entry(title: string, open: () => void, icon: IconName = 'apps', description?: string) {
    return (
      <button key={title} className="cap-entry" onClick={open}>
        <span className="cap-tile">
          <Icon name={icon} />
        </span>
        <span>
          <strong>{title}</strong>
          {description && <small>{description}</small>}
        </span>
        <Icon name="back" />
      </button>
    );
  }
  return (
    <section className="page channel-page grouped-settings">
      {!selected && error && <FeedbackToast tone="danger">{error}</FeedbackToast>}
      {removal && removing && (
        <SettingsFormDialog
          className="market-remove-dialog"
          title={t('connections.directory.removeTitle', { name: removal.name })}
          description={t('connections.directory.removeHint')}
          submitLabel={t('desktop.action.delete')}
          busy={busy}
          onClose={() => setRemoval(undefined)}
          onSubmit={() => disconnect(removing, 'directory')}
        >
          {null}
        </SettingsFormDialog>
      )}
      {onboarding ? (
        <header className="setup-connections-heading">
          <h2>{t('settings.nav.connections')}</h2>
          <SettingsListCount>
            <span className="channel-home-heading">
              {items && (
                <span>{t('settings.connections.connectedCount', { count: connectedCount })}</span>
              )}
            </span>
          </SettingsListCount>
        </header>
      ) : null}
      <OverlayPresence>
        {(onboarding ? marketOpen : !!items) && (
          <ApplicationPicker
            directory={
              onboarding
                ? undefined
                : {
                    authorization,
                    items: visibleItems ?? [],
                    accounts: accountRows ?? [],
                    remove: (row, name) => setRemoval({ id: row.connectionId, name }),
                    pending,
                    progress: (row) => {
                      if (localDevice(row))
                        return macEntry(row) === 'attention' ? label(row) : undefined;
                      if (authorization.selection?.id === row.connectionId)
                        return t('settings.connections.continueAuthorization');
                      return pending.includes(row.connectionId) ||
                        row.state === 'connecting' ||
                        (windowsDevice(row) && signedIn(row) && !connected(row))
                        ? label(row)
                        : undefined;
                    },
                    device: notificationDevice,
                    connected,
                    browser: (owned) => <BrowserPairingRow owned={owned} />,
                    attention,
                  }
            }
            onClose={() => setMarketOpen(false)}
            add={addAccount}
            resume={
              authorization.busyId
                ? () => {
                    setSelectedId(authorization.busyId);
                    setConfirmDisconnect(false);
                  }
                : undefined
            }
            onChoose={(app, record) => {
              if (!onboarding) setError('');
              if (
                app.presentation.userCreated &&
                record?.state !== 'connected' &&
                !(record?.identity && app.presentation.setupBeforeConnect)
              ) {
                setWebhookForm({ app });
                return true;
              }
              const existing = record
                ? hasDetail(record)
                  ? record
                  : undefined
                : matches(app).find(hasDetail);
              if (!existing) return false;
              setMarketApp(app);
              setConfirmDisconnect(false);
              setSelectedId(existing.connectionId);
              return true;
            }}
          />
        )}
      </OverlayPresence>
      {catalogError ? (
        <ConnectionState compact icon="link" tone="error" title={catalogError}>
          <button
            className="pill"
            onClick={() => {
              setCatalogError('');
              setRevision((n) => n + 1);
            }}
          >
            {t('market.retry')}
          </button>
        </ConnectionState>
      ) : !items ? (
        <ConnectionState
          compact
          icon="link"
          tone="busy"
          title={t('settings.connections.loadingConnectionStatus')}
        />
      ) : null}
      {onboarding && (
        <div
          className="channel-account-list"
          data-keyboard-navigation={isFocusVisible || undefined}
        >
          {accountRows?.filter(notificationDevice).map(accountRow)}
          {suggestionsFailed && !catalogError && (
            <Button className="pill" variant="secondary" onPress={() => setRevision((n) => n + 1)}>
              {t('market.retry')}
            </Button>
          )}
          {items &&
            suggestedApps
              .filter((app) => !matches(app).length)
              .map((app) => {
                const view = localizeChannelPresentation(app.presentation, desktopLanguage());
                async function start() {
                  setBusy(true);
                  try {
                    await addAccount(app);
                  } catch (cause) {
                    setError(failure(cause));
                  } finally {
                    setBusy(false);
                  }
                }
                return (
                  <SettingsListRow
                    key={app.pluginId}
                    name={view.name}
                    logo={app.pluginId === picker?.pluginId ? <Icon name="computer" /> : view.logo}
                    description={
                      (app.pluginId === picker?.pluginId
                        ? t('settings.windowsNotifications.description')
                        : view.description) +
                      ' · ' +
                      t('settings.connections.disconnected')
                    }
                    ready={false}
                    arrowOnHover
                    action={
                      <Button
                        className="channel-connect"
                        variant="ghost"
                        size="sm"
                        isDisabled={busy || !!authorization.busyId}
                        aria-label={`${t('setup.connect')} ${view.name}`}
                        onPress={() => void start()}
                      >
                        {t('setup.connect')}
                      </Button>
                    }
                    onOpen={() => {
                      if (!busy && !authorization.busyId) void start();
                    }}
                  />
                );
              })}
          {accountRows?.filter((item) => !notificationDevice(item)).map(accountRow)}
          <SettingsListRow
            name="Composio"
            logo="./composio.svg"
            description={t('setup.browseComposio')}
            rowActionLabel={t('setup.connect')}
            ready={false}
            arrowOnHover
            onOpen={() => setMarketOpen(true)}
          />
        </div>
      )}
      <OverlayPresence>
        {selected &&
          (connectedApp && channelApp && selected.canCopyIngressUrl ? (
            <WebhookDetail
              key={selected.connectionId}
              item={selected}
              onClose={close}
              onEdit={() => setWebhookForm({ app: channelApp, editing: selected })}
              onAdd={onboarding ? undefined : () => setWebhookForm({ app: channelApp })}
              onDisconnect={async () => {
                await client.disconnectChannel(selected.connectionId, true);
                close();
                setRevision((n) => n + 1);
              }}
            />
          ) : connectedApp && directory ? (
            <CapabilityDirectory
              connection={selected}
              kind={directory}
              close={() => setDirectory(undefined)}
              created={() => {
                setDirectory(undefined);
                setSubscriptionRevision((n) => n + 1);
                setCreatedNotice(true);
              }}
            />
          ) : connectedApp && currentPanel ? (
            <Drawer
              className="cap-plugin-page"
              title={currentPanel.label}
              onClose={() => setPluginPage('')}
            >
              <PluginSurface
                item={currentPanel}
                session={session}
                navigate={navigate}
                connectionId={selected.connectionId}
              />
            </Drawer>
          ) : statePage && usesConnectionFlowDialog(selected.pluginId) ? (
            <ConnectionFlowDialog title={selected.presentation.name} onClose={close}>
              {statePage}
            </ConnectionFlowDialog>
          ) : (
            <Drawer
              title={t(onboarding && marketApp ? 'market.title' : 'settings.nav.connections')}
              onClose={close}
              className="channel-drawer"
            >
              {statePage || (
                <>
                  <div
                    className={`channel-detail-scroll${connectedApp ? ' cap-detail' : ''}${isFeishuDetail ? ' feishu-connection-detail' : ''}`}
                  >
                    <div
                      className={`channel-detail-identity${macNotifications ? ' notification-detail-identity' : ''}`}
                    >
                      {macNotifications ? (
                        <span className="channel-logo" aria-hidden="true">
                          <span className="notification-os-mark" />
                        </span>
                      ) : (
                        logo(selected)
                      )}
                      <div className={isFeishuDetail ? 'feishu-detail-title' : undefined}>
                        <h2>{selected.identity?.name ?? selected.presentation.name}</h2>
                        {isFeishuDetail && (
                          <Chip size="sm" variant="soft" color={feishuStatusColor} role="status">
                            <Chip.Label>{label(selected)}</Chip.Label>
                          </Chip>
                        )}
                        {(connectedApp || expired) && account && (
                          <div className="cap-identity-account">
                            <Icon name={selected.canCopyIngressUrl ? 'link' : 'person'} />
                            {account}
                          </div>
                        )}
                      </div>
                      {macNotifications ? (
                        <Chip
                          size="sm"
                          variant="soft"
                          color={
                            needsPermission(selected)
                              ? 'warning'
                              : connected(selected)
                                ? 'success'
                                : 'default'
                          }
                        >
                          <Chip.Label>{label(selected)}</Chip.Label>
                        </Chip>
                      ) : !isFeishuDetail ? (
                        <span
                          className={`channel-status ${connected(selected) ? 'connected' : ''}`}
                        >
                          <i />
                          {label(selected)}
                        </span>
                      ) : null}
                    </div>
                    <PluginTabs
                      key={selected.connectionId}
                      {...detailTabs}
                      {...(hasSetupTab && { beforeSubmit })}
                      notice={
                        selectedError && (
                          <FeedbackToast blocking placement="top">
                            {selectedError}
                          </FeedbackToast>
                        )
                      }
                      {...(connectedApp
                        ? {
                            items: detailTabs.items.filter((item) => item.id === 'core.connection'),
                          }
                        : {})}
                      session={session}
                      navigate={navigate}
                      connectionId={selected.connectionId}
                      unavailableContent={
                        presentation &&
                        selected.pluginId === presentation.channelId &&
                        selected.state !== 'connected' ? (
                          <FeedbackToast blocking>
                            {presentation.connectionFailure(selected, false, setupHost())}
                          </FeedbackToast>
                        ) : undefined
                      }
                    >
                      {!macNotifications && !connectedApp && selected.presentation.summary && (
                        <p className="channel-detail-summary">{selected.presentation.summary}</p>
                      )}
                      {connectedApp && selected.canCopyIngressUrl && (
                        <IngressAddress
                          key={selected.connectionId}
                          connectionId={selected.connectionId}
                        />
                      )}
                      {!management &&
                        connected(selected) &&
                        marketApp &&
                        selected.supportsAdditionalAccounts && (
                          <section className="market-account">
                            <div className="market-section-heading">
                              {!selected.canCopyIngressUrl && <h3>{t('market.account')}</h3>}
                              <button
                                className="market-another-account"
                                disabled={busy || Boolean(authorization.busyId)}
                                onClick={async () => {
                                  setBusy(true);
                                  try {
                                    await addAccount(marketApp);
                                  } catch (cause) {
                                    setError(failure(cause));
                                  } finally {
                                    setBusy(false);
                                  }
                                }}
                              >
                                {t(
                                  selected.canCopyIngressUrl
                                    ? 'connection.addAnother'
                                    : 'market.anotherAccount',
                                )}
                              </button>
                            </div>
                          </section>
                        )}
                      {selected.state === 'connected' && selected.subscriptionsSupported && (
                        <ConnectionSettings
                          key={selected.connectionId + ':' + subscriptionRevision}
                          id={selected.connectionId}
                          editable={!!selected.canSubscribe}
                          {...(selected.canSubscribe
                            ? {
                                onAdd: () => {
                                  setCreatedNotice(false);
                                  setDirectory('events');
                                },
                              }
                            : {})}
                        />
                      )}
                      {picker && selected.pluginId === picker.pluginId && signedIn(selected) && (
                        <>
                          <button
                            type="button"
                            className="windows-notification-sources"
                            aria-haspopup="dialog"
                            disabled={busy}
                            aria-busy={choosingSources}
                            onClick={() => void chooseWindowsSources()}
                          >
                            <SettingsFormCopy
                              label={t('settings.windowsNotifications.sources')}
                              description={<span role="status">{windowsSelection}</span>}
                            />
                            <span>
                              {t(
                                device?.selectedApplications
                                  ? 'settings.windowsNotifications.manage'
                                  : 'settings.windowsNotifications.choose',
                              )}
                              <Icon name="chevron" />
                            </span>
                          </button>
                          {device?.state === 'permission' && (
                            <FeedbackToast blocking>
                              {t('settings.windowsNotifications.permission')}
                            </FeedbackToast>
                          )}
                        </>
                      )}
                      {macNotifications && (
                        <>
                          <section className="notification-permission">
                            <div className="notification-permission-row">
                              <div>
                                <h3>{t('settings.connections.requiredPermissions')}</h3>
                                <span>{selected.presentation.permissions.join(' · ')}</span>
                              </div>
                              {needsPermission(selected) && (
                                <button
                                  type="button"
                                  className="notification-permission-action"
                                  onClick={() =>
                                    void openNotificationPermissions().catch((cause) =>
                                      setError(failure(cause)),
                                    )
                                  }
                                >
                                  {t('settings.notificationSubscriptions.openPermissions')}
                                </button>
                              )}
                            </div>
                            {needsPermission(selected) && (
                              <p className="notification-detail-state" role="status">
                                {t('settings.connections.couldNotReadSystemNotifications')}
                              </p>
                            )}
                          </section>
                          <NotificationApplicationList
                            onSaved={(count) => {
                              if (cache.device) {
                                cache.device = { ...cache.device, selectedApplications: count };
                                setDevice(cache.device);
                              }
                              setRevision((value) => value + 1);
                            }}
                          />
                        </>
                      )}
                      {!connectedApp && management && (
                        <PluginSurface
                          item={management}
                          session={session}
                          navigate={navigate}
                          connectionId={selected.connectionId}
                        />
                      )}
                      {nativeDesktop &&
                        hasSetup(session.account.providerId) &&
                        presentation &&
                        selected.pluginId === presentation.channelId && (
                          <presentation.Cli host={setupHost()} cli={connectorCli} />
                        )}
                      {selected.presentation.sources.length > 0 && (
                        <details
                          className={
                            macNotifications ? 'notification-info' : (feishuGroup ?? 'cap-sources')
                          }
                          open={!connectedApp || !selected.subscriptionsSupported}
                        >
                          <summary>
                            {t(
                              macNotifications
                                ? 'settings.notificationSubscriptions.info'
                                : connectedApp
                                  ? 'cap.receiving'
                                  : 'settings.connections.informationReceived',
                            )}
                            {(macNotifications || isFeishuDetail) && <Icon name="chevron" />}
                          </summary>
                          {macNotifications && selected.presentation.summary && (
                            <p>{selected.presentation.summary}</p>
                          )}
                          {selected.presentation.sources.map((source) => {
                            const polling = selected.sourcePolling?.[source.id];
                            const lastSuccessAt = polling?.lastSuccessAt;
                            const lastEventAt = selected.sourceLatestEventAt?.[source.id];
                            return (
                              <div className="channel-feature channel-source" key={source.id}>
                                {!macNotifications && <Icon name={sourceIcons[source.icon]} />}
                                <span>{source.name}</span>
                                {(polling || source.eventApp) && (
                                  <dl className="channel-source-times">
                                    {polling && (
                                      <div>
                                        <dt>{t('settings.connections.lastFetch')}</dt>
                                        <dd>
                                          {lastSuccessAt ? (
                                            <time
                                              dateTime={lastSuccessAt}
                                              data-ui-tooltip={lastSuccessAt}
                                            >
                                              {sourceTime(lastSuccessAt)}
                                            </time>
                                          ) : (
                                            t('settings.connections.noSuccessfulFetchYet')
                                          )}
                                        </dd>
                                      </div>
                                    )}
                                    {source.eventApp && (
                                      <div>
                                        <dt>{t('settings.connections.latestEvent')}</dt>
                                        <dd>
                                          {lastEventAt ? (
                                            <time
                                              dateTime={lastEventAt}
                                              data-ui-tooltip={lastEventAt}
                                            >
                                              {sourceTime(lastEventAt)}
                                            </time>
                                          ) : (
                                            t('settings.connections.noEventsYet')
                                          )}
                                        </dd>
                                      </div>
                                    )}
                                  </dl>
                                )}
                              </div>
                            );
                          })}
                          {macNotifications &&
                            selected.presentation.abilities.map((ability) => (
                              <div className="channel-feature" key={ability}>
                                <span>{ability}</span>
                              </div>
                            ))}
                        </details>
                      )}
                      {createdNotice && <FeedbackToast>{t('cap.created')}</FeedbackToast>}
                      {connectedApp && (selected.toolsSupported || contributions.length > 0) && (
                        <section className="cap-abilities">
                          <h3>{t('cap.abilities')}</h3>
                          <div className="cap-entry-list">
                            {selected.toolsSupported &&
                              entry(
                                t('cap.tools'),
                                () => setDirectory('tools'),
                                'list',
                                t('cap.toolHelp'),
                              )}
                            {contributions.map((item) =>
                              entry(item.label, () => setPluginPage(item.id)),
                            )}
                          </div>
                        </section>
                      )}
                      {!macNotifications &&
                        !connectedApp &&
                        selected.presentation.abilities.length > 0 && (
                          <section className={feishuGroup}>
                            <h3>{t('settings.connections.whatHhCanDo')}</h3>
                            {selected.presentation.abilities.map((ability) => (
                              <div className="channel-feature" key={ability}>
                                <Icon name="check" />
                                <span>{ability}</span>
                              </div>
                            ))}
                          </section>
                        )}
                      {!macNotifications &&
                        !connectedApp &&
                        selected.presentation.permissions.length > 0 && (
                          <section className={feishuGroup}>
                            <h3>{t('settings.connections.requiredPermissions')}</h3>
                            {selected.presentation.permissions.map((permission) => (
                              <p className="channel-permission-copy" key={permission}>
                                {permission}
                              </p>
                            ))}
                          </section>
                        )}
                      {selected.presentation.deviceCapability &&
                        !nativeDesktop &&
                        !windowsDevice(selected) && (
                          <p>{t('settings.connections.manageLocalNotificationPermissionsIn')}</p>
                        )}
                      {localDevice(selected) && deviceState === 'unsupported' && (
                        <FeedbackToast blocking>
                          {t('settings.connections.thisSystemUsesAnUnsupported')}
                        </FeedbackToast>
                      )}
                      {!onboarding &&
                        localDevice(selected) &&
                        deviceState === 'offline' &&
                        selected.state === 'connected' && (
                          <FeedbackToast blocking>
                            {t('settings.connections.notificationCollectionIsInactiveReopen')}
                          </FeedbackToast>
                        )}
                      {selected.lastError && (
                        <FeedbackToast blocking>
                          {selected.lastError === 'insufficient_scope'
                            ? t('settings.connections.missingPermissionSources', {
                                sources: selected.presentation.sources
                                  .filter(
                                    (source) =>
                                      !selected.missingPermissionSources?.length ||
                                      selected.missingPermissionSources.includes(source.id),
                                  )
                                  .map((source) => source.name)
                                  .join(' / '),
                              })
                            : selected.state === 'reauthorization_required'
                              ? t(
                                  onboarding
                                    ? 'connection.authorizationRejected'
                                    : 'connections.directory.expired',
                                )
                              : t('settings.connections.theLatestSyncDidNot')}
                        </FeedbackToast>
                      )}
                      {error && <FeedbackToast tone="danger">{error}</FeedbackToast>}
                    </PluginTabs>
                  </div>
                  <footer className="channel-detail-footer">
                    {management || needsPermission(selected) ? null : confirmDisconnect &&
                      canDisconnect ? (
                      <div>
                        <p>
                          {confirmDisconnect === 'revoke'
                            ? t('settings.connections.revokeAffectsAccount')
                            : t('settings.connections.disconnectingStopsHhFromReceiving')}
                        </p>
                        {confirmDisconnect === 'revoke' && affectedAgents.length > 0 && (
                          <p>{new Intl.ListFormat(desktopLanguage()).format(affectedAgents)}</p>
                        )}
                        <div className="detail-actions">
                          <button disabled={busy} onClick={() => setConfirmDisconnect(false)}>
                            {t('settings.connections.cancel')}
                          </button>
                          <button disabled={busy} onClick={() => void disconnect(selected)}>
                            {t(
                              confirmDisconnect === 'revoke'
                                ? 'settings.connections.revokeAuthorization'
                                : 'settings.connections.confirmDisconnection',
                            )}
                          </button>
                        </div>
                      </div>
                    ) : canDisconnect ? (
                      <button
                        onClick={() => setConfirmDisconnect('disconnect')}
                        disabled={busy || Boolean(authorization.busyId)}
                      >
                        {t('settings.connections.disconnect')}
                      </button>
                    ) : (
                      connectButton(selected)
                    )}
                    {!confirmDisconnect && channelApp && connectedApp && (
                      <button
                        disabled={busy}
                        onClick={() => setWebhookForm({ app: channelApp, editing: selected })}
                      >
                        {t('desktop.action.edit')}
                      </button>
                    )}
                    {!confirmDisconnect && expired && !management && connectButton(selected)}
                    {!confirmDisconnect &&
                      connected(selected) &&
                      selected.sharedAuthorizationAgentIds !== undefined && (
                        <button
                          disabled={busy || Boolean(authorization.busyId)}
                          onClick={() => void confirmRevoke(selected)}
                        >
                          {t('settings.connections.revokeAuthorization')}
                        </button>
                      )}
                  </footer>
                </>
              )}
            </Drawer>
          ))}
      </OverlayPresence>
      {webhookForm && (
        <WebhookForm
          app={webhookForm.app.presentation}
          editing={webhookForm.editing}
          onClose={() => setWebhookForm(undefined)}
          onSave={saveWebhook}
        />
      )}
    </section>
  );
}
