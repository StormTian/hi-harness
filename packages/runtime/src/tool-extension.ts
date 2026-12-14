import type { Extension, Json } from '@hi-harness/harness-adapter';
import type { JsonValue } from '@hi-harness/contracts';
import type { ToolInvocation, ToolResult } from '@hi-harness/contracts';
import type { RuntimeExtensionDefinition } from './api.js';

/** Adapt the provided ToolService protocol; no business schema or authorization lives here. */
export function createToolExtension(
  definition: RuntimeExtensionDefinition,
  invoke: (invocation: ToolInvocation) => Promise<ToolResult>,
  hooks?: Extension['hooks'],
): Extension {
  return {
    id: 'hh-tools',
    version: definition.version,
    systemPrompt: definition.systemPrompt,
    ...(hooks ? { hooks } : {}),
    tools: definition.tools.map((tool) => ({
      name: tool.name,
      description: tool.description,
      inputSchema: structuredClone(tool.inputSchema) as Record<string, Json>,
      async execute(input, context) {
        const result = await invoke({
          name: tool.name,
          input,
          callId: context.callId,
          // Native tools have a real session/call identity, never a fabricated hi harness Run.
          runId: context.sessionId,
        });
        if (result.isError) {
          const output = result.output;
          const metadata =
            output !== null && typeof output === 'object' && !Array.isArray(output)
              ? (output as { readonly [key: string]: JsonValue })
              : undefined;
          const unknown =
            metadata?.error === 'unknown_outcome' ||
            metadata?.code === 'unknown_outcome' ||
            metadata?.executionStatus === 'unknown' ||
            metadata?.executionStatus === 'unknown_outcome';
          // Preserve the old Error message while giving remote adapters the execution outcome.
          throw Object.assign(new Error(JSON.stringify(output)), {
            code: unknown ? 'unknown_outcome' : 'HH_TOOL_FAILED',
            result: output,
          });
        }
        return result.output as Json;
      },
    })),
  };
}
