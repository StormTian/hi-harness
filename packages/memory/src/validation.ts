import { z } from 'zod';
import { ApplicationError, SourceConversationSchema } from '@hi-harness/contracts';
import { recentRecallOptionsSchema } from './recent.js';

export const memoryId = z.string().regex(/^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/);
const bounded = (max: number) => z.string().min(1).max(max);
const revision = z.number().int().positive().safe();
const memoryType = z.string().trim().min(1).max(128);

export const chunkingSchema = z.strictObject({
  strategy: z.enum(['auto', 'markdown', 'recursive', 'window']).optional(),
  maxChars: z.number().int().min(128).max(8192).optional(),
  overlapChars: z.number().int().min(0).max(512).optional(),
});
export const sourceSchema = z.strictObject({
  kind: bounded(128),
  id: bounded(512),
  version: bounded(512).optional(),
  uri: bounded(4096).optional(),
  occurredAt: z.iso.datetime({ offset: true }).optional(),
  factOccurredAt: z.iso.datetime({ offset: true }).optional(),
  conversationId: bounded(256).optional(),
  sourceConversations: z.array(SourceConversationSchema).optional(),
  runId: bounded(256).optional(),
});
export const documentSchema = z.strictObject({
  type: memoryType.nullable().optional(),
  title: z.string().max(512).optional(),
  evidenceConfidence: z.number().min(0).max(1).optional(),
  content: z.string().min(1),
  format: z.enum(['text', 'markdown']),
  source: sourceSchema,
  tags: z.array(bounded(128)).max(32),
  goalId: bounded(256).optional(),
  chunking: chunkingSchema.required(),
  buildGraph: z.literal(false).optional(),
});
export const upsertSchema = z.strictObject({
  memoryId,
  operationId: bounded(128),
  expectedRevision: revision.nullable(),
  type: memoryType.optional(),
  title: z.string().max(512).optional(),
  evidenceConfidence: z.number().min(0).max(1).optional(),
  content: z.string().min(1),
  format: z.enum(['text', 'markdown']),
  source: sourceSchema,
  tags: z.array(bounded(128)).max(32).optional(),
  goalId: bounded(256).optional(),
  chunking: chunkingSchema.optional(),
  buildGraph: z.boolean().optional(),
});
export const deleteSchema = z.strictObject({
  memoryId,
  operationId: bounded(128),
  expectedRevision: revision,
});
const localDay = z.iso.date();
export const DEFAULT_RECALL_TOP_K = 15;
export const recallSchema = z
  .strictObject({
    query: z
      .string()
      .min(1)
      .refine((s) => s.trim().length > 0 && [...s].length <= 4096),
    context: z
      .string()
      .refine((s) => s.trim().length > 0 && [...s].length <= 2000)
      .optional(),
    mode: z.enum(['keyword', 'vector', 'graph', 'hybrid']).default('hybrid'),
    topK: z.number().int().min(1).max(50).default(DEFAULT_RECALL_TOP_K),
    minVectorScore: z.number().min(0).max(1).optional(),
    minKeywordCoverage: z.number().min(0).max(1).optional(),
    maxContentChars: z.number().int().min(256).max(64000).default(12000),
    goalId: bounded(256).optional(),
    filter: z
      .strictObject({
        types: z.array(memoryType).min(1).max(32).optional(),
        sourceKinds: z.array(bounded(128)).min(1).max(32).optional(),
        excludeSourceKinds: z.array(bounded(128)).min(1).max(32).optional(),
        tags: z.array(bounded(128)).min(1).max(32).optional(),
      })
      .optional(),
    includeGraph: z.union([z.boolean(), z.literal('stored')]).optional(),
    rerank: z.boolean().optional(),
    timeWindow: z
      .strictObject({ from: localDay, to: localDay })
      .refine((window) => window.from < window.to)
      .optional(),
    now: z.iso.datetime({ offset: true }).optional(),
    recent: recentRecallOptionsSchema.optional(),
  })
  .superRefine((input, context) => {
    if (input.mode !== 'hybrid' && input.includeGraph !== undefined)
      context.addIssue({ code: 'custom', message: 'includeGraph is only valid for hybrid' });
  });

export function validate<T>(schema: z.ZodType<T>, input: unknown): T {
  const result = schema.safeParse(input);
  if (!result.success) throw new ApplicationError('invalid_request', 'invalid_memory_input');
  return result.data;
}

export function readStoredDocument(input: unknown) {
  const result = documentSchema.safeParse(input);
  if (!result.success) throw new ApplicationError('unavailable', 'invalid_stored_memory');
  return result.data;
}

export const browseSchema = z.strictObject({
  query: z.string().trim().max(200).default(''),
  goalId: bounded(256).optional(),
  filter: recallSchema.shape.filter,
  limit: z.number().int().min(1).max(200).default(100),
  cursor: memoryId.optional(),
});
export const graphBrowseSchema = browseSchema.omit({ cursor: true });
