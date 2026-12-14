import type { createChatClient } from '@hi-harness/client-sdk';
import type { ComponentType, ReactNode } from 'react';
import type { ChatSnapshot, ChannelConnectionView } from '@hi-harness/contracts';
export interface CliState {
  status:
    | { state: 'notInstalled' | 'unknown' }
    | { state: 'installed'; version?: string; login?: 'signedIn' | 'signedOut' | 'account' }
    | undefined;
  needsAttention: boolean;
  recheck(): void;
}
export interface DesktopSetupHost {
  nativeDesktop: boolean;
  windowsHost?: boolean;
  notificationSourcePicker?: { pluginId: string; open(): Promise<void> } | undefined;
  desktopLanguage(): 'zh-CN' | 'en';
  connections(): Promise<ChannelConnectionView[]>;
  EgoLiteInstall: ComponentType;
  PetAvatar: ComponentType;
  Icon: ComponentType<{ name: 'chat' | 'mic' | 'calendar' | 'file' }>;
  LoadingLabel: ComponentType<{ children: ReactNode }>;
  notificationStatus(): Promise<{ notificationDatabase: string }>;
  openNotificationPermissions(): Promise<void>;
  useChannelAuthorization(): {
    begin(connection: ChannelConnectionView): Promise<void>;
    busyId: string;
    error: string;
    version: number;
  };
  useLaunchContent(ready: boolean): void;
}
type DesktopClient = ReturnType<typeof createChatClient>;
export interface DesktopPresentation {
  petGalleryUrl?: string;
  workbenchPluginId?: string;
  startup?: {
    reportReady(client: Pick<DesktopClient, 'pluginRequest'>, duration: number): Promise<unknown>;
    reportPage(
      client: Pick<DesktopClient, 'mainConversation' | 'profiles' | 'pluginRequest'>,
    ): Promise<unknown>;
  };
  skillSource?: {
    id: string;
    label: string;
    syncLabel(host: DesktopSetupHost): string;
    emptyLabel(host: DesktopSetupHost): string;
    sync(client: Pick<DesktopClient, 'syncSkills'>, host: DesktopSetupHost): Promise<string>;
  };
  providerId: string;
  channelId: string;
  sessionRefreshMs: number;
  isLegacyDefault(chat: Pick<ChatSnapshot, 'purpose' | 'kind' | 'model'>): boolean;
  Login: ComponentType<{
    host: DesktopSetupHost;
    name: string;
    children: ReactNode;
    tools?: ReactNode;
  }>;
  Frame: ComponentType<{
    host: DesktopSetupHost;
    step: 0 | 1;
    back?: (() => void) | undefined;
    children: ReactNode;
    tools?: ReactNode;
  }>;
  Connectors: ComponentType<{ host: DesktopSetupHost; name: string; back(): void; enter(): void }>;
  Cli: ComponentType<{ host: DesktopSetupHost; cli: CliState }>;
  readCliStatus?(
    client: Pick<DesktopClient, 'pluginRequest'>,
    refresh: boolean,
  ): Promise<NonNullable<CliState['status']>>;
  connectionFailure(item: ChannelConnectionView, busy: boolean, host: DesktopSetupHost): string;
  cliAttention(host: DesktopSetupHost): string;
}
