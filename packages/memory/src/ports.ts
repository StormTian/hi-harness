import type { ChunkingOptions, RequestContext } from '@hi-harness/contracts';
import type {
  MemoryIndexJob,
  MemoryJobResult,
  StoredMemoryChunk,
  StoredMemoryFact,
} from './memory-api.js';

export interface LocalEmbeddingConfiguration {
  provider: 'local-onnx';
  model: string;
  artifactPath: string;
  dtype: 'fp32' | 'q8' | 'q4';
  dimensions: number;
}
export interface CompatibleEmbeddingConfiguration {
  provider: 'openai-compatible';
  endpoint: string;
  model: string;
  dimensions: number;
  tokenizerPath?: string | undefined;
  maxInputTokens: number;
  queryPrefix: string;
  documentPrefix: string;
  normalize: boolean;
  timeoutMs: number;
  batchSize: number;
  apiKey?: string;
}
export type EmbeddingConfiguration = LocalEmbeddingConfiguration | CompatibleEmbeddingConfiguration;
export type LlmProtocol = 'openai' | 'anthropic' | 'google';
export interface CompatibleLlmConfiguration {
  provider: 'openai-compatible';
  endpoint: string;
  model: string;
  /** OpenAI chat-completions / Anthropic messages / Google generateContent 的请求与响应格式。 */
  protocol?: LlmProtocol | undefined;
  timeoutMs: number;
  maxOutputTokens: number;
  apiKeyHeader?: 'authorization' | 'api-key' | undefined;
  thinking?: 'enabled' | 'disabled' | undefined;
  apiKey?: string | undefined;
  /**
   * 额外静态请求头，例如内部 LLM adapter 的 X-env / X-Agent-Id / X-Session-Key /
   * X-Run-Id / X-Session-Id / Cookie；与认证头合并，同名时以这里为准。
   */
  headers?: Record<string, string> | undefined;
}
export interface SettingsLlmConfiguration {
  provider: 'model-settings';
  /** Omitted reference follows the Agent Runtime model selected in settings. */
  model?: string;
  /** Exactly one saved custom configuration or account model provider. No credentials. */
  configurationId?: string;
  accountProviderId?: string;
  timeoutMs: number;
  maxOutputTokens: number;
}
export type GraphLlmConfiguration = CompatibleLlmConfiguration | SettingsLlmConfiguration;
/** Host-owned model settings transport; pure text inference, no Agent tools or conversation. */
export type MemoryModelCompletion = (
  context: RequestContext,
  input: SettingsLlmConfiguration & {
    prompt: string;
    signal: AbortSignal;
    namespace?: string;
  },
) => Promise<string>;
export interface MemoryConfiguration {
  enabled: boolean;
  chunking: Required<ChunkingOptions>;
  embedding?: EmbeddingConfiguration;
  graph: { enabled: boolean; llm?: GraphLlmConfiguration; maxHops: 1 | 2 };
  rerank?: {
    /** Internal evaluation control; product configuration requires true. */
    enabled?: boolean;
    maxCandidates: number;
    maxContentChars: number;
  };
  retrieval: {
    candidateMultiplier: number;
    maxCandidatesPerChannel: number;
    maxChunksPerMemory: number;
    /** Default true; preserve source data while suppressing empty fragments and directory noise. */
    noiseFilter?: boolean;
    /** Explicit cosine floor for chunk and fact vectors. Omission uses the retrieval defaults. */
    minVectorScore?: number | undefined;
  };
}
export interface EmbeddingProvider {
  readonly provider: EmbeddingConfiguration['provider'];
  readonly model: string;
  readonly dimensions: number;
  readonly profile: string;
  embedQuery(query: string, context?: RequestContext): Promise<readonly number[]>;
  /** Use one vector when it fits, or embed the complete query in ordered, bounded segments. */
  embedQuerySegments?(
    query: string,
    context?: RequestContext,
  ): Promise<readonly (readonly number[])[]>;
  embedDocuments(
    chunks: readonly StoredMemoryChunk[],
    title?: string,
    context?: RequestContext,
  ): Promise<NonNullable<MemoryJobResult['vectors']>>;
  /** Short passages such as fact statements; one vector each, rejected when over the input limit. */
  embedPassages(
    texts: readonly string[],
    context?: RequestContext,
  ): Promise<readonly (readonly number[])[]>;
  close(): Promise<void>;
}
/** An entity already in this Agent's graph, offered to extraction so new mentions can reuse it. */
export type KnownMemoryEntity = Pick<
  StoredMemoryFact['subject'],
  'key' | 'name' | 'type' | 'subtype' | 'identity'
>;
export interface GraphExtractor {
  readonly profile: string;
  extract(
    job: MemoryIndexJob,
    input?: { knownEntities?: readonly KnownMemoryEntity[] },
  ): Promise<readonly StoredMemoryFact[]>;
  extractBatch?(
    jobs: readonly MemoryIndexJob[],
    input?: { knownEntities?: readonly KnownMemoryEntity[] },
  ): Promise<ReadonlyMap<string, readonly StoredMemoryFact[] | Error>>;
  /** One JSON answer from the same graph model, used by maintenance reviews. */
  request(context: RequestContext, prompt: string, signal: AbortSignal): Promise<unknown>;
  close(): Promise<void>;
}
export interface MemoryRerankCandidate {
  id: string;
  snippets: readonly {
    memoryId: string;
    type: string | null;
    /** Evidence reliability, separate from the reranker's relevance estimate. */
    evidenceConfidence?: number;
    title?: string;
    headingPath: readonly string[];
    content: string;
  }[];
}
export interface MemoryRelevanceAssessment {
  id: string;
  /** Reported P(relevant), or confidence of an explicitly relevant choice. Not factual certainty. */
  confidence?: number;
}
export interface MemoryReranker {
  readonly model?: string;
  assess?(
    context: RequestContext,
    input: { query: string; context?: string; candidates: readonly MemoryRerankCandidate[] },
  ): Promise<readonly MemoryRelevanceAssessment[]>;
  readonly profile: string;
  select(
    context: RequestContext,
    input: { query: string; context?: string; candidates: readonly MemoryRerankCandidate[] },
  ): Promise<readonly string[]>;
  close(): Promise<void>;
}
