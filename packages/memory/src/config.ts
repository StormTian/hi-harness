import path from 'node:path';
import { z } from 'zod';
import type { ChunkingOptions } from '@hi-harness/contracts';
import type {
  MemoryConfiguration,
  GraphLlmConfiguration,
  EmbeddingConfiguration,
} from './ports.js';

const endpoint = z
  .string()
  .url()
  .refine((value) => {
    const url = new URL(value);
    return (
      ['http:', 'https:'].includes(url.protocol) &&
      !url.username &&
      !url.password &&
      !url.hash &&
      !url.search
    );
  });
const secret = z
  .string()
  .regex(/^[A-Za-z_][A-Za-z0-9_]*$/)
  .optional();
const model = z.string().min(1).max(256);
const dimensions = z.number().int().min(1).max(8192);
const timeout = z.number().int().min(100).max(600_000);
const chunkingSchema = z.strictObject({
  strategy: z.enum(['auto', 'markdown', 'recursive', 'window']).optional(),
  maxChars: z.number().int().min(128).max(8192).optional(),
  overlapChars: z.number().int().min(0).max(512).optional(),
});
const local = z.strictObject({
  provider: z.literal('local-onnx'),
  model,
  artifactPath: z.string().min(1),
  dtype: z.enum(['fp32', 'q8', 'q4']).default('q8'),
  dimensions,
});
const compatible = z.strictObject({
  provider: z.literal('openai-compatible'),
  endpoint,
  model,
  dimensions,
  tokenizerPath: z.string().min(1).optional(),
  maxInputTokens: z.number().int().min(16).max(32768),
  queryPrefix: z.string().max(2000).default(''),
  documentPrefix: z.string().max(2000).default(''),
  normalize: z.boolean().default(true),
  timeoutMs: timeout.default(30_000),
  batchSize: z.number().int().min(1).max(64).default(8),
  apiKeyEnv: secret,
});
const compatibleLlm = z.strictObject({
  provider: z.literal('openai-compatible'),
  endpoint,
  model,
  timeoutMs: timeout.default(180_000),
  maxOutputTokens: z.number().int().min(128).max(16384).default(16384),
  apiKeyHeader: z.enum(['authorization', 'api-key']).default('authorization'),
  thinking: z.enum(['enabled', 'disabled']).optional(),
  apiKeyEnv: secret,
});
const settingsLlm = z
  .strictObject({
    provider: z.literal('model-settings'),
    model: model.optional(),
    configurationId: z.string().uuid().optional(),
    accountProviderId: z.string().min(1).max(128).optional(),
    timeoutMs: timeout.default(180_000),
    maxOutputTokens: z.number().int().min(128).max(16384).default(16384),
  })
  .refine(
    (value) =>
      (!value.model && !value.configurationId && !value.accountProviderId) ||
      (Boolean(value.model) && Boolean(value.configurationId) !== Boolean(value.accountProviderId)),
  );
const llmSchema = z.union([compatibleLlm, settingsLlm]);
const schema = z.strictObject({
  enabled: z.boolean().default(true),
  chunking: chunkingSchema.optional(),
  embedding: z.discriminatedUnion('provider', [local, compatible]).optional(),
  graph: z
    .strictObject({
      enabled: z.boolean().default(true),
      llm: llmSchema.optional(),
      maxHops: z.union([z.literal(1), z.literal(2)]).default(2),
    })
    .optional(),
  rerank: z
    .strictObject({
      enabled: z.literal(true).default(true),
      maxCandidates: z.number().int().min(1).max(50).default(40),
      maxContentChars: z.number().int().min(1024).max(64000).default(24000),
    })
    .optional(),
  retrieval: z
    .strictObject({
      candidateMultiplier: z.number().int().min(1).max(10).default(3),
      maxCandidatesPerChannel: z.number().int().min(10).max(500).default(150),
      maxChunksPerMemory: z.number().int().min(1).max(50).default(3),
      noiseFilter: z.boolean().default(true),
      minVectorScore: z.number().min(0).max(1).optional(),
    })
    .optional(),
});

export function resolveChunkingOptions(
  input: unknown,
  defaults: Required<ChunkingOptions> = { strategy: 'auto', maxChars: 1200, overlapChars: 120 },
): Required<ChunkingOptions> {
  const value = chunkingSchema.parse(input ?? {});
  const result = {
    strategy: value.strategy ?? defaults.strategy,
    maxChars: value.maxChars ?? defaults.maxChars,
    overlapChars: value.overlapChars ?? defaults.overlapChars,
  };
  if (result.overlapChars >= result.maxChars)
    throw new Error('Invalid memory chunking: overlapChars must be smaller than maxChars');
  return result;
}

/** Only bootstrap calls this; per-request payloads cannot select models or endpoints. */
export function parseMemoryConfiguration(
  value: unknown,
  configDirectory: string,
  env: Readonly<Record<string, string | undefined>> = {},
): MemoryConfiguration | undefined {
  if (value === undefined) return undefined;
  const parsed = schema.safeParse(value);
  if (!parsed.success)
    throw new Error(
      'Invalid hh.json memory: ' +
        parsed.error.issues.map((issue) => issue.path.join('.')).join(', '),
    );
  const input = parsed.data;
  const readKey = (name: string | undefined): { apiKey?: string } => {
    if (!name || !input.enabled) return {};
    const apiKey = env[name];
    if (!apiKey?.trim())
      throw new Error('Invalid hh.json memory: apiKeyEnv references an empty variable');
    return { apiKey };
  };
  let embedding: EmbeddingConfiguration | undefined;
  if (input.embedding) {
    if (input.embedding.provider === 'local-onnx')
      embedding = {
        ...input.embedding,
        artifactPath: path.resolve(configDirectory, input.embedding.artifactPath),
      };
    else {
      const { apiKeyEnv, ...settings } = input.embedding;
      embedding = {
        ...settings,
        ...(settings.tokenizerPath
          ? { tokenizerPath: path.resolve(configDirectory, settings.tokenizerPath) }
          : {}),
        ...readKey(apiKeyEnv),
      };
    }
  }
  const resolveLlm = (
    value: z.infer<typeof llmSchema> | undefined,
    enabled: boolean,
  ): GraphLlmConfiguration | undefined => {
    if (!value) return undefined;
    if (value.provider === 'model-settings')
      return {
        provider: value.provider,
        ...(value.model ? { model: value.model } : {}),
        timeoutMs: value.timeoutMs,
        maxOutputTokens: value.maxOutputTokens,
        ...(value.configurationId ? { configurationId: value.configurationId } : {}),
        ...(value.accountProviderId ? { accountProviderId: value.accountProviderId } : {}),
      };
    const { apiKeyEnv, thinking, ...settings } = value;
    return {
      ...settings,
      ...(thinking ? { thinking } : {}),
      ...(enabled ? readKey(apiKeyEnv) : {}),
    };
  };
  // Runtime models are often reasoning models: leave room for reasoning before the JSON answer.
  const llm = resolveLlm(input.graph?.llm, true) ?? {
    provider: 'model-settings' as const,
    timeoutMs: 180_000,
    maxOutputTokens: 16384,
  };
  return {
    enabled: input.enabled,
    chunking: resolveChunkingOptions(input.chunking),
    ...(embedding ? { embedding } : {}),
    graph: {
      enabled: input.graph?.enabled ?? true,
      maxHops: input.graph?.maxHops ?? 2,
      ...(llm ? { llm } : {}),
    },
    rerank: {
      enabled: true,
      maxCandidates: input.rerank?.maxCandidates ?? 40,
      maxContentChars: input.rerank?.maxContentChars ?? 24000,
    },
    retrieval: input.retrieval ?? {
      candidateMultiplier: 3,
      maxCandidatesPerChannel: 150,
      maxChunksPerMemory: 3,
      noiseFilter: true,
    },
  };
}
