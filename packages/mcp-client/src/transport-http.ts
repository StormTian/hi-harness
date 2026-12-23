import { ChannelError } from '@hi-harness/contracts';
import { buildRequestReply, classifyIncomingMessage } from './jsonrpc.js';
import { consumeSseStream } from './sse.js';
import { mapHttpStatusToChannelError, mapJsonRpcErrorToChannelError } from './tool-policy.js';
import type {
  JsonRpcNotification,
  JsonRpcRequest,
  JsonRpcResponse,
  McpTransport,
  McpTransportConfig,
} from './types.js';

type HttpTransportConfig = Extract<McpTransportConfig, { type: 'streamable-http' | 'sse' }>;

export interface HttpTransportOptions {
  readonly config: HttpTransportConfig;
  readonly resolveHeaders?: (signal: AbortSignal) => Promise<Record<string, string>>;
  readonly onDisconnect?: () => void;
  readonly onNotification?: (method: string, params: unknown) => void;
  readonly fetch?: typeof globalThis.fetch;
}

function isAbortError(error: unknown): boolean {
  return error instanceof Error && (error.name === 'AbortError' || error.name === 'TimeoutError');
}

function parseJsonRpcMessage(raw: string): JsonRpcResponse | null {
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null;
    return parsed as JsonRpcResponse;
  } catch {
    return null;
  }
}

function validateEndpointUrl(raw: string, baseUrl: string): string {
  let resolved: URL;
  try {
    resolved = new URL(raw.trim(), baseUrl);
  } catch {
    throw new ChannelError('unavailable');
  }
  const base = new URL(baseUrl);
  if (
    (resolved.protocol !== 'http:' && resolved.protocol !== 'https:') ||
    resolved.username ||
    resolved.password ||
    resolved.origin !== base.origin
  ) {
    throw new ChannelError('unavailable');
  }
  return resolved.toString();
}

async function buildHeaders(
  config: HttpTransportConfig,
  resolveHeaders: HttpTransportOptions['resolveHeaders'],
  signal: AbortSignal,
  extra: Record<string, string>,
): Promise<Record<string, string>> {
  const dynamic = resolveHeaders ? await resolveHeaders(signal) : {};
  return {
    ...(config.headers ?? {}),
    ...dynamic,
    ...extra,
  };
}

/** Legacy MCP HTTP+SSE transport (GET event stream + POST message endpoint). */
export class LegacySseTransport implements McpTransport {
  private readonly fetchImpl: typeof globalThis.fetch;
  private readonly lifecycle = new AbortController();
  private readonly pending = new Map<
    number,
    {
      resolve: (value: unknown) => void;
      reject: (error: unknown) => void;
      writeOperation?: boolean;
    }
  >();
  private nextId = 1;
  private endpointUrl: string | undefined;
  private streamTask: Promise<void> | undefined;
  private closed = false;

  constructor(private readonly options: HttpTransportOptions) {
    this.fetchImpl = options.fetch ?? globalThis.fetch;
  }

  async start(signal: AbortSignal): Promise<void> {
    if (this.closed) throw new ChannelError('unavailable');
    signal.throwIfAborted();
    const cancelHandshake = () => this.lifecycle.abort(signal.reason);
    signal.addEventListener('abort', cancelHandshake, { once: true });
    try {
      await this.openStream(this.lifecycle.signal);
    } finally {
      signal.removeEventListener('abort', cancelHandshake);
    }
  }

  private async openStream(combined: AbortSignal): Promise<void> {
    const headers = await buildHeaders(this.options.config, this.options.resolveHeaders, combined, {
      Accept: 'text/event-stream',
    });
    let response: Response;
    try {
      response = await this.fetchImpl(this.options.config.url, {
        method: 'GET',
        redirect: 'error',
        headers,
        signal: combined,
      });
    } catch (error) {
      if (combined.aborted) throw error;
      throw new ChannelError('unavailable');
    }
    if (!response.ok) {
      await response.body?.cancel().catch(() => {});
      throw mapHttpStatusToChannelError(response.status);
    }
    if (!response.body) throw new ChannelError('unavailable');

    combined.throwIfAborted();
    let resolveEndpoint!: (url: string) => void;
    let rejectEndpoint!: (error: unknown) => void;
    const ready = new Promise<string>((resolve, reject) => {
      resolveEndpoint = resolve;
      rejectEndpoint = reject;
    });
    const onAbort = () => rejectEndpoint(new ChannelError('unavailable'));
    combined.addEventListener('abort', onAbort, { once: true });

    this.streamTask = consumeSseStream(
      response.body,
      (event) => {
        if (event.event === 'endpoint' && !this.endpointUrl) {
          try {
            const url = validateEndpointUrl(event.data, this.options.config.url);
            this.endpointUrl = url;
            resolveEndpoint(url);
          } catch (error) {
            rejectEndpoint(error);
            return false;
          }
          return;
        }
        if (event.event === 'message' || event.event === '') {
          const msg = parseJsonRpcMessage(event.data);
          if (!msg) return;
          this.handleMessage(msg);
        }
      },
      this.lifecycle.signal,
    )
      .catch((error) => {
        if (!this.endpointUrl) rejectEndpoint(error);
      })
      .finally(() => {
        if (!this.endpointUrl) rejectEndpoint(new ChannelError('unavailable'));
        this.endpointUrl = undefined;
        this.rejectAllPending();
        this.lifecycle.abort();
        if (!this.closed) this.options.onDisconnect?.();
      });

    try {
      await ready;
    } finally {
      combined.removeEventListener('abort', onAbort);
    }
  }

  private handleMessage(msg: JsonRpcResponse): void {
    const incoming = classifyIncomingMessage(msg);
    if (incoming.kind === 'notification') {
      this.options.onNotification?.(incoming.method, incoming.params);
      return;
    }
    if (incoming.kind === 'request') {
      void this.replyToRequest(incoming.id, incoming.method);
      return;
    }
    if (incoming.kind !== 'response' || typeof incoming.id !== 'number') return;
    const waiter = this.pending.get(incoming.id);
    if (!waiter) return;
    this.pending.delete(incoming.id);
    const response = incoming.message;
    if (response.error) {
      waiter.reject(
        mapJsonRpcErrorToChannelError(
          response.error.code,
          response.error.message,
          waiter.writeOperation,
        ),
      );
      return;
    }
    waiter.resolve(response.result);
  }

  private async replyToRequest(id: number | string, method: string): Promise<void> {
    const endpoint = this.endpointUrl;
    if (this.closed || !endpoint) return;
    try {
      const headers = await buildHeaders(
        this.options.config,
        this.options.resolveHeaders,
        this.lifecycle.signal,
        { 'Content-Type': 'application/json' },
      );
      const response = await this.fetchImpl(endpoint, {
        method: 'POST',
        redirect: 'error',
        headers,
        body: JSON.stringify(buildRequestReply(id, method)),
        signal: this.lifecycle.signal,
      });
      await response.body?.cancel().catch(() => {});
    } catch {
      // Best effort: a server request cannot be answered after a disconnect.
    }
  }

  private rejectAllPending(): void {
    for (const [id, waiter] of this.pending) {
      this.pending.delete(id);
      waiter.reject(new ChannelError(waiter.writeOperation ? 'unknown_outcome' : 'unavailable'));
    }
  }

  async request(
    method: string,
    params: Record<string, unknown> | undefined,
    options: { signal: AbortSignal; writeOperation?: boolean },
  ): Promise<unknown> {
    if (this.closed || !this.endpointUrl) throw new ChannelError('unavailable');
    const id = this.nextId++;
    const payload: JsonRpcRequest = {
      jsonrpc: '2.0',
      id,
      method,
      ...(params !== undefined ? { params } : {}),
    };
    const combined = AbortSignal.any([this.lifecycle.signal, options.signal]);
    const headers = await buildHeaders(this.options.config, this.options.resolveHeaders, combined, {
      'Content-Type': 'application/json',
      Accept: 'application/json, text/event-stream',
    });
    combined.throwIfAborted();
    const endpoint = this.endpointUrl;
    const resultPromise = new Promise<unknown>((resolve, reject) => {
      const onAbort = () => {
        if (!this.pending.delete(id)) return;
        reject(
          new ChannelError(
            options.writeOperation && !this.lifecycle.signal.aborted
              ? 'unknown_outcome'
              : 'unavailable',
          ),
        );
      };
      combined.addEventListener('abort', onAbort, { once: true });
      this.pending.set(id, {
        ...(options.writeOperation !== undefined ? { writeOperation: options.writeOperation } : {}),
        resolve: (value) => {
          combined.removeEventListener('abort', onAbort);
          resolve(value);
        },
        reject: (error) => {
          combined.removeEventListener('abort', onAbort);
          reject(error);
        },
      });
    });

    const post = async () => {
      const response = await this.fetchImpl(endpoint, {
        method: 'POST',
        redirect: 'error',
        headers,
        body: JSON.stringify(payload),
        signal: combined,
      });
      if (!response.ok) {
        await response.body?.cancel().catch(() => {});
        throw mapHttpStatusToChannelError(response.status, options.writeOperation);
      }
      if (response.headers.get('content-type')?.toLowerCase().includes('application/json')) {
        const msg = parseJsonRpcMessage(await response.text());
        if (msg) this.handleMessage(msg);
      } else {
        await response.body?.cancel().catch(() => {});
      }
    };
    try {
      const [result] = await Promise.all([resultPromise, post()]);
      return result;
    } catch (error) {
      const failure =
        error instanceof ChannelError
          ? error
          : new ChannelError(options.writeOperation ? 'unknown_outcome' : 'unavailable');
      this.pending.get(id)?.reject(failure);
      this.pending.delete(id);
      throw failure;
    }
  }

  async notify(
    method: string,
    params: Record<string, unknown> | undefined,
    signal: AbortSignal,
  ): Promise<void> {
    if (this.closed || !this.endpointUrl) throw new ChannelError('unavailable');
    const payload: JsonRpcNotification = {
      jsonrpc: '2.0',
      method,
      ...(params !== undefined ? { params } : {}),
    };
    const combined = AbortSignal.any([this.lifecycle.signal, signal]);
    const headers = await buildHeaders(this.options.config, this.options.resolveHeaders, combined, {
      'Content-Type': 'application/json',
    });
    const response = await this.fetchImpl(this.endpointUrl, {
      method: 'POST',
      redirect: 'error',
      headers,
      body: JSON.stringify(payload),
      signal: combined,
    });
    await response.body?.cancel().catch(() => {});
    if (!response.ok) throw mapHttpStatusToChannelError(response.status);
  }

  async close(): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    this.lifecycle.abort();
    this.rejectAllPending();
    await this.streamTask?.catch(() => {});
  }
}

export class McpSessionExpired extends Error {}

/**
 * MCP Streamable HTTP transport (2025-03-26 / 2025-06-18), with optional fallback
 * to Legacy HTTP+SSE if the server rejects initial POST with HTTP 405.
 */
export class StreamableHttpTransport implements McpTransport {
  private readonly fetchImpl: typeof globalThis.fetch;
  private readonly lifecycle = new AbortController();
  private nextId = 1;
  private sessionId: string | undefined;
  private protocolVersion: string | undefined;
  private legacyFallback: LegacySseTransport | undefined;
  private closed = false;

  constructor(private readonly options: HttpTransportOptions) {
    this.fetchImpl = options.fetch ?? globalThis.fetch;
  }

  setProtocolVersion(version: string): void {
    this.protocolVersion = version;
  }

  async start(signal: AbortSignal): Promise<void> {
    if (this.closed) throw new ChannelError('unavailable');
    if (this.options.config.type === 'sse') {
      this.legacyFallback = new LegacySseTransport(this.options);
      await this.legacyFallback.start(signal);
    }
  }

  private extraHeaders(): Record<string, string> {
    return {
      'Content-Type': 'application/json',
      Accept: 'application/json, text/event-stream',
      ...(this.sessionId ? { 'Mcp-Session-Id': this.sessionId } : {}),
      ...(this.protocolVersion ? { 'Mcp-Protocol-Version': this.protocolVersion } : {}),
    };
  }

  async request(
    method: string,
    params: Record<string, unknown> | undefined,
    options: { signal: AbortSignal; writeOperation?: boolean },
  ): Promise<unknown> {
    if (this.closed) throw new ChannelError('unavailable');
    if (this.legacyFallback) return this.legacyFallback.request(method, params, options);

    const id = this.nextId++;
    const payload: JsonRpcRequest = {
      jsonrpc: '2.0',
      id,
      method,
      ...(params !== undefined ? { params } : {}),
    };
    const combined = AbortSignal.any([this.lifecycle.signal, options.signal]);
    const headers = await buildHeaders(
      this.options.config,
      this.options.resolveHeaders,
      combined,
      this.extraHeaders(),
    );

    let response: Response;
    try {
      response = await this.fetchImpl(this.options.config.url, {
        method: 'POST',
        redirect: 'error',
        headers,
        body: JSON.stringify(payload),
        signal: combined,
      });
    } catch (error) {
      if (this.lifecycle.signal.aborted) throw new ChannelError('unavailable');
      if (options.writeOperation && isAbortError(error)) {
        throw new ChannelError('unknown_outcome');
      }
      throw new ChannelError(options.writeOperation ? 'unknown_outcome' : 'unavailable');
    }

    if (
      method === 'initialize' &&
      !this.sessionId &&
      response.status === 405 &&
      this.options.config.type === 'streamable-http' &&
      this.options.config.allowLegacySseFallback !== false
    ) {
      await response.body?.cancel().catch(() => {});
      const fallback = new LegacySseTransport({
        ...this.options,
        config: {
          type: 'sse',
          url: this.options.config.url,
          ...(this.options.config.headers ? { headers: this.options.config.headers } : {}),
        },
      });
      this.legacyFallback = fallback;
      await fallback.start(options.signal);
      return fallback.request(method, params, options);
    }

    if (response.status === 404 && headers['Mcp-Session-Id']) {
      await response.body?.cancel().catch(() => {});
      if (this.sessionId === headers['Mcp-Session-Id']) {
        this.sessionId = undefined;
        this.protocolVersion = undefined;
      }
      throw new McpSessionExpired();
    }
    if (response.ok && method === 'initialize')
      this.sessionId = response.headers.get('mcp-session-id') ?? undefined;
    if (!response.ok) {
      await response.body?.cancel().catch(() => {});
      throw mapHttpStatusToChannelError(response.status, options.writeOperation);
    }

    const contentType = response.headers.get('content-type')?.toLowerCase() ?? '';
    if (contentType.includes('text/event-stream')) {
      if (!response.body) {
        throw new ChannelError(options.writeOperation ? 'unknown_outcome' : 'unavailable');
      }
      let matched: JsonRpcResponse | undefined;
      try {
        await consumeSseStream(
          response.body,
          (event) => {
            const msg = parseJsonRpcMessage(event.data);
            if (!msg) return;
            const incoming = classifyIncomingMessage(msg);
            if (incoming.kind === 'notification') {
              this.options.onNotification?.(incoming.method, incoming.params);
              return;
            }
            if (incoming.kind === 'request') {
              void this.replyToRequest(incoming.id, incoming.method);
              return;
            }
            if (incoming.kind === 'response' && incoming.id === id) {
              matched = incoming.message;
              return false;
            }
          },
          combined,
        );
      } catch {
        throw new ChannelError(options.writeOperation ? 'unknown_outcome' : 'unavailable');
      }
      if (!matched) {
        throw new ChannelError(options.writeOperation ? 'unknown_outcome' : 'unavailable');
      }
      if (matched.error) {
        throw mapJsonRpcErrorToChannelError(
          matched.error.code,
          matched.error.message,
          options.writeOperation,
        );
      }
      return matched.result;
    }

    let text: string;
    try {
      text = await response.text();
    } catch {
      throw new ChannelError(options.writeOperation ? 'unknown_outcome' : 'unavailable');
    }
    const msg = parseJsonRpcMessage(text);
    const incoming = msg ? classifyIncomingMessage(msg) : { kind: 'unknown' as const };
    if (incoming.kind !== 'response' || incoming.id !== id) {
      throw new ChannelError(options.writeOperation ? 'unknown_outcome' : 'unavailable');
    }
    const envelope = incoming.message;
    if (envelope.error) {
      throw mapJsonRpcErrorToChannelError(
        envelope.error.code,
        envelope.error.message,
        options.writeOperation,
      );
    }
    return envelope.result;
  }

  private async replyToRequest(id: number | string, method: string): Promise<void> {
    if (this.closed) return;
    try {
      const headers = await buildHeaders(
        this.options.config,
        this.options.resolveHeaders,
        this.lifecycle.signal,
        this.extraHeaders(),
      );
      const response = await this.fetchImpl(this.options.config.url, {
        method: 'POST',
        redirect: 'error',
        headers,
        body: JSON.stringify(buildRequestReply(id, method)),
        signal: this.lifecycle.signal,
      });
      await response.body?.cancel().catch(() => {});
    } catch {
      // Best effort: a server request cannot be answered after a disconnect.
    }
  }

  async notify(
    method: string,
    params: Record<string, unknown> | undefined,
    signal: AbortSignal,
  ): Promise<void> {
    if (this.closed) throw new ChannelError('unavailable');
    if (this.legacyFallback) return this.legacyFallback.notify(method, params, signal);

    const payload: JsonRpcNotification = {
      jsonrpc: '2.0',
      method,
      ...(params !== undefined ? { params } : {}),
    };
    const combined = AbortSignal.any([this.lifecycle.signal, signal]);
    const headers = await buildHeaders(
      this.options.config,
      this.options.resolveHeaders,
      combined,
      this.extraHeaders(),
    );
    let response: Response;
    try {
      response = await this.fetchImpl(this.options.config.url, {
        method: 'POST',
        redirect: 'error',
        headers,
        body: JSON.stringify(payload),
        signal: combined,
      });
    } catch {
      throw new ChannelError('unavailable');
    }
    const assignedSession = response.headers.get('mcp-session-id');
    if (assignedSession) this.sessionId = assignedSession;
    await response.body?.cancel().catch(() => {});
    if (!response.ok && response.status !== 202) {
      throw mapHttpStatusToChannelError(response.status);
    }
  }

  async close(): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    const sessionToDelete = this.sessionId;
    this.sessionId = undefined;
    if (this.legacyFallback) {
      await this.legacyFallback.close();
      this.lifecycle.abort();
      return;
    }
    if (sessionToDelete) {
      const cleanupSignal = AbortSignal.timeout(3_000);
      try {
        const headers = await buildHeaders(
          this.options.config,
          this.options.resolveHeaders,
          cleanupSignal,
          {
            'Mcp-Session-Id': sessionToDelete,
            ...(this.protocolVersion ? { 'Mcp-Protocol-Version': this.protocolVersion } : {}),
          },
        );
        const response = await this.fetchImpl(this.options.config.url, {
          method: 'DELETE',
          redirect: 'error',
          headers,
          signal: cleanupSignal,
        });
        await response.body?.cancel().catch(() => {});
      } catch {
        // Best-effort session cleanup on close.
      }
    }
    this.lifecycle.abort();
  }
}
