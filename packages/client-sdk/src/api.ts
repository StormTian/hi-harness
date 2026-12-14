import type {
  JsonValue,
  Page,
  PageQuery,
  ChannelConnection,
  EventReceipt,
  EventRecord,
  AuthorizationFlow,
  AuthorizationStatus,
  DecisionRequest,
} from '@hi-harness/contracts';
export interface ClientCommand {
  commandId: string;
  name: string;
  payload: JsonValue;
}
export interface ClientChange {
  cursor: string;
  resourceType: string;
  resourceId: string;
  revision: number;
}
export interface ClientTransport {
  send(command: ClientCommand, signal?: AbortSignal): Promise<JsonValue>;
  changes(cursor: string | undefined, signal?: AbortSignal): Promise<Page<ClientChange>>;
}

export interface IngestionClient {
  authorize(connectionId: string): Promise<AuthorizationFlow>;
  authorizationStatus(flowId: string): Promise<{ status: AuthorizationStatus }>;
  revoke(connectionId: string): Promise<void>;
  connections(): Promise<readonly ChannelConnection[]>;
  connect(connectionId: string): Promise<ChannelConnection>;
  disconnect(connectionId: string): Promise<void>;
  sync(connectionId: string): Promise<void>;
  ingest(connectionId: string, input: JsonValue): Promise<readonly EventReceipt[]>;
  events(query: PageQuery): Promise<Page<EventRecord>>;
  event(eventId: string): Promise<EventRecord>;
  eventRequest(eventId: string): Promise<DecisionRequest | null>;
  retry(eventId: string): Promise<EventRecord>;
  deliver(eventId: string): Promise<EventRecord>;
  deliveryStatus(): Promise<{
    configured: boolean;
    decisionConfigured: boolean;
    processing?: import('@hi-harness/contracts').EventProcessingSettings;
    mainUnavailable?: string;
  }>;
}
