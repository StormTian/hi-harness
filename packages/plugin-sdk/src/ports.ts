import type {
  MessageView,
  IdeaLocale,
  JsonValue,
  Event,
  ChannelDelivery,
  ChannelDeliveryReceipt,
  PluginHttpRequest,
  PluginHttpResponse,
  RequestContext,
} from '@hi-harness/contracts';
import type { StorageService } from '@hi-harness/storage';

export interface PluginHostDependencies {
  /** Trusted installation authority on the Runtime machine. The host chooses the target. */
  packages?: {
    root: string;
    install(spec: string, target: string): Promise<void>;
    latestVersion?(name: string): Promise<string>;
  };
  mountChannel?(
    context: RequestContext,
    plugin: import('./api.js').PackageChannel,
    restore: boolean,
  ): Promise<import('./api.js').PluginLifecycle>;
  displayLanguage?(): Promise<IdeaLocale>;
  ideaBindings?(
    pluginId: string,
    ideaId: string,
  ): {
    start(
      context: RequestContext,
      requestId: string,
      items: readonly import('@hi-harness/contracts').IdeaMaterial[],
      locale: IdeaLocale,
    ): Promise<{ conversationId: string; items: readonly { draftId: string }[] }>;
    status(
      context: RequestContext,
      keys: readonly (readonly string[])[],
    ): Promise<import('@hi-harness/contracts').IdeaStatus[]>;
  };
  secrets?(
    context: RequestContext,
    pluginId: string,
  ): import('./api.js').PluginHostContext['secrets'];
  registry?: import('./registry.js').PluginRegistry;
  /** Unintercepted authority for plugin configuration and desired state. */
  storage: StorageService;
  getEvent?(context: RequestContext, id: string): Promise<Event | null>;
  deliver?(context: RequestContext, input: ChannelDelivery): Promise<ChannelDeliveryReceipt>;
  pushMessage(
    context: RequestContext,
    input: {
      conversationId: string;
      messageKey: string;
      text: string;
      sourceRef: string;
    },
  ): Promise<MessageView>;
  invokeChannelTool?(context: RequestContext, name: string, input: JsonValue): Promise<JsonValue>;
  requestChannel?(
    context: RequestContext,
    connectionId: string,
    method: 'GET' | 'POST',
    path: string,
    input: Pick<PluginHttpRequest, 'query' | 'body'>,
  ): Promise<PluginHttpResponse>;
  onError?(error: unknown, pluginId: string): void;
}
