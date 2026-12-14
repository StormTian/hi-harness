import { ApplicationError, type JsonValue, type RequestContext } from '@hi-harness/contracts';
import type { ConversationService } from '@hi-harness/conversations';
import { manualSchema, type MemoryService } from '@hi-harness/memory/generation';
import type { ToolService } from '@hi-harness/tools';
import { z } from 'zod';

const name = 'memory_modify';
const input = z.strictObject({
  operation: z.enum(['create', 'update', 'delete']),
  memoryId: z
    .string()
    .regex(/^[a-zA-Z0-9][a-zA-Z0-9._:-]{0,117}$/)
    .optional(),
  expectedRevision: z.number().int().positive().optional(),
  type: manualSchema.shape.type.optional(),
  title: z.string().trim().min(1).max(300).optional(),
  content: z
    .string()
    .min(1)
    .max(12000)
    .refine((text) => !!text.trim())
    .optional(),
});

export function createMemoryModifyTools(options: {
  service: () => ((context: RequestContext) => Promise<MemoryService>) | undefined;
  getConversation: ConversationService['get'];
}): ToolService {
  return {
    async list(_context, _runId, catalog) {
      if (!options.service() && catalog !== 'registered') return [];
      return [
        {
          name,
          description:
            'Create, update, or delete an entry in the current user’s account-shared local memory library from a direct main chat, sidechat, or Goal chat. Use only when the user explicitly asks to remember, correct, or forget something. For updates and deletions, first use memory_search_local to identify the exact entry and get its memoryId and revision (in a Goal chat, pass recordId and recordRevision when present). Pass that revision as expectedRevision. Create requires title and content and accepts an optional type (default user). Update replaces the full title or content provided. If the revision changed, read the entry again before deciding whether to retry.',
          inputSchema: z.toJSONSchema(input, { target: 'draft-7', io: 'input' }) as Record<
            string,
            JsonValue
          >,
        },
      ];
    },
    async invoke(context, call) {
      const error = (code: string) => ({
        callId: call.callId,
        isError: true,
        output: { error: code },
      });
      if (call.name !== name) return error('unknown_tool');
      const args = input.safeParse(call.input);
      if (!args.success) return error('invalid_input');
      const origin = call.origin;
      if (origin?.trigger?.kind !== 'human') return error('direct_chat_required');
      const service = options.service();
      if (!service) return error('local_memory_unavailable');
      try {
        await options.getConversation(context, origin.conversationId);
        const memory = await service(context);
        const { operation, memoryId, expectedRevision, type, title, content } = args.data;
        const success = (output: JsonValue) => ({ callId: call.callId, isError: false, output });
        if (operation === 'create') {
          if (!title || !content || memoryId !== undefined || expectedRevision !== undefined)
            return error('invalid_input');
          const record = await memory.create(
            context,
            {
              type: type ?? 'user',
              title,
              content,
              certainty: type === 'reflection' ? 'inferred' : 'confirmed',
              applicability: 'user',
            },
            { operationId: JSON.stringify([origin.runId, call.callId]) },
          );
          return success({
            status: 'created',
            memoryId: record.memoryId,
            revision: record.revision,
            ...(record.wikiPending ? { wikiPending: true } : {}),
          });
        }
        if (!memoryId || !expectedRevision || type !== undefined) return error('invalid_input');
        if (operation === 'delete') {
          if (title !== undefined || content !== undefined) return error('invalid_input');
          await memory.remove(context, memoryId, expectedRevision);
          return success({ status: 'deleted', memoryId });
        }
        if (title === undefined && content === undefined) return error('invalid_input');
        const record = await memory.update(context, memoryId, expectedRevision, {
          ...(title === undefined ? {} : { title }),
          ...(content === undefined ? {} : { content }),
        });
        return success({
          status: 'updated',
          memoryId,
          revision: record.revision,
          ...(record.wikiPending ? { wikiPending: true } : {}),
        });
      } catch (e) {
        if (e instanceof ApplicationError) return error(e.code);
        throw e;
      }
    },
  };
}
