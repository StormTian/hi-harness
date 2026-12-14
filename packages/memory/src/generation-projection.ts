import {
  ApplicationError,
  dataScopeKey,
  type RequestContext,
  type SourceConversation,
} from '@hi-harness/contracts';
import type { StorageService, StorageTransaction } from '@hi-harness/storage';
import type { MemoryService } from './api.js';
import { isMemoryRecallEligible, type MemoryDocument, type MemoryType } from './generation-api.js';

const collection = 'memory-recall-pending';
export const generatedMemorySourceKind = 'generated-memory';
export const generatedMemoryIdPrefix = 'generated:';
type RecallStore = Pick<MemoryService, 'get' | 'upsert' | 'remove' | 'recall'>;
type GenerationState = {
  superseded: Record<string, string>;
  removed: Record<string, string>;
  promotedIds?: string[];
};

function canRecall(document: MemoryDocument, state: GenerationState | undefined) {
  if (!isMemoryRecallEligible(document)) return false;
  if (document.automaticPreference)
    return (
      document.automaticPreference.scope === 'general' &&
      !!state?.promotedIds?.includes(document.memoryId)
    );
  // Ordinary preferences are evidence, independent of automatic instruction promotion.
  if (
    document.type !== 'user' ||
    document.origin === 'user' ||
    state?.promotedIds?.includes(document.memoryId)
  )
    return true;
  return (
    !!document.preferenceScope &&
    document.sources.some(
      (source) =>
        source.role === 'user' &&
        source.origin === 'session' &&
        source.preferenceEligible === true &&
        document.evidence.some((e) => e.sourceId === source.sourceId),
    )
  );
}

const situationalReminder =
  '场景偏好（当前明确要求优先）：仅在本次任务符合这条偏好的条件时采用。\n';

export function memorySourceTimeInZone(time: string, timezone: string | null): string {
  if (!timezone || !time.endsWith('Z')) return time;
  const instant = Date.parse(time);
  const offset = new Intl.DateTimeFormat('en', { timeZone: timezone, timeZoneName: 'longOffset' })
    .formatToParts(instant)
    .find((part) => part.type === 'timeZoneName')?.value;
  const match = /^GMT([+-])(\d{2}):(\d{2})$/.exec(offset ?? '');
  if (!match) return time;
  const minutes = (Number(match[2]) * 60 + Number(match[3])) * (match[1] === '+' ? 1 : -1);
  return new Date(instant + minutes * 60_000).toISOString().slice(0, -1) + offset!.slice(3);
}

export function createMemoryGenerationProjection(storage: StorageService, store: RecallStore) {
  const syncing = new Map<string, Promise<void>>();

  async function enqueue(tx: StorageTransaction, id: string, value: true | 'historical' = true) {
    const previous = await tx.get(collection, id);
    await tx.put(collection, { id, expectedRevision: previous?.revision ?? null, value });
  }

  async function drain(context: RequestContext) {
    // Backfill active historical records once. Missing confidence preserves the old rank.
    await storage.transaction(context, async (tx) => {
      const progress = 'memory-recall-projection';
      const initialized = await tx.get(progress, 'initialized');
      const weighted = await tx.get(progress, 'evidence-confidence-v1');
      const gated = await tx.get(progress, 'automatic-preference-scope-v2');
      const manualObservations = await tx.get(progress, 'manual-observations-v1');
      if (initialized && weighted && gated && manualObservations) return;
      const state = (await tx.get<GenerationState>('memory-state', 'current'))?.value;
      let cursor: string | undefined;
      do {
        const page = await tx.list<MemoryDocument>('memory-documents', {
          limit: 100,
          ...(cursor ? { cursor } : {}),
        });
        for (const item of page.items) {
          const eligible = isMemoryRecallEligible(item.value);
          const live = !state?.superseded[item.id] && !state?.removed[item.id];
          const manualObservation =
            item.value.origin === 'user' &&
            item.value.type === 'observation' &&
            item.value.importance == null;
          const needsProjection =
            !weighted ||
            (!gated && eligible && !canRecall(item.value, state)) ||
            (live && (!initialized || (!manualObservations && manualObservation)));
          if (needsProjection && !(await tx.get(collection, item.id)))
            await enqueue(tx, item.id, 'historical');
        }
        cursor = page.nextCursor;
      } while (cursor);
      if (!initialized)
        await tx.put(progress, { id: 'initialized', expectedRevision: null, value: true });
      if (!weighted)
        await tx.put(progress, {
          id: 'evidence-confidence-v1',
          expectedRevision: null,
          value: true,
        });
      if (!gated)
        await tx.put(progress, {
          id: 'automatic-preference-scope-v2',
          expectedRevision: null,
          value: true,
        });
      if (!manualObservations)
        await tx.put(progress, {
          id: 'manual-observations-v1',
          expectedRevision: null,
          value: true,
        });
    });

    let cursor: string | undefined;
    do {
      const page = await storage.transaction(context, (tx) =>
        tx.list<true | 'historical'>(collection, { limit: 100, ...(cursor ? { cursor } : {}) }),
      );
      for (const entry of page.items) {
        const document = await storage.transaction(context, async (tx) => {
          const state = (await tx.get<GenerationState>('memory-state', 'current'))?.value;
          if (state?.superseded[entry.id] || state?.removed[entry.id]) return null;
          const record = await tx.get<MemoryDocument>('memory-documents', entry.id);
          return record && canRecall(record.value, state) ? record : null;
        });
        const memoryId = generatedMemoryIdPrefix + entry.id;
        const stored = await store.get(context, memoryId);
        if (stored?.status === 'active' && stored.source.kind !== generatedMemorySourceKind)
          throw new ApplicationError('conflict', 'generated_memory_projection_id_conflict');
        if (document) {
          const version = String(document.revision);
          if (stored?.status !== 'active' || stored.source.version !== version) {
            const value = document.value;
            const chats = new Map<string, SourceConversation>();
            for (const source of value.sources) {
              const chat = source.sourceConversation;
              if (!chat) continue;
              const key = JSON.stringify([chat.app, chat.connectionId ?? null, chat.id]);
              const previous = chats.get(key);
              const messages = [
                ...new Map(
                  [...(previous?.messages ?? []), ...(chat.messages ?? [])].map((message) => [
                    JSON.stringify(message),
                    message,
                  ]),
                ).values(),
              ];
              chats.set(key, { ...previous, ...chat, ...(messages.length ? { messages } : {}) });
            }
            const first = value.sources.find(
              (source) => source.sourceId === value.evidence[0]?.sourceId,
            );
            const occurredAt = first
              ? memorySourceTimeInZone(first.sourceTime, first.timezone)
              : value.occurredAt;
            const factOccurredAt = value.occurredAt
              ? memorySourceTimeInZone(value.occurredAt, first?.timezone ?? null)
              : null;
            await store.upsert(context, {
              memoryId,
              operationId: 'generation-upsert:' + entry.id + ':' + (stored?.revision ?? 0),
              expectedRevision: stored?.revision ?? null,
              type: value.type,
              title: value.title,
              ...(value.type !== 'experience' && value.confidence !== undefined
                ? { evidenceConfidence: value.confidence }
                : {}),
              content:
                value.type === 'user' && value.certainty === 'inferred'
                  ? '推断偏好（待核实）：仅供相符场景参考，当前明确要求优先。\n' +
                    value.content +
                    (value.profileReason ? '\n适用场景与证据：' + value.profileReason : '')
                  : value.type === 'user' && value.preferenceScope === 'situational'
                    ? situationalReminder + value.content
                    : value.content,
              format: 'markdown',
              ...(value.applicability !== 'user' && first?.goalId ? { goalId: first.goalId } : {}),
              ...(entry.value === 'historical' ? { buildGraph: false } : {}),
              source: {
                kind: generatedMemorySourceKind,
                id: first && first.sourceId.length <= 512 ? first.sourceId : entry.id,
                version,
                ...(chats.size ? { sourceConversations: [...chats.values()] } : {}),
                ...(occurredAt ? { occurredAt } : {}),
                ...(factOccurredAt ? { factOccurredAt } : {}),
                ...(first?.conversationId && first.conversationId.length <= 256
                  ? { conversationId: first.conversationId }
                  : {}),
              },
            });
          }
        } else if (stored?.status === 'active') {
          await store.remove(context, {
            memoryId,
            operationId: 'generation-delete:' + entry.id + ':' + stored.revision,
            expectedRevision: stored.revision,
          });
        }
        await storage.transaction(context, async (tx) => {
          const pending = await tx.get(collection, entry.id);
          if (pending?.revision === entry.revision) await tx.delete(collection, entry.id);
        });
      }
      cursor = page.nextCursor;
    } while (cursor);
  }

  function flush(context: RequestContext) {
    const key = dataScopeKey(context.scope);
    const previous = syncing.get(key);
    const work = (previous ? previous.catch(() => {}) : Promise.resolve())
      .then(() => drain(context))
      .finally(() => {
        if (syncing.get(key) === work) syncing.delete(key);
      });
    syncing.set(key, work);
    return work;
  }

  return {
    enqueue,
    flush,
    async filterForConversation(
      context: RequestContext,
      items: readonly import('@hi-harness/contracts').MemoryRecallItem[],
      conversation: Pick<
        import('@hi-harness/contracts').ConversationView,
        'conversationId' | 'goalId'
      >,
    ) {
      return storage.transaction(context, async (tx) => {
        const state = (await tx.get<GenerationState>('memory-state', 'current'))?.value;
        const visible: (typeof items)[number][] = [];
        for (const item of items) {
          if (!item.memoryId.startsWith(generatedMemoryIdPrefix)) {
            visible.push(item);
            continue;
          }
          const id = item.memoryId.slice(generatedMemoryIdPrefix.length);
          const stored = await tx.get<MemoryDocument>('memory-documents', id);
          if (
            !stored ||
            state?.removed[id] ||
            state?.superseded[id] ||
            !canRecall(stored.value, state) ||
            item.source.version !== String(stored.revision)
          )
            continue;
          const entry = stored.value;
          if (
            entry.applicability === 'session' &&
            !entry.sources.some((source) => source.conversationId === conversation.conversationId)
          )
            continue;
          if (
            entry.applicability === 'workspace' &&
            !entry.sources.some((source) =>
              entry.preferenceScope === 'situational'
                ? !!source.goalId && source.goalId === conversation.goalId
                : source.goalId
                  ? source.goalId === conversation.goalId
                  : source.conversationId === conversation.conversationId,
            )
          )
            continue;
          if (
            entry.type === 'user' &&
            entry.preferenceScope === 'situational' &&
            entry.certainty !== 'inferred' &&
            !item.content.startsWith(situationalReminder)
          ) {
            visible.push({ ...item, content: situationalReminder + item.content });
          } else visible.push(item);
        }
        return visible;
      });
    },
    async recallIds(
      context: RequestContext,
      query: string,
      limit: number,
      mode: 'keyword' | 'hybrid',
      type?: MemoryType,
      goalId?: string,
    ) {
      if (!query.trim()) return [];
      await flush(context);
      const result = await store.recall(context, {
        query: Array.from(query.trim()).slice(0, 4096).join(''),
        mode,
        ...(goalId ? { goalId } : {}),
        topK: Math.max(1, Math.min(50, limit * 3)),
        filter: { sourceKinds: [generatedMemorySourceKind], ...(type ? { types: [type] } : {}) },
      });
      return [
        ...new Set(
          result.items
            .filter((item) => item.memoryId.startsWith(generatedMemoryIdPrefix))
            .map((item) => item.memoryId.slice(generatedMemoryIdPrefix.length)),
        ),
      ].slice(0, limit);
    },
  };
}

export type MemoryGenerationProjection = ReturnType<typeof createMemoryGenerationProjection>;
