import {
  createNativePlugin,
  type NativePluginResults,
} from '@hi-harness/harness-adapter/native-plugins';
import { isAbsolute } from 'node:path';
import { readTextFile, readTextFileSync } from '@hi-harness/fs';
import { FileSessionBindings, type HookName, type Json } from '@hi-harness/harness-adapter/driver';
import { eventDispatchTools, type ToolResult } from '@hi-harness/contracts';
import type { RuntimeExtensionDefinition } from '@hi-harness/runtime';
import type { NativeRuntimeConnection } from './harnesses-api.js';
import { createToolExtension } from '@hi-harness/runtime';

type BuiltPlugin<K extends string> = NativePluginResults[K & keyof NativePluginResults];

class UnknownToolOutcome extends Error {}

function connection(text: string): NativeRuntimeConnection {
  let value: NativeRuntimeConnection;
  try {
    value = JSON.parse(text);
  } catch {
    throw new Error('invalid_native_runtime_connection');
  }
  const url = new URL(value.url);
  if (
    url.protocol !== 'http:' ||
    !['127.0.0.1', '[::1]'].includes(url.hostname) ||
    url.username ||
    url.password ||
    url.search ||
    url.hash ||
    typeof value.token !== 'string' ||
    value.token.length < 32 ||
    (value.agentId !== undefined && !/^[A-Za-z0-9_.:-]{1,160}$/.test(value.agentId)) ||
    !isAbsolute(value.bindingsDirectory)
  )
    throw new Error('invalid_native_runtime_connection');
  return value;
}
function transport(value: NativeRuntimeConnection) {
  return async <T>(path: string, event?: unknown): Promise<T> => {
    const invoking = path === '/v1/runtime-tools/invoke';
    const response = await fetch(new URL(path, value.url), {
      headers: {
        authorization: 'Bearer ' + value.token,
        'content-type': 'application/json',
        ...(value.agentId ? { 'x-agent-id': value.agentId } : {}),
      },
      ...(event ? { method: 'POST', body: JSON.stringify(event) } : {}),
      redirect: 'error',
      signal: AbortSignal.timeout(90000),
    }).catch((error: unknown) => {
      if (invoking) throw new UnknownToolOutcome('unknown_outcome');
      throw error;
    });
    if (!response.ok) {
      if (invoking && response.status >= 500) throw new UnknownToolOutcome('unknown_outcome');
      throw new Error('runtime_tool_service_unavailable');
    }
    return response.json().catch((error: unknown) => {
      if (invoking) throw new UnknownToolOutcome('unknown_outcome');
      throw error;
    }) as Promise<T>;
  };
}
function client(value: NativeRuntimeConnection, definition: RuntimeExtensionDefinition) {
  if (
    typeof definition.systemPrompt !== 'string' ||
    definition.version !== '3' ||
    !Array.isArray(definition.tools)
  )
    throw new Error('unsupported_runtime_extension');
  const request = transport(value);
  return {
    extension: createToolExtension(definition, async (invocation) => {
      try {
        return await request<ToolResult>('/v1/runtime-tools/invoke', invocation);
      } catch (error) {
        if (!(error instanceof UnknownToolOutcome)) throw error;
        return {
          callId: invocation.callId,
          isError: true,
          output: {
            error: 'unknown_outcome',
            message:
              'Tool response was lost. Do not repeat writes; check the resulting state first.',
          },
        };
      }
    }),
    hook: async (event: unknown) => {
      await request('/v1/runtime-hook', event);
    },
    bindings: new FileSessionBindings(value.bindingsDirectory),
  };
}
export async function createNativeToolClient(connectionFile: string) {
  const value = connection(await readTextFile(connectionFile));
  const definition = await transport(value)<RuntimeExtensionDefinition>('/v1/runtime-extension');
  return client(value, definition);
}
function nativeDeclarations(definition: RuntimeExtensionDefinition) {
  return definition.tools.map(({ name, description, inputSchema }) => {
    if (!inputSchema || typeof inputSchema !== 'object' || Array.isArray(inputSchema))
      throw new Error('invalid_native_tool_schema');
    return { name, description, inputSchema: inputSchema as Record<string, Json> };
  });
}
export async function createRuntimeCodexPlugin(
  connectionFile: string,
): Promise<BuiltPlugin<'codex'>> {
  const value = connection(await readTextFile(connectionFile));
  const live = () => transport(value)<RuntimeExtensionDefinition>('/v1/runtime-extension');
  const { extension, bindings, hook } = client(
    value,
    value.registeredTools ? { ...value.definition, tools: value.registeredTools } : await live(),
  );
  extension.hooks = Object.fromEntries(
    (['session.after', 'run.before', 'run.after', 'tool.before', 'tool.after'] as HookName[]).map(
      (name) => [name, hook],
    ),
  );
  return createNativePlugin('codex', {
    extension,
    bindings,
    listTools: value.registeredTools ? async () => nativeDeclarations(await live()) : undefined,
  });
}
/** Register synchronously from the private startup snapshot; do not fetch during plugin load. */
export function createRuntimeOpenClawPlugin(
  connectionFile: string,
): BuiltPlugin<'openclaw-bridge'> {
  const value = connection(readTextFileSync(connectionFile));
  const { extension, bindings, hook } = client(value, {
    ...value.definition,
    tools: value.registeredTools ?? value.definition.tools,
  });
  const availability = {
    initial: nativeDeclarations(value.definition),
    refresh: async () =>
      nativeDeclarations(
        await transport(value)<RuntimeExtensionDefinition>('/v1/runtime-extension'),
      ),
  };
  extension.hooks = Object.fromEntries(
    (['session.after', 'run.after', 'tool.before', 'tool.after'] as HookName[]).map((name) => [
      name,
      hook,
    ]),
  );
  return value.openClawBridge
    ? createNativePlugin('openclaw-bridge', {
        connection: value.openClawBridge,
        tools: [...(extension.tools ?? []), ...eventDispatchTools].map(
          ({ name, description, inputSchema }) => ({
            name,
            description,
            inputSchema: inputSchema as Record<string, Json>,
          }),
        ),
        native: { extension, bindings, availability },
      })
    : createNativePlugin('openclaw', { extension, options: { bindings, availability } });
}

/** OpenCode's server must load this plugin before hi harness creates managed sessions. */
export async function createRuntimeOpenCodePlugin(
  connectionFile: string,
): Promise<Awaited<ReturnType<BuiltPlugin<'opencode-bridge'>>>> {
  const value = connection(await readTextFile(connectionFile));
  if (!value.openCodeBridge) throw new Error('opencode_bridge_required');
  return createNativePlugin('opencode-bridge', { connection: value.openCodeBridge })();
}
