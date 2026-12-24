import { createHash } from 'node:crypto';
import type { ToolService } from '@hi-harness/tools';
import { z } from 'zod';
import {
  ApplicationError,
  dataScopeKey,
  type Event,
  type EventTarget,
  type JsonValue,
  type MemoryRecallItem,
  type RequestContext,
} from '@hi-harness/contracts';
import type { ConversationService } from '@hi-harness/conversations';
import type { EventService } from '@hi-harness/events';
import { canonical } from '@hi-harness/harness-adapter';
import type { MemoryService } from '@hi-harness/memory';
import {
  generatedMemoryIdPrefix,
  type MemoryGenerationProjection,
  type MemoryRecord,
  type MemoryService as GeneratedMemoryService,
} from '@hi-harness/memory/generation';
import type { PlannedMemoryStore, SqliteStorageHandle } from '@hi-harness/storage';
import { centerExcerpt } from './memory-context.js';
import { memoryGetDescription } from './memory-get-description.js';
import { createOriginalReads } from './original-context.js';
import { normalizeMemoryTag, type RecalledMemoryTags } from './recalled-tags.js';
import type { RuntimeServiceDependencies } from '../../api.js';

const input = z.strictObject({
  path: z.string().min(1).max(512).optional(),
  ids: z.array(z.string().min(1).max(512)).min(1).max(8).optional(),
  from: z.number().int().positive().default(1),
  lines: z.number().int().min(1).max(120).default(120),
  includeEvidence: z.boolean().optional(),
  query: z.string().trim().min(1).max(1024).optional(),
});
const searchInput = z.strictObject({
  query: z.string().trim().min(1).max(4096),
  currentSource: z
    .json()
    .optional()
    .describe('Current authorized source locator, as required by the distribution.'),
});

const originalInput = searchInput.pick({ query: true });

const verifiedSourceIdentity = z
  .record(z.string(), z.json())
  .refine((value) => Object.keys(value).length > 0);

export interface LocalMemoryReader {
  originalNeighbors?: PlannedMemoryStore['originalNeighbors'];
  store: Pick<MemoryService, 'get' | 'recall'>;
  projection: Pick<MemoryGenerationProjection, 'filterForConversation'>;
  generated: Pick<GeneratedMemoryService, 'get' | 'search'>;
}

/** What one memory_search_local call handed to a Goal run for history insight dedupe. */
export interface IssuedMemorySearch {
  /** Present when the distribution verified the current source for this search. */
  sourceKey?: string;
  /** Publishable candidate memoryIds, with the generated revision each excerpt came from. */
  history: ReadonlyMap<string, number | undefined>;
}

/**
 * Evidence keys are valid only in the run that searched. One publication takes its keys from one
 * search: that search's sourceKey when it verified one, plus at least one of its candidates.
 */
export interface IssuedMemoryEvidence {
  issue(context: RequestContext, goalId: string, runId: string, search: IssuedMemorySearch): void;
  has(
    context: RequestContext,
    goalId: string,
    runId: string,
    keys: readonly string[],
  ): Promise<boolean>;
}

const historyRecallTopK = 5;
const issuedRunLimit = 500;
const issuedSearchesPerRun = 32;

/** The candidate keys when every key came from this search, including its sourceKey if any. */
function historyKeys(search: IssuedMemorySearch, keys: readonly string[]) {
  const history = keys.filter((key) => key !== search.sourceKey);
  const sourced = search.sourceKey === undefined || history.length === keys.length - 1;
  return sourced && history.length > 0 && history.every((key) => search.history.has(key))
    ? history
    : undefined;
}

/** Held in process memory and bounded to recent runs and searches. */
export function createIssuedMemoryEvidence(
  local: () => LocalMemoryReader | undefined,
): IssuedMemoryEvidence {
  const runs = new Map<string, Map<string, IssuedMemorySearch>>();
  const runKey = (context: RequestContext, goalId: string, runId: string) =>
    JSON.stringify([dataScopeKey(context.scope), context.principalId, goalId, runId]);
  // A revision recorded at search time must still be the live one when the insight is published.
  async function current(context: RequestContext, memoryId: string, revision: number) {
    const generated = local()?.generated;
    if (!generated) return false;
    const record = await generated
      .get(context, memoryId.slice(generatedMemoryIdPrefix.length))
      .catch((e: unknown) => {
        if (e instanceof ApplicationError && e.code === 'not_found') return undefined;
        throw e;
      });
    return record?.revision === revision;
  }
  return {
    issue(context, goalId, runId, search) {
      const id = runKey(context, goalId, runId);
      const searches = runs.get(id) ?? new Map<string, IssuedMemorySearch>();
      // Re-insert so the most recent runs and searches are kept.
      runs.delete(id);
      runs.set(id, searches);
      const searchId = JSON.stringify([search.sourceKey, [...search.history].sort()]);
      searches.delete(searchId);
      searches.set(searchId, search);
      for (const key of searches.keys()) {
        if (searches.size <= issuedSearchesPerRun) break;
        searches.delete(key);
      }
      for (const key of runs.keys()) {
        if (runs.size <= issuedRunLimit) break;
        runs.delete(key);
      }
    },
    async has(context, goalId, runId, keys) {
      const searches = [...(runs.get(runKey(context, goalId, runId))?.values() ?? [])];
      for (const search of searches.reverse()) {
        const history = historyKeys(search, keys);
        if (!history) continue;
        const revisions = await Promise.all(
          history.map((key) => {
            const revision = search.history.get(key);
            return revision === undefined || current(context, key, revision);
          }),
        );
        return revisions.every(Boolean);
      }
      return false;
    },
  };
}

interface LocalMemorySourceVerification {
  verify: NonNullable<RuntimeServiceDependencies['verifyLocalMemorySource']>;
  events(): Pick<EventService, 'getDelivery' | 'getBatch' | 'get'> | undefined;
  sources(): Pick<ToolService, 'invoke'> | undefined;
}

async function triggeringEvents(
  service: ReturnType<LocalMemorySourceVerification['events']>,
  context: RequestContext,
  sourceId: string,
  goalSessionId: string,
): Promise<readonly Event[]> {
  if (!service) return [];
  const owns = (target: EventTarget) =>
    target.type === 'goal_session' && target.id === goalSessionId;
  const action = ({ tag, target }: { tag: string; target: EventTarget }) =>
    tag === 'do' && owns(target);
  const delivery = await service.getDelivery(context, sourceId);
  if (delivery && !owns(delivery.target)) return [];
  const batch = delivery ?? (await service.getBatch(context, sourceId));
  if (batch) {
    const decided = 'batch' in batch ? batch.batch : batch.result;
    return (
      decided?.events
        .filter(({ decision_result }) => action(decision_result))
        .map(({ event }) => event) ?? []
    );
  }
  const record = await service.get(context, sourceId);
  if (!record || record.expiredAt || record.evaluation?.status !== 'decided') return [];
  return record.evaluation.decisions.some(action) ? [record.received.event] : [];
}

/**
 * The original sources behind a generated memory: where to reopen a captured chat or event, and
 * the user's own wording when they told the PA directly. The Store item only names the first one.
 */
function memoryEvidence(record: MemoryRecord, maxItems = 3): JsonValue[] {
  return record.evidence.slice(0, maxItems).flatMap(({ sourceId, quote }) => {
    const source = record.sources.find((item) => item.sourceId === sourceId);
    if (!source) return [];
    return [
      {
        sourceId,
        role: source.role,
        sourceTime: source.sourceTime,
        quote,
        ...(sourceId.startsWith('event:') ? { eventId: sourceId.slice(6) } : {}),
        ...(source.conversationId ? { conversationId: source.conversationId } : {}),
        ...(source.sourceConversation
          ? { conversation: source.sourceConversation as JsonValue }
          : {}),
        // The host kept this message as the user typed it to the PA.
        ...(source.preferenceEligible
          ? { userText: Array.from(source.text.trim()).slice(0, 400).join('') }
          : {}),
      },
    ];
  });
}

async function resolveEvidenceOriginalChunks(
  context: RequestContext,
  reader: LocalMemoryReader,
  conversation: Awaited<ReturnType<ConversationService['get']>> | undefined,
  records: readonly MemoryRecord[],
  query: string | undefined,
): Promise<JsonValue[]> {
  const trimmedQuery = query?.trim();
  if (!trimmedQuery || !records.length) return [];
  if (!conversation || (conversation.purpose ?? 'main') !== 'main' || conversation.goalId) {
    return [];
  }
  const conversationIds = new Set<string>();
  const sourceIds = new Set<string>();
  const unlinkedSourceIds = new Set<string>();
  for (const record of records) {
    for (const { sourceId } of record.evidence) {
      const trimmed = sourceId.trim();
      if (!trimmed) continue;
      sourceIds.add(trimmed);
      const colonIdx = trimmed.indexOf(':');
      const prefix = colonIdx > 0 ? trimmed.slice(0, colonIdx) : '';
      const sessionFallback =
        prefix && prefix !== 'event' && prefix !== 'message' ? prefix : undefined;
      if (sessionFallback) sourceIds.add(sessionFallback);
      const matchedSource = record.sources.find((item) => item.sourceId === sourceId);
      if (matchedSource?.conversationId) {
        conversationIds.add(matchedSource.conversationId);
      } else {
        unlinkedSourceIds.add(trimmed);
        if (sessionFallback) unlinkedSourceIds.add(sessionFallback);
      }
    }
  }
  if (!conversationIds.size && !sourceIds.size) return [];

  const runScopedRecall = async (filter: {
    sourceIds?: readonly string[];
    conversationIds?: readonly string[];
  }) => {
    const result = await reader.store
      .recall(context, {
        query: trimmedQuery,
        filter: { sourceKinds: ['original'], ...filter },
        mode: 'hybrid',
        includeGraph: false,
        topK: 5,
        rerank: false,
        maxContentChars: 1200,
      })
      .catch(() => null);
    if (!result?.items.length) return [];
    return reader.projection.filterForConversation(context, result.items, conversation);
  };

  const hits: MemoryRecallItem[] = [];
  if (conversationIds.size) {
    hits.push(...(await runScopedRecall({ conversationIds: [...conversationIds].slice(0, 64) })));
  }
  if (unlinkedSourceIds.size) {
    hits.push(...(await runScopedRecall({ sourceIds: [...unlinkedSourceIds].slice(0, 64) })));
  } else if (!hits.length && sourceIds.size) {
    hits.push(...(await runScopedRecall({ sourceIds: [...sourceIds].slice(0, 64) })));
  }

  const chunks: JsonValue[] = [];
  const seen = new Set<string>();
  let totalBytes = 0;
  for (const item of hits) {
    if (item.source.kind !== 'original') continue;
    const dedupeKey = `${item.memoryId}:${item.sourceSpan.start}`;
    if (seen.has(dedupeKey)) continue;
    seen.add(dedupeKey);
    const content = centerExcerpt(item.content, trimmedQuery, 900);
    const contentBytes = Buffer.byteLength(content, 'utf8');
    if (chunks.length > 0 && totalBytes + contentBytes > 1800) break;
    totalBytes += contentBytes;
    chunks.push({
      readPath: `local/${item.memoryId}`,
      sourceId: item.source.id,
      ...(item.source.conversationId ? { conversationId: item.source.conversationId } : {}),
      ...(item.source.occurredAt ? { occurredAt: item.source.occurredAt } : {}),
      content,
    });
    if (chunks.length >= 2) break;
  }
  return chunks;
}

function searchResultItem({
  memoryId,
  revision,
  chunkId,
  title,
  content,
  source,
  sourceSpan,
  matchedBy,
  truncated,
}: MemoryRecallItem): { [key: string]: JsonValue } {
  const { kind, id, version, uri, occurredAt, factOccurredAt, conversationId } = source;
  return {
    memoryId,
    revision,
    chunkId,
    ...(title === undefined ? {} : { title }),
    readPath: `local/${memoryId}`,
    content,
    sourceSpan,
    source: {
      kind,
      id,
      ...(version === undefined ? {} : { version }),
      ...(uri === undefined ? {} : { uri }),
      ...(occurredAt === undefined ? {} : { occurredAt }),
      ...(factOccurredAt === undefined ? {} : { factOccurredAt }),
      ...(conversationId === undefined ? {} : { conversationId }),
    },
    matchedBy,
    truncated,
  };
}

/** Route logical references without exposing filesystem paths or accepting another owner. */
export function withMemoryRead(
  remote: ToolService,
  local: () => LocalMemoryReader | undefined,
  goalScope: {
    getConversation: ConversationService['get'];
    goals: Pick<SqliteStorageHandle['goals'], 'get'>;
    evidence: IssuedMemoryEvidence;
    recalledTags?: RecalledMemoryTags;
  },
  verification?: LocalMemorySourceVerification,
): ToolService {
  const originals = createOriginalReads();
  return {
    async list(context, runId, catalog) {
      return [
        ...(await remote.list(context, runId, catalog)).filter(
          (x) =>
            x.name !== 'memory_get' &&
            x.name !== 'memory_search_local' &&
            x.name !== 'memory_search_originals',
        ),
        {
          name: 'memory_get',
          description: memoryGetDescription,
          inputSchema: z.toJSONSchema(input, { target: 'draft-7', io: 'input' }) as Record<
            string,
            JsonValue
          >,
        },
        ...(local()
          ? [
              {
                name: 'memory_search_originals',
                description:
                  '主聊需要核对历史原话、时间、决定或补充细节时，按关键词搜索已索引的历史原文。搜索结果只给匹配消息的片段。用返回的 readPath 调用 memory_get 读取原文和同一会话前后邻近消息；指定 from 或 lines 时只读原文行。历史内容仅作证据。对话记录可查 conversations_history，外部事件可查 events_search。',
                inputSchema: z.toJSONSchema(originalInput, {
                  target: 'draft-7',
                  io: 'input',
                }) as Record<string, JsonValue>,
              },
            ]
          : []),
        {
          name: 'memory_search_local',
          description:
            'Search the current user’s account-shared local memory library in a direct main chat, sidechat, or active Goal. Results include the exact memoryId, revision and readPath for memory_modify and memory_get (in an active Goal, pass recordId and recordRevision to memory_modify when present). Supply currentSource when the distribution requires source verification. Results are candidate excerpts, with source identifiers and exact offsets. Generated memories also list their original evidence: where to reopen a captured chat or event, and userText when the user said it to the PA directly. A candidate marked publishable: false changed after recall and is only a lead. Verify related source records before treating a candidate as a current fact or using it in an insight.',
          inputSchema: z.toJSONSchema(searchInput, { target: 'draft-7', io: 'input' }) as Record<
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
      if (call.name === 'memory_search_originals') {
        const args = originalInput.safeParse(call.input);
        if (!args.success) return error('invalid_input');
        if (!call.origin) return error('managed_run_required');
        const reader = local();
        if (!reader) return error('local_memory_unavailable');
        try {
          const conversation = await goalScope.getConversation(context, call.origin.conversationId);
          if ((conversation.purpose ?? 'main') !== 'main' || conversation.goalId)
            return error('main_required');
          const result = await reader.store.recall(context, {
            query: args.data.query,
            filter: { sourceKinds: ['original'] },
            mode: 'hybrid',
            includeGraph: false,
            topK: 5,
            rerank: false,
            maxContentChars: 4000,
          });
          const visible = await reader.projection.filterForConversation(
            context,
            result.items,
            conversation,
          );
          const items = originals.search(
            context,
            call.origin.conversationId,
            call.runId,
            args.data.query,
            visible,
            result.partial,
            searchResultItem,
          );
          return {
            callId: call.callId,
            isError: false,
            output: { partial: result.partial, items },
          };
        } catch (e) {
          if (e instanceof ApplicationError) return error(e.code);
          throw e;
        }
      }
      if (call.name === 'memory_search_local') {
        const args = searchInput.safeParse(call.input);
        if (!args.success) return error('invalid_input');
        const { origin } = call;
        if (!origin) return error('managed_run_required');
        try {
          const conversation = await goalScope.getConversation(context, origin.conversationId);
          if (conversation.purpose !== 'goal' && origin.trigger?.kind === 'human') {
            if (args.data.currentSource !== undefined) return error('invalid_input');
            const library = local()?.generated;
            if (!library) return error('local_memory_unavailable');
            const { items, total } = await library.search(context, {
              text: args.data.query,
              limit: historyRecallTopK,
            });
            return {
              callId: call.callId,
              isError: false,
              output: {
                source: 'local',
                partial: total > items.length,
                items: items.map(({ memoryId, revision, title, content, type }) => ({
                  memoryId,
                  revision,
                  title,
                  type,
                  content: Array.from(content).slice(0, 800).join(''),
                  readPath: `local/${generatedMemoryIdPrefix}${memoryId}`,
                })),
              },
            };
          }
          if (conversation.purpose !== 'goal' || !conversation.goalId)
            return error('active_goal_required');
          const goal = await goalScope.goals.get(context.scope, conversation.goalId);
          if (!goal || goal.ownerPrincipalId !== context.principalId || goal.state !== 'active')
            return error('active_goal_required');
          let sourceKey: string | undefined;
          if (verification) {
            try {
              const sources = verification.sources();
              if (!sources) return error('current_source_unverified');
              const trigger = origin.trigger;
              const events =
                trigger?.kind === 'event'
                  ? await triggeringEvents(
                      verification.events(),
                      context,
                      trigger.sourceId,
                      goal.goalSessionId,
                    )
                  : undefined;
              if (trigger?.kind === 'event' && !events?.length)
                return error('current_source_unverified');
              const verified = await verification.verify(context, {
                origin,
                source: args.data.currentSource,
                events,
                readSource(name, input) {
                  return sources.invoke(context, {
                    name,
                    input,
                    origin,
                    runId: call.runId,
                    callId: call.callId,
                  });
                },
              });
              const identity = verifiedSourceIdentity.safeParse(verified);
              if (!identity.success) return error('current_source_unverified');
              // Canonicalize the verifier's identity so evidence dedupes across equivalent reads.
              sourceKey =
                'source:' +
                createHash('sha256').update(canonical(identity.data)).digest('hex').slice(0, 32);
            } catch {
              return error('current_source_unverified');
            }
            const currentGoal = await goalScope.goals.get(context.scope, goal.goalId);
            if (
              currentGoal?.ownerPrincipalId !== context.principalId ||
              currentGoal.state !== 'active'
            )
              return error('active_goal_required');
          }
          const reader = local();
          if (!reader) return error('local_memory_unavailable');
          const result = await reader.store.recall(context, {
            query: args.data.query,
            mode: 'hybrid',
            topK: historyRecallTopK,
            rerank: false,
            maxContentChars: 4000,
          });
          const visible = await reader.projection.filterForConversation(
            context,
            result.items,
            conversation,
          );
          // Projection may prepend preference guidance. Keep evidence text tied to Store offsets.
          const visibleChunks = new Set(visible.map((item) => item.chunkId));
          const found = result.items.filter((item) => visibleChunks.has(item.chunkId));
          const history = new Map<string, number | undefined>();
          const docCache = new Map<string, string | undefined>();
          const items = await Promise.all(
            found.map(async (item) => {
              let fromLine = 1;
              if (item.sourceSpan.start > 0) {
                let docContent = docCache.get(item.memoryId);
                if (!docCache.has(item.memoryId)) {
                  const full =
                    typeof reader.store.get === 'function'
                      ? await reader.store.get(context, item.memoryId).catch(() => null)
                      : null;
                  docContent = full && 'content' in full ? full.content : undefined;
                  docCache.set(item.memoryId, docContent);
                }
                if (docContent) {
                  fromLine = docContent.slice(0, item.sourceSpan.start).split(/\r?\n/).length;
                }
              }
              const output = {
                ...searchResultItem(item),
                ...(fromLine > 1 ? { fromLine } : {}),
              };
              if (!item.memoryId.startsWith(generatedMemoryIdPrefix)) {
                history.set(item.memoryId, undefined);
                return output;
              }
              const rawMemoryId = item.memoryId.slice(generatedMemoryIdPrefix.length);
              const record = await reader.generated
                .get(context, rawMemoryId)
                .catch((e: unknown) => {
                  if (e instanceof ApplicationError && e.code === 'not_found') return undefined;
                  throw e;
                });
              // Only the revision the projection admitted lends its sources or supports an insight.
              if (!record || String(record.revision) !== item.source.version)
                return { ...output, publishable: false };
              history.set(item.memoryId, record.revision);
              return {
                ...output,
                recordId: record.memoryId ?? rawMemoryId,
                recordRevision: record.revision,
                evidence: memoryEvidence(record),
              };
            }),
          );
          goalScope.evidence.issue(context, goal.goalId, call.runId, {
            ...(sourceKey ? { sourceKey } : {}),
            history,
          });
          return {
            callId: call.callId,
            isError: false,
            output: {
              source: 'local',
              mode: result.mode,
              partial: result.partial,
              ...(sourceKey ? { sourceKey } : {}),
              items,
            },
          };
        } catch (e) {
          if (e instanceof ApplicationError) return error(e.code);
          throw e;
        }
      }
      if (call.name !== 'memory_get') return remote.invoke(context, call);
      const args = input.safeParse(call.input);
      if (!args.success) return error('invalid_input');
      const { path: rawPath, ids, from, lines, includeEvidence, query } = args.data;
      if (!rawPath && !ids?.length) return error('invalid_input');
      const origin = call.origin;

      const resolveRef = (ref: string): { tag?: string; path: string; query?: string } | null => {
        const tag = normalizeMemoryTag(ref);
        if (!tag) return { path: ref };
        if (!origin || !goalScope.recalledTags) return null;
        const resolved = goalScope.recalledTags.resolve(context, origin.conversationId, tag);
        return resolved ?? null;
      };

      if (ids?.length) {
        const reader = local();
        let conversation: Awaited<ReturnType<ConversationService['get']>> | undefined;
        let conversationLoaded = false;
        const getConv = async () => {
          if (conversationLoaded) return conversation;
          conversationLoaded = true;
          if (!origin) return undefined;
          conversation = await goalScope.getConversation(context, origin.conversationId);
          return conversation;
        };
        const items: JsonValue[] = [];
        const evidenceRecords: MemoryRecord[] = [];
        let fallbackQuery: string | undefined;
        const seenRefs = new Set<string>();
        try {
          for (const rawRef of ids) {
            const normalizedKey = normalizeMemoryTag(rawRef) ?? rawRef;
            if (seenRefs.has(normalizedKey)) continue;
            seenRefs.add(normalizedKey);
            const resolved = resolveRef(rawRef);
            if (!resolved) {
              items.push({ id: rawRef, status: 'not_found' });
              continue;
            }
            if (resolved.query && !fallbackQuery) fallbackQuery = resolved.query;
            if (!resolved.path.startsWith('local/')) {
              const remoteResult = await remote.invoke(context, {
                ...call,
                input: { path: resolved.path.replace(/^remote\//, ''), from, lines },
              });
              items.push({
                id: resolved.tag ?? rawRef,
                path: resolved.path,
                ...(remoteResult.isError
                  ? { status: 'error', error: remoteResult.output }
                  : { result: remoteResult.output }),
              });
              continue;
            }
            if (!reader) return error('local_memory_unavailable');
            const id = resolved.path.slice(6);
            if (!/^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/.test(id)) {
              items.push({
                id: resolved.tag ?? rawRef,
                path: resolved.path,
                status: 'invalid_path',
              });
              continue;
            }
            const conv = await getConv();
            const readLibrary =
              id.startsWith(generatedMemoryIdPrefix) &&
              origin?.trigger?.kind === 'human' &&
              conv?.purpose !== 'goal';
            const doc = readLibrary
              ? await reader.generated
                  .get(context, id.slice(generatedMemoryIdPrefix.length))
                  .catch((e: unknown) => {
                    if (e instanceof ApplicationError && e.code === 'not_found') return null;
                    throw e;
                  })
              : await reader.store.get(context, id);
            if (!doc || ('status' in doc && doc.status === 'deleted')) {
              items.push({ id: resolved.tag ?? rawRef, path: resolved.path, status: 'not_found' });
              continue;
            }
            if (readLibrary && 'evidence' in doc) {
              evidenceRecords.push(doc);
              items.push({
                id: resolved.tag ?? rawRef,
                path: resolved.path,
                revision: doc.revision,
                evidence: memoryEvidence(doc, 6),
              });
            } else {
              items.push({
                id: resolved.tag ?? rawRef,
                path: resolved.path,
                text: doc.content.slice(0, 4000),
              });
            }
          }
          const originalChunks =
            reader && evidenceRecords.length
              ? await resolveEvidenceOriginalChunks(
                  context,
                  reader,
                  await getConv(),
                  evidenceRecords,
                  query ?? fallbackQuery,
                )
              : [];
          return {
            callId: call.callId,
            isError: false,
            output: {
              source: 'local',
              items,
              ...(originalChunks.length ? { originalChunks } : {}),
            },
          };
        } catch (e) {
          if (e instanceof ApplicationError) return error(e.code);
          throw e;
        }
      }

      const resolvedSingle = resolveRef(rawPath!);
      if (!resolvedSingle) {
        return {
          callId: call.callId,
          isError: false,
          output: { source: 'local', status: 'not_found', path: rawPath! },
        };
      }
      const path = resolvedSingle.path;
      if (!path.startsWith('local/'))
        return remote.invoke(context, {
          ...call,
          input: { path: path.replace(/^remote\//, ''), from, lines },
        });
      const id = path.slice(6);
      if (!/^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/.test(id)) return error('invalid_path');
      const reader = local();
      if (!reader) return error('local_memory_unavailable');
      try {
        const conversation =
          origin &&
          (id.startsWith(generatedMemoryIdPrefix) ||
            includeEvidence ||
            resolvedSingle.tag !== undefined ||
            query !== undefined)
            ? await goalScope.getConversation(context, origin.conversationId)
            : undefined;
        const readLibrary =
          id.startsWith(generatedMemoryIdPrefix) &&
          origin?.trigger?.kind === 'human' &&
          conversation?.purpose !== 'goal';
        const doc = readLibrary
          ? await reader.generated
              .get(context, id.slice(generatedMemoryIdPrefix.length))
              .catch((e: unknown) => {
                if (e instanceof ApplicationError && e.code === 'not_found') return null;
                throw e;
              })
          : await reader.store.get(context, id);
        if (!doc || ('status' in doc && doc.status === 'deleted'))
          return {
            callId: call.callId,
            isError: false,
            output: { source: 'local', status: 'not_found', path },
          };
        const ranged =
          typeof call.input === 'object' &&
          call.input !== null &&
          ('from' in call.input || 'lines' in call.input);
        const content =
          origin && !ranged && 'source' in doc && doc.source.kind === 'original' && !doc.goalId
            ? await originals.read(
                context,
                origin.conversationId,
                call.runId,
                id,
                doc.revision,
                doc.content,
                reader.originalNeighbors,
              )
            : doc.content;
        const all = content.split(/\r?\n/);
        const excerpt = all.slice(from - 1, from - 1 + lines).join('\n');
        let text = excerpt.slice(0, 18000);
        if (/[\uD800-\uDBFF]$/.test(text)) text = text.slice(0, -1);
        const returned = from > all.length ? 0 : text.split('\n').length;
        const wantsEvidence =
          readLibrary &&
          'evidence' in doc &&
          (includeEvidence === true || resolvedSingle.tag !== undefined || query !== undefined);
        const originalChunks = wantsEvidence
          ? await resolveEvidenceOriginalChunks(
              context,
              reader,
              conversation,
              [doc],
              query ?? resolvedSingle.query,
            )
          : [];
        return {
          callId: call.callId,
          isError: false,
          output: {
            source: 'local',
            ...(resolvedSingle.tag ? { tag: resolvedSingle.tag } : {}),
            path,
            text,
            from,
            lines: returned,
            totalLines: all.length,
            ...(readLibrary ? { revision: doc.revision } : {}),
            ...(wantsEvidence ? { evidence: memoryEvidence(doc, 6) } : {}),
            ...(originalChunks.length ? { originalChunks } : {}),
            truncated: text.length < excerpt.length || from - 1 + returned < all.length,
          },
        };
      } catch (e) {
        if (e instanceof ApplicationError) return error(e.code);
        throw e;
      }
    },
  };
}
