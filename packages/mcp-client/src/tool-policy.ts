import { ChannelError } from '@hi-harness/contracts';
import type { McpToolAccess, McpToolInfo, McpToolPolicyOverrides } from './types.js';

const READ_PREFIX =
  /^(get|list|search|query|filter|read|fetch|find|describe|view|show|count|check|lookup|inspect|export_read|detail|schema|meta)[_-]/i;
const READ_EXACT =
  /^(get|list|search|query|filter|read|fetch|find|describe|view|show|ping|whoami|me)$/i;
const WRITE_TOKEN =
  /(^|[_-])(create|add|new|insert|update|edit|patch|set|modify|change|delete|remove|drop|archive|close|reopen|assign|reassign|transfer|transition|move|advance|submit|approve|reject|comment|reply|post|send|publish|trigger|run|exec|execute|upload|attach|link|unlink|batch_update|batch_create|write|mutate|sync_write)($|[_-])/i;

/**
 * Classifies an MCP tool as read-only or write-capable.
 * Falls back conservatively to 'write' when intent is ambiguous so mutating tools stay gated.
 */
export function classifyMcpTool(
  tool: Pick<McpToolInfo, 'name' | 'annotations'>,
  overrides?: McpToolPolicyOverrides,
): McpToolAccess {
  if (overrides?.forceWrite?.includes(tool.name)) return 'write';
  if (tool.annotations?.destructiveHint === true) return 'write';
  if (tool.annotations?.readOnlyHint === false) return 'write';
  const name = tool.name.replace(/([a-z0-9])([A-Z])/g, '$1_$2').replace(/[^a-zA-Z0-9]+/g, '_');
  if (WRITE_TOKEN.test(name)) return 'write';
  if (overrides?.forceRead?.includes(tool.name)) return 'read';
  if (READ_PREFIX.test(name) || READ_EXACT.test(name)) return 'read';
  return 'write';
}

export function mapHttpStatusToChannelError(
  status: number,
  writeOperation?: boolean,
): ChannelError {
  if (status === 401) return new ChannelError('unauthorized');
  if (status === 403) return new ChannelError('insufficient_scope');
  if (status === 404) return new ChannelError('not_found');
  if (status === 400 || status === 422) return new ChannelError('invalid_input');
  // A dispatched write can already have committed on the server, and a server-side
  // failure while building the response hides that outcome. Report it for
  // reconciliation instead of letting the caller retry blindly.
  if (writeOperation && (status === 408 || status >= 500)) {
    return new ChannelError('unknown_outcome');
  }
  return new ChannelError('unavailable');
}

export function mapJsonRpcErrorToChannelError(
  code: number,
  _message?: string,
  writeOperation?: boolean,
): ChannelError {
  // The peer can include arbitrary credentials in JSON-RPC error messages.
  if (code === -32602) return new ChannelError('invalid_input');
  if (code === -32601) return new ChannelError('not_found');
  if (code === -32001 || code === -32002) {
    return new ChannelError('unauthorized');
  }
  if (writeOperation && code === -32000) {
    return new ChannelError('unknown_outcome');
  }
  return new ChannelError('unavailable');
}

/** Strips potential secrets or control characters before surfacing an error message to models. */
export function sanitizeToolMessage(message?: string): string | undefined {
  if (!message) return undefined;
  const cleaned = message
    .replace(/[\u0000-\u001f\u007f]+/g, ' ')
    .replace(
      /\b(authorization|proxy-authorization)\s*[:=]\s*(?:bearer|basic)\s+\S+/gi,
      '$1=[redacted]',
    )
    .replace(/\bbearer\s+\S+/gi, 'bearer=[redacted]')
    .replace(/(bearer|token|secret|password|authorization)\s*[:=]\s*\S+/gi, '$1=[redacted]')
    .trim();
  if (!cleaned) return undefined;
  return cleaned.slice(0, 300);
}
