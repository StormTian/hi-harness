import { Button } from '@heroui/react/button';
import { Card } from '@heroui/react/card';
import { useEffect, useRef, useState } from 'react';
import type { NativeCliSetupStatus } from '@hi-harness/contracts';
import { client } from '../../host/chat-client.js';
import { t } from '../../i18n/locale.js';
import { CliCode } from '../../ui/cli-code.js';
import { FeedbackToast } from '../../ui/result-toast.js';

export function DshSetupCard({
  kind,
  revision,
  disabled,
  onRefreshed,
}: {
  kind: 'dsh';
  revision: number;
  disabled: boolean;
  onRefreshed(): void;
}) {
  const [setup, setSetup] = useState<NativeCliSetupStatus | null | undefined>(undefined);
  const [busy, setBusy] = useState<'cancel' | 'configure' | null>(null);
  const [error, setError] = useState<string | undefined>(undefined);
  const [notice, setNotice] = useState<string | undefined>(undefined);
  const [watchFocus, setWatchFocus] = useState(false);
  const mounted = useRef(true);

  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);

  useEffect(() => {
    let current = true;
    if (typeof client.harnessSetupStatus === 'function') {
      void client.harnessSetupStatus(kind).then(
        (value) => {
          if (current) setSetup(value);
        },
        () => {
          if (current) setSetup(null);
        },
      );
    } else setSetup(null);
    return () => {
      current = false;
    };
  }, [kind, revision]);

  useEffect(() => {
    if (!watchFocus) return;
    const onFocus = () => {
      if (document.visibilityState === 'hidden') return;
      onRefreshed();
    };
    window.addEventListener('focus', onFocus);
    document.addEventListener('visibilitychange', onFocus);
    return () => {
      window.removeEventListener('focus', onFocus);
      document.removeEventListener('visibilitychange', onFocus);
    };
  }, [watchFocus, onRefreshed]);

  async function startDshConfigure() {
    if (busy || typeof client.startDshConfigure !== 'function') return;
    setBusy('configure');
    setError(undefined);
    setNotice(undefined);
    try {
      const result = await client.startDshConfigure();
      if (!mounted.current) return;
      setSetup(result.setup);
      if (result.status === 'failed') {
        setError(t('settings.harnessSettings.dshConfigureFailed'));
      } else {
        setWatchFocus(true);
        setNotice(
          t('settings.harnessSettings.dshConfigureStarted', {
            home: result.setup.configHome ?? '~/.dsh',
          }),
        );
      }
    } catch {
      if (mounted.current) setError(t('settings.harnessSettings.dshConfigureFailed'));
    } finally {
      if (mounted.current) setBusy(null);
    }
  }

  async function stopDshConfigure() {
    if (typeof client.cancelDshConfigure !== 'function') return;
    setBusy('cancel');
    try {
      const result = await client.cancelDshConfigure();
      if (!mounted.current) return;
      setSetup(result.setup);
      setWatchFocus(false);
      setNotice(undefined);
      onRefreshed();
    } finally {
      if (mounted.current) setBusy(null);
    }
  }

  if (setup === undefined) return null;
  if (setup === null) {
    return <p>{t('settings.harnessSettings.deepseekCredentials')}</p>;
  }

  const canActLocally = setup.installed && setup.canManage && setup.localRuntime;
  const dshRunning = setup.actionPending === true;

  return (
    <div className="grouped-settings cr-groups">
      <Card className="settings-group cr-section">
        <div className="cr-row">
          <div className="cr-copy">
            <h3>{t('settings.harnessSettings.dshSetupHeading')}</h3>
            <p role="status">
              {t(
                setup.installed
                  ? 'settings.harnessSettings.dshCliInstalled'
                  : 'settings.harnessSettings.dshCliMissing',
              )}
              {' · '}
              {t(
                setup.providerConfigured
                  ? 'settings.harnessSettings.dshProviderConfigured'
                  : 'settings.harnessSettings.dshProviderUnconfigured',
              )}
              {' · '}
              {t(
                setup.modelReady
                  ? 'settings.harnessSettings.dshModelReady'
                  : 'settings.harnessSettings.dshModelUnavailable',
              )}
            </p>
            {setup.configHome && (
              <p>{t('settings.harnessSettings.dshConfigHome', { home: setup.configHome })}</p>
            )}
          </div>
          {canActLocally && (
            <div className="cr-row-actions">
              {dshRunning ? (
                <Button
                  size="sm"
                  variant="secondary"
                  isDisabled={disabled || busy !== null}
                  onPress={() => void stopDshConfigure()}
                >
                  {t('settings.harnessSettings.dshConfigureStop')}
                </Button>
              ) : (
                <Button
                  size="sm"
                  variant="secondary"
                  isDisabled={disabled || busy !== null}
                  onPress={() => void startDshConfigure()}
                >
                  {t('settings.harnessSettings.dshConfigureButton')}
                </Button>
              )}
            </div>
          )}
        </div>
        {setup.installed && !canActLocally && (
          <p>
            {t('settings.harnessSettings.dshRemoteGuidance', {
              host: setup.host,
              user: setup.user,
              command: setup.commandHint ?? 'dsh --profile web',
            })}
          </p>
        )}
        {setup.installed && !canActLocally && setup.commandHint && (
          <CliCode>{setup.commandHint}</CliCode>
        )}
        {notice && <p role="status">{notice}</p>}
        {error && (
          <FeedbackToast tone="danger" onDismiss={() => setError(undefined)}>
            {error}
          </FeedbackToast>
        )}
      </Card>
    </div>
  );
}
