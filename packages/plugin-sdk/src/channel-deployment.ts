import type {
  ChannelCatalogQuery,
  ChannelApplicationPage,
  PluginManifest,
  AccountLoginProviderView,
  AccountRequestContext,
  AuthorizationFlow,
  AuthorizationStatus,
  ChannelPreparationProgress,
  DataScope,
  RequestContext,
  JsonValue,
  PluginHttpRequest,
  PluginHttpResponse,
} from '@hi-harness/contracts';
import type { ChannelPluginDefinition } from './api.js';

/** Authorization protocol belongs to the channel; the host only coordinates completion. */
export interface ChannelAuthorization {
  /** The same principal shares the grant across their Agents. */
  accountWide?: true;
  select?(context: RequestContext, choice: string): Promise<void>;
  choices?(
    context: RequestContext,
  ): Promise<
    Extract<import('@hi-harness/contracts').ChannelConnectResult, { status: 'choose' }> | undefined
  >;
  begin(context: RequestContext, signal: AbortSignal): Promise<AuthorizationFlow>;
  status(context: RequestContext, flowId: string): Promise<AuthorizationStatus>;
  revoke(context: RequestContext): Promise<void>;
}

export interface ChannelManagementControl {
  disconnect(): Promise<void>;
  connect(): Promise<void>;
}

export interface ChannelRegistration {
  applicationId?: string;
  connectionId: string;
  scope?: DataScope;
  principalId?: string;
  enabledByDefault?: boolean;
  plugin: ChannelPluginDefinition;
  /** 仅在用户主动连接时准备本机依赖。 */
  prepareConnection?(
    signal: AbortSignal,
    report: (progress: ChannelPreparationProgress) => void,
  ): Promise<void>;
  authorization?: ChannelAuthorization;
  /** A settings operation that can run before an adapter has connected. */
  managementHttp?: {
    path: string;
    /** Opt in to serialized settings and lifecycle changes for this connection. */
    resetsConnection?(request: PluginHttpRequest): boolean;
    handle(
      request: PluginHttpRequest,
      control?: ChannelManagementControl,
    ): Promise<PluginHttpResponse>;
  };
  /** Worker-managed collectors. Routing and presentation only; scheduling belongs to the plugin. */
  syncGroups?: readonly {
    id: string;
    sourceIds?: readonly string[];
  }[];
  /** Independent collectors sharing one connection identity. Omit for legacy single collectors. */
  pollingGroups?: readonly {
    id: string;
    intervalMs: number;
    timeoutMs: number;
    /** Presentation source IDs whose polling status is supplied by this group. */
    sourceIds?: readonly string[];
  }[];
}

/** Identity consumes this separately from ChannelHost; disconnecting a channel is not logout. */
export interface AccountLoginProvider extends AccountLoginProviderView {
  /** Whether the provider still has this account's local login state; no browser interaction. */
  isAuthenticated?(context: AccountRequestContext): Promise<boolean>;
  /** Check a restored session online. Only false means the login was confirmed invalid. */
  verifySession?(context: AccountRequestContext): Promise<boolean | 'unavailable'>;
  /** Display-only fallback for an authenticated account without a locally chosen avatar. */
  defaultAvatarDataUrl?(context: AccountRequestContext): Promise<string | undefined>;
  begin(signal: AbortSignal): Promise<{
    authorizationUrl: string;
    complete(signal: AbortSignal): Promise<{
      subject: string;
      displayName: string;
      /** Verified by the provider; also identifies an old email-only display name. */
      email?: string;
      save(context: AccountRequestContext): Promise<void>;
    } | null>;
  }>;
}

export interface ChannelDeployment {
  manifest: PluginManifest;
  applications(
    context: RequestContext,
    query: ChannelCatalogQuery,
  ): Promise<ChannelApplicationPage>;
  /** Resolve a key issued by this catalog to an image data URL or an empty string. */
  applicationLogo?(context: RequestContext, key: string): Promise<string>;
  /** Bind without contacting the source so a saved connection can also be restored offline. */
  bind(context: RequestContext, applicationId: string, connectionId: string): ChannelRegistration;
  /** Preconfigured collectors have a stable address used by existing device and polling jobs. */
  registration?: ChannelRegistration;
  /** Omit for push/device sources. The host owns polling and drains it on shutdown. */
  pollIntervalMs?: number;
  close(): Promise<void>;
}

export function singleApplication(
  deployment: Pick<ChannelDeployment, 'close' | 'pollIntervalMs'> & {
    registration: ChannelRegistration;
  },
): ChannelDeployment & { registration: ChannelRegistration } {
  const { registration } = deployment;
  const { manifest, presentation } = registration.plugin;
  return {
    ...deployment,
    manifest,
    async applications(_context, { search = '', category, applicationId }) {
      if (
        !presentation ||
        (applicationId && applicationId !== manifest.id) ||
        (category && !presentation.categories?.includes(category)) ||
        ![presentation.name, presentation.description, manifest.id].some((value) =>
          value.toLowerCase().includes(search.toLowerCase()),
        )
      )
        return { applications: [], categories: presentation?.categories ?? [] };
      return {
        applications: [{ pluginId: manifest.id, applicationId: manifest.id, presentation }],
        categories: presentation.categories ?? [],
      };
    },
    bind(_context, applicationId) {
      if (applicationId !== manifest.id) throw new Error('unknown_channel_application');
      return registration;
    },
  };
}

/** Trusted installation hooks; application registration and migrations belong to the plugin. */
export interface ChannelDesktopSetup {
  bundle(value: unknown, context: { baseDirectory: string; resources: string }): Promise<void>;
  prepare(
    value: unknown,
    context: { directory: string; resources: string },
  ): Promise<Record<string, JsonValue> | undefined>;
}

/** Deployment configuration is parsed by installed code, never by vendor branches in core. */
export interface ChannelPluginFactory {
  /** Key in the ingestion configuration (legacy macos differs from the manifest ID). */
  id: string;
  pluginId?: string;
  configurationOptional?: true;
  desktop?: ChannelDesktopSetup;
  configure(
    value: unknown,
    context: { baseDirectory: string; dataDirectory: string; request: RequestContext },
  ): Promise<ChannelDeployment>;
}
