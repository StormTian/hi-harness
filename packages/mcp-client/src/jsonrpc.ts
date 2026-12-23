import type { JsonRpcResponse } from './types.js';

/**
 * JSON-RPC ids are independent in each direction, so an incoming message must be
 * classified before it can be matched against a pending client call. A server
 * request carries both a method and an id; only a response envelope carries a
 * result or an error.
 */
export type IncomingMessage =
  | { readonly kind: 'notification'; readonly method: string; readonly params: unknown }
  | {
      readonly kind: 'request';
      readonly id: number | string;
      readonly method: string;
      readonly params: unknown;
    }
  | {
      readonly kind: 'response';
      readonly id: number | string | null;
      readonly message: JsonRpcResponse;
    }
  | { readonly kind: 'unknown' };

export function classifyIncomingMessage(msg: JsonRpcResponse): IncomingMessage {
  if (typeof msg.method === 'string') {
    if (msg.id === undefined || msg.id === null) {
      return { kind: 'notification', method: msg.method, params: msg.params };
    }
    return { kind: 'request', id: msg.id, method: msg.method, params: msg.params };
  }
  if (msg.id !== undefined && ('result' in msg || 'error' in msg)) {
    return { kind: 'response', id: msg.id, message: msg };
  }
  return { kind: 'unknown' };
}

export type OutgoingReply = {
  readonly jsonrpc: '2.0';
  readonly id: number | string;
  readonly result?: Record<string, never>;
  readonly error?: { readonly code: number; readonly message: string };
};

/** Answers a server request. Only ping is implemented; everything else is unsupported. */
export function buildRequestReply(id: number | string, method: string): OutgoingReply {
  if (method === 'ping') return { jsonrpc: '2.0', id, result: {} };
  return {
    jsonrpc: '2.0',
    id,
    error: { code: -32601, message: 'Method not found' },
  };
}
