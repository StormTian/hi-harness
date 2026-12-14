import type { OpenClawPluginInput } from '@hi-harness/harness-driver-openclaw/contract';
import type {
  NativeContext,
  OpenClawPluginApi,
} from '@hi-harness/harness-driver-openclaw/contract';
export type {
  NativeContext,
  NativeTool,
  OpenClawPluginApi,
  OpenClawPluginOptions,
} from '@hi-harness/harness-driver-openclaw/contract';
import { NativeExtensionHost, type Extension } from '@hi-harness/harness-adapter/driver';

/** Consumer entrypoint: export default createOpenClawPlugin(extension). */
export function createOpenClawPlugin({
  extension,
  options = {},
}: OpenClawPluginInput): (api: OpenClawPluginApi) => void {
  if (
    options.systemPromptMode !== undefined &&
    !['append', 'replace'].includes(options.systemPromptMode)
  )
    throw new Error('Unsupported OpenClaw system prompt mode');
  // OpenClaw catches prompt-hook errors; they cannot implement a vetoing before-run contract.
  for (const name of ['session.before', 'run.before'] as const)
    if (extension.hooks?.[name])
      throw new Error('OpenClaw native plugin does not provide blocking ' + name);
  const source: Extension = {
    ...extension,
    ...(extension.tools
      ? {
          tools: extension.tools.map((t) => ({
            ...t,
            inputSchema: structuredClone(t.inputSchema),
          })),
        }
      : {}),
    ...(extension.hooks ? { hooks: { ...extension.hooks } } : {}),
  };
  const promptMode = options.systemPromptMode ?? 'append';
  const definition = new NativeExtensionHost(source).definition();
  return (api) => {
    const host = new NativeExtensionHost(source, options.observation, {
      harness: 'openclaw',
      ...(options.bindings ? { store: options.bindings } : {}),
      configuration: { systemPromptMode: promptMode },
    });
    let available = options.availability?.initial;
    let active = false;
    const bound = new Set<string>();
    const identity = (context: NativeContext) => {
      const value = context.sessionId ?? context.sessionKey;
      if (!value) throw new Error('Native OpenClaw session identity unavailable');
      return value;
    };
    try {
      for (const tool of definition.tools)
        api.registerTool(
          (context) => {
            if (!active) return null;
            const current = available?.find((t) => t.name === tool.name);
            if (available && !current) return null;
            // The Gateway also enumerates declarations without a session. Execution
            // still requires a real identity and a validated configuration binding.
            if (context.sessionId || context.sessionKey) host.bindSession(identity(context));
            return {
              name: tool.name,
              label: tool.name,
              description: tool.description,
              parameters: structuredClone(current?.inputSchema ?? tool.inputSchema),
              async execute(callId, input) {
                const result = await host.invoke(tool.name, input, {
                  sessionId: identity(context),
                  callId,
                });
                return { content: [{ type: 'text', text: JSON.stringify(result) }] };
              },
            };
          },
          { name: tool.name },
        );
      const bind = async (sessionId: string) => {
        host.bindSession(sessionId);
        if (!bound.has(sessionId)) {
          bound.add(sessionId);
          await host.hook('session.after', sessionId);
        }
      };
      api.on('before_prompt_build', async (_event, context) => {
        if (!active) return {};
        if (options.availability) {
          available = [];
          available = await options.availability.refresh();
        }
        await bind(identity(context));
        if (!active) return {};
        return definition.systemPrompt
          ? promptMode === 'replace'
            ? { systemPrompt: definition.systemPrompt }
            : { appendSystemContext: definition.systemPrompt }
          : {};
      });
      api.on('session_start', async (event, context) => {
        if (!active) return;
        await bind(typeof event.sessionId === 'string' ? event.sessionId : identity(context));
      });
      api.on('agent_end', async (_event, context) => {
        if (!active) return;
        await host.hook('run.after', identity(context));
      });
      api.on('session_end', (event, context) => {
        if (!active) return;
        const sessionId = typeof event.sessionId === 'string' ? event.sessionId : identity(context);
        host.releaseSession(sessionId);
        bound.delete(sessionId);
      });
      api.on('gateway_stop', () => {
        if (!active) return;
        host.dispose();
        active = false;
        bound.clear();
      });
      active = true;
    } catch (error) {
      host.dispose();
      throw error;
    }
  };
}
