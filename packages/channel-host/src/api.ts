import type {
  ChannelApplicationPage,
  ChannelCatalogQuery,
  ChannelDiscovery,
  Page,
  ChannelCapability,
  ChannelSettings,
  ChannelIdentity,
  ChannelSettingsChange,
  RequestContext,
  ToolDefinition,
  ChannelConnection,
  ChannelDelivery,
  ChannelDeliveryReceipt,
  Event,
  EventReceipt,
  JsonValue,
  ChannelConnectionView,
  ChannelDiagnostic,
  ChannelConnectResult,
  AuthorizationFlow,
  AuthorizationStatus,
  PluginHttpRequest,
  PluginHttpResponse,
} from '@hi-harness/contracts';
export interface ChannelHost {
  mountPackage(
    context: RequestContext,
    plugin: import('@hi-harness/plugin-sdk').PackageChannel,
    restore: boolean,
  ): Promise<import('@hi-harness/plugin-sdk').PluginLifecycle>;
  applications(
    context: RequestContext,
    query?: ChannelCatalogQuery,
  ): Promise<ChannelApplicationPage & { unavailable: readonly string[] }>;
  add(
    context: RequestContext,
    pluginId: string,
    applicationId: string,
    identity?: ChannelIdentity,
  ): Promise<ChannelConnection>;
  listDirectTools(
    context: RequestContext,
    catalog?: 'registered',
  ): Promise<readonly ToolDefinition[]>;
  toolExposure(context: RequestContext, id: string): 'direct' | 'discovery';
  discover(
    context: RequestContext,
    id: string,
    query: ChannelDiscovery,
  ): Promise<Page<ChannelCapability>>;
  execute(
    context: RequestContext,
    id: string,
    tool: string,
    args: Record<string, JsonValue>,
  ): Promise<JsonValue>;
  settings(context: RequestContext, id: string): Promise<ChannelSettings>;
  configure(context: RequestContext, id: string, change: ChannelSettingsChange): Promise<void>;
  catalog(context: RequestContext): Promise<readonly ChannelConnectionView[]>;
  beginConnection(
    context: RequestContext,
    connectionId: string,
    choice?: string,
  ): Promise<ChannelConnectResult>;
  authorize(context: RequestContext, connectionId: string): Promise<AuthorizationFlow>;
  authorizationStatus(context: RequestContext, flowId: string): Promise<AuthorizationStatus>;
  revoke(context: RequestContext, connectionId: string): Promise<void>;
  readOutputReplies(
    context: RequestContext,
    event: import('@hi-harness/contracts').Event,
    messageId: string | undefined,
    signal: AbortSignal,
  ): Promise<import('@hi-harness/contracts').OutputReplyEvidence | null>;
  invokeTool(context: RequestContext, name: string, input: JsonValue): Promise<JsonValue>;
  request(
    context: RequestContext,
    connectionId: string,
    method: 'GET' | 'POST',
    path: string,
    input: Pick<PluginHttpRequest, 'query' | 'body'>,
  ): Promise<PluginHttpResponse>;
  connect(
    context: RequestContext,
    connectionId: string,
    options?: { expectedPluginId?: string },
  ): Promise<ChannelConnection>;
  disconnect(
    context: RequestContext,
    connectionId: string,
    options?: { expectedPluginId?: string },
  ): Promise<void>;
  deliver(context: RequestContext, input: ChannelDelivery): Promise<ChannelDeliveryReceipt>;
  list(context: RequestContext): Promise<readonly ChannelConnection[]>;
  sync(context: RequestContext, connectionId: string, groupId?: string): Promise<void>;
  diagnostics(context: RequestContext): Promise<readonly ChannelDiagnostic[]>;
  ingressKey(context: RequestContext, connectionId: string): string;
  resolveIngress(connectionId: string, key: string): RequestContext;
  /** Authenticated in-process sources only. Never exposed as a generic HTTP ingress. */
  publishFromSource(
    context: RequestContext,
    connectionId: string,
    event: Event,
    options: { expectedPluginId: string; signal: AbortSignal },
  ): Promise<EventReceipt>;
  receive(
    context: RequestContext,
    connectionId: string,
    input: JsonValue,
  ): Promise<readonly EventReceipt[]>;
  restore(context: RequestContext): Promise<void>;
  close(): Promise<void>;
}
