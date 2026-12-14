import { z } from 'zod';
import { ApplicationError, type JsonValue, type ToolDefinition } from '@hi-harness/contracts';
import type { RuntimeEnvironmentToolServiceOptions, ToolService } from './api.js';

const runtimeEnvironmentInput = z.strictObject({});

export const runtimeEnvironmentToolDefinitions: readonly ToolDefinition[] = [
  {
    name: 'runtime_environment_info',
    description:
      'Read-only snapshot of the current hi harness build version, runtime/OS environment, active Harness Adapter, non-sensitive model selection, and network proxy presence. Never returns credentials, tokens, private paths, or user messages.',
    inputSchema: (({ $schema: _schema, ...schema }) => schema)(
      z.toJSONSchema(runtimeEnvironmentInput, { io: 'input' }),
    ) as JsonValue,
  },
];

/** The host supplies only safe, non-sensitive runtime metadata; no credentials or secrets. */
export function createRuntimeEnvironmentToolService(
  options: RuntimeEnvironmentToolServiceOptions,
): ToolService {
  return {
    async list() {
      return runtimeEnvironmentToolDefinitions.map((tool) => ({ ...tool }));
    },
    async invoke(context, invocation) {
      const result = (output: JsonValue, isError: boolean) => ({
        callId: invocation.callId,
        isError,
        output,
      });
      if (invocation.name !== 'runtime_environment_info')
        return result({ error: 'unknown_tool' }, true);
      const parsed = runtimeEnvironmentInput.safeParse(invocation.input);
      if (!parsed.success) return result({ error: 'invalid_input' }, true);
      try {
        return result(await options.read(context, invocation.origin), false);
      } catch (error) {
        if (error instanceof ApplicationError)
          return result({ error: error.code, message: error.message }, true);
        throw error;
      }
    },
  };
}
