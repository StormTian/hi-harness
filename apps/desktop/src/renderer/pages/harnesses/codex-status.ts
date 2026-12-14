import type { CodexCliAvailability, CodexLoginStatus } from '@hi-harness/contracts';
import type { MessageKey } from '../../i18n/locale-messages.js';
import { t } from '../../i18n/locale.js';

export type { CodexLoginStatus };

const loginLabels = {
  chatgpt: 'settings.codex.signedInChatgpt',
  localChatgpt: 'settings.codex.reusingLocalChatgpt',
  apiKey: 'settings.codex.apiKeyConfigured',
  accessToken: 'settings.codex.signedInAccessToken',
  personalAccessToken: 'settings.codex.signedInPersonalAccessToken',
  workloadIdentity: 'settings.codex.signedInWorkloadIdentity',
  bedrockApiKey: 'settings.codex.signedInBedrockApiKey',
  bedrockAwsKeys: 'settings.codex.signedInBedrockAwsKeys',
  signedOut: 'settings.codex.signedOut',
  unknown: 'settings.codex.loginUnknown',
} as const satisfies Record<CodexLoginStatus, MessageKey>;

export function codexLoginLabel(status: CodexLoginStatus): string {
  return t(loginLabels[status]);
}

const availabilityLabels = {
  available: 'settings.codex.cliAvailable',
  unavailable: 'settings.codex.cliUnavailable',
  unknown: 'settings.codex.cliUnknown',
} as const satisfies Record<CodexCliAvailability, MessageKey>;

export function codexStatusSummary(
  status: {
    cliAvailability?: CodexCliAvailability;
    loginStatus?: CodexLoginStatus;
  } | null,
): string {
  return t('settings.codex.statusSummary', {
    cli: t(availabilityLabels[status?.cliAvailability ?? 'unknown']),
    login: codexLoginLabel(status?.loginStatus ?? 'unknown'),
  });
}

export function codexReleaseLabel(status: {
  currentVersion?: string | null;
  recommendedVersion: string | null;
  latestVersionIsCached: boolean;
}): string {
  const { currentVersion, recommendedVersion, latestVersionIsCached } = status;
  if (!recommendedVersion) return t('settings.harnessSettings.couldNotCheckForUpdates2');
  if (latestVersionIsCached)
    return t('settings.harnessSettings.couldNotCheckForUpdates', { recommendedVersion });
  if (currentVersion === recommendedVersion) return t('settings.codex.upToDate');
  return t('settings.harnessSettings.latestStableVersion', { recommendedVersion });
}
