import { useEffect, useRef, useState } from 'react';
import type { ChannelConnectionView, ChannelConnectResult } from '@hi-harness/contracts';
import { client } from '../../host/chat-client.js';
import { desktopLanguage, t } from '../../i18n/locale.js';
import { openWindowsChannelAuthorization, windowsHost } from '../../host/desktop-bridge.js';
import { nativeDesktop } from '../../host/native-channels.js';
export function connectionFailure(error: unknown) {
  const code = error instanceof Error ? error.message : '';
  if (code === 'insufficient_scope') return t('connection.scopeMissing');
  if (code === 'cli_install_failed') return t('settings.connections.installFailed');
  return code === 'unauthorized'
    ? t('connection.authorizationRejected')
    : code === 'browser_unavailable'
      ? t('settings.connections.couldNotOpenAuthorizationSelect')
      : t('settings.connections.couldNotCompleteTheAction');
}

export function authorizationChoiceText(
  selection: Extract<ChannelConnectResult, { status: 'choose' }>,
) {
  const locale = desktopLanguage();
  const label = (entry: { label: string; labels?: Readonly<Record<string, string>> }) =>
    entry.labels?.[locale]?.trim() || entry.label;
  return {
    label: label(selection),
    choices: selection.choices.map((choice) => ({ id: choice.id, label: label(choice) })),
  };
}

type ConnectionAttempt = {
  connectionId: string;
  browser: Window | null;
  cancellation?: Promise<void>;
};

/** 关闭详情继续等待，只有明确取消才通知宿主停止本次连接。 */
export function useChannelAuthorization() {
  const [busyId, setBusyId] = useState('');
  const [continueId, setContinueId] = useState('');
  const [result, setResult] = useState<{ id: string; state: 'success' | 'cancelled' }>();
  const [flow, setFlow] = useState<{ flowId: string; expiresAt: string }>();
  const [error, setError] = useState('');
  const [errorId, setErrorId] = useState('');
  const [version, setVersion] = useState(0);
  const pending = useRef<ConnectionAttempt | null>(null);
  const [cancelling, setCancelling] = useState(false);
  const mounted = useRef(true);
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);
  const finish = (attempt: ConnectionAttempt, message = '', state?: 'success' | 'cancelled') => {
    if (pending.current !== attempt) return;
    pending.current = null;
    if (!mounted.current) return;
    setBusyId('');
    setResult(state ? { id: attempt.connectionId, state } : undefined);
    setCancelling(false);
    setFlow(undefined);
    setErrorId(attempt.connectionId);
    setError(message);
    setVersion((value) => value + 1);
  };
  const [selection, setSelection] = useState<{
    id: string;
    label: string;
    choices: readonly { id: string; label: string }[];
  }>();
  async function begin(
    connection: ChannelConnectionView,
    choice?: string,
    prepare?: () => Promise<boolean>,
  ) {
    if (pending.current) return;
    setSelection(undefined);
    setResult(undefined);
    setContinueId('');
    setError('');
    // Reserve a browser window during the user gesture; async responses cannot bypass popup blockers.
    const browser =
      !nativeDesktop && !windowsHost() && !connection.presentation.deviceCapability
        ? window.open('about:blank', '_blank')
        : null;
    const attempt: ConnectionAttempt = {
      connectionId: connection.connectionId,
      browser,
    };
    pending.current = attempt;
    if (browser) browser.opener = null;
    try {
      // The busy page replaces the form. Keep it mounted until setup succeeds.
      if (prepare && !(await prepare())) {
        browser?.close();
        pending.current = null;
        return;
      }
      setBusyId(connection.connectionId);
      const result = await client.connectChannel(connection.connectionId, choice);
      await attempt.cancellation;
      if (!mounted.current || pending.current !== attempt) {
        browser?.close();
        return;
      }
      if (result.status === 'choose') {
        browser?.close();
        finish(attempt);
        setSelection({ id: connection.connectionId, ...authorizationChoiceText(result) });
        return;
      }
      if (result.status === 'connected') {
        browser?.close();
        finish(attempt, '', 'success');
        return;
      }
      if (windowsHost()) await openWindowsChannelAuthorization(connection.pluginId, result.flow);
      else if (!nativeDesktop) {
        if (!browser) throw new Error('browser_unavailable');
        browser.location.replace(result.flow.authorizationUrl);
      }
      setFlow(result.flow);
    } catch (error) {
      browser?.close();
      await attempt.cancellation;
      finish(attempt, connectionFailure(error));
    }
  }
  function cancel() {
    const attempt = pending.current;
    if (!attempt || attempt.cancellation) return;
    setError('');
    setCancelling(true);
    attempt.cancellation = client.disconnectChannel(attempt.connectionId, true).then(
      () => {
        attempt.browser?.close();
        finish(attempt, '', 'cancelled');
      },
      () => {
        delete attempt.cancellation;
        if (mounted.current && pending.current === attempt) {
          setCancelling(false);
          setErrorId(attempt.connectionId);
          setError(t('settings.connections.cancelFailed'));
        }
      },
    );
  }
  useEffect(() => {
    const attempt = pending.current;
    if (!flow || !attempt) return;
    let stopped = false;
    let timer: ReturnType<typeof setTimeout>;
    const poll = async () => {
      try {
        const { status } = await client.channelAuthorization(flow!.flowId);
        await attempt.cancellation;
        if (stopped || pending.current !== attempt) return;
        if (status === 'pending' && Date.now() < Date.parse(flow!.expiresAt)) {
          timer = setTimeout(() => void poll(), 1500);
          return;
        }
        if (status === 'continue') {
          setContinueId(busyId);
          finish(attempt);
          return;
        }
        finish(
          attempt,
          status === 'ready'
            ? ''
            : t(
                status === 'expired' || status === 'pending'
                  ? 'connection.expired'
                  : 'settings.connections.authorizationDidNotCompleteReconnect',
              ),
          status === 'ready' ? 'success' : undefined,
        );
      } catch (error) {
        await attempt.cancellation;
        if (!stopped) finish(attempt, connectionFailure(error));
      }
    };
    void poll();
    return () => {
      stopped = true;
      clearTimeout(timer);
    };
  }, [flow, busyId]);
  return {
    selection,
    begin,
    cancel,
    cancelling,
    busyId,
    continueId,
    authorizing: Boolean(flow),
    result,
    dismissResult: () => setResult(undefined),
    errorId,
    error,
    version,
    clearError: () => setError(''),
  };
}
