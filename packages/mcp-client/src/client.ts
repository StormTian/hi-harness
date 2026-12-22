import { z } from 'zod';
import { ChannelError, type JsonValue } from '@hi-harness/contracts';
import { McpSessionExpired, StreamableHttpTransport } from './transport-http.js';
import { StdioTransport } from './transport-stdio.js';
import type {
  McpCallOptions,
  McpCallResult,
  McpClient,
  McpClientOptions,
  McpContentBlock,
  McpServerInfo,
  McpToolInfo,
  McpTransport,
} from './types.js';

const DEFAULT_PROTOCOL_VERSION = '2025-03-26';
const DEFAULT_REQUEST_TIMEOUT_MS = 30_000;
const MAX_TOOL_LIST_PAGES = 50;

const jsonObjectSchema = z.record(z.string(), z.json());

const initializeResultSchema = z.object({
  protocolVersion: z.string().min(1),
  capabilities: jsonObjectSchema.default({}),
  serverInfo: z
    .object({
      name: z.string().optional(),
      version: z.string().optional(),
    })
    .optional(),
});

const toolAnnotationsSchema = z
  .object({
    title: z.string().optional(),
    readOnlyHint: z.boolean().optional(),
    destructiveHint: z.boolean().optional(),
    idempotentHint: z.boolean().optional(),
    openWorldHint: z.boolean().optional(),
  })
  .optional();

const toolEntrySchema = z.object({
  name: z.string().min(1),
  title: z.string().optional(),
  description: z.string().optional(),
  inputSchema: jsonObjectSchema.optional(),
  annotations: toolAnnotationsSchema,
});

const listToolsResultSchema = z.object({
  tools: z.array(toolEntrySchema),
  nextCursor: z.string().min(1).nullish(),
});

const contentBlockSchema = z
  .object({
    type: z.string().min(1),
    text: z.string().optional(),
    mimeType: z.string().optional(),
    uri: z.string().optional(),
    data: z.string().optional(),
    resource: z.json().optional(),
  })
  .passthrough();

const callToolResultSchema = z.object({
  content: z.array(contentBlockSchema).default([]),
  structuredContent: z.json().optional(),
  isError: z.boolean().optional(),
});

function createTransport(
  options: McpClientOptions,
  onDisconnect: () => void,
  onNotification: (method: string, params: unknown) => void,
): McpTransport {
  if (options.transport.type === 'stdio') {
    return new StdioTransport({
      config: options.transport,
      ...(options.resolveEnv ? { resolveEnv: options.resolveEnv } : {}),
      onDisconnect,
      onNotification,
    });
  }
  return new StreamableHttpTransport({
    config: options.transport,
    ...(options.resolveHeaders ? { resolveHeaders: options.resolveHeaders } : {}),
    ...(options.fetch ? { fetch: options.fetch } : {}),
    onDisconnect,
    onNotification,
  });
}

function combineSignal(
  lifecycle: AbortSignal,
  caller: AbortSignal | undefined,
  timeoutMs: number,
): AbortSignal {
  const signals: AbortSignal[] = [lifecycle, AbortSignal.timeout(timeoutMs)];
  if (caller) signals.push(caller);
  return AbortSignal.any(signals);
}

/** Creates an MCP client instance supporting Streamable HTTP, Legacy SSE, and Stdio transports. */
export function createMcpClient(options: McpClientOptions): McpClient {
  const defaultTimeoutMs = options.requestTimeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS;
  const protocolVersion = options.protocolVersion ?? DEFAULT_PROTOCOL_VERSION;
  const clientInfo = options.clientInfo ?? { name: 'hi-harness', version: '1.0.0' };
  const lifecycle = new AbortController();
  let transport: McpTransport | undefined;
  let connected = false;
  let closed = false;

  const onNotification = (method: string) => {
    if (method === 'notifications/tools/list_changed') {
      options.onToolsChanged?.();
    }
  };

  let generation = 0;
  let recovery: Promise<void> | undefined;

  async function initialize(next: McpTransport, activeSignal: AbortSignal): Promise<McpServerInfo> {
    const raw = await next.request(
      'initialize',
      { protocolVersion, capabilities: {}, clientInfo },
      { signal: activeSignal },
    );
    const parsed = initializeResultSchema.safeParse(raw);
    if (!parsed.success) throw new ChannelError('unavailable');
    next.setProtocolVersion?.(parsed.data.protocolVersion);
    await next.notify('notifications/initialized', undefined, activeSignal);
    generation++;
    return {
      protocolVersion: parsed.data.protocolVersion,
      ...(parsed.data.serverInfo?.name ? { serverName: parsed.data.serverInfo.name } : {}),
      ...(parsed.data.serverInfo?.version ? { serverVersion: parsed.data.serverInfo.version } : {}),
      capabilities: parsed.data.capabilities as Record<string, JsonValue>,
    };
  }

  function disconnected() {
    if (!connected) return;
    connected = false;
    options.onDisconnect?.();
  }

  async function request(
    method: string,
    params: Record<string, unknown> | undefined,
    call: { signal: AbortSignal; writeOperation?: boolean },
  ) {
    const active = transport;
    if (closed || !connected || !active) throw new ChannelError('not_connected');
    if (recovery) await recovery;
    const version = generation;
    try {
      return await active.request(method, params, call);
    } catch (error) {
      if (!(error instanceof McpSessionExpired)) throw error;
      const writing = method === 'tools/call' && call.writeOperation !== false;
      try {
        if (!recovery && version === generation && !closed && connected) {
          recovery = initialize(
            active,
            combineSignal(lifecycle.signal, undefined, defaultTimeoutMs),
          )
            .then(() => options.onToolsChanged?.())
            .catch((failure) => {
              disconnected();
              throw failure;
            })
            .finally(() => {
              recovery = undefined;
            });
        }
        await recovery;
        if (!writing && connected && !closed) {
          call.signal.throwIfAborted();
          return await active.request(method, params, call);
        }
      } catch (failure) {
        if (failure instanceof McpSessionExpired) disconnected();
        if (!writing && failure instanceof ChannelError) throw failure;
      }
      throw new ChannelError(writing ? 'unknown_outcome' : 'unavailable');
    }
  }

  return {
    async connect(signal?: AbortSignal): Promise<McpServerInfo> {
      if (closed || connected) throw new ChannelError('unavailable');
      const activeSignal = combineSignal(lifecycle.signal, signal, defaultTimeoutMs);
      let ended = false;
      const next = createTransport(
        options,
        () => {
          ended = true;
          if (transport === next) disconnected();
        },
        onNotification,
      );
      try {
        await next.start(activeSignal);
        const info = await initialize(next, activeSignal);
        if (closed || ended) throw new ChannelError('unavailable');
        transport = next;
        connected = true;
        return info;
      } catch (error) {
        await next.close().catch(() => {});
        throw error;
      }
    },

    async listTools(signal?: AbortSignal): Promise<readonly McpToolInfo[]> {
      const activeSignal = combineSignal(lifecycle.signal, signal, defaultTimeoutMs);
      const tools: McpToolInfo[] = [];
      const seenNames = new Set<string>();
      const seenCursors = new Set<string>();
      let cursor: string | undefined;

      for (let pageIndex = 0; pageIndex < MAX_TOOL_LIST_PAGES; pageIndex++) {
        const raw = await request('tools/list', cursor ? { cursor } : undefined, {
          signal: activeSignal,
        });
        const parsed = listToolsResultSchema.safeParse(raw);
        if (!parsed.success) throw new ChannelError('unavailable');
        for (const entry of parsed.data.tools) {
          if (seenNames.has(entry.name)) throw new ChannelError('unavailable');
          seenNames.add(entry.name);
          const annotations = entry.annotations
            ? {
                ...(entry.annotations.title !== undefined
                  ? { title: entry.annotations.title }
                  : {}),
                ...(entry.annotations.readOnlyHint !== undefined
                  ? { readOnlyHint: entry.annotations.readOnlyHint }
                  : {}),
                ...(entry.annotations.destructiveHint !== undefined
                  ? { destructiveHint: entry.annotations.destructiveHint }
                  : {}),
                ...(entry.annotations.idempotentHint !== undefined
                  ? { idempotentHint: entry.annotations.idempotentHint }
                  : {}),
                ...(entry.annotations.openWorldHint !== undefined
                  ? { openWorldHint: entry.annotations.openWorldHint }
                  : {}),
              }
            : undefined;
          tools.push({
            name: entry.name,
            ...(entry.title ? { title: entry.title } : {}),
            description: entry.description ?? '',
            inputSchema: (entry.inputSchema ?? {
              type: 'object',
              properties: {},
            }) as Record<string, JsonValue>,
            ...(annotations ? { annotations } : {}),
          });
        }
        const nextCursor = parsed.data.nextCursor ?? undefined;
        if (!nextCursor) return tools;
        if (seenCursors.has(nextCursor)) throw new ChannelError('unavailable');
        seenCursors.add(nextCursor);
        cursor = nextCursor;
      }
      throw new ChannelError('unavailable');
    },

    async callTool(
      name: string,
      args: Record<string, JsonValue>,
      callOptions?: McpCallOptions,
    ): Promise<McpCallResult> {
      const timeoutMs = callOptions?.timeoutMs ?? defaultTimeoutMs;
      const activeSignal = combineSignal(lifecycle.signal, callOptions?.signal, timeoutMs);
      const raw = await request(
        'tools/call',
        { name, arguments: args },
        {
          signal: activeSignal,
          ...(callOptions?.writeOperation !== undefined
            ? { writeOperation: callOptions.writeOperation }
            : {}),
        },
      );
      const parsed = callToolResultSchema.safeParse(raw);
      if (!parsed.success) {
        throw new ChannelError(callOptions?.writeOperation ? 'unknown_outcome' : 'unavailable');
      }
      return {
        content: parsed.data.content.map(
          (block): McpContentBlock => ({
            type: block.type,
            ...(block.text !== undefined ? { text: block.text } : {}),
            ...(block.mimeType !== undefined ? { mimeType: block.mimeType } : {}),
            ...(block.uri !== undefined ? { uri: block.uri } : {}),
            ...(block.data !== undefined ? { data: block.data } : {}),
            ...(block.resource !== undefined ? { resource: block.resource as JsonValue } : {}),
          }),
        ),
        ...(parsed.data.structuredContent !== undefined
          ? { structuredContent: parsed.data.structuredContent as JsonValue }
          : {}),
        isError: parsed.data.isError === true,
      };
    },

    async ping(signal?: AbortSignal): Promise<void> {
      const activeSignal = combineSignal(lifecycle.signal, signal, defaultTimeoutMs);
      await request('ping', undefined, { signal: activeSignal });
    },

    isConnected(): boolean {
      return connected && !closed;
    },

    async close(): Promise<void> {
      if (closed) return;
      closed = true;
      connected = false;
      lifecycle.abort();
      const current = transport;
      transport = undefined;
      if (current) await current.close().catch(() => {});
    },
  };
}
