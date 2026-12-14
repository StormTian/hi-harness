import { createHash } from 'node:crypto';
import { ApplicationError, assertDataScope } from '@hi-harness/contracts';
import type {
  ClaimRecentWindowInput,
  DeleteRecentJsonlInput,
  FinishRecentWindowInput,
  ImportRecentJsonlInput,
  ImportRecentJsonlReceipt,
  IngestRecentMessagesInput,
  ListRecentMemoryInput,
  RecallRecentJsonlInput,
  RecallRecentMessagesInput,
  RecentJsonlChunk,
  RecentMemoryPage,
  RecentMessageHit,
  RecentMessageReceipt,
  RecentWindowClaim,
  RequestContext,
} from '@hi-harness/contracts';
import type { RecentJsonlStore } from './recent-jsonl-api.js';
import type { RecentMemoryStore } from './recent-memory-api.js';
import { z } from 'zod';
import { tokenizeMemoryText } from './chunking.js';
import { projectRecentJsonl } from './recent-jsonl.js';

const id = z
  .string()
  .min(1)
  .max(512)
  .refine((value) => value.trim().length > 0);
const timestamp = z.iso
  .datetime({ offset: true })
  .refine((value) => Number.isFinite(Date.parse(value)));
const conversation = z.strictObject({
  sourceKind: z.enum(['hi', 'agent-main']),
  connectionId: id,
  conversationId: id,
});
const conversations = z.array(conversation).min(1).max(32);
const identity = { messageId: id, sourceRevision: z.number().int().positive(), sentAt: timestamp };
const ingestSchema = z.strictObject({
  conversation,
  messages: z
    .array(
      z.discriminatedUnion('op', [
        z.strictObject({
          op: z.literal('upsert'),
          ...identity,
          threadId: id.optional(),
          authorId: id.optional(),
          authorRole: id.optional(),
          replyToMessageId: id.optional(),
          text: z
            .string()
            .min(1)
            .max(4_000)
            .refine((value) => value.trim().length > 0),
        }),
        z.strictObject({ op: z.literal('retract'), ...identity }),
      ]),
    )
    .min(1)
    .max(60),
});
const recallOptions = {
  conversations,
  from: timestamp.optional(),
  to: timestamp.optional(),
  limit: z.number().int().min(1).max(30).optional(),
};
const validRange = ({ from, to }: { from?: string | undefined; to?: string | undefined }) =>
  from === undefined || to === undefined || Date.parse(from) < Date.parse(to);
export const recentRecallOptionsSchema = z.strictObject(recallOptions).refine(validRange);
const recallSchema = z
  .strictObject({
    ...recallOptions,
    query: z.string().refine((value) => [...value].length <= 2_000),
  })
  .refine(validRange);
const claimSchema = z.strictObject({ conversations });
const finishSchema = z.strictObject({
  windowId: id,
  revision: z.number().int().positive(),
  claimToken: id,
  outcome: z.enum(['processed', 'skipped', 'failed']),
});
const dayMs = 86_400_000;
const importId = z.uuid();
const importIds = z.array(importId).min(1).max(32);
const jsonlImportSchema = z.strictObject({
  importKey: id,
  format: z.enum(['codex', 'hh-transcript', 'hh-diagnostics']),
  startLine: z.number().int().positive(),
  jsonl: z.string().min(1),
});
const jsonlDeleteSchema = z
  .strictObject({
    id: importId,
    chunkIds: z.array(z.string().max(80)).min(1).max(100).optional(),
  })
  .refine(
    ({ id, chunkIds }) =>
      chunkIds?.every(
        (chunkId) =>
          chunkId.startsWith(id + ':') &&
          /^[1-9]\d{0,15}:[1-9]\d{0,3}$/.test(chunkId.slice(id.length + 1)),
      ) ?? true,
  );
const jsonlRecallSchema = z.strictObject({
  query: z.string().min(1).max(2_000),
  ids: importIds.optional(),
  limit: z.number().int().min(1).max(30).optional(),
});
const listSchema = z.strictObject({
  ids: importIds.optional(),
  limit: z.number().int().min(1).max(100).optional(),
  cursor: z.string().min(1).max(1_024).optional(),
});

function parse<T>(schema: z.ZodType<T>, input: unknown): T {
  const result = schema.safeParse(input);
  if (!result.success) throw new ApplicationError('invalid_request', 'invalid_recent_memory_input');
  return result.data;
}

export interface RecentMemoryService {
  ingest(
    context: RequestContext,
    input: IngestRecentMessagesInput,
  ): Promise<{ items: RecentMessageReceipt[] }>;
  recall(
    context: RequestContext,
    input: RecallRecentMessagesInput,
  ): Promise<{ items: RecentMessageHit[] }>;
  claimWindow(
    context: RequestContext,
    input: ClaimRecentWindowInput,
  ): Promise<RecentWindowClaim | null>;
  finishWindow(context: RequestContext, input: FinishRecentWindowInput): Promise<void>;
  importJsonl(
    context: RequestContext,
    input: ImportRecentJsonlInput,
  ): Promise<ImportRecentJsonlReceipt>;
  deleteJsonl(
    context: RequestContext,
    input: DeleteRecentJsonlInput,
  ): Promise<{ id: string; deleted: true }>;
  recallJsonl(
    context: RequestContext,
    input: RecallRecentJsonlInput,
  ): Promise<{ items: RecentJsonlChunk[] }>;
  list(context: RequestContext, input: ListRecentMemoryInput): Promise<RecentMemoryPage>;
}

/** Projects authorized messages into the local recent index. Does not subscribe to source events. */
export function createRecentMemoryService(
  store: RecentMemoryStore,
  jsonlStore: RecentJsonlStore,
  now: () => number = Date.now,
): RecentMemoryService {
  return {
    async ingest(context, value) {
      assertDataScope(context.scope);
      const input = parse(ingestSchema, value);
      const time = now();
      if (input.messages.some((message) => Date.parse(message.sentAt) > time + 300_000))
        throw new ApplicationError('invalid_request', 'recent_message_time_in_future');
      const messages = input.messages.map((message) => {
        const sentAt = new Date(message.sentAt).toISOString();
        if (message.op === 'retract') return { ...message, sentAt };
        const { threadId, authorId, authorRole, replyToMessageId, ...body } = message;
        return {
          ...body,
          sentAt,
          ...(threadId === undefined ? {} : { threadId }),
          ...(authorId === undefined ? {} : { authorId }),
          ...(authorRole === undefined ? {} : { authorRole }),
          ...(replyToMessageId === undefined ? {} : { replyToMessageId }),
          searchText: tokenizeMemoryText(message.text).join(' '),
        };
      });
      return {
        items: await store.ingest(
          context.scope,
          { conversation: input.conversation, messages },
          time,
        ),
      };
    },
    async recall(context, value) {
      assertDataScope(context.scope);
      const input = parse(recallSchema, value);
      const time = now();
      const terms = tokenizeMemoryText(input.query).slice(0, 32);
      const from = input.from === undefined ? time - dayMs : Date.parse(input.from);
      const to = input.to === undefined ? time + 1 : Date.parse(input.to);
      if (from >= to || (!terms.length && input.query.trim())) return { items: [] };
      return {
        items: await store.recall(
          context.scope,
          { conversations: input.conversations, terms, from, to, limit: input.limit ?? 12 },
          time,
        ),
      };
    },
    async claimWindow(context, value) {
      assertDataScope(context.scope);
      return store.claim(context.scope, parse(claimSchema, value), now());
    },
    async finishWindow(context, value) {
      assertDataScope(context.scope);
      await store.finish(context.scope, parse(finishSchema, value), now());
    },
    async importJsonl(context, value) {
      assertDataScope(context.scope);
      const { importKey, format, startLine, jsonl } = parse(jsonlImportSchema, value);
      const batch = projectRecentJsonl(jsonl, format, startLine);
      return jsonlStore.importBatch(
        context.scope,
        {
          importKey,
          format,
          startLine,
          hash: createHash('sha256').update(jsonl).digest('hex'),
          ...batch,
        },
        now(),
      );
    },
    async deleteJsonl(context, value) {
      assertDataScope(context.scope);
      const { id, chunkIds } = parse(jsonlDeleteSchema, value);
      if (!(await jsonlStore.remove(context.scope, id, chunkIds)))
        throw new ApplicationError('not_found', 'recent_jsonl_not_found');
      return { id, deleted: true };
    },
    async recallJsonl(context, value) {
      assertDataScope(context.scope);
      const { query, ids, limit } = parse(jsonlRecallSchema, value);
      const terms = tokenizeMemoryText(query).slice(0, 32);
      if (!terms.length) return { items: [] };
      return {
        items: await jsonlStore.recall(context.scope, {
          ...(ids ? { ids } : {}),
          terms,
          limit: limit ?? 12,
        }),
      };
    },
    async list(context, value) {
      assertDataScope(context.scope);
      const { ids, limit, cursor } = parse(listSchema, value);
      return jsonlStore.list(
        context.scope,
        { ...(ids ? { ids } : {}), ...(cursor ? { cursor } : {}), limit: limit ?? 30 },
        now(),
      );
    },
  };
}
