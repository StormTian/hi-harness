import type { CodexPluginInput } from '@hi-harness/harness-driver-codex/contract';
import type { CodexHookInput } from '@hi-harness/harness-driver-codex/contract';
export type { CodexHookInput } from '@hi-harness/harness-driver-codex/contract';
import { Server } from '@modelcontextprotocol/server';
import { serveStdio, type StdioServerHandle } from '@modelcontextprotocol/server/stdio';
import type {
  Observation,
  Extension,
  Json,
  NativeSessionBindings,
  Snapshot,
} from '@hi-harness/harness-adapter/driver';
import { NativeExtensionHost, toolFailureText } from '@hi-harness/harness-adapter/driver';

/** Consumer owns manifests and command entrypoints; SDK maps native callbacks only. */
export function createCodexPlugin({
  extension,
  observation,
  bindings,
  listTools,
}: CodexPluginInput): CodexPlugin {
  return new CodexPlugin(extension, observation, bindings, listTools);
}
class CodexPlugin {
  private readonly host: NativeExtensionHost;
  private readonly definition;
  private transport: StdioServerHandle | undefined;
  private disposed = false;
  private pendingHooks = 0;
  constructor(
    extension: Extension,
    observation?: Observation,
    bindings?: NativeSessionBindings,
    private readonly listTools?: () => Promise<Snapshot['tools']>,
  ) {
    if (extension.hooks?.['session.before'])
      throw new Error('Codex native plugin cannot veto creation of an existing session');
    this.host = new NativeExtensionHost(extension, observation, {
      harness: 'codex',
      ...(bindings ? { store: bindings } : {}),
    });
    this.definition = this.host.definition();
  }
  private active(): void {
    if (this.disposed) throw new Error('Codex plugin disposed');
  }
  /** MCP stdio belongs exclusively to the native protocol, never application logging. */
  serveStdio(): void {
    this.active();
    if (this.transport) throw new Error('Codex MCP already serving');
    this.transport = serveStdio(() => {
      const server = new Server(
        { name: this.definition.id, version: this.definition.version },
        { capabilities: { tools: {} } },
      );
      server.setRequestHandler('tools/list', async () => ({
        tools: (this.listTools ? await this.listTools() : this.definition.tools).map((tool) => ({
          ...tool,
          inputSchema: { ...tool.inputSchema, type: 'object' as const },
        })),
      }));
      server.setRequestHandler('tools/call', async (request) => {
        try {
          const meta = request.params._meta;
          if (typeof meta?.threadId !== 'string' || typeof meta.callId !== 'string')
            throw new Error('Native Codex tool identity required');
          this.host.bindSession(meta.threadId, false);
          const result = await this.host.invoke(
            request.params.name,
            (request.params.arguments ?? {}) as Json,
            { sessionId: meta.threadId, callId: meta.callId },
          );
          return { content: [{ type: 'text' as const, text: JSON.stringify(result) }] };
        } catch (error) {
          return {
            isError: true,
            content: [{ type: 'text' as const, text: toolFailureText(error) }],
          };
        }
      });
      return server;
    });
  }
  /** Caller maps a rejected before hook to native command exit code 2. */
  async handleHook(input: CodexHookInput): Promise<Record<string, Json>> {
    this.active();
    if (!input.session_id || typeof input.session_id !== 'string')
      throw new Error('Native Codex session identity required');
    this.pendingHooks++;
    try {
      switch (input.hook_event_name) {
        case 'SessionStart': {
          if (
            !input.source ||
            !['startup', 'resume', 'fork', 'compact', 'clear'].includes(input.source)
          )
            throw new Error('Unknown native SessionStart source');
          this.host.bindSession(
            input.session_id,
            input.source !== 'resume' && input.source !== 'fork',
          );
          await this.host.hook('session.after', input.session_id);
          // Resume/fork keep their original history, including our developer context.
          if (input.source === 'resume' || input.source === 'fork' || !this.definition.systemPrompt)
            return {};
          return {
            hookSpecificOutput: {
              hookEventName: 'SessionStart',
              additionalContext: this.definition.systemPrompt,
            },
          };
        }
        case 'UserPromptSubmit':
          this.host.bindSession(input.session_id, false);
          await this.host.hook('run.before', input.session_id);
          return {};
        case 'Stop':
          this.host.bindSession(input.session_id, false);
          await this.host.hook('run.after', input.session_id);
          return {};
        default:
          throw new Error('Unsupported native Codex hook');
      }
    } finally {
      this.pendingHooks--;
    }
  }

  async dispose(): Promise<void> {
    if (this.disposed) return;
    if (this.pendingHooks) throw new Error('Native hook in use');
    this.host.dispose();
    await this.transport?.close();
    this.disposed = true;
  }
}
