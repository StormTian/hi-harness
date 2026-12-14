import type {
  AccountScope,
  AgentView,
  ConversationSnapshot,
  ConversationView,
  GatewayStatus,
  MessageReceipt,
  MessageView,
  Page,
  TurnView,
} from '@hi-harness/contracts';

import {
  createSyncConnection,
  webSocketTransport,
  type SyncOptions,
  type SyncConnection,
} from './sync.js';
export type { SyncOptions, SyncConnection } from './sync.js';

export class GatewayClientError extends Error {
  constructor(
    public readonly status: number,
    public readonly code: string,
    message: string,
    public readonly requestId: string,
  ) {
    super(message);
  }
}
export interface GatewayClientOptions {
  baseUrl: string;
  token: string;
  /** Omit to select this account's default Agent. Changing identity requires a new client. */
  agentId?: string;
}

export function createGatewayClient(configuration: GatewayClientOptions) {
  const options = { ...configuration };
  const base = new URL(options.baseUrl);
  if (!['http:', 'https:'].includes(base.protocol) || base.username || base.password)
    throw new Error('Expected HTTP service URL');
  const baseUrl = base.origin;
  async function request<T>(
    method: 'GET' | 'POST',
    path: string,
    body?: unknown,
    signal = AbortSignal.timeout(
      path === '/v1/plugins/install' ||
        path === '/v1/plugins/update' ||
        path === '/v1/plugins/uninstall'
        ? 1_900_000
        : 15_000,
    ),
  ): Promise<T> {
    if (!path.startsWith('/v1/') && path !== '/healthz')
      throw new Error('Only product API paths are supported');
    const response = await fetch(baseUrl + path, {
      method,
      headers: {
        Authorization: 'Bearer ' + options.token,
        ...(options.agentId ? { 'X-Agent-Id': options.agentId } : {}),
        ...(body === undefined ? {} : { 'Content-Type': 'application/json' }),
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      signal,
    });
    const result = (await response.json()) as {
      error?: string | { code?: string; message?: string; requestId?: string };
    };
    if (!response.ok) {
      const error = typeof result.error === 'string' ? { code: result.error } : result.error;
      throw new GatewayClientError(
        response.status,
        error?.code ?? 'http_error',
        error?.message ?? 'Request failed',
        error?.requestId ?? '',
      );
    }
    return result as T;
  }
  return {
    request,
    status: () => request<GatewayStatus>('GET', '/v1/status'),
    me: () => request<AccountScope & { principalId: string }>('GET', '/v1/me'),
    agents: () => request<{ items: readonly AgentView[] }>('GET', '/v1/agents'),
    createAgent: (name: string, clientAgentId: string = crypto.randomUUID()) =>
      request<AgentView>('POST', '/v1/agents', { name, clientAgentId }),
    renameAgent: (agentId: string, name: string) =>
      request<AgentView>('POST', '/v1/agents/' + encodeURIComponent(agentId) + '/name', { name }),
    main: () => request<ConversationView>('GET', '/v1/conversations/main'),
    create: (title: string, clientConversationId: string = crypto.randomUUID()) =>
      request<ConversationView>('POST', '/v1/conversations', { title, clientConversationId }),
    snapshot: () => request<ConversationSnapshot>('GET', '/v1/sync/snapshot'),
    send: (conversationId: string, text: string, clientMessageId: string = crypto.randomUUID()) =>
      request<MessageReceipt>(
        'POST',
        '/v1/conversations/' + encodeURIComponent(conversationId) + '/messages',
        { clientMessageId, text },
      ),
    history: (conversationId: string, afterSeq = 0) =>
      request<Page<MessageView>>(
        'GET',
        '/v1/conversations/' +
          encodeURIComponent(conversationId) +
          '/messages?afterSeq=' +
          afterSeq,
      ),
    cancel: (conversationId: string, turnId: string) =>
      request<TurnView>(
        'POST',
        '/v1/conversations/' +
          encodeURIComponent(conversationId) +
          '/turns/' +
          encodeURIComponent(turnId) +
          '/cancel',
      ),
    reconcile: (conversationId: string, turnId: string) =>
      request<TurnView>(
        'POST',
        '/v1/conversations/' +
          encodeURIComponent(conversationId) +
          '/turns/' +
          encodeURIComponent(turnId) +
          '/reconcile',
      ),
    /** Invalidate mode signals which conversations changed so clients can fetch their own view. */
    connect(syncOptions: SyncOptions & { mode?: 'invalidate' }): SyncConnection {
      return createSyncConnection(
        webSocketTransport(baseUrl.replace(/^http/, 'ws') + '/v1/sync', {
          token: options.token,
          ...(options.agentId ? { agentId: options.agentId } : {}),
          ...(syncOptions.mode ? { mode: syncOptions.mode } : {}),
        }),
        syncOptions,
      );
    },
  };
}
export type GatewayClient = ReturnType<typeof createGatewayClient>;
