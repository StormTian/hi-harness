import { z } from 'zod';
import type { RequestContext, Page, PageQuery } from '@hi-harness/contracts';
import { SourceConversationSchema } from '@hi-harness/contracts';

const time = z.iso.datetime({ offset: true });
export const sourceSchema = z.strictObject({
  sourceId: z.string().min(1),
  sourceTime: time,
  receivedAt: time,
  timezone: z.string().min(1).nullable(),
  text: z.string(),
  role: z.enum(['user', 'assistant', 'event', 'tool']),
  conversationId: z.string().optional(),
  goalId: z.string().optional(),
  sourceConversation: SourceConversationSchema.optional(),
  harness: z.string().optional(),
  workspace: z.string().optional(),
  sandbox: z.string().optional(),
  outcome: z.string().optional(),
  origin: z.enum(['event', 'session', 'platform']).optional(),
  sourceRef: z.string().optional(),
  /** Set by the conversation host for direct user messages. */
  preferenceEligible: z.boolean().optional(),
});
export const inputSchema = z.strictObject({
  environment: z.strictObject({
    now: time,
    timezone: z.string().min(1),
    user: z.string(),
    goals: z.array(z.string()),
    userPreferences: z.string().optional(),
    enterpriseContext: z.string().optional(),
  }),
  events: z.array(sourceSchema),
  sessions: z.array(
    z.strictObject({
      conversationId: z.string().min(1),
      messages: z.array(sourceSchema),
      /** Optional read-only prior turns before this incremental batch for disambiguation only. */
      contextMessages: z.array(sourceSchema).optional(),
    }),
  ),
});
export const candidateSchema = z.strictObject({
  type: z.enum(['observation', 'experience', 'reflection', 'user']),
  title: z.string().min(1).max(300),
  content: z.string().min(1).max(12000),
  evidence: z
    .array(z.strictObject({ sourceId: z.string().min(1), quote: z.string().min(1) }))
    .min(1),
  certainty: z.enum(['reported', 'confirmed', 'inferred']),
  confidence: z.number().min(0).max(1).optional(),
  applicability: z.enum(['user', 'workspace', 'session']),
  preferenceScope: z.enum(['general', 'situational']).nullish(),
  originalTime: z.string().nullable(),
  occurredAt: time.nullable(),
  validFrom: time.nullable(),
  validTo: time.nullable(),
  uncertainty: z.string().nullable(),
});
export const resultSchema = z.strictObject({
  memories: z.array(candidateSchema.extend({ key: z.string().min(1).max(100) })).max(200),
  supersede: z
    .array(
      z.strictObject({
        previousId: z.string(),
        replacementKey: z.string(),
        reason: z.string().min(1),
      }),
    )
    .max(200),
  conflicts: z
    .array(z.strictObject({ memoryIds: z.array(z.string()).min(2), reason: z.string().min(1) }))
    .max(200),
  promote: z.array(z.string()).max(50),
});
export type MemorySource = z.infer<typeof sourceSchema>;
export type MemoryInput = z.infer<typeof inputSchema>;
export type MemoryCandidate = z.infer<typeof candidateSchema>;
export interface MemoryDocument extends MemoryCandidate {
  memoryId: string;
  batchId: string;
  createdAt: string;
  updatedAt?: string;
  /** memory-compress 是 Agent 生成；user 是端上人工创建或编辑过的条目。 */
  origin: 'memory-compress' | 'user';
  sources: MemorySource[];
  review?: { conflictsWith: string[]; promoted: boolean };
  importance?: MemoryImportance;
  initialConfidence?: number;
  description?: string;
  global?: boolean;
  occurDate?: string | null;
  validToDate?: string | null;
  updateTime?: string;
  profileReason?: string;
  automaticPreference?: AutomaticPreference;
  /** Literal subject of a reusable check in the user's own words. */
  checkScope?: string;
  changes?: { at: string; previousTitle: string; previousContent: string }[];
}
export function isMemoryRecallEligible(record: MemoryDocument): boolean {
  return record.origin === 'user' || record.evidence.length > 0;
}

/** 存储记录附带的乐观并发版本；update/remove 按它做 CAS。 */
export interface MemoryRecord extends MemoryDocument {
  revision: number;
  wikiPending?: true;
}
export type MemoryType = MemoryCandidate['type'];
/** 按创建时间倒序的关键词检索；cursor 是结果集内的偏移量。 */
export type MemorySearchResult = Page<MemoryRecord> & {
  total: number;
  typeCounts?: Record<MemoryType, number>;
};
/** 端上人工创建的输入；没有对话原文，因此不带 evidence 与来源时间。 */
export const manualSchema = z.strictObject({
  type: candidateSchema.shape.type,
  title: z.string().min(1).max(300),
  content: z.string().min(1).max(12000),
  certainty: candidateSchema.shape.certainty.optional(),
  applicability: candidateSchema.shape.applicability.optional(),
  uncertainty: z.string().nullable().optional(),
});
export type MemoryManualInput = z.infer<typeof manualSchema>;
/** 人工可编辑的字段；溯源（evidence/sources/batchId/createdAt）不可改。 */
export interface MemoryPatch {
  title?: string;
  content?: string;
  certainty?: MemoryCandidate['certainty'];
  applicability?: MemoryCandidate['applicability'];
  uncertainty?: string | null;
}
/** OpenAI 兼容 embeddings 接口配置；apiKeyEnv 指向运行环境的密钥变量名。 */
export interface MemoryEmbeddingConfig {
  endpoint: string;
  model: string;
  apiKeyEnv: string;
  /** Resolved in-memory credential from the runtime configuration. */
  apiKey?: string;
  timeoutMs?: number;
}
export interface MemoryRequest {
  systemPrompt: string;
  environment: MemoryInput['environment'];
  events: MemorySource[];
  sessions: MemorySource[];
  /** Read-only prior turns before this incremental session batch (background only, never citable as evidence). */
  sessionContext?: MemorySource[];
  outputSchema: Record<string, unknown>;
  existingContext?: MemoryExistingContext;
  globalMemories?: {
    memory_path: string;
    title: string;
    content: string;
    type: MemoryType;
    confidence?: number | undefined;
  }[];
  /** Optional second-pass adjudication for one new candidate and its similar live memories. */
  adjudication?: {
    candidate: MemoryCandidate & { key: string };
    similar: MemoryRecord[];
    /** Visible preference/interest summaries retain their explicit vs inferred classification. */
    userContext?: Pick<MemoryDocument, 'type' | 'certainty' | 'content'>[];
  };
}

export const importanceSchema = z.strictObject({
  relevance: z.number().int().min(0).max(40),
  usefulness: z.number().int().min(0).max(40),
  reason: z.string().min(1).max(1000),
});
export type MemoryImportance = z.infer<typeof importanceSchema> & { value: number };

const preferenceAssessmentSchema = z.strictObject({
  confidence: z.enum(['high', 'medium', 'low']),
  scope: z.enum(['general', 'task', 'project']),
  label: z.string().min(1).max(80).nullable(),
  quote: z.string().min(1).max(300).nullable(),
  sourceIds: z.array(z.string().min(1)).max(8),
  counterEvidence: z.string().min(1).max(300).nullable(),
});
export type PreferenceAssessment = z.infer<typeof preferenceAssessmentSchema>;
export interface AutomaticPreference {
  confidence: 'high' | 'medium';
  scope: 'general' | 'task' | 'project';
  label: string | null;
  task?: string;
}
export const adjudicationResultSchema = z.strictObject({
  decision: z.enum(['keep', 'skip', 'merge', 'supersede', 'conflict']),
  importance: importanceSchema.nullable().optional(),
  relation: z
    .enum(['new', 'repeat', 'support', 'refine', 'contradict', 'correct', 'forget'])
    .optional(),
  strength: z.number().min(0).max(1).optional(),
  revisedContent: candidateSchema.shape.content.nullable().optional(),
  previousId: z.string().nullable(),
  conflictMemoryIds: z.array(z.string()).max(5),
  reason: z.string().min(1).max(1000),
  preference: preferenceAssessmentSchema.nullable().optional(),
  profileEvidence: z
    .strictObject({
      conditions: z.string().min(1).max(300),
      alternativeExplanation: z.string().min(1).max(300),
      counterEvidence: z.string().min(1).max(300).nullable(),
      independentSourceIds: z.array(z.string()).min(1).max(8),
    })
    .nullable()
    .optional(),
  /** Complete first-person narrative for an in-place update of the same experience. */
  mergedExperience: candidateSchema
    .pick({ title: true, content: true, uncertainty: true })
    .extend({ certainty: z.enum(['reported', 'confirmed']) })
    .nullable(),
});
export type MemoryAdjudicationResult = z.infer<typeof adjudicationResultSchema>;
export interface PreparedBatch {
  batchId: string;
  request: MemoryRequest;
  /** Local input token estimate including any adapter-specific reserve. */
  inputTokenUpperBound: number;
  sources: MemorySource[];
}
export interface MemoryModel {
  model: string;
  contextWindow: number;
  /** Extra instructions and protocol framing injected by the model adapter. */
  inputTokenReserve?: number;
  /** context 是请求作用域，模型设置类实现按它解析凭据与配置。 */
  generate(
    context: RequestContext,
    request: MemoryRequest,
    options?: { signal?: AbortSignal },
  ): Promise<{
    output: unknown;
    inputTokens?: number;
    outputTokens?: number;
    cachedInputTokens?: number;
    threadId?: string;
  }>;
}
export interface MemoryService {
  profileEntries(
    context: RequestContext,
    profile: string,
  ): Promise<Array<{ memoryId: string; title: string; summary: string }>>;
  flushProfileProjections(context: RequestContext, allowOrganization?: boolean): Promise<void>;
  /** Direct Main inputs, current personal checks and confirmed external observations. */
  recentFollowupSources(
    context: RequestContext,
    conversationId: string,
  ): Promise<
    readonly {
      sourceId: string;
      text: string;
      createdAt: string;
      memoryId?: string;
      checkScope?: string;
    }[]
  >;
  scopedPreferences(
    context: RequestContext,
    triggerText: string,
  ): Promise<{ memoryId: string; title: string; content: string }[]>;

  generate(
    context: RequestContext,
    input: unknown,
    options?: { signal?: AbortSignal },
  ): Promise<{
    batches: number;
    created: number;
    reused: number;
    updated?: number;
    filtered: number;
  }>;
  search(
    context: RequestContext,
    query: PageQuery & { text?: string; type?: MemoryType },
  ): Promise<MemorySearchResult>;
  get(context: RequestContext, memoryId: string): Promise<MemoryRecord>;
  /** Memories whose evidence references the given original source (message or event). */
  bySource(context: RequestContext, sourceId: string): Promise<MemoryDocument[]>;
  /** 人工创建一条记忆并落库、写 wiki、同步向量。 */
  create(
    context: RequestContext,
    input: MemoryManualInput,
    options?: { operationId: string },
  ): Promise<MemoryRecord>;
  /** 人工编辑标题/正文等字段；已晋升条目会同步重写 USER.md 自动维护区。 */
  update(
    context: RequestContext,
    memoryId: string,
    expectedRevision: number | null,
    patch: MemoryPatch,
  ): Promise<MemoryRecord>;
  /** 人工删除：文档与 wiki 文件移除、状态机标记 removed、向量删除。 */
  remove(context: RequestContext, memoryId: string, expectedRevision: number | null): Promise<void>;
  /** 向量相似检索；未配置 embeddings 时返回空结果并标记 unavailable 由调用方处理。 */
  similar(
    context: RequestContext,
    text: string,
    limit?: number,
    type?: MemoryType,
  ): Promise<MemoryRecord[]>;
}

export interface MemoryExistingContext {
  memories: MemoryDocument[];
  superseded: Record<string, string>;
  conflicts: { memoryIds: string[]; reason: string }[];
  promotedIds: string[];
  user: string;
  promotionEnabled: boolean;
  /** Bounded original user messages for cross-conversation inference, not long-term memories. */
  attentionSources?: MemorySource[];
  ignoreSources?: string[];
}

export interface MemoryGenerationC4aTrace {
  stage: 'C4a';
  batchId: string;
  preRecallMode: 'keyword' | 'hybrid';
  preRecallLimit: number;
  query: string;
  preRecallIds: string[];
  snapshotPoolSize: number;
  snapshotMemoryIds: string[];
  compactedMemoryIds: string[];
  compactedBytes: number;
  compactedElapsedMs: number;
  droppedByBudgetCount: number;
  hasForgetting: boolean;
  sourceIds: string[];
}

export interface MemoryGenerationC4bTargetTrace {
  targetMemoryId: string;
  relation: 'conflict' | 'merge' | 'contradict' | 'correct' | 'support' | 'forget';
  priorConfidence: number | null;
  afterConfidence: number | null;
  deletedByThreshold: boolean;
  isNewer: boolean;
  obsolete: boolean;
}

export interface MemoryGenerationC4bTrace {
  stage: 'C4b';
  batchId: string;
  candidateKey: string;
  opType: 'add' | 'edit' | 'delete' | 'keep' | 'merge' | 'supersede' | 'conflict' | 'skip';
  memoryType?: MemoryType;
  title?: string;
  content?: string;
  evidence?: { sourceId: string; quote: string }[];
  editTarget?: string | null;
  createdMemoryId?: string | null;
  targetResults: MemoryGenerationC4bTargetTrace[];
  deletedIds: string[];
}

export type MemoryGenerationTraceEvent = MemoryGenerationC4aTrace | MemoryGenerationC4bTrace;
