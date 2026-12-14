import type {
  Event,
  EventReceipt,
  EventRecord,
  EventSearchQuery,
  Page,
  RequestContext,
} from '@hi-harness/contracts';
import type { ChannelRegistration } from '@hi-harness/plugin-sdk';
import type { StorageService } from '@hi-harness/storage';

export type { ChannelRegistration } from '@hi-harness/plugin-sdk';
export interface ChannelHostDependencies {
  registry?: import('@hi-harness/plugin-sdk').PluginRegistry;
  storage: StorageService;
  loadIngressKey?(context: RequestContext, connectionId: string): Promise<string>;
  deployments?: readonly import('@hi-harness/plugin-sdk').ChannelDeployment[];
  channels: readonly ChannelRegistration[];
  ingest(context: RequestContext, event: Event): Promise<EventReceipt>;
  ingestBatch(context: RequestContext, events: readonly Event[]): Promise<readonly EventReceipt[]>;
  searchEvents(context: RequestContext, query: EventSearchQuery): Promise<Page<EventRecord>>;
}
