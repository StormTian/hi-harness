import { currentModelUsageSource } from '@hi-harness/model-usage';
import {
  captureModelPrompt,
  captureModelResponse,
  type ModelUsageService,
} from '@hi-harness/model-usage';
import { randomUUID } from 'node:crypto';
import type { RequestContext } from '@hi-harness/contracts';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { z } from 'zod';
import { ApplicationError } from '@hi-harness/contracts';
import { hashLocalFile, readTextFile, readOptionalTextFile } from '@hi-harness/fs';
import type { StoredMemoryChunk } from './memory-api.js';
import type { EmbeddingConfiguration, EmbeddingProvider } from './ports.js';

const manifestSchema = z.strictObject({
  version: z.literal(1),
  model: z.string().min(1),
  revision: z.string().min(1),
  dimensions: z.number().int().positive(),
  maxInputTokens: z.number().int().min(16).max(32768),
  queryPrefix: z.string(),
  documentPrefix: z.string(),
  pooling: z.enum(['cls', 'mean', 'sentence_embedding']),
  normalize: z.boolean(),
  outputDimensions: z.array(z.number().int().positive()).optional(),
  files: z.record(z.string(), z.string().regex(/^[a-f0-9]{64}$/)),
});
type CountTokens = (text: string) => number;
type Tokenizer = {
  (text: string, options?: Record<string, unknown>): Record<string, TensorLike>;
  encode(text: string, options?: Record<string, unknown>): number[];
};
interface TensorLike {
  data: ArrayLike<number | bigint>;
  dims: readonly number[];
}
type Model = {
  (input: Record<string, TensorLike>): Promise<Record<string, TensorLike>>;
  dispose(): Promise<unknown>;
};
const digest = (value: unknown) => createHash('sha256').update(JSON.stringify(value)).digest('hex');
const unavailable = (reason: string) => new ApplicationError('unavailable', reason);
const MAX_QUERY_SEGMENTS = 12;

function checkedVector(value: unknown, dimensions: number, normalize: boolean): number[] {
  if (
    !Array.isArray(value) ||
    value.length !== dimensions ||
    value.some((n) => typeof n !== 'number' || !Number.isFinite(n))
  )
    throw unavailable('embedding_invalid_vector');
  const vector = value as number[];
  const norm = Math.sqrt(vector.reduce((sum, n) => sum + n * n, 0));
  if (!Number.isFinite(norm) || norm === 0) throw unavailable('embedding_invalid_vector');
  return normalize ? vector.map((n) => n / norm) : vector;
}

function prefixText(prefix: string, title?: string): string {
  return prefix.replaceAll('{title}', title || 'none');
}

/** Split with the actual tokenizer; no source text is discarded or decoded/re-encoded. */
function tokenSegments(
  text: string,
  prefix: string,
  countTokens: CountTokens,
  limit: number,
  maxSegments = Infinity,
): { start: number; end: number }[] {
  if (countTokens(prefix) >= limit) throw unavailable('embedding_context_too_long');
  const offsets = [0];
  for (const point of text) offsets.push(offsets.at(-1)! + point.length);
  const result: { start: number; end: number }[] = [];
  let start = 0;
  while (start < offsets.length - 1) {
    if (result.length >= maxSegments)
      throw new ApplicationError('invalid_request', 'query_too_long');
    let low = start + 1;
    let high = offsets.length - 1;
    let accepted = start;
    while (low <= high) {
      const mid = Math.floor((low + high) / 2);
      const length = countTokens(prefix + text.slice(offsets[start]!, offsets[mid]!));
      if (length <= limit) {
        accepted = mid;
        low = mid + 1;
      } else high = mid - 1;
    }
    if (accepted === start) throw unavailable('embedding_context_too_long');
    result.push({ start: offsets[start]!, end: offsets[accepted]! });
    start = accepted;
  }
  return result;
}

const tokenize =
  (tokenizer: Tokenizer): CountTokens =>
  (text) =>
    tokenizer.encode(text, { add_special_tokens: true }).length;

type Transformers = Pick<
  typeof import('@huggingface/transformers'),
  'AutoTokenizer' | 'AutoModel' | 'env'
>;
async function tokenizerAt(
  directory: string,
  runtime: Pick<Transformers, 'AutoTokenizer' | 'env'>,
): Promise<Tokenizer> {
  runtime.env.allowRemoteModels = false;
  runtime.env.allowLocalModels = true;
  runtime.env.useFSCache = false;
  return (await runtime.AutoTokenizer.from_pretrained(directory, {
    local_files_only: true,
  })) as unknown as Tokenizer;
}

export interface EmbeddingTransport {
  /** Desktop supplies an integrity-checked runtime in the user data directory. */
  localRuntime?: URL;
  /** Host-owned credentials for the fixed configuration, never supplied by a request payload. */
  headers?(context: RequestContext, signal: AbortSignal): Promise<Record<string, string>>;
}

export async function createEmbeddingProvider(
  config: EmbeddingConfiguration,
  usage?: Pick<ModelUsageService, 'observe'>,
  transport: EmbeddingTransport = {},
): Promise<EmbeddingProvider> {
  if (config.provider === 'local-onnx') {
    let manifest: z.infer<typeof manifestSchema>;
    try {
      manifest = manifestSchema.parse(
        JSON.parse(await readTextFile(path.join(config.artifactPath, 'memory-model.json'))),
      );
    } catch {
      throw unavailable('model_not_ready');
    }
    if (
      manifest.model !== config.model ||
      (manifest.dimensions !== config.dimensions &&
        !manifest.outputDimensions?.includes(config.dimensions))
    )
      throw unavailable('embedding_profile_mismatch');
    const onnxFile =
      config.dtype === 'fp32'
        ? 'onnx/model.onnx'
        : config.dtype === 'q8'
          ? 'onnx/model_quantized.onnx'
          : 'onnx/model_q4.onnx';
    if (
      ['config.json', 'tokenizer_config.json', 'tokenizer.json', onnxFile].some(
        (name) => !Object.hasOwn(manifest.files, name),
      )
    )
      throw unavailable('embedding_artifact_incomplete');
    if (Object.keys(manifest.files).some((name) => /(?:\.onnx_data(?:_\d+)?|\.data)$/.test(name)))
      throw unavailable('embedding_external_data_unsupported');
    for (const [name, checksum] of Object.entries(manifest.files)) {
      const location = path.resolve(config.artifactPath, name);
      if (!location.startsWith(path.resolve(config.artifactPath) + path.sep))
        throw unavailable('embedding_artifact_invalid');
      try {
        if ((await hashLocalFile(location, 'sha256', 'hex')) !== checksum)
          throw new Error('checksum');
      } catch {
        throw unavailable('embedding_artifact_invalid');
      }
    }
    let modelConfig: Record<string, unknown>;
    try {
      modelConfig = z
        .record(z.string(), z.unknown())
        .parse(JSON.parse(await readTextFile(path.join(config.artifactPath, 'config.json'))));
    } catch {
      throw unavailable('embedding_artifact_invalid');
    }
    const custom = modelConfig['transformers.js_config'];
    if (
      custom &&
      typeof custom === 'object' &&
      'use_external_data_format' in custom &&
      custom.use_external_data_format
    )
      throw unavailable('embedding_external_data_unsupported');
    let tokenizer: Tokenizer;
    let model: Model;
    try {
      const runtime: Transformers = transport.localRuntime
        ? await import(transport.localRuntime.href)
        : await import('@huggingface/transformers');
      tokenizer = await tokenizerAt(config.artifactPath, runtime);
      model = (await runtime.AutoModel.from_pretrained(config.artifactPath, {
        local_files_only: true,
        dtype: config.dtype,
        device: 'cpu',
        model_file_name: 'model',
        subfolder: 'onnx',
        use_external_data_format: false,
        session_options: { externalData: [] },
      })) as unknown as Model;
    } catch {
      throw unavailable('model_not_ready');
    }
    const infer = async (text: string): Promise<number[]> => {
      const inputs = tokenizer(text, { padding: true, truncation: false });
      const outputs = await model(inputs);
      const tensor =
        manifest.pooling === 'sentence_embedding'
          ? outputs.sentence_embedding
          : outputs.last_hidden_state;
      if (!tensor) throw unavailable('embedding_output_missing');
      const hidden = tensor.dims.at(-1)!;
      let result: number[];
      if (manifest.pooling === 'sentence_embedding' || manifest.pooling === 'cls')
        result = Array.from({ length: hidden }, (_, i) => Number(tensor.data[i]));
      else {
        const tokens = tensor.dims.at(-2)!;
        result = Array.from({ length: hidden }, () => 0);
        let total = 0;
        for (let token = 0; token < tokens; token++) {
          const weight = Number(inputs.attention_mask?.data[token] ?? 1);
          if (!weight) continue;
          total += weight;
          for (let dimension = 0; dimension < hidden; dimension++)
            result[dimension] =
              result[dimension]! + Number(tensor.data[token * hidden + dimension]) * weight;
        }
        result = result.map((n) => n / total);
      }
      return checkedVector(
        result.slice(0, config.dimensions),
        config.dimensions,
        manifest.normalize,
      );
    };
    return provider(
      config,
      digest({
        provider: config.provider,
        model: config.model,
        dtype: config.dtype,
        dimensions: config.dimensions,
        manifest,
        processing: 'memory-embedding-v1',
      }),
      tokenize(tokenizer),
      manifest.maxInputTokens,
      manifest.queryPrefix,
      manifest.documentPrefix,
      (texts) => Promise.all(texts.map(infer)),
      1,
      () => {},
      () => model.dispose().then(() => {}),
    );
  }

  // An OpenAI BPE token consumes at least one UTF-8 byte. This bounded mode
  // requires no model assets. Legacy configurations retain their exact tokenizer.
  let countTokens: CountTokens = (text) => Buffer.byteLength(text);
  let tokenizerHash: string | undefined;
  const tokenizerMetadata: Record<string, string | null> = {};
  if (config.tokenizerPath) {
    try {
      tokenizerHash = await hashLocalFile(
        path.join(config.tokenizerPath, 'tokenizer.json'),
        'sha256',
        'hex',
      );
      const module = new URL('./tokenizer-only.mjs', import.meta.url);
      countTokens = tokenize(await tokenizerAt(config.tokenizerPath, await import(module.href)));
      for (const name of [
        'tokenizer_config.json',
        'config.json',
        'special_tokens_map.json',
        'added_tokens.json',
      ])
        tokenizerMetadata[name] = await readOptionalTextFile(path.join(config.tokenizerPath, name));
    } catch {
      throw unavailable('model_not_ready');
    }
  }
  const controllers = new Set<AbortController>();
  const request = async (
    texts: readonly string[],
    context?: RequestContext,
  ): Promise<number[][]> => {
    const controller = new AbortController();
    controllers.add(controller);
    try {
      const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(config.timeoutMs)]);
      if (transport.headers && !context)
        throw new ApplicationError('invalid_request', 'memory_embedding_context_missing');
      const headers = transport.headers ? await transport.headers(context!, signal) : {};
      const body = { model: config.model, input: texts };
      captureModelPrompt(body);
      const response = await fetch(config.endpoint, {
        method: 'POST',
        redirect: 'error',
        signal,
        headers: {
          'Content-Type': 'application/json',
          ...(config.apiKey ? { Authorization: 'Bearer ' + config.apiKey } : {}),
          ...headers,
        },
        body: JSON.stringify(body),
      });
      if (!response.ok) {
        await response.body?.cancel();
        if (response.status === 402)
          throw new ApplicationError('rate_limited', 'embedding_quota_exhausted');
        throw unavailable('embedding_http_error');
      }
      const value: unknown = await response.json();
      captureModelResponse('embeddings', config.model, value);
      const parsed = z
        .object({
          data: z
            .array(
              z.object({ index: z.number().int().nonnegative(), embedding: z.array(z.number()) }),
            )
            .length(texts.length),
        })
        .safeParse(value);
      if (!parsed.success) throw unavailable('embedding_invalid_response');
      const ordered = [...parsed.data.data].sort((a, b) => a.index - b.index);
      if (ordered.some((item, index) => item.index !== index))
        throw unavailable('embedding_invalid_response');
      return ordered.map((item) =>
        checkedVector(item.embedding, config.dimensions, config.normalize),
      );
    } catch (error) {
      if (error instanceof ApplicationError) throw error;
      throw unavailable('embedding_connection_error');
    } finally {
      controllers.delete(controller);
    }
  };
  const infer = (texts: readonly string[], context?: RequestContext) => {
    if (!usage) return request(texts, context);
    if (!context) throw new ApplicationError('invalid_request', 'memory_usage_context_missing');
    return usage.observe(
      context,
      {
        id: 'memory-embedding:' + randomUUID(),
        scenario: 'memory_generation',
        source: currentModelUsageSource(context) ?? 'background',
        sessionId: 'memory-embedding',
        title: '记忆向量',
        model: config.model,
      },
      () => request(texts, context),
    );
  };
  const settings = {
    provider: config.provider,
    endpoint: config.endpoint,
    model: config.model,
    dimensions: config.dimensions,
    maxInputTokens: config.maxInputTokens,
    queryPrefix: config.queryPrefix,
    documentPrefix: config.documentPrefix,
    normalize: config.normalize,
  };
  return provider(
    config,
    digest({
      settings,
      tokenizerHash,
      tokenizerMetadata,
      processing: tokenizerHash ? 'memory-embedding-v1' : 'memory-embedding-utf8-v1',
    }),
    countTokens,
    config.maxInputTokens,
    config.queryPrefix,
    config.documentPrefix,
    infer,
    config.batchSize,
    () => {
      for (const controller of controllers) controller.abort();
    },
    async () => {},
  );
}

function provider(
  config: EmbeddingConfiguration,
  profile: string,
  countTokens: CountTokens,
  limit: number,
  queryPrefix: string,
  documentPrefix: string,
  infer: (texts: readonly string[], context?: RequestContext) => Promise<number[][]>,
  batchSize: number,
  abort: () => void,
  dispose: () => Promise<void>,
): EmbeddingProvider {
  let closed = false;
  let closing: Promise<void> | undefined;
  const pending = new Set<Promise<number[][]>>();
  const run = async (texts: readonly string[], context?: RequestContext) => {
    if (closed) throw unavailable('memory_provider_closed');
    const work = infer(texts, context);
    pending.add(work);
    try {
      const vectors = await work;
      if (closed) throw unavailable('memory_provider_closed');
      return vectors;
    } catch (error) {
      if (closed) throw unavailable('memory_provider_closed');
      throw error;
    } finally {
      pending.delete(work);
    }
  };
  return {
    provider: config.provider,
    model: config.model,
    dimensions: config.dimensions,
    profile,
    async embedQuery(query, context) {
      const text = prefixText(queryPrefix) + query;
      if (countTokens(text) > limit)
        throw new ApplicationError('invalid_request', 'query_too_long');
      return (await run([text], context))[0]!;
    },
    async embedQuerySegments(query, context) {
      const prefix = prefixText(queryPrefix);
      const text = prefix + query;
      if (countTokens(text) <= limit) return run([text], context);
      const segments = tokenSegments(query, prefix, countTokens, limit, MAX_QUERY_SEGMENTS);
      const vectors: number[][] = [];
      for (let start = 0; start < segments.length; start += batchSize)
        vectors.push(
          ...(await run(
            segments
              .slice(start, start + batchSize)
              .map(({ start, end }) => prefix + query.slice(start, end)),
            context,
          )),
        );
      return vectors;
    },
    async embedPassages(texts, context) {
      const prepared = texts.map((text) => prefixText(documentPrefix) + text);
      for (const text of prepared)
        if (countTokens(text) > limit)
          throw new ApplicationError('invalid_request', 'passage_too_long');
      const vectors: number[][] = [];
      for (let start = 0; start < prepared.length; start += batchSize)
        vectors.push(...(await run(prepared.slice(start, start + batchSize), context)));
      return vectors;
    },
    async embedDocuments(
      chunks: readonly StoredMemoryChunk[],
      title?: string,
      requestContext?: RequestContext,
    ) {
      const prepared: {
        chunkId: string;
        segmentId: string;
        sourceSpan: { start: number; end: number };
        text: string;
      }[] = [];
      for (const chunk of chunks) {
        if (closed) throw unavailable('memory_provider_closed');
        const context = [title, ...chunk.headingPath, chunk.contextText]
          .filter(Boolean)
          .join(' > ');
        const prefix = prefixText(documentPrefix, title) + (context ? context + '\n' : '');
        const segments = tokenSegments(chunk.content, prefix, countTokens, limit);
        for (let i = 0; i < segments.length; i++) {
          const segment = segments[i]!;
          prepared.push({
            chunkId: chunk.chunkId,
            segmentId: chunk.chunkId + ':' + i,
            sourceSpan: {
              start: chunk.sourceSpan.start + segment.start,
              end: chunk.sourceSpan.start + segment.end,
            },
            text: prefix + chunk.content.slice(segment.start, segment.end),
          });
        }
      }
      const result: {
        chunkId: string;
        segmentId: string;
        sourceSpan: { start: number; end: number };
        vector: number[];
      }[] = [];
      for (let start = 0; start < prepared.length; start += batchSize) {
        const batch = prepared.slice(start, start + batchSize);
        const vectors = await run(
          batch.map((item) => item.text),
          requestContext,
        );
        for (let index = 0; index < batch.length; index++) {
          const { text: _text, ...metadata } = batch[index]!;
          result.push({ ...metadata, vector: vectors[index]! });
        }
      }
      return result;
    },
    close() {
      if (!closing) {
        closed = true;
        abort();
        closing = Promise.allSettled([...pending]).then(dispose);
      }
      return closing;
    },
  };
}
