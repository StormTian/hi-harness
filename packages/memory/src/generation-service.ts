import type { ModelUsageService } from '@hi-harness/model-usage';
import {
  readOptionalTextFile,
  removePrivateFile,
  updatePrivateTextFile,
  writePrivateTextFile,
} from '@hi-harness/fs';
import { ApplicationError, type EventRecord, type RequestContext } from '@hi-harness/contracts';
import { createLogger } from '@hi-harness/observability';
import { createPromptService } from '@hi-harness/prompts';
import { randomUUID } from 'node:crypto';
import { dirname, join, relative, resolve as resolvePath, sep } from 'node:path';
import { performance } from 'node:perf_hooks';
import { z } from 'zod';
import type { StorageService, StorageTransaction, StoredRecord } from '@hi-harness/storage';
import { tokenizeMemoryText } from './chunking.js';
import {
  manualSchema,
  adjudicationResultSchema,
  isMemoryRecallEligible,
  type MemoryImportance,
  candidateSchema,
  inputSchema,
  resultSchema,
  type MemoryDocument,
  type MemoryCandidate,
  type MemoryEmbeddingConfig,
  type MemoryGenerationC4bTargetTrace,
  type MemoryGenerationTraceEvent,
  type MemoryManualInput,
  type MemoryModel,
  type MemoryPatch,
  type MemoryRecord,
  type MemoryType,
  type MemoryRequest,
  type MemorySource,
  type MemoryService,
  type MemoryExistingContext,
  type MemoryAdjudicationResult,
} from './generation-api.js';
import {
  automaticPreferenceTarget,
  evaluatePreference,
  preferenceApplies,
  preferenceFacet,
  preferenceIdentity,
  shortLivedPreference,
  samePreferenceText,
  type EvaluatedPreference,
} from './preference-policy.js';
import {
  conflictDeletionThreshold,
  initialConfidence,
  updateConfidence,
  independentSources,
  untrustedMaxConfidence,
} from './confidence.js';
import { parseOperations, planOperation, wikiFileName } from './generation-operations.js';
import { forgetSubject, planForgetting } from './generation-forget.js';
import { groundQuote } from './generation-evidence.js';
import type { MemoryGenerationProjection } from './generation-projection.js';
import { prepareMemoryBatches, fingerprint, memoryOrganizerVersion } from './prepare.js';
import { estimateMemoryInputTokens, memoryInputBudget } from './generation-request.js';
import {
  createMemoryEmbedder,
  createLocalMemoryEmbedder,
  deleteMemoryEmbedding,
  searchMemorySimilarity,
  upsertMemoryEmbedding,
  type MemoryEmbedder,
} from './generation-embedding.js';

interface MemoryState {
  superseded: Record<string, string>;
  conflicts: { memoryIds: string[]; reason: string }[];
  promotedIds: string[];
  // Global eligibility is independent of which links fit in the last published index.
  residentIds?: string[];
  globalIndexDirty?: boolean;
  globalIndexAttemptAt?: number;
  scopedPreferenceIds?: string[];
  forgottenAutomaticPreferences?: Record<string, string>;
  /** 人工删除的条目；键为 memoryId，值为删除时间。 */
  removed: Record<string, string>;
  managedText: string;
  attentionSources?: MemorySource[];
  retiredPreferenceEvidence?: string[];
  retiredPreferenceSources?: string[];
  pending?: { batchId: string; file: string; before: string; after: string };
}
const emptyState = (): MemoryState => ({
  superseded: {},
  conflicts: [],
  promotedIds: [],
  removed: {},
  managedText: '',
});
function retirePreferenceEvidence(state: MemoryState, memory: MemoryDocument) {
  if (memory.type !== 'user' && memory.type !== 'reflection') return;
  state.retiredPreferenceSources = [
    ...new Set([
      ...(state.retiredPreferenceSources ?? []),
      ...memory.evidence.map(({ sourceId }) => sourceId),
    ]),
  ];
  state.retiredPreferenceEvidence = [
    ...new Set([
      ...(state.retiredPreferenceEvidence ?? []),
      ...memory.evidence.map((ref) => fingerprint([ref.sourceId, ref.quote])),
    ]),
  ];
}
const wikiPending = 'memory-wiki-pending';

function corePreferenceText(entry: MemoryDocument | undefined) {
  if (entry?.certainty === 'inferred' && entry.profileReason)
    return `（推断，当前要求优先）${entry.content}`;
  return entry?.content;
}

const begin = '<!-- hh-memory:start -->';
const end = '<!-- hh-memory:end -->';
const existingContextMaxBytes = 48_000;
const globalIndexIntervalMs = 12 * 60 * 60 * 1000;
const managedCharacterBudget = 5000;
function residentIds(state: MemoryState) {
  return state.residentIds ?? state.promotedIds;
}
const manualMetadataSchema = candidateSchema
  .pick({ certainty: true, applicability: true, uncertainty: true })
  .extend({ uncertainty: z.string().max(2000).nullable() });

/** Keep raw user signals even when a query produces no long-term memory. */
function recentUserSources(sources: readonly MemorySource[]): MemorySource[] {
  const unique = new Map<string, MemorySource>();
  for (const source of sources) {
    if (
      source.role === 'user' &&
      (source.origin === undefined || source.origin === 'session') &&
      source.conversationId
    ) {
      const previous = unique.get(source.sourceId);
      if (previous && fingerprint(previous) !== fingerprint(source))
        throw new Error('memory_conflicting_source_id');
      unique.set(source.sourceId, source);
    }
  }
  const selected: MemorySource[] = [];
  let bytes = 0;
  for (const source of [...unique.values()].sort(
    (a, b) => Date.parse(b.sourceTime) - Date.parse(a.sourceTime),
  )) {
    const size = Buffer.byteLength(JSON.stringify(source), 'utf8');
    if (bytes + size > 16_000) continue;
    selected.push(source);
    bytes += size;
    if (selected.length === 40) break;
  }
  return selected;
}

/** Mixed evidence can carry private or Goal-only context into an otherwise public fact. */
function followupSource(
  memory: MemoryDocument,
  state: MemoryState,
  now: number,
  direct: (source: MemorySource) => boolean,
) {
  const reliableConfirmed =
    memory.certainty === 'confirmed' &&
    (memory.confidence === undefined || memory.confidence >= 0.8);
  const reliableEventObservation =
    memory.type === 'observation' &&
    memory.certainty === 'reported' &&
    memory.confidence !== undefined &&
    memory.confidence >= untrustedMaxConfidence;
  if (
    (memory.type !== 'observation' && memory.type !== 'user') ||
    memory.origin !== 'memory-compress' ||
    memory.applicability !== 'user' ||
    (!reliableConfirmed && !reliableEventObservation) ||
    memory.uncertainty ||
    (memory.validFrom && Date.parse(memory.validFrom) > now) ||
    (memory.validTo && Date.parse(memory.validTo) <= now) ||
    state.removed[memory.memoryId] ||
    state.superseded[memory.memoryId] ||
    state.conflicts.some(({ memoryIds }) => memoryIds.includes(memory.memoryId)) ||
    !memory.sources.every((source) =>
      memory.type === 'user'
        ? direct(source) && source.sourceId.startsWith('message:')
        : source.role === 'event' &&
          source.origin === 'event' &&
          source.sourceId.startsWith('event:') &&
          !source.goalId &&
          !source.conversationId &&
          source.sourceConversation?.kind !== 'direct',
    )
  )
    return;

  let last: MemorySource | undefined;
  for (const { sourceId, quote } of memory.evidence) {
    const source = memory.sources.find((item) => item.sourceId === sourceId);
    if (!source || !quote.trim()) return;
    if (!last || Date.parse(source.sourceTime) > Date.parse(last.sourceTime)) last = source;
  }
  return last;
}

function extractInputQueryText(input: unknown): string {
  if (input && typeof input === 'object') {
    const record = input as {
      events?: { text?: unknown }[];
      sessions?: { messages?: { text?: unknown }[] }[];
    };
    const parts: string[] = [];
    for (const session of record.sessions ?? []) {
      for (const message of session.messages ?? []) {
        if (typeof message.text === 'string' && message.text.trim()) parts.push(message.text);
      }
    }
    for (const event of record.events ?? []) {
      if (typeof event.text === 'string' && event.text.trim()) parts.push(event.text);
    }
    if (parts.length > 0) return parts.join('\n');
  }
  return JSON.stringify(input);
}

function buildFilteredExistingContext(
  existing: MemoryExistingContext,
  memories: MemoryDocument[],
): MemoryExistingContext {
  const selected = new Set(memories.map((memory) => memory.memoryId));
  return {
    memories,
    superseded: Object.fromEntries(
      Object.entries(existing.superseded).filter(
        ([id, replacement]) => selected.has(id) && selected.has(replacement),
      ),
    ),
    conflicts: existing.conflicts.filter((conflict) =>
      conflict.memoryIds.every((id) => selected.has(id)),
    ),
    promotedIds: existing.promotedIds.filter((id) => selected.has(id)),
    user: existing.user,
    promotionEnabled: existing.promotionEnabled,
    attentionSources: existing.attentionSources ?? [],
    ignoreSources: existing.ignoreSources ?? [],
  };
}

function compactExistingContextWithStats(
  existing: MemoryExistingContext,
  input: unknown,
  resident: readonly string[],
  relatedIds: readonly string[] = [],
) {
  const startedAt = performance.now();
  const initialBytes = Buffer.byteLength(JSON.stringify(existing), 'utf8');
  if (initialBytes <= existingContextMaxBytes) {
    return {
      context: existing,
      compactedBytes: initialBytes,
      elapsedMs: performance.now() - startedAt,
      droppedCount: 0,
    };
  }
  const terms = new Set(tokenizeMemoryText(extractInputQueryText(input)));
  const relatedRank = new Map(relatedIds.map((id, rank) => [id, rank]));
  const scored = existing.memories
    .map((memory, index) => {
      const docTerms = new Set(tokenizeMemoryText(`${memory.title}\n${memory.content}`));
      let matches = 0;
      for (const term of terms) if (docTerms.has(term)) matches++;
      const lexicalScore = terms.size > 0 ? matches / Math.sqrt(Math.max(1, docTerms.size)) : 0;
      const rank = relatedRank.get(memory.memoryId);
      const relatedScore = rank !== undefined ? 1000 / (10 + rank) : 0;
      return { memory, index, score: relatedScore + lexicalScore };
    })
    .sort(
      (a, b) =>
        b.score - a.score ||
        b.memory.createdAt.localeCompare(a.memory.createdAt) ||
        a.index - b.index,
    );
  const residentSet = new Set(resident);
  // Only resident links have priority. The global pool can grow beyond the context budget.
  const memories: MemoryDocument[] = existing.memories.filter((m) => residentSet.has(m.memoryId));
  const memoryBytes = new Map(
    existing.memories.map((m) => [m.memoryId, Buffer.byteLength(JSON.stringify(m), 'utf8') + 1]),
  );
  let approxBytes =
    Buffer.byteLength(JSON.stringify(buildFilteredExistingContext(existing, [])), 'utf8') +
    memories.reduce((sum, m) => sum + (memoryBytes.get(m.memoryId) ?? 0), 0);
  // Reserve headroom for relational metadata unlocked as memories are added, verifying exact size near the limit.
  const relationalSlack = 512;
  for (const candidate of scored) {
    if (residentSet.has(candidate.memory.memoryId)) continue;
    const itemBytes = memoryBytes.get(candidate.memory.memoryId) ?? 0;
    if (approxBytes + itemBytes + relationalSlack <= existingContextMaxBytes) {
      memories.push(candidate.memory);
      approxBytes += itemBytes;
      continue;
    }
    const next = [...memories, candidate.memory];
    const exactBytes = Buffer.byteLength(
      JSON.stringify(buildFilteredExistingContext(existing, next)),
      'utf8',
    );
    if (exactBytes > existingContextMaxBytes) {
      if (existingContextMaxBytes - approxBytes < 200) break;
      continue;
    }
    memories.push(candidate.memory);
    approxBytes = exactBytes;
  }
  const context = buildFilteredExistingContext(existing, memories);
  const compactedBytes = Buffer.byteLength(JSON.stringify(context), 'utf8');
  return {
    context,
    compactedBytes,
    elapsedMs: performance.now() - startedAt,
    droppedCount: Math.max(0, existing.memories.length - memories.length),
  };
}

function splitPreRecallClauses(text: string): string[] {
  const seen = new Set<string>();
  const clauses: string[] = [];
  const parts = text
    .split(/\r?\n+|(?<=[.!?。！？])\s+/)
    .map((part) => Array.from(part.trim()).slice(0, 360).join(''))
    .filter((part) => part.length >= 3);
  for (const part of parts) {
    if (seen.has(part)) continue;
    seen.add(part);
    clauses.push(part);
  }
  return clauses;
}

/** Pick evenly-spaced items across [0, items.length - 1], preserving first and last. */
function pickEvenly<T>(items: readonly T[], limit: number): T[] {
  if (limit <= 0 || items.length === 0) return [];
  if (items.length <= limit) return [...items];
  if (limit === 1) return [items[items.length - 1]!];
  const picked: T[] = [];
  for (let i = 0; i < limit; i++) {
    const idx = Math.round((i * (items.length - 1)) / (limit - 1));
    picked.push(items[idx]!);
  }
  return picked;
}

/** Interleave per-group clause lists round-robin up to limit with global deduplication. */
function interleaveClauses(lists: readonly (readonly string[])[], limit: number): string[] {
  if (limit <= 0 || lists.length === 0) return [];
  const selected = lists.length > limit ? pickEvenly(lists, limit) : lists;
  const merged: string[] = [];
  const seen = new Set<string>();
  const maxLen = Math.max(0, ...selected.map((list) => list.length));
  for (let rank = 0; rank < maxLen && merged.length < limit; rank++) {
    for (const list of selected) {
      const clause = list[rank];
      if (!clause || seen.has(clause)) continue;
      seen.add(clause);
      merged.push(clause);
      if (merged.length >= limit) break;
    }
  }
  return merged;
}

function groupBatchSessions(
  messages: readonly MemorySource[],
  contextMessages?: readonly MemorySource[],
): { messages: MemorySource[]; contextMessages?: MemorySource[] }[] {
  const byConversation = new Map<string, MemorySource[]>();
  for (const message of messages) {
    const key = message.conversationId ?? '';
    const list = byConversation.get(key) ?? [];
    list.push(message);
    byConversation.set(key, list);
  }
  const contextByConversation = new Map<string, MemorySource[]>();
  for (const message of contextMessages ?? []) {
    const key = message.conversationId ?? '';
    const list = contextByConversation.get(key) ?? [];
    list.push(message);
    contextByConversation.set(key, list);
  }
  return [...byConversation.entries()].map(([key, group]) => {
    const ctx = contextByConversation.get(key);
    return ctx?.length ? { messages: group, contextMessages: ctx } : { messages: group };
  });
}

/** Split all incremental user turns and admitted events into balanced clauses for per-clause pre-recall. */
export function extractPreRecallClauses(
  sessions: readonly { messages: readonly MemorySource[] }[],
  events: readonly MemorySource[],
  maxClauses = 24,
): string[] {
  if (maxClauses <= 0) return [];
  const rawSessionTurnLists: string[][][] = [];
  for (const session of sessions) {
    const turnLists = session.messages
      .filter(({ role }) => role === 'user')
      .map((message) => splitPreRecallClauses(message.text))
      .filter((clauses) => clauses.length > 0);
    if (turnLists.length > 0) rawSessionTurnLists.push(turnLists);
  }
  const eventGroups = events
    .map((event) => splitPreRecallClauses(event.text))
    .filter((clauses) => clauses.length > 0);
  const totalGroups = rawSessionTurnLists.length + eventGroups.length;
  if (totalGroups === 0) return [];

  const perGroupShare = Math.max(1, Math.ceil(maxClauses / totalGroups));
  const sessionGroups = rawSessionTurnLists.map((turnLists) => {
    const bounded = turnLists.length > maxClauses ? pickEvenly(turnLists, maxClauses) : turnLists;
    if (bounded.length <= perGroupShare) {
      return interleaveClauses(bounded, maxClauses);
    }
    const prioritized = pickEvenly(bounded, perGroupShare);
    const prioritizedSet = new Set(prioritized);
    const ordered = [...prioritized, ...bounded.filter((list) => !prioritizedSet.has(list))];
    return interleaveClauses(ordered, maxClauses);
  });

  return interleaveClauses([...sessionGroups, ...eventGroups], maxClauses);
}

/** Interleave per-clause recall lists round-robin so no single noisy clause crowds out others. */
export function roundRobinMergeIds(lists: readonly (readonly string[])[], limit: number): string[] {
  if (limit <= 0 || lists.length === 0) return [];
  const merged: string[] = [];
  const seen = new Set<string>();
  const maxLen = Math.max(0, ...lists.map((list) => list.length));
  for (let rank = 0; rank < maxLen && merged.length < limit; rank++) {
    for (const list of lists) {
      const id = list[rank];
      if (!id || seen.has(id)) continue;
      seen.add(id);
      merged.push(id);
      if (merged.length >= limit) break;
    }
  }
  return merged;
}

export function compactExistingContext(
  existing: MemoryExistingContext,
  input: unknown,
  resident: readonly string[],
  relatedIds: readonly string[] = [],
): MemoryExistingContext {
  return compactExistingContextWithStats(existing, input, resident, relatedIds).context;
}
function importanceValue(relevance: number, usefulness: number): number {
  return Math.round(((relevance + usefulness) * 100) / 80);
}

function withValueOnlyImportance<T extends MemoryDocument>(record: T): T {
  if (!record.importance) return record;
  const { relevance, usefulness, reason } = record.importance;
  return {
    ...record,
    importance: { relevance, usefulness, value: importanceValue(relevance, usefulness), reason },
  };
}

async function documents(tx: StorageTransaction, versions?: Map<string, number>) {
  const items: MemoryDocument[] = [];
  let cursor: string | undefined;
  do {
    const page = await tx.list<MemoryDocument>('memory-documents', {
      limit: 200,
      ...(cursor ? { cursor } : {}),
    });
    for (const record of page.items) {
      versions?.set(record.id, record.revision);
      items.push(withValueOnlyImportance(record.value));
    }
    cursor = page.nextCursor;
  } while (cursor);
  return items;
}

function adjudicationSources(sources: readonly MemorySource[]) {
  const isEvent = (source: MemorySource) =>
    source.origin === 'event' ||
    ('kind' in source && (source as MemorySource & { kind?: string }).kind === 'event');
  const events = sources.filter(isEvent);
  const messages = sources.filter((source) => !isEvent(source));
  return {
    events,
    sessions: messages,
  } satisfies Pick<MemoryRequest, 'events' | 'sessions'>;
}

async function adjudicateCandidate(
  model: MemoryModel,
  context: RequestContext,
  environment: MemoryRequest['environment'],
  sources: readonly MemorySource[],
  candidate: MemoryCandidate & { key: string },
  similar: MemoryRecord[],
  userContext: NonNullable<NonNullable<MemoryRequest['adjudication']>['userContext']>,
  signal?: AbortSignal,
): Promise<MemoryAdjudicationResult | undefined> {
  signal?.throwIfAborted();
  const prompt = await createPromptService().render({
    id: 'memory.adjudicate',
    version: '1.13.0',
    variables: {},
  });
  const { events, sessions } = adjudicationSources(sources);
  const request: MemoryRequest = {
    systemPrompt: prompt.text,
    environment,
    events,
    sessions,
    outputSchema: z.toJSONSchema(
      adjudicationResultSchema
        .omit({ profileEvidence: true, importance: true })
        // Keep the wire shape stable. Only these types can use the nested payloads.
        .extend({
          preference:
            candidate.type === 'user' ? adjudicationResultSchema.shape.preference : z.null(),
          mergedExperience:
            candidate.type === 'experience'
              ? adjudicationResultSchema.shape.mergedExperience
              : z.null(),
        })
        .required(),
    ) as Record<string, unknown>,
    adjudication: { candidate, similar, userContext },
  };
  const budget = memoryInputBudget(model.contextWindow) - (model.inputTokenReserve ?? 0);
  if (estimateMemoryInputTokens(request) > budget) return undefined;
  signal?.throwIfAborted();
  const generated = await model.generate(context, request, signal ? { signal } : undefined);
  const result = adjudicationResultSchema.parse(generated.output);
  const visible = new Set(similar.map((memory) => memory.memoryId));
  if (
    (result.previousId && !visible.has(result.previousId)) ||
    result.conflictMemoryIds.some((id) => !visible.has(id))
  )
    throw new Error('memory_adjudication_unknown_reference');
  return result;
}

export function createMemoryService(
  storage: StorageService,
  model: MemoryModel,
  options: {
    userFile?: string;
    wikiDir?: string;
    /** OpenAI 兼容 embeddings 配置；密钥缺失时向量同步整体禁用。 */
    embedding?: MemoryEmbeddingConfig;
    /** Runtime uses a deterministic local index when no remote embedding is configured. */
    localEmbedding?: boolean;
    usage?: Pick<ModelUsageService, 'observe'>;
    recallProjection?: MemoryGenerationProjection;
    preRecallMode?: 'keyword' | 'hybrid';
    preRecallLimit?: number;
    now?: () => number;
    onTrace?: (event: MemoryGenerationTraceEvent) => void;
  } = {},
): MemoryService {
  const log = createLogger('memory-service');
  const projection = options.recallProjection;
  const preRecallMode = options.preRecallMode ?? 'hybrid';
  const preRecallLimit = options.preRecallLimit ?? 12;
  const nowMs = options.now ?? Date.now;
  const embedder: MemoryEmbedder | null = projection
    ? null
    : options.embedding
      ? createMemoryEmbedder(options.embedding, process.env, options.usage)
      : options.localEmbedding
        ? createLocalMemoryEmbedder()
        : null;

  // The model only chooses an order. Paths, labels and confidences are always sourced from storage.
  async function organizeGlobalIndex(
    context: RequestContext,
    ids: string[],
    docs: Map<string, MemoryDocument>,
    now: string,
  ) {
    if (!ids.length) return ids;
    const byPath = new Map(ids.map((id) => [wikiFileName(id), id]));
    const schema = z.strictObject({ memory_paths: z.array(z.string()) });
    const prompt = await createPromptService().render({
      id: 'memory.global-index',
      version: '1.0.0',
      variables: {},
    });
    const request: MemoryRequest = {
      systemPrompt: prompt.text,
      environment: { now, timezone: 'UTC', user: '', goals: [] },
      sessions: [],
      events: [],
      outputSchema: z.toJSONSchema(schema),
      globalMemories: ids.map((id) => {
        const m = docs.get(id);
        if (!m) throw Error('memory_missing_global');
        return {
          memory_path: wikiFileName(id),
          title: m.title,
          content: m.description ?? m.content,
          type: m.type,
          confidence: m.confidence,
        };
      }),
    };
    try {
      if (
        estimateMemoryInputTokens(request) + (model.inputTokenReserve ?? 0) >
        memoryInputBudget(model.contextWindow)
      )
        throw Error('memory_index_over_budget');
      const { memory_paths: paths } = schema.parse((await model.generate(context, request)).output);
      if (
        paths.length !== ids.length ||
        new Set(paths).size !== ids.length ||
        paths.some((p) => !byPath.has(p))
      )
        throw Error('memory_invalid_index');
      return paths.map((p) => byPath.get(p)!);
    } catch {
      log.warn('memory_generation.global_index_fallback', { count: ids.length });
      return ids;
    }
  }

  async function manualMetadata(context: RequestContext, input: MemoryManualInput, now: string) {
    let inferred: z.infer<typeof manualMetadataSchema> | undefined;
    if (input.certainty === undefined || input.applicability === undefined) {
      const prompt = await createPromptService().render({
        id: 'memory.manual-metadata',
        version: '1.0.0',
        variables: {},
      });
      try {
        const generated = await model.generate(
          context,
          {
            systemPrompt: prompt.text,
            environment: { now, timezone: 'UTC', user: '', goals: [] },
            events: [],
            sessions: [
              {
                sourceId: 'manual-memory',
                sourceTime: now,
                receivedAt: now,
                timezone: null,
                role: 'user',
                text: JSON.stringify({
                  type: input.type,
                  title: input.title,
                  content: input.content,
                }),
              },
            ],
            outputSchema: z.toJSONSchema(manualMetadataSchema),
          },
          { signal: AbortSignal.timeout(12000) },
        );
        inferred = manualMetadataSchema.parse(generated.output);
      } catch {
        log.info('memory_manual.metadata_unavailable');
      }
    }
    return {
      certainty:
        input.type === 'reflection'
          ? ('inferred' as const)
          : (input.certainty ?? inferred?.certainty ?? 'reported'),
      applicability: input.applicability ?? inferred?.applicability ?? 'user',
      uncertainty:
        input.uncertainty === undefined ? (inferred?.uncertainty ?? null) : input.uncertainty,
    } satisfies z.infer<typeof manualMetadataSchema>;
  }

  async function flushProjection(context: RequestContext) {
    try {
      await projection?.flush(context);
    } catch (error) {
      // The generation transaction already committed; its projection remains queued to retry.
      log.error('memory_generation.projection_pending', { error });
    }
  }

  async function getRecords(
    context: RequestContext,
    ids: readonly string[],
  ): Promise<MemoryRecord[]> {
    return storage.transaction(context, async (tx) => {
      const state = (await tx.get<MemoryState>('memory-state', 'current'))?.value ?? emptyState();
      const records: MemoryRecord[] = [];
      for (const id of ids) {
        if (state.superseded[id] || state.removed[id]) continue;
        const record = await tx.get<MemoryDocument>('memory-documents', id);
        if (!record || !isMemoryRecallEligible(record.value)) continue;
        records.push({
          ...withValueOnlyImportance(record.value),
          revision: record.revision,
          ...((await tx.get(wikiPending, id)) ? { wikiPending: true } : {}),
          review: {
            conflictsWith: [
              ...new Set(
                state.conflicts
                  .filter((conflict) => conflict.memoryIds.includes(id))
                  .flatMap((conflict) => conflict.memoryIds.filter((other) => other !== id)),
              ),
            ],
            promoted: residentIds(state).includes(id) && !state.pending,
          },
        });
      }
      return records;
    });
  }

  async function recallRecords(
    context: RequestContext,
    query: string,
    limit: number,
    mode: 'keyword' | 'hybrid' = 'hybrid',
    type?: MemoryType,
    goalId?: string,
  ) {
    return getRecords(
      context,
      await projection!.recallIds(context, query, limit, mode, type, goalId),
    );
  }

  /** 向量同步失败只记日志，不阻断已提交的主操作。 */
  async function syncEmbeddings(context: RequestContext, entries: readonly MemoryDocument[]) {
    if (!embedder || entries.length === 0) return;
    log.info('memory_embedding.sync_started', {
      count: entries.length,
      model: embedder.model,
      memoryIds: entries.map((entry) => entry.memoryId),
    });
    for (const entry of entries) {
      try {
        if (!isMemoryRecallEligible(entry)) {
          await deleteMemoryEmbedding(storage, context, entry.memoryId);
          continue;
        }
        await upsertMemoryEmbedding(
          storage,
          context,
          embedder,
          entry.memoryId,
          `${entry.title}\n${entry.content}`,
        );
        log.info('memory_embedding.synced', {
          memoryId: entry.memoryId,
          model: embedder.model,
        });
      } catch (error) {
        log.error('memory_embedding_sync_failed', {
          code: 'unavailable',
          memoryId: entry.memoryId,
          error,
        });
      }
    }
  }

  /**
   * 依据 promotedIds 重算 USER.md 自动维护区并登记两阶段投影。
   * entryOf 提供各晋升条目的当前记录；baseManaged 是上一版维护区原文。
   */
  function projectUserFile(
    next: MemoryState,
    baseUser: string,
    baseManaged: string,
    entryOf: (id: string) => MemoryDocument | undefined,
    pendingBatchId: string,
    candidates = next.promotedIds,
  ) {
    const oldManaged = baseManaged;
    if (
      oldManaged
        ? !baseUser.includes(oldManaged) ||
          baseUser.indexOf(begin) !== baseUser.lastIndexOf(begin) ||
          baseUser.indexOf(end) !== baseUser.lastIndexOf(end)
        : baseUser.includes(begin) || baseUser.includes(end)
    )
      throw new Error('memory_user_section_changed');
    const entries = candidates.flatMap((id) => {
      const entry = entryOf(id);
      const text = corePreferenceText(entry);
      return text && entry ? [{ id, text, entry }] : [];
    });
    if (entries.some(({ text }) => text.includes(begin) || text.includes(end)))
      throw new Error('memory_invalid_managed_text');
    const sectionOf = (entry: MemoryDocument) => {
      if (!entry.global) return '';
      const label = `${entry.title}\n${entry.description ?? ''}`;
      if (/(?:邮箱|账号|账户|email|@)/iu.test(label) && !/(?:职责|责任|负责|跟进)/u.test(label))
        return '## 常用账号';
      if (
        entry.type === 'observation' ||
        /(?:职责|责任|负责|跟进|主R|仓库|\bPR\b|\bIssue\b)/iu.test(label)
      )
        return '## 身份与职责';
      if (entry.type === 'user') return '## 沟通与工作偏好';
      return '## 个人背景';
    };
    const sectionOrder = ['## 身份与职责', '## 常用账号', '## 沟通与工作偏好', '## 个人背景', ''];
    const items = entries.map(({ id, text, entry }) => {
      const source = resolvePath(options.userFile!);
      const path = options.wikiDir
        ? relative(dirname(source), resolvePath(options.wikiDir, wikiFileName(id)))
            .split(sep)
            .map(encodeURIComponent)
            .join('/')
        : undefined;
      if (entry.global) {
        const title = entry.title.replace(/[\[\]<>\r\n*]/g, ' ').trim();
        const summary = (entry.description ?? text)
          .replace(/[\r\n<>]/g, ' ')
          .replace(/[\[\]]/g, '')
          .trim();
        const note = entry.type === 'reflection' ? '（推断）' : '';
        const link = path ? `（[详情](<${path}>)）` : '';
        return { id, section: sectionOf(entry), line: `- **${title}**：${summary}${note}${link}` };
      }
      if (!path) return { id, section: '', line: `- ${text}` };
      const summary = text.trim().split(/\r?\n/, 1)[0]!;
      return { id, section: '', line: `- ${summary} [偏好 Wiki](<${path}>)` };
    });
    const orderedItems = sectionOrder.flatMap((section) =>
      items.filter((item) => item.section === section),
    );
    // Count delimiters, escaped wiki paths and separators. Never truncate a link or
    // reject an otherwise valid memory because the resident context is full.
    const prefix = baseUser && !baseUser.endsWith('\n') ? '\n' : '';
    const available = oldManaged
      ? 8000 - (baseUser.length - oldManaged.length)
      : 8000 - baseUser.length - prefix.length - 1;
    let managed = '';
    let currentSection = '';
    next.residentIds = [];
    for (const item of orderedItems) {
      const heading =
        item.section && item.section !== currentSection
          ? `${managed ? '\n' : ''}${item.section}\n\n`
          : '';
      const addition = `${heading}${item.line}\n`;
      const candidate = managed
        ? managed.slice(0, -end.length) + addition + end
        : [begin, addition + end].join('\n');
      if (candidate.length > available || Array.from(candidate).length > managedCharacterBudget)
        continue;
      managed = candidate;
      if (item.section) currentSection = item.section;
      next.residentIds.push(item.id);
    }
    const after = oldManaged
      ? baseUser.replace(oldManaged, () => managed)
      : managed
        ? baseUser + prefix + managed + '\n'
        : baseUser;
    next.managedText = managed;
    if (after === baseUser) return;
    next.pending = {
      batchId: pendingBatchId,
      file: options.userFile!,
      before: baseUser,
      after,
    };
  }
  async function refreshGlobalIndex(context: RequestContext) {
    if (!options.userFile) return;
    // Reserve before I/O. Services are recreated across sweeps and can race on the same scope.
    const job = await storage.transaction(context, async (tx) => {
      const record = await tx.get<MemoryState>('memory-state', 'current');
      if (!record || record.value.pending) return;
      const state = record.value;
      const now = nowMs();
      const oversizedLegacyIndex = Array.from(state.managedText).length > managedCharacterBudget;
      if (
        (!state.globalIndexDirty && !oversizedLegacyIndex) ||
        (state.globalIndexAttemptAt !== undefined &&
          now - state.globalIndexAttemptAt < globalIndexIntervalMs)
      )
        return;
      const docs = new Map<string, MemoryDocument>();
      for (const id of state.promotedIds) {
        const doc = await tx.get<MemoryDocument>('memory-documents', id);
        if (doc && !state.removed[id] && !state.superseded[id]) docs.set(id, doc.value);
      }
      const reservation = await tx.put('memory-state', {
        id: 'current',
        expectedRevision: record.revision,
        value: { ...state, globalIndexAttemptAt: now },
      });
      return { docs, now, revision: reservation.revision };
    });
    if (!job) return;
    const ordered = await organizeGlobalIndex(
      context,
      [...job.docs.keys()],
      job.docs,
      new Date(job.now).toISOString(),
    );
    const user = (await readOptionalTextFile(options.userFile)) ?? '';
    await storage.transaction(context, async (tx) => {
      const current = await tx.get<MemoryState>('memory-state', 'current');
      // Never restore a preference deleted while the model was working.
      if (!current || current.revision !== job.revision) return;
      const next = { ...current.value, promotedIds: ordered, globalIndexDirty: false };
      projectUserFile(
        next,
        user,
        current.value.managedText,
        (id) => job.docs.get(id),
        randomUUID(),
      );
      await tx.put('memory-state', {
        id: 'current',
        value: next,
        expectedRevision: current.revision,
      });
    });
    await publish(context);
  }

  async function publish(context: RequestContext) {
    const record = await storage.transaction(context, (tx) =>
      tx.get<MemoryState>('memory-state', 'current'),
    );
    if (!record?.value.pending) return;
    const pending = record.value.pending;
    if (pending.file !== options.userFile) throw new Error('memory_projection_path_changed');
    let stillPending = true;
    await updatePrivateTextFile(pending.file, async (current) => {
      const text = current ?? '';
      const live = await storage.transaction(context, (tx) =>
        tx.get<MemoryState>('memory-state', 'current'),
      );
      if (fingerprint(live?.value.pending ?? null) !== fingerprint(pending)) {
        stillPending = false;
        return text;
      }
      if (text === pending.after) return text; // File committed, process stopped before DB acknowledgement.
      if (text === pending.before) return pending.after;
      const managed = /<!-- hh-memory:start -->[\s\S]*?<!-- hh-memory:end -->/;
      const before = pending.before.match(managed)?.[0];
      const after = pending.after.match(managed)?.[0];
      const liveBlock = text.match(managed)?.[0];
      if (liveBlock === after && after !== before) return text;
      if (liveBlock !== before) throw new Error('memory_user_file_conflict');
      const rebased = liveBlock
        ? text.replace(liveBlock, () => after ?? '')
        : `${text}${text && !text.endsWith('\n') ? '\n' : ''}${after ?? ''}\n`;
      if (rebased.length > 8000) throw new Error('memory_user_file_conflict');
      return rebased;
    });
    if (!stillPending) return;
    await storage.transaction(context, async (tx) => {
      const latest = await tx.get<MemoryState>('memory-state', 'current');
      if (!latest?.value.pending) return;
      if (fingerprint(latest.value.pending) !== fingerprint(pending))
        throw new Error('memory_projection_conflict');
      const { pending: _pending, ...state } = latest.value;
      await tx.put('memory-state', {
        id: 'current',
        expectedRevision: latest.revision,
        value: state,
      });
    });
  }
  async function enqueueWiki(tx: StorageTransaction, id: string, revision: number | null) {
    if (!options.wikiDir) return;
    const pending = await tx.get(wikiPending, id);
    await tx.put(wikiPending, {
      id,
      expectedRevision: pending?.revision ?? null,
      value: { revision },
    });
  }

  async function syncWikiEntry(context: RequestContext, id: string): Promise<boolean> {
    const wikiDir = options.wikiDir;
    if (!wikiDir) return true;
    try {
      // Every Wiki writer reads the latest record and writes under the same storage lock.
      await storage.transaction(context, async (tx) => {
        const job = await tx.get<{ revision: number | null }>(wikiPending, id);
        if (!job) return;
        const document = await tx.get<MemoryDocument>('memory-documents', id);
        const path = join(wikiDir, wikiFileName(id));
        if (job.value.revision === null) {
          if (document) throw new Error('memory_wiki_delete_version_mismatch');
          await removePrivateFile(path);
        } else {
          if (!document || document.revision !== job.value.revision)
            throw new Error('memory_wiki_version_mismatch');
          const rendered = renderWiki(document.value, document.revision);
          if ((await readOptionalTextFile(path)) !== rendered)
            await writePrivateTextFile(path, rendered);
        }
        await tx.delete(wikiPending, id);
      });
      return true;
    } catch (error) {
      log.error('memory_wiki.projection_pending', { memoryId: id, error });
      return false;
    }
  }

  async function flushWiki(context: RequestContext) {
    if (!options.wikiDir) return;
    let cursor: string | undefined;
    do {
      const page = await storage.transaction(context, (tx) =>
        tx.list(wikiPending, { limit: 50, ...(cursor ? { cursor } : {}) }),
      );
      for (const { id } of page.items) await syncWikiEntry(context, id);
      cursor = page.nextCursor;
    } while (cursor);
  }

  async function snapshot(context: RequestContext, related: readonly string[], full = false) {
    const saved = await storage.transaction(context, async (tx) => {
      const record = await tx.get<MemoryState>('memory-state', 'current');
      const state = record?.value ?? emptyState();
      const versions = new Map<string, number>();
      if (!tx.wikiPage || full) {
        const memories = await documents(tx, versions);
        return { record, state, memories, versions, bounded: false };
      }
      const ids = new Set([...related, ...state.promotedIds, ...(state.scopedPreferenceIds ?? [])]);
      for (const type of ['observation', 'experience', 'reflection', 'user'] as const) {
        const page = await tx.wikiPage({
          limit: 8,
          offset: 0,
          type,
          superseded: Object.keys(state.superseded),
          includeCounts: false,
        });
        for (const id of page.ids) ids.add(id);
      }
      const memories: MemoryDocument[] = [];
      for (const id of ids) {
        if (state.superseded[id] || state.removed[id]) continue;
        const found = await tx.get<MemoryDocument>('memory-documents', id);
        if (found) {
          memories.push(found.value);
          versions.set(id, found.revision);
        }
      }
      return { record, state, memories, versions, bounded: true };
    });
    const { state } = saved;
    const user = options.userFile ? ((await readOptionalTextFile(options.userFile)) ?? '') : '';
    const existingContext: MemoryExistingContext = {
      memories: saved.memories.filter(isMemoryRecallEligible),
      superseded: state.superseded,
      conflicts: state.conflicts,
      promotedIds: state.promotedIds,
      user,
      promotionEnabled: !!options.userFile,
      attentionSources: state.attentionSources ?? [],
      ignoreSources: (state.attentionSources ?? [])
        .filter((source) => state.retiredPreferenceSources?.includes(source.sourceId))
        .map(({ sourceId }) => sourceId),
    };
    return { ...saved, user, existingContext };
  }
  return {
    async profileEntries(context, profile) {
      const block = profile.match(/<!-- hh-memory:start -->[\s\S]*?<!-- hh-memory:end -->/)?.[0];
      if (!block) return [];
      return storage.transaction(context, async (tx) => {
        const state = (await tx.get<MemoryState>('memory-state', 'current'))?.value;
        // Never attach edit actions to a stale or externally replaced projection.
        if (!state || state.pending || state.managedText !== block) return [];
        const entries = [];
        for (const memoryId of residentIds(state)) {
          const record = await tx.get<MemoryDocument>('memory-documents', memoryId);
          if (
            !record ||
            state.removed[memoryId] ||
            state.superseded[memoryId] ||
            !isMemoryRecallEligible(record.value)
          )
            return [];
          const entry = record.value;
          const text = corePreferenceText(entry) ?? '';
          const note = entry.type === 'reflection' ? '（推断）' : '';
          entries.push({
            memoryId,
            title: entry.title,
            summary: entry.global
              ? (entry.description ?? text) + note
              : (text.split(/\r?\n/, 1)[0] ?? ''),
          });
        }
        return entries;
      });
    },
    async flushProfileProjections(context, allowOrganization = true) {
      try {
        await publish(context);
        if (allowOrganization) await refreshGlobalIndex(context);
      } finally {
        await flushWiki(context);
      }
    },
    async recentFollowupSources(context, conversationId) {
      return storage.transaction(context, async (tx) => {
        const state = (await tx.get<MemoryState>('memory-state', 'current'))?.value ?? emptyState();
        const direct = (source: MemorySource) =>
          source.conversationId === conversationId &&
          !source.goalId &&
          source.role === 'user' &&
          source.origin === 'session' &&
          source.preferenceEligible === true &&
          !state.retiredPreferenceSources?.includes(source.sourceId) &&
          !state.retiredPreferenceEvidence?.includes(fingerprint([source.sourceId, source.text]));
        const messages = (state.attentionSources ?? [])
          .filter(direct)
          .map(({ sourceId, text, sourceTime }) => ({ sourceId, text, createdAt: sourceTime }));

        // A missing index must never turn an event into a full document scan.
        if (!tx.wikiPage) return messages;
        const query = {
          limit: 8,
          offset: 0,
          includeCounts: false,
          superseded: Object.keys(state.superseded),
        };
        const observationsPage = await tx.wikiPage({ ...query, type: 'observation' });
        const userPage = await tx.wikiPage({ ...query, type: 'user' });
        const documents = await tx.getMany<MemoryDocument>('memory-documents', [
          ...observationsPage.ids,
          ...userPage.ids,
        ]);
        const now = Date.now();
        const covered = new Set<string>();
        const checks = [];
        const candidates = [];
        for (const { value: memory } of documents) {
          const source = followupSource(memory, state, now, direct);
          if (memory.type === 'user') {
            // Use a check once, with its current wording. Earlier quotes remain in the Wiki.
            if (!memory.checkScope) continue;
            for (const ref of memory.evidence) covered.add(ref.sourceId);
            if (source)
              checks.push({
                checkScope: memory.checkScope,
                sourceId: source.sourceId,
                text: memory.content,
                createdAt: source.sourceTime,
                memoryId: memory.memoryId,
              });
          } else if (source) candidates.push({ source, memory });
        }
        const personal = [...messages.filter((m) => !covered.has(m.sourceId)), ...checks];
        if (!candidates.length) return personal;

        // Older event memories do not retain routing targets. Check every contributing event.
        const ids = candidates.flatMap(({ memory }) =>
          memory.sources.map(({ sourceId }) => sourceId.slice('event:'.length)),
        );
        const events = await tx.getMany<EventRecord>('events', [...new Set(ids)]);
        const originals = new Map(events.map(({ id, value }) => ['event:' + id, value]));
        const observations = candidates
          .filter(({ memory }) =>
            memory.sources.every(({ sourceId, sourceConversation }) => {
              const record = originals.get(sourceId);
              if (!record) return sourceConversation?.kind === 'group';
              const target = record.received.event.target;
              if (target && (target.type !== 'main_session' || target.id !== conversationId))
                return false;
              return !record.evaluation?.decisions.some(
                (d) => d.target.type === 'goal_session' && (d.tag === 'do' || d.tag === 'wait'),
              );
            }),
          )
          .map(({ memory, source }) => ({
            sourceId: source.sourceId,
            text: memory.content,
            createdAt: source.sourceTime,
            memoryId: memory.memoryId,
          }));
        return [...personal, ...observations];
      });
    },
    async scopedPreferences(context, triggerText) {
      return storage.transaction(context, async (tx) => {
        const state = (await tx.get<MemoryState>('memory-state', 'current'))?.value;
        if (!state) return [];
        const matching: MemoryDocument[] = [];
        for (const id of state.scopedPreferenceIds ?? []) {
          if (state.removed[id] || state.superseded[id]) continue;
          const entry = (await tx.get<MemoryDocument>('memory-documents', id))?.value;
          if (
            entry?.automaticPreference &&
            entry.applicability === 'user' &&
            !entry.uncertainty &&
            preferenceApplies(entry.automaticPreference, triggerText)
          )
            matching.push(entry);
        }
        matching.sort(
          (a, b) =>
            Number(b.automaticPreference?.scope === 'project') -
              Number(a.automaticPreference?.scope === 'project') ||
            Number(b.automaticPreference?.confidence === 'high') -
              Number(a.automaticPreference?.confidence === 'high'),
        );
        const facets = new Set<string>();
        return matching
          .flatMap((entry) => {
            const facet = preferenceFacet(entry.content);
            if (facet && facets.has(facet)) return [];
            if (facet) facets.add(facet);
            return [
              {
                memoryId: 'generated:' + entry.memoryId,
                title: entry.title,
                content:
                  (entry.automaticPreference?.scope === 'project'
                    ? '〔' +
                      [entry.automaticPreference.label, entry.automaticPreference.task]
                        .filter(Boolean)
                        .join(' / ') +
                      '〕'
                    : '') +
                  (entry.automaticPreference?.confidence === 'medium' ? '推断偏好：' : '') +
                  entry.content,
              },
            ];
          })
          .slice(0, 5);
      });
    },
    async generate(context, input, callOptions) {
      const signal = callOptions?.signal;
      signal?.throwIfAborted();
      await publish(context);
      await flushWiki(context);
      await flushProjection(context);
      signal?.throwIfAborted();
      const parsedInput = inputSchema.parse(input);
      const goalIds = new Set(
        parsedInput.sessions.flatMap(({ messages }) =>
          messages.flatMap(({ goalId }) => (goalId ? [goalId] : [])),
        ),
      );
      const goalId = goalIds.size === 1 ? [...goalIds][0] : undefined;
      const recallForSources = async (
        sessions: readonly {
          messages: readonly MemorySource[];
          contextMessages?: readonly MemorySource[] | undefined;
        }[],
        events: readonly MemorySource[],
      ) => {
        const primaryClauses = extractPreRecallClauses(sessions, events);
        const primarySet = new Set(primaryClauses);
        const recentContextSessions = sessions
          .map((session) => ({
            messages: (session.contextMessages ?? [])
              .filter(({ role }) => role === 'user')
              .slice(-4),
          }))
          .filter((session) => session.messages.length > 0);
        const contextClauses = extractPreRecallClauses(recentContextSessions, [], 4).filter(
          (clause) => !primarySet.has(clause),
        );
        const queryText = [...primaryClauses, ...contextClauses].join('\n');
        if (!projection || (primaryClauses.length === 0 && contextClauses.length === 0)) {
          return { query: queryText, related: [] as string[], effectiveLimit: preRecallLimit };
        }
        const runClauseRecall = async (clauses: readonly string[], limit: number) => {
          if (clauses.length === 0 || limit <= 0) return [] as string[];
          if (clauses.length === 1) {
            return projection.recallIds(
              context,
              clauses[0]!,
              limit,
              preRecallMode,
              undefined,
              goalId,
            );
          }
          const perClauseLimit = Math.max(3, Math.ceil(limit / clauses.length) + 1);
          const lists = await Promise.all(
            clauses.map((clause) =>
              projection.recallIds(
                context,
                clause,
                perClauseLimit,
                preRecallMode,
                undefined,
                goalId,
              ),
            ),
          );
          return roundRobinMergeIds(lists, limit);
        };
        const primaryLimit =
          primaryClauses.length <= 1
            ? preRecallLimit
            : Math.min(48, Math.max(preRecallLimit, primaryClauses.length * 2));
        const primaryRelated = await runClauseRecall(primaryClauses, primaryLimit);
        if (contextClauses.length === 0) {
          return { query: queryText, related: primaryRelated, effectiveLimit: primaryLimit };
        }
        const totalLimit = Math.min(48, Math.max(primaryLimit, primaryRelated.length + 6));
        const remaining = totalLimit - primaryRelated.length;
        if (remaining <= 0) {
          return { query: queryText, related: primaryRelated, effectiveLimit: totalLimit };
        }
        const secondaryRelated = await runClauseRecall(contextClauses, Math.min(remaining, 8));
        const merged = [...primaryRelated];
        const seen = new Set(primaryRelated);
        for (const id of secondaryRelated) {
          if (seen.has(id)) continue;
          seen.add(id);
          merged.push(id);
          if (merged.length >= totalLimit) break;
        }
        return { query: queryText, related: merged, effectiveLimit: totalLimit };
      };
      const initialRecall = await recallForSources(parsedInput.sessions, parsedInput.events);
      const related = initialRecall.related;
      const initial = await snapshot(context, related);
      const compactedInitial = compactExistingContextWithStats(
        initial.existingContext,
        input,
        residentIds(initial.state),
        related,
      );
      const boundedContext = compactedInitial.context;
      const { batches, filtered } = await prepareMemoryBatches(input, model, boundedContext);
      log.info('memory_generation.started', {
        eventCount: parsedInput.events?.length ?? 0,
        sessionCount: parsedInput.sessions?.length ?? 0,
        conversationIds: parsedInput.sessions?.map((session) => session.conversationId) ?? [],
        sourceIds: [
          ...(parsedInput.events?.map((event) => event.sourceId) ?? []),
          ...(parsedInput.sessions?.flatMap((session) =>
            session.messages.map((message) => message.sourceId),
          ) ?? []),
        ],
        existingMemoryCount: initial.existingContext.memories.length,
        boundedMemoryCount: boundedContext.memories.length,
        batchCount: batches.length,
        filtered,
      });
      let skipped = 0;
      let created = 0;
      let reused = 0;
      let updated = 0;
      for (const batch of batches) {
        signal?.throwIfAborted();
        const done = await storage.transaction(context, (tx) =>
          tx.get('memory-batches', batch.batchId),
        );
        if (done) {
          reused++;
          continue;
        }
        // Authorize only complete session messages, never an event or a split fragment.
        const batchIds = new Set(batch.request.sessions.map((s) => s.sourceId));
        const originals = parsedInput.sessions.flatMap((session) =>
          session.messages
            .filter((s) => batchIds.has(s.sourceId))
            .map((s) => ({ ...s, conversationId: session.conversationId })),
        );
        const hasForgetting = originals.some((s) => forgetSubject(s));
        const batchRecall =
          batches.length > 1
            ? await recallForSources(
                groupBatchSessions(batch.request.sessions, batch.request.sessionContext),
                batch.request.events,
              )
            : initialRecall;
        const batchQuery = batchRecall.query;
        const batchRelated = batchRecall.related;
        const batchPreRecallLimit = batchRecall.effectiveLimit;
        const base = await snapshot(context, batchRelated, hasForgetting);
        const batchCompacted = compactExistingContextWithStats(
          base.existingContext,
          batches.length > 1
            ? {
                events: batch.request.events,
                sessions: [{ conversationId: 'batch', messages: batch.request.sessions }],
              }
            : input,
          residentIds(base.state),
          batchRelated,
        );
        const refreshedRequest = {
          ...batch.request,
          existingContext: batchCompacted.context,
        };
        const refreshedTokens =
          estimateMemoryInputTokens(refreshedRequest) + (model.inputTokenReserve ?? 0);
        // A commit earlier in this sweep can grow the context after the batch was packed.
        const useRefreshedContext = refreshedTokens <= memoryInputBudget(model.contextWindow);
        const request = useRefreshedContext
          ? refreshedRequest
          : { ...batch.request, existingContext: boundedContext };
        const inputTokenUpperBound = useRefreshedContext
          ? refreshedTokens
          : batch.inputTokenUpperBound;
        options.onTrace?.({
          stage: 'C4a',
          batchId: batch.batchId,
          preRecallMode,
          preRecallLimit: batchPreRecallLimit,
          query: batchQuery,
          preRecallIds: batchRelated,
          snapshotPoolSize: base.memories.length,
          snapshotMemoryIds: base.memories.map((m) => m.memoryId),
          compactedMemoryIds: (request.existingContext?.memories ?? []).map((m) => m.memoryId),
          compactedBytes: useRefreshedContext
            ? batchCompacted.compactedBytes
            : compactedInitial.compactedBytes,
          compactedElapsedMs: useRefreshedContext
            ? batchCompacted.elapsedMs
            : compactedInitial.elapsedMs,
          droppedByBudgetCount: useRefreshedContext
            ? batchCompacted.droppedCount
            : compactedInitial.droppedCount,
          hasForgetting,
          sourceIds: batch.sources.map((source) => source.sourceId),
        });
        log.info('memory_generation.model_started', {
          batchId: batch.batchId,
          sourceCount: batch.sources.length,
          sourceIds: batch.sources.map((source) => source.sourceId),
          sourceKinds: [...new Set(batch.sources.map((source) => source.origin ?? 'session'))],
          conversationIds: [
            ...new Set(
              batch.sources
                .map((source) => source.conversationId)
                .filter((id): id is string => Boolean(id)),
            ),
          ],
          inputTokenUpperBound,
          model: model.model,
        });
        signal?.throwIfAborted();
        const generated = await model.generate(context, request, signal ? { signal } : undefined);
        const operations = parseOperations(generated.output, request);
        const result = operations
          ? { memories: operations.memories, supersede: [], conflicts: [], promote: [] }
          : resultSchema.parse(generated.output);
        log.info('memory_generation.model_finished', {
          batchId: batch.batchId,
          threadId: generated.threadId ?? null,
          inputTokens: generated.inputTokens ?? null,
          candidateCount: result.memories.length,
          supersedeCount: result.supersede.length,
          conflictCount: result.conflicts.length,
          promoteCount: result.promote.length,
        });
        const createdAt = new Date().toISOString();
        const all = new Map(base.memories.map((m) => [m.memoryId, m]));
        const historicalSources = operations
          ? []
          : (request.existingContext.attentionSources ?? []);
        const evidenceSources = [
          ...batch.sources,
          ...historicalSources.filter(
            (source) => !batch.sources.some((current) => current.sourceId === source.sourceId),
          ),
        ];
        const { forgottenIds, excluded, suppress } = planForgetting(
          originals,
          base.memories.filter(
            (m) => !base.state.removed[m.memoryId] && !base.state.superseded[m.memoryId],
          ),
          operations?.suggested ?? new Map(),
          operations?.visibleIds,
        );
        const deletedIds = new Set(forgottenIds);
        if (options.onTrace && forgottenIds.size > 0) {
          options.onTrace({
            stage: 'C4b',
            batchId: batch.batchId,
            candidateKey: 'forget',
            opType: 'delete',
            targetResults: [...forgottenIds].map((id) => ({
              targetMemoryId: id,
              relation: 'forget',
              priorConfidence: all.get(id)?.confidence ?? null,
              afterConfidence: 0,
              deletedByThreshold: true,
              isNewer: true,
              obsolete: false,
            })),
            deletedIds: [...forgottenIds],
          });
        }
        const conflictDeletes = new Map<string, number>();
        const currentIds = new Set(batch.sources.map(({ sourceId }) => sourceId));
        const fullSources = [
          ...originals,
          ...(request.existingContext.attentionSources ?? []).filter(
            ({ sourceId }) => !currentIds.has(sourceId),
          ),
        ];
        const proposals: (MemoryCandidate & { key: string })[] = [];
        const automatic = new Map<
          string,
          { rule: EvaluatedPreference; requestedTarget: string | null }
        >();
        const proposalKeys = new Set<string>();
        // Candidates whose quotes cannot be found in their sources; the rest of the batch still counts.
        const ungrounded = new Set<string>();
        let grounded = 0;
        const removedTarget = (path: string) => {
          const doc = operations?.docs.get(path);
          return doc && forgottenIds.has(doc.memoryId);
        };
        let suppressed = 0;
        for (const proposal of result.memories) {
          const { key, ...memory } = proposal;
          const op = operations?.byKey.get(key);
          if (
            suppress(memory) ||
            (op?.edit_target && removedTarget(op.edit_target)) ||
            op?.target.some((t) => removedTarget(t.memory_path))
          ) {
            skipped++;
            suppressed++;
            operations?.byKey.delete(key);
            continue;
          }
          if (proposalKeys.has(key) || ungrounded.has(key) || all.has(key))
            throw new Error('memory_duplicate_key');
          const rejectCandidate = () => {
            skipped++;
            operations?.byKey.delete(key);
          };
          if (memory.type === 'experience') {
            if (memory.certainty === 'inferred') {
              if (operations) {
                rejectCandidate();
                continue;
              }
              throw new Error('memory_experience_must_not_be_inferred');
            }
            if (
              !memory.evidence.some((ref) =>
                batch.request.sessions.some(
                  (source) =>
                    source.sourceId === ref.sourceId &&
                    source.role !== 'event' &&
                    (source.origin === undefined || source.origin === 'session'),
                ),
              )
            ) {
              if (operations) {
                rejectCandidate();
                continue;
              }
              throw new Error('memory_experience_requires_session_evidence');
            }
          }
          if (memory.type === 'reflection' && memory.certainty !== 'inferred') {
            if (operations) {
              rejectCandidate();
              continue;
            }
            throw new Error('memory_reflection_must_be_inferred');
          }
          if (
            memory.validFrom &&
            memory.validTo &&
            Date.parse(memory.validFrom) > Date.parse(memory.validTo)
          ) {
            if (operations) {
              rejectCandidate();
              continue;
            }
            throw new Error('memory_invalid_time_interval');
          }
          let evidence: { sourceId: string; quote: string }[] = [];
          const cited = operations
            ? memory.evidence
                .map((ref) => {
                  for (const source of evidenceSources) {
                    if (source.sourceId !== ref.sourceId) continue;
                    const quotes = groundQuote(ref.quote, source.text);
                    if (quotes) {
                      for (const quote of quotes)
                        evidence.push({ sourceId: source.sourceId, quote });
                      return true;
                    }
                  }
                  for (const source of evidenceSources) {
                    const quotes = groundQuote(ref.quote, source.text);
                    if (quotes) {
                      for (const quote of quotes)
                        evidence.push({ sourceId: source.sourceId, quote });
                      return true;
                    }
                  }
                  return false;
                })
                .some(Boolean) && evidence.length > 0
            : memory.evidence.every((ref) =>
                evidenceSources.some((source) => {
                  if (source.sourceId !== ref.sourceId) return false;
                  const quotes = groundQuote(ref.quote, source.text);
                  for (const quote of quotes ?? [])
                    evidence.push({ sourceId: ref.sourceId, quote });
                  return Boolean(quotes);
                }),
              );
          if (!cited) {
            ungrounded.add(key);
            skipped++;
            operations?.byKey.delete(key);
            log.warn('memory_generation.candidate_evidence_ungrounded', {
              batchId: batch.batchId,
              candidateKey: key,
              type: memory.type,
            });
            continue;
          }
          grounded++;
          const usesHistory = evidence.some(
            (ref) => !batch.sources.some((s) => s.sourceId === ref.sourceId),
          );
          if (usesHistory || memory.type === 'user') {
            if (memory.type !== 'reflection' && memory.type !== 'user') {
              if (operations) {
                rejectCandidate();
                continue;
              }
              throw new Error('memory_history_requires_synthesis');
            }
            if (!evidence.some((ref) => batch.sources.some((s) => s.sourceId === ref.sourceId))) {
              if (operations) {
                rejectCandidate();
                continue;
              }
              throw new Error('memory_synthesis_requires_new_evidence');
            }
            const userSessionIds = new Set(
              evidenceSources
                .filter(
                  (s) => s.role === 'user' && (s.origin === undefined || s.origin === 'session'),
                )
                .map((s) => s.sourceId),
            );
            if (evidence.some((ref) => !userSessionIds.has(ref.sourceId))) {
              if (operations) {
                evidence = evidence.filter((ref) => userSessionIds.has(ref.sourceId));
                if (evidence.length === 0) {
                  rejectCandidate();
                  continue;
                }
              } else {
                throw new Error('memory_synthesis_requires_user_evidence');
              }
            }
          }
          const retired = (ref: (typeof evidence)[number]) =>
            base.state.retiredPreferenceSources?.includes(ref.sourceId) ||
            base.state.retiredPreferenceEvidence?.includes(fingerprint([ref.sourceId, ref.quote]));
          if (
            (memory.type === 'user' || memory.type === 'reflection') &&
            ((memory.certainty === 'inferred' && evidence.some(retired)) || evidence.every(retired))
          )
            continue;
          if (
            memory.type === 'user' &&
            base.memories.some(
              (existing) =>
                existing.type === 'user' &&
                existing.origin === 'user' &&
                !base.state.removed[existing.memoryId] &&
                !base.state.superseded[existing.memoryId] &&
                evidence.every((ref) =>
                  existing.evidence.some(
                    (old) =>
                      old.sourceId === ref.sourceId &&
                      (old.quote.includes(ref.quote) || ref.quote.includes(old.quote)),
                  ),
                ),
            )
          )
            continue;
          proposalKeys.add(key);
          proposals.push({
            ...proposal,
            evidence,
            confidence: operations ? proposal.confidence! : initialConfidence(proposal),
          });
        }
        // A batch with no citable candidate is a broken answer on legacy paths;
        // in operations mode, drop invalid candidates per-item instead of failing the batch.
        if (!operations && ungrounded.size && !grounded) throw new Error('memory_invalid_evidence');

        const accepted: (MemoryCandidate & { key: string; importance?: MemoryImportance })[] = [];
        const assessments: {
          candidateKey: string;
          type: MemoryCandidate['type'];
          importance?: MemoryImportance;
          relation?: MemoryAdjudicationResult['relation'];
          strength?: number;
          decision: MemoryAdjudicationResult['decision'];
          reason: string;
        }[] = [];
        const adjudicatedSupersede: {
          previousId: string;
          replacementKey: string;
          reason: string;
        }[] = [];
        const adjudicatedConflicts: { memoryIds: string[]; reason: string }[] = [];
        const merges: { previousId: string; candidateKey: string }[] = [];
        const mergedById = new Map<string, MemoryDocument>();
        for (const proposal of proposals) {
          signal?.throwIfAborted();
          if (operations) {
            accepted.push(proposal);
            continue;
          }
          const retrieved = projection
            ? await recallRecords(
                context,
                `${proposal.title}\n${proposal.content}`,
                5,
                'hybrid',
                proposal.type === 'experience' || proposal.type === 'user'
                  ? proposal.type
                  : undefined,
                goalId,
              )
            : embedder
              ? await searchMemorySimilarity(
                  storage,
                  context,
                  embedder,
                  `${proposal.title}\n${proposal.content}`,
                  5,
                  (record) =>
                    Boolean(
                      !base.state.superseded[record.memoryId] &&
                        !base.state.removed[record.memoryId],
                    ),
                )
              : proposal.type === 'experience'
                ? await getRecords(
                    context,
                    request.existingContext.memories
                      .filter((memory) => memory.type === 'experience')
                      .sort((a, b) =>
                        (b.updatedAt ?? b.createdAt).localeCompare(a.updatedAt ?? a.createdAt),
                      )
                      .slice(0, 5)
                      .map((memory) => memory.memoryId),
                  )
                : [];
          for (const record of retrieved) {
            if (!all.has(record.memoryId)) {
              all.set(record.memoryId, record);
              base.versions.set(record.memoryId, record.revision);
            }
          }
          // Later candidates in this batch must see earlier updates to the same story.
          const citedSources = batch.sources.filter((source) =>
            proposal.evidence.some((ref) => ref.sourceId === source.sourceId),
          );
          const similar = retrieved
            .filter((record) => {
              if (
                record.applicability !== proposal.applicability ||
                deletedIds.has(record.memoryId)
              )
                return false;
              if (record.applicability === 'user') return true;
              return record.sources.some((old) =>
                citedSources.some((source) =>
                  record.applicability === 'workspace' && (old.goalId || old.workspace)
                    ? old.goalId
                      ? source.goalId === old.goalId
                      : source.workspace === old.workspace
                    : !!old.conversationId && old.conversationId === source.conversationId,
                ),
              );
            })
            .map((record) => ({
              ...withValueOnlyImportance(record),
              ...mergedById.get(record.memoryId),
            }));
          log.info('memory_generation.similarity_top5', {
            batchId: batch.batchId,
            candidateKey: proposal.key,
            limit: 5,
            resultCount: similar.length,
            memoryIds: similar.map((memory) => memory.memoryId),
            model: embedder?.model ?? 'memory-store',
          });
          signal?.throwIfAborted();
          const adjudication = await adjudicateCandidate(
            model,
            context,
            {
              ...parsedInput.environment,
              ...(options.userFile ? { userPreferences: base.user } : {}),
            },
            evidenceSources.filter(
              (source) =>
                proposal.evidence.some((ref) => ref.sourceId === source.sourceId) ||
                // Keep other direct messages for preference and reflection counterevidence.
                ((proposal.type === 'user' || proposal.type === 'reflection') &&
                  source.role === 'user' &&
                  currentIds.has(source.sourceId)),
            ),
            proposal,
            similar,
            request.existingContext.memories
              .filter(
                (memory) =>
                  (memory.type === 'user' || memory.type === 'reflection') &&
                  !base.state.superseded[memory.memoryId] &&
                  !base.state.removed[memory.memoryId] &&
                  !base.state.conflicts.some((conflict) =>
                    conflict.memoryIds.includes(memory.memoryId),
                  ),
              )
              .map(({ type, certainty, content }) => ({ type, certainty, content })),
            signal,
          );
          if (!adjudication) {
            skipped++;
            assessments.push({
              candidateKey: proposal.key,
              type: proposal.type,
              decision: 'skip',
              reason: 'memory_adjudication_input_exceeds_budget',
            });
            log.info('memory_generation.adjudication_skipped', {
              batchId: batch.batchId,
              candidateKey: proposal.key,
              reason: 'memory_adjudication_input_exceeds_budget',
            });
            continue;
          }
          const importance = adjudication.importance
            ? {
                ...adjudication.importance,
                value: importanceValue(
                  adjudication.importance.relevance,
                  adjudication.importance.usefulness,
                ),
              }
            : undefined;
          const { relation, strength = 0, reason } = adjudication;
          const prior = similar.find((item) => item.memoryId === adjudication.previousId);
          if (adjudication.revisedContent) proposal.content = adjudication.revisedContent;
          if (relation === 'repeat') adjudication.decision = 'skip';
          if (adjudication.decision !== 'skip' && relation === 'correct' && adjudication.previousId)
            adjudication.decision = 'supersede';
          if (
            adjudication.decision !== 'skip' &&
            relation === 'contradict' &&
            adjudication.previousId
          )
            adjudication.decision = 'conflict';
          assessments.push({
            candidateKey: proposal.key,
            type: proposal.type,
            ...(importance ? { importance } : {}),
            decision: adjudication.decision,
            ...(relation ? { relation, strength } : {}),
            reason,
          });
          log.info('memory_generation.adjudication_finished', {
            batchId: batch.batchId,
            candidateKey: proposal.key,
            decision: adjudication.decision,
            previousId: adjudication.previousId,
            conflictMemoryIds: adjudication.conflictMemoryIds,
            reason: adjudication.reason,
            importance,
            relation,
            strength,
          });
          if (adjudication.decision === 'skip' && relation !== 'forget') {
            skipped++;
            continue;
          }
          if (relation === 'forget') {
            skipped++;
            continue;
          }
          if (
            prior &&
            prior.origin === 'memory-compress' &&
            prior.type === proposal.type &&
            prior.applicability === proposal.applicability &&
            prior.preferenceScope === proposal.preferenceScope &&
            prior.type !== 'experience' &&
            (relation === 'support' || relation === 'contradict')
          ) {
            const cited = independentSources(
              prior,
              batch.sources.filter((s) => proposal.evidence.some((e) => e.sourceId === s.sourceId)),
            );
            const targetResults: MemoryGenerationC4bTargetTrace[] = [];
            if (cited.length) {
              const supporting = relation === 'support';
              const priorConf = prior.confidence ?? initialConfidence(prior);
              const confidence = updateConfidence(priorConf, proposal, strength, relation);
              const updated: MemoryDocument = {
                ...prior,
                updatedAt: createdAt,
                confidence,
                ...(supporting
                  ? {
                      sources: [...prior.sources, ...cited],
                      evidence: [
                        ...prior.evidence,
                        ...proposal.evidence.filter((e) =>
                          cited.some((s) => s.sourceId === e.sourceId),
                        ),
                      ],
                    }
                  : {}),
              };
              const isCurrent =
                Math.max(...cited.map((s) => Date.parse(s.sourceTime))) >=
                Math.max(...prior.sources.map((s) => Date.parse(s.sourceTime)));
              const deletedByThreshold =
                !supporting && isCurrent && strength > 0 && confidence < conflictDeletionThreshold;
              if (deletedByThreshold) {
                deletedIds.add(prior.memoryId);
                conflictDeletes.set(prior.memoryId, confidence);
              } else if (supporting || isCurrent) {
                all.set(updated.memoryId, updated);
                mergedById.set(updated.memoryId, updated);
              }
              targetResults.push({
                targetMemoryId: prior.memoryId,
                relation,
                priorConfidence: priorConf,
                afterConfidence: confidence,
                deletedByThreshold,
                isNewer: isCurrent,
                obsolete: !isCurrent,
              });
              if (supporting)
                merges.push({ previousId: prior.memoryId, candidateKey: proposal.key });
            }
            options.onTrace?.({
              stage: 'C4b',
              batchId: batch.batchId,
              candidateKey: proposal.key,
              opType: adjudication.decision,
              memoryType: proposal.type,
              title: proposal.title,
              content: proposal.content,
              evidence: proposal.evidence,
              editTarget: adjudication.previousId,
              targetResults,
              deletedIds: targetResults
                .filter((t) => t.deletedByThreshold)
                .map((t) => t.targetMemoryId),
            });
            if (relation === 'support') continue;
          }
          if (proposal.type === 'user' && adjudication.preference) {
            const rule =
              adjudication.decision !== 'conflict' &&
              evaluatePreference(proposal, adjudication.preference, fullSources, currentIds);
            if (rule && (rule.policy.scope !== 'general' || options.userFile)) {
              automatic.set(proposal.key, { rule, requestedTarget: adjudication.previousId });
              accepted.push(proposal);
              continue;
            }
          }
          if (proposal.type === 'user' && shortLivedPreference(proposal, fullSources)) {
            proposal.applicability = 'session';
          }
          if (adjudication.decision === 'merge' && relation !== 'support') {
            const previous = all.get(adjudication.previousId ?? '');
            if (proposal.type === 'experience') {
              const summary = adjudication.mergedExperience;
              if (
                !previous ||
                previous.origin !== 'memory-compress' ||
                previous.type !== 'experience' ||
                previous.applicability !== proposal.applicability ||
                (proposal.applicability !== 'user' &&
                  previous.sources.some((source) => source.goalId && source.goalId !== goalId)) ||
                base.state.superseded[previous.memoryId] ||
                base.state.removed[previous.memoryId] ||
                !similar.some((record) => record.memoryId === previous.memoryId)
              )
                throw new Error('memory_invalid_experience_merge');
              if (!summary) throw new Error('memory_experience_merge_summary_required');
              if (
                base.state.conflicts.some((conflict) =>
                  conflict.memoryIds.includes(previous.memoryId),
                )
              )
                throw new Error('memory_conflicted_experience_merge');
              const evidence = proposal.evidence.filter(
                (ref) =>
                  !previous.evidence.some(
                    (old) => old.sourceId === ref.sourceId && old.quote === ref.quote,
                  ),
              );
              if (!evidence.length) {
                skipped++;
                continue;
              }
              const cited = batch.sources.filter((source) =>
                proposal.evidence.some((ref) => ref.sourceId === source.sourceId),
              );
              const updated: MemoryDocument = {
                ...previous,
                ...summary,
                evidence: [...previous.evidence, ...evidence],
                sources: [
                  ...previous.sources,
                  ...cited.filter(
                    (source) => !previous.sources.some((old) => old.sourceId === source.sourceId),
                  ),
                ],
                updatedAt: createdAt,
              };
              all.set(updated.memoryId, updated);
              mergedById.set(updated.memoryId, updated);
              merges.push({ previousId: updated.memoryId, candidateKey: proposal.key });
              continue;
            }
            if (
              previous?.type === 'user' &&
              proposal.type === 'user' &&
              previous.applicability === proposal.applicability &&
              previous.preferenceScope === proposal.preferenceScope &&
              previous.certainty === proposal.certainty &&
              similar.some(({ memoryId }) => memoryId === previous.memoryId)
            ) {
              const sourceIds = new Set(previous.sources.map(({ sourceId }) => sourceId));
              const evidence = proposal.evidence.filter((ref) => !sourceIds.has(ref.sourceId));
              if (!evidence.length) {
                skipped++;
                continue;
              }
              const updated = {
                ...previous,
                updatedAt: createdAt,
                evidence: [...previous.evidence, ...evidence],
                sources: [
                  ...previous.sources,
                  ...evidenceSources.filter((source) =>
                    evidence.some((ref) => ref.sourceId === source.sourceId),
                  ),
                ],
              };
              all.set(updated.memoryId, updated);
              mergedById.set(updated.memoryId, updated);
              merges.push({ previousId: updated.memoryId, candidateKey: proposal.key });
              continue;
            }
            if (
              previous?.origin === 'memory-compress' &&
              previous.type === 'observation' &&
              proposal.type === 'observation' &&
              previous.applicability === proposal.applicability &&
              previous.certainty === proposal.certainty &&
              previous.sources.some((source) => source.role === 'event') &&
              similar.some(({ memoryId }) => memoryId === previous.memoryId)
            ) {
              const cited = batch.sources.filter((source) =>
                proposal.evidence.some((ref) => ref.sourceId === source.sourceId),
              );
              const evidence = proposal.evidence.filter(
                (ref) =>
                  !previous.evidence.some(
                    (old) => old.sourceId === ref.sourceId && old.quote === ref.quote,
                  ),
              );
              const when = proposal.originalTime ?? proposal.occurredAt;
              const content = `${previous.content}\n- 再次发生${when ? `（${when}）` : ''}：${proposal.title}。${proposal.content}`;
              if (cited.every((source) => source.role === 'event')) {
                if (!evidence.length) continue;
                if (candidateSchema.shape.content.safeParse(content).success) {
                  const updated: MemoryDocument = {
                    ...previous,
                    content,
                    ...(importance ? { importance } : {}),
                    evidence: [...previous.evidence, ...evidence],
                    sources: [
                      ...previous.sources,
                      ...cited.filter(
                        (source) =>
                          !previous.sources.some((old) => old.sourceId === source.sourceId),
                      ),
                    ],
                    updatedAt: createdAt,
                  };
                  all.set(updated.memoryId, updated);
                  mergedById.set(updated.memoryId, updated);
                  merges.push({ previousId: updated.memoryId, candidateKey: proposal.key });
                  continue;
                }
              }
            }
          }
          accepted.push({ ...proposal, ...(importance ? { importance } : {}) });
          if (adjudication.decision === 'supersede') {
            if (!adjudication.previousId) throw new Error('memory_adjudication_missing_previous');
            adjudicatedSupersede.push({
              previousId: adjudication.previousId,
              replacementKey: proposal.key,
              reason: adjudication.reason,
            });
          }
          if (adjudication.decision === 'conflict') {
            const memoryIds = [
              ...new Set([
                ...adjudication.conflictMemoryIds,
                ...(adjudication.previousId ? [adjudication.previousId] : []),
                proposal.key,
              ]),
            ];
            if (memoryIds.length < 2) throw new Error('memory_adjudication_missing_conflict');
            adjudicatedConflicts.push({ memoryIds, reason: adjudication.reason });
          }
        }
        const acceptedKeys = new Set(accepted.map((proposal) => proposal.key));
        // The organizer and adjudicator can independently identify the same correction.
        const supersessions = new Map<string, (typeof result.supersede)[number]>();
        for (const action of [...result.supersede, ...adjudicatedSupersede]) {
          if (acceptedKeys.has(action.replacementKey))
            supersessions.set(JSON.stringify([action.previousId, action.replacementKey]), action);
        }
        const protectedPreference = (id: string) =>
          base.state.promotedIds.includes(id) ||
          base.state.scopedPreferenceIds?.includes(id) ||
          (all.get(id)?.type === 'user' && all.get(id)?.origin === 'user');
        const supersede = [...supersessions.values()].filter(
          ({ previousId, replacementKey }) =>
            !automatic.has(replacementKey) && !protectedPreference(previousId),
        );
        const conflicts = [
          ...result.conflicts.filter((conflict) =>
            conflict.memoryIds.every(
              (id) =>
                !automatic.has(id) &&
                !ungrounded.has(id) &&
                (!proposalKeys.has(id) || acceptedKeys.has(id)),
            ),
          ),
          ...adjudicatedConflicts,
        ];
        const keys = new Map<string, string>();
        const additions: MemoryDocument[] = [];
        const next: MemoryState = structuredClone(base.state);
        if (next.pending) throw new Error('memory_projection_pending');
        const active = new Set([...next.promotedIds, ...(next.scopedPreferenceIds ?? [])]);
        const automaticMerges = new Set<string>();
        const retiredLinks = new Map<string, string[]>();
        let globalChanged = false;
        const retire = (id: string) => {
          const document = all.get(id)!;
          retirePreferenceEvidence(next, document);
          next.removed[id] = createdAt;
          if (document.automaticPreference) {
            next.forgottenAutomaticPreferences ??= {};
            next.forgottenAutomaticPreferences[
              fingerprint(preferenceIdentity(document.automaticPreference, document.content))
            ] = createdAt;
          }
          for (const source of document.sources) {
            excluded.add(source.sourceId);
            const ids = retiredLinks.get(source.sourceId) ?? [];
            ids.push(id);
            retiredLinks.set(source.sourceId, ids);
          }
          globalChanged ||= next.promotedIds.includes(id);
          next.promotedIds = next.promotedIds.filter((x) => x !== id);
          next.scopedPreferenceIds = next.scopedPreferenceIds?.filter((x) => x !== id) ?? [];
          active.delete(id);
          mergedById.delete(id);
        };
        for (const id of deletedIds) retire(id);
        for (const [index, proposal] of accepted.entries()) {
          const { key, ...memory } = proposal;
          if (operations) {
            const op = operations.byKey.get(key)!;
            const cited = batch.sources.filter((s) =>
              memory.evidence.some((ref) => ref.sourceId === s.sourceId),
            );
            const id = batch.batchId + ':' + String(index).padStart(4, '0');
            const { changes, removals, addition, targetDetails } = planOperation(
              op,
              memory,
              cited,
              operations.docs,
              batch.batchId,
              id,
              createdAt,
              deletedIds,
              new Set(next.promotedIds),
            );
            options.onTrace?.({
              stage: 'C4b',
              batchId: batch.batchId,
              candidateKey: key,
              opType: op.type,
              memoryType: memory.type,
              title: memory.title,
              content: memory.content,
              evidence: memory.evidence,
              editTarget: op.edit_target ?? null,
              createdMemoryId: addition?.memoryId ?? null,
              targetResults: targetDetails,
              deletedIds: removals.map((r) => r.memoryId),
            });
            for (const { memoryId, confidence } of removals) {
              conflictDeletes.set(memoryId, confidence);
              deletedIds.add(memoryId);
              retire(memoryId);
            }
            if (!addition && !changes.length && !removals.length) skipped++;
            for (const doc of [...changes, ...(addition ? [addition] : [])]) {
              all.set(doc.memoryId, doc);
              const wasGlobal = next.promotedIds.includes(doc.memoryId);
              if (doc === addition) additions.push(doc);
              else {
                operations.docs.set(wikiFileName(doc.memoryId), doc);
                mergedById.set(doc.memoryId, doc);
                automaticMerges.add(doc.memoryId);
                if (!doc.automaticPreference && next.scopedPreferenceIds?.includes(doc.memoryId))
                  next.scopedPreferenceIds = next.scopedPreferenceIds.filter(
                    (id) => id !== doc.memoryId,
                  );
                merges.push({ previousId: doc.memoryId, candidateKey: key });
              }
              if (options.userFile && (wasGlobal || doc.global)) {
                globalChanged = true;
                if (!doc.global)
                  next.promotedIds = next.promotedIds.filter((old) => old !== doc.memoryId);
                else if (!wasGlobal) next.promotedIds.push(doc.memoryId);
              }
            }
            assessments.push({
              candidateKey: key,
              type: memory.type,
              decision: addition
                ? 'keep'
                : changes.length
                  ? 'merge'
                  : removals.length
                    ? 'conflict'
                    : 'skip',
              reason: op.type,
            });
            continue;
          }
          const identified = automatic.get(key);
          if (identified) {
            const { rule, requestedTarget } = identified;
            if (rule.policy.scope === 'general' && !options.userFile) continue;
            const forgotten =
              next.forgottenAutomaticPreferences?.[
                fingerprint(preferenceIdentity(rule.policy, rule.content))
              ];
            if (
              forgotten &&
              rule.sources.some((source) => Date.parse(source.sourceTime) <= Date.parse(forgotten))
            ) {
              skipped++;
              continue;
            }
            const target = automaticPreferenceTarget(
              rule,
              [...all.values()].filter(
                (entry) => !next.superseded[entry.memoryId] && !next.removed[entry.memoryId],
              ),
              active,
              requestedTarget,
            );
            if (target === undefined || (target && !base.versions.has(target.memoryId))) {
              // Ambiguity or another accepted rule in this batch. Keep the existing behavior.
              skipped++;
              continue;
            }
            const newId = target?.memoryId ?? batch.batchId + ':' + String(index).padStart(4, '0');
            const replace =
              !!target && !!rule.correction && !samePreferenceText(target.content, rule.content);
            if (target && target.certainty === 'confirmed' && rule.policy.confidence === 'medium')
              continue;
            if (
              replace &&
              Math.max(...rule.sources.map((source) => Date.parse(source.sourceTime))) <=
                Math.max(
                  ...(target.origin === 'user' && target.updatedAt
                    ? [Date.parse(target.updatedAt)]
                    : []),
                  ...target.sources.map((source) => Date.parse(source.sourceTime)),
                )
            ) {
              skipped++;
              continue;
            }
            const document: MemoryDocument = {
              ...memory,
              memoryId: newId,
              batchId: target?.batchId ?? batch.batchId,
              createdAt: target?.createdAt ?? createdAt,
              ...(target ? { updatedAt: createdAt } : {}),
              title: rule.policy.confidence === 'high' ? rule.content : memory.title,
              content: rule.content,
              certainty: rule.policy.confidence === 'high' ? 'confirmed' : 'inferred',
              applicability: 'user',
              preferenceScope: rule.policy.scope === 'general' ? 'general' : 'situational',
              evidence: [
                ...new Map(
                  [...(target && !replace ? target.evidence : []), ...rule.evidence].map((item) => [
                    JSON.stringify([item.sourceId, item.quote]),
                    item,
                  ]),
                ).values(),
              ],
              sources: [
                ...new Map(
                  [...(target && !replace ? target.sources : []), ...rule.sources].map((item) => [
                    item.sourceId,
                    item,
                  ]),
                ).values(),
              ],
              automaticPreference: rule.policy,
              ...(replace
                ? {
                    changes: [
                      ...(target!.changes ?? []).slice(-4),
                      {
                        at: createdAt,
                        previousTitle: target!.title,
                        previousContent: target!.content,
                      },
                    ],
                  }
                : target?.changes
                  ? { changes: target.changes }
                  : {}),
              origin: target?.origin ?? 'memory-compress',
            };
            const wasGlobal = next.promotedIds.includes(newId);
            if (rule.policy.scope === 'general' || wasGlobal) {
              if (rule.policy.scope !== 'general')
                next.promotedIds = next.promotedIds.filter((id) => id !== newId);
              else if (!wasGlobal) next.promotedIds.push(newId);
              globalChanged = true;
            }
            if (replace) {
              retirePreferenceEvidence(next, target!);
              for (const source of target!.sources) {
                const ids = retiredLinks.get(source.sourceId) ?? [];
                ids.push(newId);
                retiredLinks.set(source.sourceId, ids);
              }
            }
            if (rule.policy.scope !== 'general') {
              next.scopedPreferenceIds = [...new Set([...(next.scopedPreferenceIds ?? []), newId])];
            }
            active.add(newId);
            all.set(newId, document);
            keys.set(key, newId);
            if (target) {
              mergedById.set(newId, document);
              automaticMerges.add(newId);
            } else additions.push(document);
            continue;
          }
          const memoryId = batch.batchId + ':' + String(index).padStart(4, '0');
          const document: MemoryDocument = {
            ...memory,
            initialConfidence: initialConfidence(memory),
            memoryId,
            batchId: batch.batchId,
            createdAt,
            origin: 'memory-compress',
            sources: evidenceSources.filter((s) =>
              memory.evidence.some((ref) => ref.sourceId === s.sourceId),
            ),
          };
          keys.set(key, memoryId);
          all.set(memoryId, document);
          additions.push(document);
        }
        if (globalChanged) {
          if (operations) next.globalIndexDirty = next.promotedIds.length > 0;
          // Corrections and removals of visible entries take effect at commit.
          // Newly eligible entries wait for the next full organization.
          projectUserFile(
            next,
            base.user,
            base.state.managedText,
            (id) => all.get(id),
            batch.batchId,
            operations
              ? residentIds(base.state).filter((id) => next.promotedIds.includes(id))
              : next.promotedIds,
          );
        }
        const resolve = (id: string) => {
          const resolved = keys.get(id) ?? id;
          if (!all.has(resolved)) throw new Error('memory_unknown_reference');
          return resolved;
        };
        const merged = [...mergedById.values()];
        // Use complete input messages rather than split prompt fragments as future evidence.
        next.attentionSources = recentUserSources(
          fullSources.filter((s) => !excluded.has(s.sourceId)),
        );
        for (const action of supersede) {
          const old = all.get(action.previousId);
          const replacement = keys.get(action.replacementKey);
          if (!old || !replacement || next.superseded[old.memoryId] || next.removed[old.memoryId])
            throw new Error('memory_invalid_supersession');
          const current = all.get(replacement)!;
          if (old.applicability !== current.applicability) throw new Error('memory_scope_mismatch');
          if (old.certainty !== 'inferred' && current.certainty === 'inferred')
            throw new Error('memory_inference_cannot_supersede_fact');
          retirePreferenceEvidence(next, old);
          next.superseded[old.memoryId] = replacement;
        }
        for (const conflict of conflicts) {
          const memoryIds = conflict.memoryIds.map(resolve).filter((id) => !deletedIds.has(id));
          if (memoryIds.length < 2) continue;
          if (memoryIds.some(protectedPreference)) continue;
          if (
            new Set(memoryIds).size !== memoryIds.length ||
            memoryIds.some((id) => next.superseded[id] || next.removed[id])
          )
            throw new Error('memory_invalid_conflict');
          next.conflicts.push({ memoryIds, reason: conflict.reason });
        }
        // A conflict ceases to be active when fewer than two participants remain current.
        next.conflicts = next.conflicts
          .map((c) => ({
            ...c,
            memoryIds: c.memoryIds.filter((id) => !next.superseded[id] && !next.removed[id]),
          }))
          .filter((c) => c.memoryIds.length > 1);
        for (const key of result.promote) {
          if ((keys.has(key) || all.has(key)) && all.get(resolve(key))?.type !== 'user')
            throw new Error('memory_invalid_promotion');
        }
        signal?.throwIfAborted();
        const count = await storage.transaction(context, async (tx) => {
          if (await tx.get('memory-batches', batch.batchId)) return null;
          const current = await tx.get<MemoryState>('memory-state', 'current');
          if (
            (current?.revision ?? null) !== (base.record?.revision ?? null) ||
            (!base.bounded && fingerprint(await documents(tx)) !== fingerprint(base.memories))
          )
            throw new Error('memory_snapshot_conflict');
          for (const value of additions) {
            const stored = await tx.put('memory-documents', {
              id: value.memoryId,
              expectedRevision: null,
              value,
            });
            await enqueueWiki(tx, value.memoryId, stored.revision);
            await projection?.enqueue(tx, value.memoryId);
          }
          for (const value of merged) {
            const currentDoc = await tx.get<MemoryDocument>('memory-documents', value.memoryId);
            if (!currentDoc) throw new Error('memory_invalid_merge');
            if (
              automaticMerges.has(value.memoryId) &&
              currentDoc.revision !== base.versions.get(value.memoryId)
            )
              throw new Error('memory_snapshot_conflict');
            const stored = await tx.put('memory-documents', {
              id: value.memoryId,
              expectedRevision: currentDoc.revision,
              value,
            });
            await enqueueWiki(tx, value.memoryId, stored.revision);
            await projection?.enqueue(tx, value.memoryId);
          }
          for (const id of deletedIds) {
            const currentDoc = await tx.get('memory-documents', id);
            if (!currentDoc || currentDoc.revision !== base.versions.get(id))
              throw new Error('memory_snapshot_conflict');
            await tx.delete('memory-documents', id);
            await projection?.enqueue(tx, id);
            await enqueueWiki(tx, id, null);
          }
          for (const action of supersede) await projection?.enqueue(tx, action.previousId);
          for (const [sourceId, retiredIds] of retiredLinks) {
            const previous = await tx.get<SourceIndexEntry>('memory-sources', sourceId);
            if (!previous) continue;
            const memoryIds = previous.value.memoryIds.filter((id) => !retiredIds.includes(id));
            if (memoryIds.length)
              await tx.put('memory-sources', {
                id: sourceId,
                expectedRevision: previous.revision,
                value: { ...previous.value, memoryIds },
              });
            else await tx.delete('memory-sources', sourceId);
          }
          for (const source of evidenceSources) {
            const previous = await tx.get<SourceIndexEntry>('memory-sources', source.sourceId);
            const memoryIds = [
              ...new Set([
                ...(previous?.value.memoryIds ?? []),
                ...[...additions, ...merged]
                  .filter((d) => d.sources.some((s) => s.sourceId === source.sourceId))
                  .map((d) => d.memoryId),
              ]),
            ];
            if (!memoryIds.length) continue;
            await tx.put('memory-sources', {
              id: source.sourceId,
              expectedRevision: previous?.revision ?? null,
              value: {
                memoryIds,
                conversationId: source.conversationId ?? null,
                origin: source.origin ?? null,
                sourceTime: source.sourceTime,
              },
            });
          }
          await tx.put('memory-state', {
            id: 'current',
            expectedRevision: current?.revision ?? null,
            value: next,
          });
          await tx.put('memory-batches', {
            id: batch.batchId,
            expectedRevision: null,
            value: {
              inputTokenUpperBound,
              observedInputTokens: generated.inputTokens ?? null,
              threadId: generated.threadId ?? null,
              countingMethod: 'o200k-base-estimate-plus-adapter-reserve',
              model: model.model,
              promptVersion: `memory.organize@${memoryOrganizerVersion}`,
              createdAt,
              count: additions.length,
              mergedCount: merged.length,
              promotedCount: next.promotedIds.filter((id) => !base.state.promotedIds.includes(id))
                .length,
              demotedCount: base.state.promotedIds.filter((id) => !next.promotedIds.includes(id))
                .length,
              skippedCount:
                suppressed +
                (operations
                  ? assessments.filter((a) => a.decision === 'skip').length
                  : proposals.length - accepted.length - merges.length),
              sourceIds: [...new Set(batch.sources.map((s) => s.sourceId))],
              decisions: {
                ...(forgottenIds.size ? { forgottenIds: [...forgottenIds] } : {}),
                ...(conflictDeletes.size
                  ? { conflictDeletes: Object.fromEntries(conflictDeletes) }
                  : {}),
                supersede,
                conflicts,
                promote: next.promotedIds.filter((id) => !base.state.promotedIds.includes(id)),
                ...(operations
                  ? {
                      operations: [...operations.byKey.values()].map(
                        ({ type, edit_target, target, confidence }) => ({
                          type,
                          edit_target,
                          target,
                          confidence,
                        }),
                      ),
                    }
                  : {}),
                merges,
                assessments,
              },
            },
          });
          return additions.length;
        });
        if (count === null) reused++;
        else {
          created += count;
          updated += merged.length;
          await flushWiki(context);
          if (!projection)
            for (const id of deletedIds) await deleteMemoryEmbedding(storage, context, id);
          await syncEmbeddings(context, [...additions, ...merged]);
          await flushProjection(context);
          log.info('memory_generation.committed', {
            batchId: batch.batchId,
            threadId: generated.threadId ?? null,
            created: count,
            merged: merged.map((m) => m.memoryId),
            memoryIds: additions.map((addition) => addition.memoryId),
            sourceIds: [...new Set(batch.sources.map((source) => source.sourceId))],
            sourceKinds: [...new Set(batch.sources.map((source) => source.origin ?? 'session'))],
            embedding: projection ? 'memory-store' : embedder ? 'enabled' : 'disabled',
          });
        }
        await publish(context);
      }
      await refreshGlobalIndex(context);
      return {
        batches: batches.length,
        created,
        reused,
        ...(updated ? { updated } : {}),
        filtered: filtered + skipped,
      };
    },
    async search(context, query) {
      const recalled = new Set(
        projection && query.text
          ? await projection.recallIds(
              context,
              query.text,
              query.limit ?? 50,
              'keyword',
              query.type,
            )
          : [],
      );
      const result = await storage.transaction(context, async (tx) => {
        const state = (await tx.get<MemoryState>('memory-state', 'current'))?.value ?? emptyState();
        const typeCounts = { observation: 0, experience: 0, reflection: 0, user: 0 };
        const offset = Number(query.cursor ?? 0);
        if (!Number.isSafeInteger(offset) || offset < 0)
          throw new ApplicationError('invalid_request', 'invalid_page_cursor');
        let pageRecords: StoredRecord<MemoryDocument>[];
        let total: number;
        if (!query.text && tx.wikiPage) {
          const page = await tx.wikiPage({
            ...query,
            offset,
            superseded: Object.keys(state.superseded),
          });
          for (const { type, count } of page.counts) typeCounts[type as MemoryType] = count;
          total = query.type
            ? typeCounts[query.type]
            : page.counts.reduce((sum, item) => sum + item.count, 0);
          pageRecords = await Promise.all(
            page.ids.map(async (id) => {
              const record = await tx.get<MemoryDocument>('memory-documents', id);
              if (!record) throw new Error('memory_page_record_missing');
              return record;
            }),
          );
        } else {
          const matched: StoredRecord<MemoryDocument>[] = [];
          const needle = query.text?.toLocaleLowerCase();
          let cursor: string | undefined;
          do {
            const page = await tx.list<MemoryDocument>('memory-documents', {
              limit: 200,
              ...(cursor ? { cursor } : {}),
            });
            for (const record of page.items) {
              const { value } = record;
              if (state.superseded[value.memoryId] || !isMemoryRecallEligible(value)) continue;
              typeCounts[value.type]++;
              if (query.type && value.type !== query.type) continue;
              if (
                needle &&
                !recalled.has(value.memoryId) &&
                !`${value.title}\n${value.content}`.toLocaleLowerCase().includes(needle)
              )
                continue;
              matched.push(record);
            }
            cursor = page.nextCursor;
          } while (cursor);
          matched.sort(
            (a, b) =>
              b.value.createdAt.localeCompare(a.value.createdAt) ||
              a.value.memoryId.localeCompare(b.value.memoryId),
          );
          total = matched.length;
          pageRecords = matched.slice(offset, offset + query.limit);
        }
        const items = pageRecords.map(
          ({ value, revision }): MemoryRecord => ({
            ...withValueOnlyImportance(value),
            revision,
            review: {
              conflictsWith: [
                ...new Set(
                  state.conflicts
                    .filter((c) => c.memoryIds.includes(value.memoryId))
                    .flatMap((c) => c.memoryIds.filter((id) => id !== value.memoryId)),
                ),
              ],
              promoted: residentIds(state).includes(value.memoryId) && !state.pending,
            },
          }),
        );
        return {
          items,
          total,
          typeCounts,
          ...(offset + query.limit < total ? { nextCursor: String(offset + query.limit) } : {}),
        };
      });
      log.info('memory_recall.keyword_finished', {
        queryBytes: query.text ? Buffer.byteLength(query.text, 'utf8') : 0,
        resultCount: result.items.length,
        limit: query.limit ?? null,
      });
      return result;
    },
    async get(context, memoryId) {
      const [record] = await getRecords(context, [memoryId]);
      if (!record) throw new ApplicationError('not_found', 'Memory not found');
      return record;
    },
    async bySource(context, sourceId) {
      return storage.transaction(context, async (tx) => {
        const index = await tx.get<SourceIndexEntry>('memory-sources', sourceId);
        if (!index) return [];
        const state = (await tx.get<MemoryState>('memory-state', 'current'))?.value ?? emptyState();
        const memories: MemoryDocument[] = [];
        for (const memoryId of index.value.memoryIds) {
          const record = await tx.get<MemoryDocument>('memory-documents', memoryId);
          if (record && isMemoryRecallEligible(record.value) && !state.superseded[memoryId])
            memories.push(withValueOnlyImportance(record.value));
        }
        return memories;
      });
    },
    async create(context, input: MemoryManualInput, createOptions) {
      const value = manualSchema.parse(input);
      if (value.type === 'reflection' && value.certainty && value.certainty !== 'inferred')
        throw new ApplicationError('invalid_request', 'reflection must stay inferred');
      const now = new Date().toISOString();
      const document: MemoryDocument = {
        ...value,
        ...(await manualMetadata(context, value, now)),
        originalTime: null,
        occurredAt: null,
        validFrom: null,
        validTo: null,
        evidence: [],
        memoryId: `user-${createOptions ? fingerprint(createOptions.operationId) : randomUUID()}`,
        batchId: 'manual',
        createdAt: now,
        origin: 'user',
        sources: [],
      };
      const stored = await storage.transaction(context, async (tx) => {
        const state = await tx.get<MemoryState>('memory-state', 'current');
        if (createOptions) {
          if (state?.value.removed[document.memoryId] || state?.value.superseded[document.memoryId])
            throw new ApplicationError(
              'conflict',
              'Memory created by this operation is no longer active',
            );
          const previous = await tx.get<MemoryDocument>('memory-documents', document.memoryId);
          if (previous) {
            if (
              previous.value.type !== document.type ||
              previous.value.title !== document.title ||
              previous.value.content !== document.content
            )
              throw new ApplicationError('conflict', 'Memory creation operation was already used');
            return previous;
          }
        }
        const record = await tx.put('memory-documents', {
          id: document.memoryId,
          expectedRevision: null,
          value: document,
        });
        await tx.put('memory-state', {
          id: 'current',
          expectedRevision: state?.revision ?? null,
          value: state?.value ?? emptyState(),
        });
        await enqueueWiki(tx, document.memoryId, record.revision);
        await projection?.enqueue(tx, document.memoryId);
        return record;
      });
      const wikiReady = await syncWikiEntry(context, document.memoryId);
      await syncEmbeddings(context, [stored.value]);
      await flushProjection(context);
      return {
        ...stored.value,
        revision: stored.revision,
        ...(wikiReady ? {} : { wikiPending: true }),
      };
    },
    async update(context, memoryId, expectedRevision, patch: MemoryPatch) {
      await publish(context);
      const user = options.userFile ? ((await readOptionalTextFile(options.userFile)) ?? '') : '';
      const updated = await storage.transaction(context, async (tx) => {
        const record = await tx.get<MemoryDocument>('memory-documents', memoryId);
        const stateRecord = await tx.get<MemoryState>('memory-state', 'current');
        const state = stateRecord?.value ?? emptyState();
        if (!record?.value || state.superseded[memoryId] || state.removed[memoryId])
          throw new ApplicationError('not_found', 'Memory not found');
        if (expectedRevision !== null && record.revision !== expectedRevision)
          throw new ApplicationError('conflict', 'Memory revision mismatch');
        const next: MemoryDocument = {
          ...record.value,
          ...(patch.title !== undefined ? { title: patch.title } : {}),
          ...(patch.content !== undefined ? { content: patch.content } : {}),
          ...(patch.certainty !== undefined
            ? { certainty: patch.certainty }
            : record.value.type === 'user' &&
                patch.content !== undefined &&
                patch.content !== record.value.content
              ? { certainty: 'confirmed' as const }
              : {}),
          ...(patch.applicability !== undefined ? { applicability: patch.applicability } : {}),
          ...(patch.uncertainty !== undefined ? { uncertainty: patch.uncertainty } : {}),
          updatedAt: new Date().toISOString(),
          origin: 'user',
        };
        if (
          next.title === record.value.title &&
          next.content === record.value.content &&
          next.certainty === record.value.certainty &&
          next.applicability === record.value.applicability &&
          next.uncertainty === record.value.uncertainty
        ) {
          await enqueueWiki(tx, memoryId, record.revision);
          return { value: record.value, revision: record.revision, changed: false };
        }
        next.changes = [
          ...(record.value.changes ?? []).slice(-4),
          {
            at: next.updatedAt!,
            previousTitle: record.value.title,
            previousContent: record.value.content.slice(0, 1200),
          },
        ];
        if (patch.content !== undefined && patch.content !== record.value.content)
          delete next.description;
        delete next.importance;
        if (!next.global || patch.content !== undefined || patch.certainty !== undefined) {
          delete next.confidence;
          delete next.initialConfidence;
        }
        if (next.type === 'reflection' && next.certainty !== 'inferred')
          throw new ApplicationError('invalid_request', 'reflection must stay inferred');
        const nextState = structuredClone(state);
        if (nextState.pending) throw new Error('memory_projection_pending');
        if (patch.content !== undefined && patch.content !== record.value.content)
          retirePreferenceEvidence(nextState, record.value);
        if (
          options.userFile &&
          nextState.promotedIds.includes(memoryId) &&
          (patch.title !== undefined ||
            patch.content !== undefined ||
            patch.applicability !== undefined ||
            patch.certainty !== undefined)
        ) {
          const byId = new Map<string, MemoryDocument>();
          for (const id of state.promotedIds) {
            const found = await tx.get<MemoryDocument>('memory-documents', id);
            if (found) byId.set(id, found.value);
          }
          byId.set(memoryId, next);
          if (
            next.applicability !== 'user' ||
            (!next.global && (next.preferenceScope !== 'general' || next.certainty === 'inferred'))
          ) {
            if (next.global) next.global = false;
            nextState.promotedIds = nextState.promotedIds.filter((id) => id !== memoryId);
          }
          nextState.globalIndexDirty = nextState.promotedIds.length > 0;
          projectUserFile(
            nextState,
            user,
            state.managedText,
            (id) => byId.get(id),
            memoryId,
            residentIds(state).filter((id) => nextState.promotedIds.includes(id)),
          );
        }
        const stored = await tx.put('memory-documents', {
          id: memoryId,
          expectedRevision: record.revision,
          value: next,
        });
        await tx.put('memory-state', {
          id: 'current',
          expectedRevision: stateRecord?.revision ?? null,
          value: nextState,
        });
        await enqueueWiki(tx, memoryId, stored.revision);
        await projection?.enqueue(tx, memoryId);
        return { value: next, revision: stored.revision, changed: true };
      });
      const wikiReady = await syncWikiEntry(context, memoryId);
      if (updated.changed) await syncEmbeddings(context, [updated.value]);
      await flushProjection(context);
      await publish(context);
      return {
        ...updated.value,
        revision: updated.revision,
        ...(wikiReady ? {} : { wikiPending: true }),
      };
    },
    async remove(context, memoryId, expectedRevision) {
      await publish(context);
      const user = options.userFile ? ((await readOptionalTextFile(options.userFile)) ?? '') : '';
      await storage.transaction(context, async (tx) => {
        const record = await tx.get<MemoryDocument>('memory-documents', memoryId);
        const stateRecord = await tx.get<MemoryState>('memory-state', 'current');
        const state = stateRecord?.value ?? emptyState();
        if (!record?.value || state.superseded[memoryId] || state.removed[memoryId])
          throw new ApplicationError('not_found', 'Memory not found');
        if (expectedRevision !== null && record.revision !== expectedRevision)
          throw new ApplicationError('conflict', 'Memory revision mismatch');
        const next = structuredClone(state);
        if (next.pending) throw new Error('memory_projection_pending');
        retirePreferenceEvidence(next, record.value);
        next.removed[memoryId] = new Date().toISOString();
        if (record.value.automaticPreference) {
          next.forgottenAutomaticPreferences ??= {};
          next.forgottenAutomaticPreferences[
            fingerprint(preferenceIdentity(record.value.automaticPreference, record.value.content))
          ] = next.removed[memoryId]!;
        }
        if (next.scopedPreferenceIds)
          next.scopedPreferenceIds = next.scopedPreferenceIds.filter((id) => id !== memoryId);
        // 与 generate 相同的收敛规则：删除后冲突不足两方即失效，晋升随之撤销。
        next.conflicts = next.conflicts
          .map((c) => ({ ...c, memoryIds: c.memoryIds.filter((id) => id !== memoryId) }))
          .filter((c) => c.memoryIds.length > 1);
        next.promotedIds = next.promotedIds.filter((id) => id !== memoryId);
        if (options.userFile && next.promotedIds.length !== state.promotedIds.length) {
          const byId = new Map<string, MemoryDocument>();
          for (const id of state.promotedIds) {
            const found = await tx.get<MemoryDocument>('memory-documents', id);
            if (found) byId.set(id, found.value);
          }
          next.globalIndexDirty = next.promotedIds.length > 0;
          projectUserFile(
            next,
            user,
            state.managedText,
            (id) => byId.get(id),
            memoryId,
            residentIds(state).filter((id) => next.promotedIds.includes(id)),
          );
        }
        await tx.delete('memory-documents', memoryId);
        await enqueueWiki(tx, memoryId, null);
        await projection?.enqueue(tx, memoryId);
        await tx.put('memory-state', {
          id: 'current',
          expectedRevision: stateRecord?.revision ?? null,
          value: next,
        });
      });
      await publish(context);
      await syncWikiEntry(context, memoryId);
      if (projection) await flushProjection(context);
      else await deleteMemoryEmbedding(storage, context, memoryId);
    },
    async similar(context, text, limit = 20, type) {
      if (projection) return recallRecords(context, text, limit, 'hybrid', type);
      if (!embedder) throw new ApplicationError('unavailable', 'memory_embedding_not_configured');
      log.info('memory_recall.similar_started', {
        queryBytes: Buffer.byteLength(text, 'utf8'),
        limit,
        model: embedder.model,
      });
      const state = (
        await storage.transaction(context, (tx) => tx.get<MemoryState>('memory-state', 'current'))
      )?.value;
      const live = state ?? emptyState();
      const result = await searchMemorySimilarity(
        storage,
        context,
        embedder,
        text,
        limit,
        (record) =>
          Boolean(
            !live.superseded[record.memoryId] &&
              !live.removed[record.memoryId] &&
              (!type || record.type === type),
          ),
        nowMs(),
      );
      log.info('memory_recall.similar_finished', {
        queryBytes: Buffer.byteLength(text, 'utf8'),
        limit,
        resultCount: result.length,
        model: embedder.model,
        memoryIds: result.map((record) => record.memoryId),
      });
      return result.map(withValueOnlyImportance);
    },
  };
}

interface SourceIndexEntry {
  memoryIds: string[];
  conversationId: string | null;
  origin: string | null;
  sourceTime: string;
}

function frontmatterLine(key: string, value: string | null | undefined) {
  return value ? `${key}: ${value.replaceAll('\n', ' ')}\n` : '';
}

/** One wiki file per committed memory, with doc-defined frontmatter and source references. */
function renderWiki(memory: MemoryDocument, revision: number) {
  const primary = memory.sources[0];
  const references = memory.sources
    .map((source) => {
      const quotes = memory.evidence
        .filter((ref) => ref.sourceId === source.sourceId)
        .map((ref) => ref.quote)
        .join(' … ');
      return `- [${source.origin ?? source.role}] ${source.sourceId} @ ${source.receivedAt}：${quotes}${
        source.sourceConversation
          ? `\n  source_conversation: ${JSON.stringify(source.sourceConversation)}`
          : ''
      }`;
    })
    .join('\n');
  return `---\nrecord_revision: ${revision}\n${frontmatterLine('title', memory.title)}${frontmatterLine('type', memory.type)}${frontmatterLine('certainty', memory.certainty)}${frontmatterLine('applicability', memory.applicability)}${memory.preferenceScope ? frontmatterLine('preference_scope', memory.preferenceScope) : ''}${frontmatterLine('create_time', memory.createdAt)}${frontmatterLine('update_time', memory.updatedAt ?? null)}${frontmatterLine('description', memory.description)}${frontmatterLine('occur_date', memory.occurDate)}${frontmatterLine('valid_to', memory.validToDate)}${frontmatterLine('global', memory.global == null ? null : String(memory.global))}${frontmatterLine('reference_type', primary?.origin ?? null)}${frontmatterLine('reference_id', primary?.sourceId ?? null)}${frontmatterLine('reference_time', primary?.receivedAt ?? null)}${frontmatterLine('source', memory.origin)}${frontmatterLine('confidence', memory.confidence == null ? null : String(memory.confidence))}${frontmatterLine('importance', memory.importance ? JSON.stringify(memory.importance) : null)}---\n${memory.content}\n${memory.uncertainty ? `\n不确定性：${memory.uncertainty}\n` : ''}${references ? `\n## 来源\n${references}\n` : ''}`;
}
