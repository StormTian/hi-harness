import { assertDataScope, type DataScope } from '@hi-harness/contracts';

/**
 * Fixed 14 framework event and cursor collections routed to `pa-events.sqlite`.
 * Every other agent-scoped collection (including extensions and third-party plugins)
 * defaults to `pa-main.sqlite`.
 */
export const EVENT_COLLECTIONS: ReadonlySet<string> = new Set([
  'events',
  'event_batches',
  'event_deliveries',
  'event_delivery_queue',
  'event_inbox',
  'event_legacy_archive',
  'event_queue',
  'event_requests',
  'event_source_progress',
  'event_storage',
  'channel_event_batches',
  'channel_checkpoints',
  'memory-event-admissions',
  'memory-event-queue',
]);

/** Physical 3-per-PA SQLite file domains (`pa-main.sqlite`, `pa-events.sqlite`, `pa-memory.sqlite`). */
export type PhysicalAgentDomain = 'main' | 'events' | 'memory';
/**
 * Logical per-PA stream domains for lock/queue/version isolation.
 * `main`, `planning`, and `stats` are independent logical streams that map onto `pa-main.sqlite`
 * in SQLite v2 while preserving zero cross-stream foreign keys or transactions.
 */
export type AgentStreamDomain = PhysicalAgentDomain | 'planning' | 'stats';
export type StorageStreamDomain = 'shared' | AgentStreamDomain;
export type RecordStreamDomain = 'shared' | 'main' | 'events';

export function toPhysicalAgentDomain(domain: AgentStreamDomain): PhysicalAgentDomain {
  if (domain === 'events' || domain === 'memory') return domain;
  return 'main';
}

export type StreamKey = 'shared' | `pa:${string}:${string}:${string}:${AgentStreamDomain}`;

export interface RecordScope {
  readonly tenantId: string;
  readonly accountId: string;
  readonly agentId: string;
}

export type ParsedStreamKey =
  | { readonly domain: 'shared' }
  | { readonly domain: AgentStreamDomain; readonly scope: DataScope };

const SHARED_KEY: StreamKey = 'shared';

function encodeScopePart(part: string): string {
  return encodeURIComponent(part);
}

function decodeScopePart(part: string): string {
  return decodeURIComponent(part);
}

export function sharedStreamKey(): StreamKey {
  return SHARED_KEY;
}

export function agentStreamKey(scope: DataScope, domain: AgentStreamDomain): StreamKey {
  assertDataScope(scope);
  return `pa:${encodeScopePart(scope.tenantId)}:${encodeScopePart(scope.accountId)}:${encodeScopePart(scope.agentId)}:${domain}`;
}

export function resolveRecordStreamDomain(agentId: string, collection: string): RecordStreamDomain {
  if (agentId === '') return 'shared';
  return EVENT_COLLECTIONS.has(collection) ? 'events' : 'main';
}

export function resolveRecordStreamKey(
  scope: { readonly tenantId: string; readonly accountId: string; readonly agentId?: string },
  collection: string,
): StreamKey {
  const agentId = scope.agentId ?? '';
  const domain = resolveRecordStreamDomain(agentId, collection);
  if (domain === 'shared') return SHARED_KEY;
  return agentStreamKey({ tenantId: scope.tenantId, accountId: scope.accountId, agentId }, domain);
}

export function parseStreamKey(streamKey: StreamKey): ParsedStreamKey {
  if (streamKey === SHARED_KEY) return { domain: 'shared' };
  const parts = streamKey.split(':');
  if (parts.length !== 5 || parts[0] !== 'pa') {
    throw new Error(`Invalid streamKey: ${streamKey}`);
  }
  const domain = parts[4];
  if (
    domain !== 'main' &&
    domain !== 'events' &&
    domain !== 'memory' &&
    domain !== 'planning' &&
    domain !== 'stats'
  ) {
    throw new Error(`Invalid streamKey domain: ${streamKey}`);
  }
  const scope: DataScope = {
    tenantId: decodeScopePart(parts[1]!),
    accountId: decodeScopePart(parts[2]!),
    agentId: decodeScopePart(parts[3]!),
  };
  assertDataScope(scope);
  return { domain, scope };
}
