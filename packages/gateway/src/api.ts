import type {
  AccountLoginProviderView,
  AccountLoginResult,
  GatewayStatus,
  RequestContext,
} from '@hi-harness/contracts';
import type { ConversationService } from '@hi-harness/conversations';
import type { PluginHost } from '@hi-harness/plugin-sdk';
import type { AgentDirectory, AccountAuthentication } from '@hi-harness/identity';

export interface GatewayOptions {
  host: string;
  publicUrl?: string;
  tls?: { certFile: string; keyFile: string };
  port: number;
  allowedOrigins?: readonly string[];
  syncIntervalMs?: number;
  heartbeatMs?: number;
}

export interface GatewayDependencies {
  outputs?: import('@hi-harness/contracts').OutputService;
  attentionReads?: Pick<
    ReturnType<typeof import('@hi-harness/notifications').createAttentionReadReceipts>,
    'annotate' | 'subscribe'
  >;
  conversations: ConversationService;
  readAttention?(
    context: RequestContext,
  ): Promise<import('@hi-harness/contracts').AttentionSnapshot>;
  authenticate(token: string, agentId?: string): Promise<RequestContext>;
  agents?: AgentDirectory;
  accounts?: AccountAuthentication;
  localGuestForToken?(token: string): Promise<{ tenantId: string; accountId: string } | undefined>;
  externalLogin?: ExternalAccountLogin;
  onAccountSession?(context: RequestContext): void;
  verifyAccountSession?(
    context: RequestContext,
    providerId: string,
  ): Promise<boolean | 'unavailable'>;
  onAccountReopen?(context: RequestContext, providerId: string): Promise<void>;
  status: GatewayStatus;
  debug?: boolean;
  plugins?: PluginHost;
  canManageInstallations?(context: RequestContext, bearer: string): Promise<boolean>;
  runPluginCommandFromChat?(
    context: RequestContext,
    input: { conversationId: string; clientMessageId: string; text: string },
    action: 'install' | 'update' | 'uninstall',
  ): Promise<void>;
  pets?: import('@hi-harness/plugin-sdk').PetCatalogPort;
  resolvePetArchive?(
    context: RequestContext,
    reference: import('@hi-harness/contracts').PetReleaseReference,
  ): Promise<{ bytes: Uint8Array; pluginId: string; version: string }>;
  /** Explicit admin decision; ordinary authenticated callers do not inherit management access. */
  authorizePluginManagement?(context: RequestContext): Promise<void>;
  onError?(error: unknown): void;
  /** 已认证请求的服务端失败通知；不包含正文、查询串或原始路径。 */
  onHttpError?(
    context: RequestContext,
    failure: { method: string; route: string; status: number; error: unknown },
  ): void;
  /** Release feature routes mounted inside this Nest application, using the same identity. */
  services?: Omit<import('./ports.js').GatewayServices, 'token' | 'context' | 'authenticate'>;
  /** Optional loopback-only host storage control plane endpoint. */
  hostStorage?: import('./host-storage.js').HostStorageControl;
}

/** Login providers are composed by the application; Gateway does not own provider protocols. */
export interface ExternalAccountLogin {
  providers: readonly AccountLoginProviderView[];
  begin(
    providerId: string,
  ): Promise<{ flowId: string; secret: string; authorizationUrl: string; expiresAt: string }>;
  complete(
    flowId: string,
    secret: string,
  ): Promise<{ status: 'pending' } | { status: 'ready'; login: Omit<AccountLoginResult, 'agent'> }>;
}

export interface GatewayHandle {
  url: string;
  nativeUrl: string;
  close(): Promise<void>;
}

/** 当前只代表进程存活，不代表业务、存储、渠道或 Agent Runtime 可用。 */
export interface HealthSnapshot {
  service: 'hi-harness';
  status: 'ok';
  stage: 'scaffold' | 'mvp';
  agentExecution: 'not_configured' | 'debug_echo' | 'external';
}
