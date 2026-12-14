import { currentModelUsageSource } from '@hi-harness/model-usage';
import {
  captureModelPrompt,
  captureModelResponse,
  type ModelUsageService,
} from '@hi-harness/model-usage';
import { randomUUID } from 'node:crypto';
import type { RequestContext } from '@hi-harness/contracts';
import { createLogger } from '@hi-harness/observability';
import type { StorageService } from '@hi-harness/storage';
import {
  isMemoryRecallEligible,
  type MemoryEmbeddingConfig,
  type MemoryRecord,
} from './generation-api.js';
import { recallAgeWeight, usesRecallAgeWeight } from './time.js';

/** OpenAI 兼容 embeddings 客户端；密钥只驻内存，错误不携带响应体。 */
export interface MemoryEmbedder {
  model: string;
  embed(texts: readonly string[], context?: RequestContext): Promise<number[][]>;
}

const LOCAL_DIMS = 128;
const log = createLogger('memory-embedding');

function localHash(value: string): number {
  let hash = 2166136261;
  for (const character of value) {
    hash ^= character.codePointAt(0) ?? 0;
    hash = Math.imul(hash, 16777619);
  }
  return hash >>> 0;
}

function localVector(text: string): number[] {
  const normalized = text.trim().toLocaleLowerCase();
  const grams: string[] = [];
  const characters = Array.from(normalized);
  for (let index = 0; index < characters.length; index += 1) {
    grams.push(characters[index]!);
    if (index + 1 < characters.length) grams.push(`${characters[index]}${characters[index + 1]}`);
    if (index + 2 < characters.length)
      grams.push(`${characters[index]}${characters[index + 1]}${characters[index + 2]}`);
  }
  const vector = Array.from({ length: LOCAL_DIMS }, () => 0);
  for (const gram of grams) {
    const hash = localHash(gram);
    const index = hash % LOCAL_DIMS;
    vector[index] = (vector[index] ?? 0) + (hash & 1 ? 1 : -1);
  }
  return vector;
}

/** Small deterministic fallback for the desktop app when no embedding service is configured. */
export function createLocalMemoryEmbedder(): MemoryEmbedder {
  return {
    model: 'hh-local-hash-v1',
    async embed(texts) {
      return texts.map(localVector);
    },
  };
}

export function createMemoryEmbedder(
  config: MemoryEmbeddingConfig,
  env: Record<string, string | undefined> = process.env,
  usage?: Pick<ModelUsageService, 'observe'>,
): MemoryEmbedder | null {
  const key = config.apiKey ?? env[config.apiKeyEnv];
  if (!key) return null; // 未配置密钥时整体禁用，调用方按降级处理。
  let endpoint: URL;
  try {
    endpoint = new URL(config.endpoint);
    if (!['http:', 'https:'].includes(endpoint.protocol) || endpoint.username || endpoint.password)
      throw new Error();
  } catch {
    throw new Error('memory_embedding_endpoint_invalid');
  }
  const timeoutMs = config.timeoutMs ?? 30_000;
  if (!Number.isInteger(timeoutMs) || timeoutMs <= 0 || timeoutMs > 600_000)
    throw new Error('memory_embedding_timeout_invalid');
  const request = async (texts: readonly string[]) => {
    const body = { model: config.model, input: texts };
    captureModelPrompt(body);
    const response = await fetch(endpoint, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${key}` },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(timeoutMs),
      redirect: 'error',
    }).catch((error: unknown) => {
      throw new Error(
        `memory_embedding_unavailable:${error instanceof Error ? error.name : 'unknown'}`,
      );
    });
    if (!response.ok) throw new Error(`memory_embedding_http_${response.status}`);
    const payload: unknown = await response.json().catch(() => {
      throw new Error('memory_embedding_invalid_response');
    });
    captureModelResponse('embeddings', config.model, payload);
    const data = (payload as { data?: unknown }).data;
    if (!Array.isArray(data) || data.length !== texts.length)
      throw new Error('memory_embedding_invalid_response');
    return data.map((entry, index) => {
      const vector = (entry as { embedding?: unknown }).embedding;
      if (
        !Array.isArray(vector) ||
        vector.length === 0 ||
        vector.some((v) => typeof v !== 'number' || !Number.isFinite(v))
      )
        throw new Error(`memory_embedding_invalid_vector:${index}`);
      return vector as number[];
    });
  };
  return {
    model: config.model,
    embed(texts, context) {
      if (!usage) return request(texts);
      if (!context) throw new Error('memory_usage_context_missing');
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
        () => request(texts),
      );
    },
  };
}

interface StoredEmbedding {
  vector: string; // base64(Float32Array)
  dims: number;
  model: string;
  updatedAt: string;
}

const decode = (stored: StoredEmbedding): Float32Array => {
  const buffer = Buffer.from(stored.vector, 'base64');
  if (buffer.byteLength % 4 !== 0) throw new Error('memory_embedding_corrupt_vector');
  // Buffer 可能来自共享池，必须带 byteOffset/length 视图，不能直接用 .buffer。
  return new Float32Array(buffer.buffer, buffer.byteOffset, buffer.byteLength / 4);
};

function encode(vector: readonly number[]): string {
  const buffer = new Float32Array(vector.length);
  vector.forEach((value, index) => {
    buffer[index] = value;
  });
  return Buffer.from(buffer.buffer).toString('base64');
}

/** 写入或刷新一条记忆的向量；与模型维度不一致时重算拒绝旧值。 */
export async function upsertMemoryEmbedding(
  storage: StorageService,
  context: RequestContext,
  embedder: MemoryEmbedder,
  memoryId: string,
  text: string,
): Promise<void> {
  const [first] = await embedder.embed([text], context);
  if (!first) throw new Error('memory_embedding_invalid_response');
  const vector = first;
  const previous = await storage.transaction(context, (tx) =>
    tx.get<StoredEmbedding>('memory-embeddings', memoryId),
  );
  if (previous?.value && previous.value.dims !== vector.length)
    throw new Error('memory_embedding_dims_changed');
  await storage.transaction(context, (tx) =>
    tx.put('memory-embeddings', {
      id: memoryId,
      expectedRevision: previous?.revision ?? null,
      value: {
        vector: encode(vector),
        dims: vector.length,
        model: embedder.model,
        updatedAt: new Date().toISOString(),
      },
    }),
  );
  log.info('memory_embedding.upserted', {
    memoryId,
    model: embedder.model,
    dims: vector.length,
  });
}

export async function deleteMemoryEmbedding(
  storage: StorageService,
  context: RequestContext,
  memoryId: string,
): Promise<void> {
  await storage.transaction(context, (tx) => tx.delete('memory-embeddings', memoryId));
}

/** 全量余弦相似检索；live 过滤 superseded/removed 之外的条目。 */
export async function searchMemorySimilarity(
  storage: StorageService,
  context: RequestContext,
  embedder: MemoryEmbedder,
  text: string,
  limit: number,
  live: (record: MemoryRecord) => boolean,
  decayAt?: number,
): Promise<MemoryRecord[]> {
  const [first] = await embedder.embed([text], context);
  if (!first) throw new Error('memory_embedding_invalid_response');
  const queryVector = new Float32Array(first);
  log.info('memory_embedding.query_started', {
    model: embedder.model,
    dims: queryVector.length,
    limit,
  });
  let queryNorm = 0;
  for (const value of queryVector) queryNorm += value * value;
  queryNorm = Math.sqrt(queryNorm);
  const scored: { record: MemoryRecord; score: number }[] = [];
  let cursor: string | undefined;
  do {
    // 同一事务里补齐对应文档，避免逐条 N+1 事务。
    const page = await storage.transaction(context, async (tx) => {
      const embeddings = await tx.list<StoredEmbedding>('memory-embeddings', {
        limit: 200,
        ...(cursor ? { cursor } : {}),
      });
      const joined: {
        stored: { id: string; value: StoredEmbedding };
        record: { value: MemoryRecord } | null;
      }[] = [];
      for (const stored of embeddings.items) {
        joined.push({ stored, record: await tx.get<MemoryRecord>('memory-documents', stored.id) });
      }
      return { joined, nextCursor: embeddings.nextCursor };
    });
    for (const { stored, record } of page.joined) {
      if (!record || !isMemoryRecallEligible(record.value) || !live(record.value)) continue;
      const vector = decode(stored.value);
      if (vector.length !== queryVector.length) continue;
      let dot = 0;
      let norm = 0;
      for (let index = 0; index < vector.length; index++) {
        dot += vector[index]! * queryVector[index]!;
        norm += vector[index]! * vector[index]!;
      }
      const score = queryNorm > 0 && norm > 0 ? dot / (queryNorm * Math.sqrt(norm)) : 0;
      const value = record.value;
      const weight =
        decayAt !== undefined && score > 0 && usesRecallAgeWeight(value.type)
          ? recallAgeWeight(
              value.occurredAt ?? value.sources[0]?.sourceTime ?? value.createdAt,
              decayAt,
            )
          : 1;
      scored.push({ record: value, score: score * weight });
    }
    cursor = page.nextCursor;
  } while (cursor);
  const result = scored
    .sort((a, b) => b.score - a.score)
    .slice(0, Math.max(1, limit))
    .map((item) => item.record);
  log.info('memory_embedding.query_finished', {
    model: embedder.model,
    dims: queryVector.length,
    limit,
    resultCount: result.length,
  });
  return result;
}
