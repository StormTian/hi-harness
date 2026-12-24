import { desktopBridge, installedWindows, windowsRequest } from './desktop-bridge.js';
import { desktopIdentity } from './account-client.js';
import { readAppliedDesktopColorMode } from '../app/desktop-color-mode.js';

export const nativeDesktop = Boolean(desktopBridge());
export type FileScope = { conversationId: string } & (
  | { messageId: string }
  | { artifactId: string }
  | { runId: string }
);
export type ChatFileSource = FileScope | { attachmentId: string };
export async function activateFileReference(
  path: string,
  scope?: ChatFileSource,
): Promise<'revealed' | 'copied'> {
  const native = desktopBridge();
  if (native) {
    await native.postMessage({
      method: scope && 'conversationId' in scope ? 'revealAuthorizedFile' : 'revealLocalFile',
      identity: desktopIdentity(),
      path,
      ...scope,
    });
    return 'revealed';
  }
  if (installedWindows()) {
    const { attachmentRequest } = await import('../pages/chat/attachments.js');
    await attachmentRequest('revealLocalFile', { path, ...scope });
    return 'revealed';
  }
  await navigator.clipboard.writeText(path);
  return 'copied';
}
export async function downloadAuthorizedFile(scope: FileScope, path: string): Promise<void> {
  const native = desktopBridge();
  if (!native) throw new Error('unavailable');
  await native.postMessage({
    method: 'downloadFile',
    identity: desktopIdentity(),
    ...scope,
    path,
  });
}

export type DesktopStatus = {
  notificationDatabase: string;
  verification: boolean;
  selectedApplications: number;
  collector?: { state: string; timestamp: string; captured: number; uploaded: number };
};
export async function notificationStatus(): Promise<DesktopStatus> {
  return desktopBridge()!.postMessage({
    method: 'desktopStatus',
    identity: desktopIdentity(),
  }) as Promise<DesktopStatus>;
}
export function notificationSourcePicker() {
  if (!installedWindows() || window.__hhWindowsNotifications === false) return undefined;
  return {
    pluginId: 'windows-notifications',
    async open() {
      await windowsRequest(
        'configureNotificationSources',
        JSON.stringify({
          identity: desktopIdentity() ?? '',
          colorMode: readAppliedDesktopColorMode(window.document),
        }),
      );
    },
  };
}
export async function openNotificationPermissions() {
  await desktopBridge()!.postMessage({
    method: 'openPermissions',
    identity: desktopIdentity(),
  });
}

export interface NotificationSubscriptions {
  applications: { appId: string; name: string; icon?: string; enabled: boolean }[];
  selectedCount: number;
}
export async function notificationSubscriptions(): Promise<NotificationSubscriptions> {
  return desktopBridge()!.postMessage({
    method: 'notificationSubscriptions',
    identity: desktopIdentity(),
  }) as Promise<NotificationSubscriptions>;
}
export async function setNotificationSubscription(
  appId: string,
  enabled: boolean,
): Promise<NotificationSubscriptions> {
  return desktopBridge()!.postMessage({
    method: 'setNotificationSubscription',
    identity: desktopIdentity(),
    appId,
    enabled,
  }) as Promise<NotificationSubscriptions>;
}
export async function addNotificationApplication(): Promise<NotificationSubscriptions> {
  return desktopBridge()!.postMessage({
    method: 'addNotificationApplication',
    identity: desktopIdentity(),
  }) as Promise<NotificationSubscriptions>;
}
export async function removeNotificationApplication(
  appId: string,
): Promise<NotificationSubscriptions> {
  return desktopBridge()!.postMessage({
    method: 'removeNotificationApplication',
    identity: desktopIdentity(),
    appId,
  }) as Promise<NotificationSubscriptions>;
}
