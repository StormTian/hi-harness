import { createServer, type Server } from 'node:http';
import { randomBytes, timingSafeEqual } from 'node:crypto';
import type { DriverPort, Json, Tool } from '@hi-harness/harness-adapter/driver';
import { toolFailureText } from '@hi-harness/harness-adapter/driver';

type ToolDeclaration = Omit<Tool, 'execute'>;
type ToolInvoker = Parameters<DriverPort['run']>[2];

const maxBodyBytes = 2 * 1024 * 1024;

/** Authenticated loopback HTTP MCP server exposing mounted SDK tools to `agy acp`. */
export class McpHttpBridge {
  readonly token: string;
  url = '';
  private tools: readonly ToolDeclaration[];
  private activeInvoke: ToolInvoker | undefined;
  private callSequence = 0;
  private disposed = false;
  private readonly server: Server;

  private constructor(tools: readonly ToolDeclaration[]) {
    this.tools = tools;
    this.token = randomBytes(24).toString('hex');
    this.server = createServer(async (req, res) => {
      const provided = Buffer.from(req.headers.authorization ?? '');
      const expected = Buffer.from('Bearer ' + this.token);
      if (provided.length !== expected.length || !timingSafeEqual(provided, expected)) {
        res.writeHead(401, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ error: 'unauthorized' }));
        return;
      }
      if (req.method !== 'POST' || new URL(req.url ?? '', 'http://127.0.0.1').pathname !== '/mcp') {
        res.writeHead(404, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ error: 'not_found' }));
        return;
      }

      try {
        if (this.disposed) throw new Error('MCP bridge disposed');
        const chunks: Buffer[] = [];
        let size = 0;
        for await (const chunk of req) {
          size += chunk.length;
          if (size > maxBodyBytes) throw new Error('MCP request too large');
          chunks.push(Buffer.from(chunk));
        }
        const payload = JSON.parse(Buffer.concat(chunks).toString('utf8')) as {
          id?: string | number | null;
          method?: string;
          params?: Record<string, unknown>;
        };
        const result = await this.handleRpc(payload);
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(
          JSON.stringify({
            jsonrpc: '2.0',
            id: payload.id ?? null,
            result,
          }),
        );
      } catch (error) {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(
          JSON.stringify({
            jsonrpc: '2.0',
            id: null,
            error: {
              code: -32000,
              message: error instanceof Error ? error.message : String(error),
            },
          }),
        );
      }
    });
  }

  static async start(tools: readonly ToolDeclaration[]): Promise<McpHttpBridge> {
    const bridge = new McpHttpBridge(tools);
    await new Promise<void>((resolve, reject) => {
      bridge.server.once('error', reject);
      bridge.server.listen(0, '127.0.0.1', () => {
        bridge.server.off('error', reject);
        const address = bridge.server.address();
        if (!address || typeof address === 'string') {
          reject(new Error('Failed to bind MCP bridge'));
          return;
        }
        bridge.url = `http://127.0.0.1:${address.port}/mcp`;
        resolve();
      });
    });
    return bridge;
  }

  updateTools(tools: readonly ToolDeclaration[]): void {
    this.tools = tools;
  }

  activate(invoke: ToolInvoker): void {
    this.activeInvoke = invoke;
  }

  deactivate(): void {
    this.activeInvoke = undefined;
  }

  private async handleRpc(payload: {
    method?: string;
    params?: Record<string, unknown>;
  }): Promise<unknown> {
    switch (payload.method) {
      case 'initialize':
        return {
          protocolVersion: '2025-11-25',
          capabilities: { tools: {} },
          serverInfo: { name: 'hi-harness-antigravity', version: '1.0.0' },
        };
      case 'server/discover':
      case 'notifications/initialized':
        return {};
      case 'tools/list':
        return {
          tools: this.tools.map((tool) => ({
            name: tool.name,
            description: tool.description,
            inputSchema: { ...tool.inputSchema, type: 'object' },
          })),
        };
      case 'tools/call': {
        const name = payload.params?.name;
        const args = (payload.params?.arguments ?? {}) as Json;
        if (typeof name !== 'string' || !this.tools.some((tool) => tool.name === name)) {
          return {
            isError: true,
            content: [{ type: 'text', text: `Tool not available for session: ${String(name)}` }],
          };
        }
        const invoke = this.activeInvoke;
        if (!invoke) {
          return {
            isError: true,
            content: [{ type: 'text', text: 'No active turn for tool invocation' }],
          };
        }
        const meta = payload.params?._meta as Record<string, unknown> | undefined;
        const rawCallId =
          typeof meta?.progressToken === 'string' && meta.progressToken
            ? meta.progressToken
            : `agy-mcp-${++this.callSequence}`;
        try {
          const value = await invoke(name, args, rawCallId);
          return {
            content: [{ type: 'text', text: JSON.stringify(value) }],
          };
        } catch (error) {
          return {
            isError: true,
            content: [{ type: 'text', text: toolFailureText(error) }],
          };
        }
      }
      default:
        return {};
    }
  }

  async close(): Promise<void> {
    if (this.disposed) return;
    this.disposed = true;
    this.activeInvoke = undefined;
    await new Promise<void>((resolve) => {
      this.server.close(() => resolve());
    });
  }
}
