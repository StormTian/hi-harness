import type { JsonValue, RequestContext } from '@hi-harness/contracts';
import type { ToolService } from '@hi-harness/tools';

/** Product binding belongs outside the Goal tool validator and the Harness SDK. */
export function bindGoalTools(
  tools: ToolService,
  mainConversationId: (context: RequestContext) => Promise<string>,
): ToolService {
  return {
    async list(context, runId) {
      return (await tools.list(context, runId)).map((tool) => {
        if (tool.name !== 'goals_create') return tool;
        // Derive the model-facing schema from the canonical schema. The core
        // ToolService still requires and validates the fully bound input.
        const schema = structuredClone(tool.inputSchema) as Record<string, JsonValue>;
        const properties = schema['properties'] as Record<string, JsonValue>;
        delete properties['homeConversationId'];
        schema['required'] = (schema['required'] as string[]).filter(
          (name) => name !== 'homeConversationId',
        );
        return { ...tool, inputSchema: schema };
      });
    },
    async invoke(context, invocation) {
      if (
        invocation.name !== 'goals_create' ||
        !invocation.input ||
        typeof invocation.input !== 'object' ||
        Array.isArray(invocation.input)
      )
        return tools.invoke(context, invocation);
      const input = invocation.input as Readonly<Record<string, JsonValue>>;
      const homeConversationId = await mainConversationId(context);
      if (
        Object.hasOwn(input, 'homeConversationId') &&
        input['homeConversationId'] !== homeConversationId
      )
        return {
          callId: invocation.callId,
          isError: true,
          output: {
            error: 'invalid_input',
            issues: [
              {
                path: ['homeConversationId'],
                message: 'Must match the current Agent main conversation',
              },
            ],
          },
        };
      return tools.invoke(context, {
        ...invocation,
        input: { ...input, homeConversationId },
      });
    },
  };
}
