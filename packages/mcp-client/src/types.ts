import { z } from 'zod';
import type { JsonValue } from '@hi-harness/contracts';

const nonControlString = z
  .string()
  .trim()
  .min(1)
  .max(2048)
  .regex(/^[^\u0000-\u001f\u007f]+$/u);

const httpUrlSchema = z
  .string()
  .trim()
  .min(1)
  .max(2048)
  .refine((value) => {
    try {
      const parsed = new URL(value);
      return (
        (parsed.protocol === 'http:' || parsed.protocol === 'https:') &&
        !parsed.username &&
        !parsed.password
      );
    } catch {
      return false;
    }
  }, 'Expected an http(s) URL without embedded credentials');

const headerMapSchema = z.record(
  z
    .string()
    .trim()
    .min(1)
    .max(128)
    .regex(/^[A-Za-z0-9-]+$/),
  z
    .string()
    .max(8192)
    .regex(/^[^\r\n\u0000]+$/),
);

const envMapSchema = z.record(
  z
    .string()
    .trim()
    .min(1)
    .max(128)
    .regex(/^[A-Za-z_][A-Za-z0-9_]*$/),
  z
    .string()
    .max(16_384)
    .regex(/^[^\u0000]*$/),
);

export const mcpTransportConfigSchema = z.discriminatedUnion('type', [
  z.strictObject({
    type: z.literal('streamable-http'),
    url: httpUrlSchema,
    headers: headerMapSchema.optional(),
    allowLegacySseFallback: z.boolean().optional(),
  }),
  z.strictObject({
    type: z.literal('sse'),
    url: httpUrlSchema,
    headers: headerMapSchema.optional(),
  }),
  z.strictObject({
    type: z.literal('stdio'),
    command: nonControlString,
    args: z
      .array(
        z
          .string()
          .max(4096)
          .regex(/^[^\u0000]*$/),
      )
      .max(64)
      .optional(),
    cwd: nonControlString.optional(),
    env: envMapSchema.optional(),
  }),
]);

export type McpTransportConfig = z.infer<typeof mcpTransportConfigSchema>;

export const mcpAuthConfigSchema = z.discriminatedUnion('mode', [
  z.strictObject({ mode: z.literal('none') }),
  z.strictObject({ mode: z.literal('bearer') }),
  z.strictObject({
    mode: z.literal('headers'),
    secretHeaderNames: z
      .array(
        z
          .string()
          .trim()
          .min(1)
          .max(128)
          .regex(/^[A-Za-z0-9-]+$/),
      )
      .max(32),
  }),
  z.strictObject({
    mode: z.literal('oauth'),
    authorizeUrl: httpUrlSchema.optional(),
    tokenUrl: httpUrlSchema.optional(),
    clientId: nonControlString.max(256).optional(),
    scopes: z.array(nonControlString.max(256)).max(64).optional(),
    resource: httpUrlSchema.optional(),
  }),
]);

export type McpAuthConfig = z.infer<typeof mcpAuthConfigSchema>;

export interface McpToolAnnotations {
  readonly title?: string;
  readonly readOnlyHint?: boolean;
  readonly destructiveHint?: boolean;
  readonly idempotentHint?: boolean;
  readonly openWorldHint?: boolean;
}

export interface McpToolInfo {
  readonly name: string;
  readonly title?: string;
  readonly description: string;
  readonly inputSchema: Record<string, JsonValue>;
  readonly annotations?: McpToolAnnotations;
}

export type McpToolAccess = 'read' | 'write';

export interface McpToolPolicyOverrides {
  readonly forceRead?: readonly string[];
  readonly forceWrite?: readonly string[];
}

export interface McpServerInfo {
  readonly protocolVersion: string;
  readonly serverName?: string;
  readonly serverVersion?: string;
  readonly capabilities: Record<string, JsonValue>;
}

export interface McpContentBlock {
  readonly type: string;
  readonly text?: string;
  readonly mimeType?: string;
  readonly uri?: string;
  readonly data?: string;
  readonly resource?: JsonValue;
}

export interface McpCallResult {
  readonly content: readonly McpContentBlock[];
  readonly structuredContent?: JsonValue;
  readonly isError: boolean;
}

export interface McpCallOptions {
  readonly signal?: AbortSignal;
  readonly timeoutMs?: number;
  /** Marks a side-effecting call so unknown transport failures map to unknown_outcome. */
  readonly writeOperation?: boolean;
}

export interface McpClientOptions {
  readonly transport: McpTransportConfig;
  readonly clientInfo?: { readonly name: string; readonly version: string };
  readonly protocolVersion?: string;
  readonly requestTimeoutMs?: number;
  readonly resolveHeaders?: (signal: AbortSignal) => Promise<Record<string, string>>;
  readonly resolveEnv?: (signal: AbortSignal) => Promise<Record<string, string>>;
  readonly onDisconnect?: () => void;
  readonly onToolsChanged?: () => void;
  readonly fetch?: typeof globalThis.fetch;
}

export interface McpClient {
  connect(signal?: AbortSignal): Promise<McpServerInfo>;
  listTools(signal?: AbortSignal): Promise<readonly McpToolInfo[]>;
  callTool(
    name: string,
    args: Record<string, JsonValue>,
    options?: McpCallOptions,
  ): Promise<McpCallResult>;
  ping(signal?: AbortSignal): Promise<void>;
  isConnected(): boolean;
  close(): Promise<void>;
}

export interface JsonRpcRequest {
  readonly jsonrpc: '2.0';
  readonly id: number;
  readonly method: string;
  readonly params?: Record<string, unknown>;
}

export interface JsonRpcNotification {
  readonly jsonrpc: '2.0';
  readonly method: string;
  readonly params?: Record<string, unknown>;
}

export interface JsonRpcResponse {
  readonly jsonrpc: '2.0';
  readonly id?: number | string | null;
  readonly result?: unknown;
  readonly error?: {
    readonly code: number;
    readonly message: string;
    readonly data?: unknown;
  };
  readonly method?: string;
  readonly params?: unknown;
}

export interface McpTransport {
  start(signal: AbortSignal): Promise<void>;
  request(
    method: string,
    params: Record<string, unknown> | undefined,
    options: { signal: AbortSignal; writeOperation?: boolean },
  ): Promise<unknown>;
  notify(
    method: string,
    params: Record<string, unknown> | undefined,
    signal: AbortSignal,
  ): Promise<void>;
  setProtocolVersion?(version: string): void;
  close(): Promise<void>;
}
