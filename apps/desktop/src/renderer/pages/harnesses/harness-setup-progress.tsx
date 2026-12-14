import { useSyncExternalStore } from 'react';
import type { RuntimeKind } from '@hi-harness/contracts';
import { desktopIdentity } from '../../host/account-client.js';
import { client } from '../../host/chat-client.js';
import { t } from '../../i18n/locale.js';

type LocalHarness = Parameters<typeof client.installHarness>[0];
type Phase = 'download' | 'connect';
type Progress = { phase: Phase; steps: readonly Phase[] };

const listeners = new Set<() => void>();
let snapshot: { active: Partial<Record<RuntimeKind, Progress>>; revision: number } = {
  active: {},
  revision: 0,
};
function notify() {
  for (const listener of listeners) listener();
}
window.addEventListener('hh-identity-changed', () => {
  snapshot = { active: {}, revision: snapshot.revision + 1 };
  notify();
});
function subscribe(listener: () => void) {
  listeners.add(listener);
  return () => listeners.delete(listener);
}
export function useHarnessSetup() {
  return useSyncExternalStore(subscribe, () => snapshot);
}

// The installing request includes package download, installation and the Runtime's CLI probe.
export async function setupHarness(kind: LocalHarness, installed: boolean) {
  if (snapshot.active[kind]) throw new Error('harness_connecting');
  const identity = desktopIdentity();
  const needsConnection = kind === 'openclaw' || kind === 'opencode';
  const steps: Phase[] = [];
  if (!installed) steps.push('download');
  if (needsConnection) steps.push('connect');
  const report = (phase: Phase) => {
    if (desktopIdentity() !== identity) throw new Error('identity_changed');
    snapshot = { ...snapshot, active: { ...snapshot.active, [kind]: { phase, steps } } };
    notify();
  };
  try {
    if (!installed) {
      report('download');
      try {
        await client.installHarness(kind);
      } catch (cause) {
        throw new Error('harness_install_failed', { cause });
      }
    }
    if (needsConnection) {
      report('connect');
      return await client.connectHarness(kind);
    }
  } finally {
    if (desktopIdentity() === identity) {
      const active = { ...snapshot.active };
      delete active[kind];
      snapshot = { active, revision: snapshot.revision + 1 };
      notify();
    }
  }
}

export function setupLabel({ phase }: Progress) {
  return t(
    phase === 'download'
      ? 'settings.harnessSettings.downloadingAndInstalling'
      : 'settings.harnessSettings.connecting2',
  );
}

export function HarnessSetupProgress({ progress }: { progress: Progress }) {
  const current = progress.steps.indexOf(progress.phase);
  return (
    <ol className="harness-setup-progress" aria-label={setupLabel(progress)}>
      {progress.steps.map((step, i) => (
        <li
          key={step}
          data-state={i < current ? 'done' : i === current ? 'active' : 'pending'}
          aria-current={i === current ? 'step' : undefined}
        >
          <span aria-hidden="true" className="harness-step-track" />
          {i < current && <span aria-hidden="true">✓ </span>}
          {t(
            step === 'download'
              ? 'settings.harnessSettings.downloadAndInstall'
              : 'settings.harnessSettings.connect',
          )}
        </li>
      ))}
    </ol>
  );
}
