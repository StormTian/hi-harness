import { z } from 'zod';
import {
  ApplicationError,
  type ConversationHistoryQuery,
  type JsonValue,
  type RequestContext,
} from '@hi-harness/contracts';
import type { ToolService } from './api.js';

const id = z.string().min(1).max(512);
const historyInput = z.strictObject({
  conversationId: id
    .describe('Business conversation ID. For a Goal, homeConversationId identifies its main chat.')
    .optional(),
  sessionId: id
    .describe(
      'Runtime session ID recorded for an execution. Also supply its owning conversationId.',
    )
    .optional(),
  runId: id.describe('Run ID for one execution. May be used alone.').optional(),
  from: z
    .string()
    .max(40)
    .describe(
      'Inclusive record time. Use ISO 8601 with a timezone, e.g. 2026-11-24T09:00:00+08:00.',
    )
    .optional(),
  to: z
    .string()
    .max(40)
    .describe(
      'Exclusive record time. Use ISO 8601 with a timezone, e.g. 2026-11-24T10:00:00+08:00.',
    )
    .optional(),
  kind: z
    .enum(['human', 'tool', 'tool_call', 'tool_result'])
    .describe(
      'Filter before searching. human selects verified human input. tool selects calls and results. tool_call and tool_result select one side. Tool kinds require runId or conversationId with sessionId. Omit to include all records.',
    )
    .optional(),
  query: z
    .string()
    .min(1)
    .max(1024)
    .describe('Text or bare regex to match within each record.')
    .optional(),
  match: z
    .enum(['literal', 'regex'])
    .describe(
      'Default: literal substring. Regex: Rust regex 1.12.4 Unicode syntax, case-sensitive. Use (?i) for case-insensitive matching. Look-around and backreferences are unsupported.',
    )
    .optional(),
  cursor: z
    .string()
    .min(1)
    .max(4096)
    .describe('Pass nextCursor unchanged with the same filters.')
    .optional(),
  afterSeq: z
    .union([z.int().min(0), z.string().max(16)])
    .describe(
      'Legacy unfiltered business timeline position: a nonnegative safe integer or its decimal digits. Omit when using cursor.',
    )
    .optional(),
  limit: z.int().min(1).max(100).default(30),
});
const instant = z.iso.datetime({ offset: true });
export function createConversationHistoryToolService(options: {
  history(
    context: RequestContext,
    input: ConversationHistoryQuery,
    startedAt: number,
  ): Promise<JsonValue>;
}): ToolService {
  return {
    async list() {
      return [
        {
          name: 'conversations_history',
          description:
            'Search earlier messages to verify wording, decisions or missing details. With query or a time window, omit conversationId to search this managed conversation. Supply runId for recorded execution steps. For a runtime session, supply both conversationId and sessionId. All IDs must agree. Use from/to for a time window and query for search. Partial results identify limits reached. Continue with nextCursor.',
          inputSchema: z.toJSONSchema(historyInput, {
            target: 'draft-7',
            io: 'input',
          }) as JsonValue,
        },
      ];
    },
    async invoke(context, call) {
      const fail = (error: string, message?: string) => ({
        callId: call.callId,
        isError: true,
        output: { error, ...(message ? { message } : {}) },
      });
      if (call.name !== 'conversations_history') return fail('unknown_tool');
      const parsed = historyInput.safeParse(call.input);
      if (!parsed.success)
        return fail('invalid_input', 'Check the documented fields, types, and limits.');
      const { afterSeq, ...q } = parsed.data;
      if (
        !q.conversationId &&
        !q.runId &&
        !q.sessionId &&
        call.origin &&
        (q.query || q.from || q.to)
      ) {
        q.conversationId = call.origin.conversationId;
      }
      if ((!q.conversationId && !q.runId) || (q.sessionId && !q.conversationId))
        return fail(
          'invalid_input',
          'Supply conversationId or runId. sessionId requires conversationId.',
        );
      if (q.kind && q.kind !== 'human' && !q.runId && !q.sessionId)
        return fail(
          'invalid_input',
          'Tool records require runId or both conversationId and sessionId.',
        );
      if (q.match && !q.query) return fail('invalid_input', 'match requires query.');
      if (
        afterSeq !== undefined &&
        (q.runId ||
          q.sessionId ||
          q.cursor ||
          q.kind ||
          q.from ||
          q.to ||
          q.query ||
          !Number.isSafeInteger(Number(afterSeq)) ||
          (typeof afterSeq === 'string' && !/^\d+$/.test(afterSeq)))
      )
        return fail(
          'invalid_input',
          'Use afterSeq only for an unfiltered business timeline. For filtered searches, pass nextCursor as cursor.',
        );
      if (
        [q.from, q.to].some((t) => t !== undefined && !instant.safeParse(t).success) ||
        (q.from && q.to && Date.parse(q.from) >= Date.parse(q.to))
      )
        return fail(
          'invalid_input',
          'Use ISO 8601 times with Z or an explicit UTC offset. from must precede to.',
        );
      const start = performance.now();
      let timer: ReturnType<typeof setTimeout> | undefined;
      try {
        const work = options.history(
          context,
          { ...q, ...(afterSeq === undefined ? {} : { afterSeq: Number(afterSeq) }) },
          start,
        );
        const output = await Promise.race([
          work,
          new Promise<JsonValue>((resolve) => {
            timer = setTimeout(
              () =>
                resolve({
                  items: [],
                  partial: true,
                  reason: 'timeout',
                  message:
                    'No page was delivered before the deadline. Narrow the time range, provide runId, or provide conversationId with sessionId.',
                }),
              Math.max(0, start + 7000 - performance.now()),
            );
          }),
        ]);
        return { callId: call.callId, isError: false, output };
      } catch (e) {
        if (e instanceof ApplicationError) {
          if (e.code === 'forbidden' || e.code === 'unauthenticated')
            return fail(
              e.code,
              'Access to this history was denied. Use a scope available to the caller.',
            );
          if (e.code === 'not_found')
            return fail(
              e.code,
              'No accessible history for these IDs. Check their ownership and try again.',
            );
          if (e.code === 'invalid_request')
            return fail(
              e.message.startsWith('invalid_pattern') ? 'invalid_pattern' : 'invalid_input',
              e.message.startsWith('invalid_pattern')
                ? 'Use a valid Rust regex or match=literal.'
                : 'Use nextCursor unchanged with the original filters.',
            );
        }
        return fail(
          'history_unavailable',
          'History could not be read. No complete search result is available. Retry with a narrower scope.',
        );
      } finally {
        clearTimeout(timer);
      }
    },
  };
}
