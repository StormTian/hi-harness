import { randomUUID } from 'node:crypto';
import { promisify } from 'node:util';
import { gunzip, gzip } from 'node:zlib';
import {
  ApplicationError,
  assertDataScope,
  type BackgroundBudgetUsage,
  type JsonValue,
  type ModelTokenUsage,
  type ModelUsageCall,
  type ModelUsageOperation,
  type ModelUsageOperationQuery,
  type ModelUsageScenario,
  type ModelUsageSource,
  type PromptCapture,
  type PromptCaptureSettings,
  type PromptCaptureSource,
  type RequestContext,
} from '@hi-harness/contracts';
import type { StoredRecord } from '../api.js';
import type { BackendUsageAggregate } from '../core/backend.js';
import type { LogicalMutation, LogicalMutationBatch } from '../core/mutations.js';
import type { MultiWriteExecutor } from '../core/multi-write-executor.js';
import type { PrimaryReadGateway } from '../core/read-gateway.js';
import { agentStreamKey, type RecordScope, type StreamKey } from '../core/stream-key.js';
import type { StreamLockManager } from '../core/stream-lock.js';

const compress = promisify(gzip);
const decompress = promisify(gunzip);

const DAY_MS = 86_400_000;
const USAGE_RETENTION_DAYS = 366;
const PROMPT_CAPTURE_LIMITS = {
  retentionDays: 7,
  maxTotalBytes: 8 * 1024 * 1024,
  maxCaptureBytes: 256 * 1024,
} as const;
const PROMPT_CAPTURE_MAX_ENTRIES = 200;
const CALL_RECEIPT_COLLECTION = 'model-call-receipts';
const MAX_CALL_RECEIPTS_PER_PRINCIPAL = 1000;

export interface PlannedUsageIdentity {
  id: string;
  scenario: ModelUsageScenario;
  sessionId: string;
  title: string;
  model?: string;
  provider?: string;
  occurredAt?: string;
  source?: ModelUsageSource;
}

export interface PlannedUsageObservation extends PlannedUsageIdentity {
  occurredAt: string;
  sequence: number;
  usage?: ModelTokenUsage;
}

/** Structurally identical to `@hi-harness/model-usage` `ModelUsageStore` (cycle-free). */
export interface PlannedModelUsageStore {
  accountTotals(
    context: RequestContext,
    start: string,
    end: string,
  ): Promise<Record<ModelUsageSource, BackgroundBudgetUsage>>;
  upsert(context: RequestContext, observation: PlannedUsageObservation): Promise<void>;
  recordCall(context: RequestContext, observationId: string, call: ModelUsageCall): Promise<void>;
  operations(
    context: RequestContext,
    start: string,
    end: string,
    filters: Pick<ModelUsageOperationQuery, 'scenario' | 'sessionId' | 'stage'>,
  ): Promise<{ items: ModelUsageOperation[]; hasMore: boolean }>;
  aggregate(
    context: RequestContext,
    start: string,
    end: string,
    utcOffsetMinutes: number,
    filter?: { source?: ModelUsageSource; allAgents?: boolean },
  ): Promise<BackendUsageAggregate[]>;
}

/** Structurally identical to `@hi-harness/model-usage` `PromptCaptureStore` (cycle-free). */
export interface PlannedPromptCaptureStore {
  settings(context: RequestContext, enabled?: boolean): Promise<PromptCaptureSettings>;
  record(
    context: RequestContext,
    observationId: string,
    source: PromptCaptureSource,
    content: () => Record<string, string>,
    capturedAt?: string,
    captureId?: string,
  ): Promise<void>;
  prompt(context: RequestContext, id: string): Promise<PromptCapture>;
}

export interface PlannedStatsStores {
  readonly usage: PlannedModelUsageStore;
  readonly prompts: PlannedPromptCaptureStore;
}

export interface StatsPlannerDeps {
  readonly readGateway: PrimaryReadGateway;
  readonly locks: StreamLockManager;
  readonly multiWrite: MultiWriteExecutor;
  readonly nowMs?: () => number;
}

function callReceiptPrefix(...parts: string[]): string {
  return JSON.stringify(parts).slice(0, -1) + ',';
}

/**
 * Pure-TS deterministic command planners for `ModelUsageStore` and `PromptCaptureStore`
 * on `streamKey = agentStreamKey(scope, 'stats')` (`pa-main.sqlite`).
 */
export function createStatsPlanners(deps: StatsPlannerDeps): PlannedStatsStores {
  const { readGateway, locks, multiWrite } = deps;
  const nowMs = deps.nowMs ?? (() => Date.now());
  const nowIso = () => new Date(nowMs()).toISOString();
  const promptExpiry = () =>
    new Date(nowMs() - PROMPT_CAPTURE_LIMITS.retentionDays * DAY_MS).toISOString();
  const usageExpiry = () => new Date(nowMs() - USAGE_RETENTION_DAYS * DAY_MS).toISOString();

  const nextCleanupAtByStream = new Map<StreamKey, number>();

  async function listReceiptsByPrefix(
    recordScope: RecordScope,
    prefix: string,
  ): Promise<StoredRecord<ModelUsageCall>[]> {
    const recordsReader = readGateway.reader.records;
    const fastLimit = MAX_CALL_RECEIPTS_PER_PRINCIPAL + 256;
    const collected: StoredRecord<ModelUsageCall>[] = [];
    let cursor: string = prefix;

    if (recordsReader.listByPrefix) {
      const initial = await recordsReader.listByPrefix<ModelUsageCall>(
        recordScope,
        CALL_RECEIPT_COLLECTION,
        prefix,
        fastLimit,
      );
      if (initial.length < fastLimit) {
        return initial;
      }
      collected.push(...initial);
      cursor = initial[initial.length - 1]!.id;
    }

    while (true) {
      const page = await recordsReader.list<ModelUsageCall>(recordScope, CALL_RECEIPT_COLLECTION, {
        limit: 200,
        cursor,
      });
      for (const item of page.items) {
        if (!item.id.startsWith(prefix)) {
          return collected;
        }
        collected.push(item);
      }
      if (!page.nextCursor) {
        return collected;
      }
      cursor = page.nextCursor;
    }
  }

  async function commitStream(
    context: RequestContext,
    streamDomain: 'stats' | 'main',
    mutations: readonly LogicalMutation[],
    committedAt = nowIso(),
  ): Promise<void> {
    if (mutations.length === 0) return;
    const batch: LogicalMutationBatch = {
      batchId: randomUUID(),
      streamKey: agentStreamKey(context.scope, streamDomain),
      committedAt,
      mutations,
    };
    await multiWrite.commit(batch, { lockHeld: true });
  }

  async function commitMain(
    context: RequestContext,
    mutations: readonly LogicalMutation[],
    committedAt = nowIso(),
  ): Promise<void> {
    await commitStream(context, 'stats', mutations, committedAt);
  }

  const usage: PlannedModelUsageStore = {
    accountTotals(context, start, end) {
      assertDataScope(context.scope);
      return readGateway.reader.stats.accountTotals(context, start, end);
    },

    operations(context, start, end, filters) {
      assertDataScope(context.scope);
      return readGateway.reader.stats.operations(context, start, end, filters);
    },

    aggregate(context, start, end, utcOffsetMinutes, filter) {
      assertDataScope(context.scope);
      return readGateway.reader.stats.aggregate(context, start, end, utcOffsetMinutes, filter);
    },

    async upsert(context, observation) {
      assertDataScope(context.scope);
      const streamKey = agentStreamKey(context.scope, 'stats');
      await locks.runExclusive(streamKey, async () => {
        const mutations: LogicalMutation[] = [];
        const currentMs = nowMs();
        const shouldCleanup = currentMs >= (nextCleanupAtByStream.get(streamKey) ?? 0);
        const usageCutoff = shouldCleanup ? usageExpiry() : undefined;
        if (shouldCleanup) {
          mutations.push(
            {
              op: 'entity.delete',
              entityType: 'model_usage',
              scope: context.scope,
              target: { kind: 'before', field: 'occurredAt', cutoff: usageCutoff! },
            },
            {
              op: 'entity.delete',
              entityType: 'prompt_capture',
              scope: context.scope,
              target: { kind: 'before', field: 'capturedAt', cutoff: promptExpiry() },
            },
          );
        }

        let existing = await readGateway.reader.stats.getUsageObservation(
          context.scope,
          observation.id,
        );
        if (shouldCleanup && existing && existing.occurredAt < usageCutoff!) {
          // Preceding retention delete in this same batch will remove the expired row first.
          existing = null;
        }
        const u = observation.usage;

        if (!existing) {
          mutations.push({
            op: 'entity.put',
            entityType: 'model_usage',
            scope: context.scope,
            key: observation.id,
            state: {
              id: observation.id,
              occurredAt: observation.occurredAt,
              sequence: observation.sequence,
              scenario: observation.scenario,
              sessionId: observation.sessionId,
              title: observation.title,
              model: observation.model ?? null,
              provider: observation.provider ?? null,
              inputTokens: u?.inputTokens ?? null,
              outputTokens: u?.outputTokens ?? null,
              cachedInputTokens: u?.cachedInputTokens ?? null,
              cacheWriteTokens: u?.cacheWriteTokens ?? null,
              reasoningOutputTokens: u?.reasoningOutputTokens ?? null,
              source: observation.source ?? 'unknown',
            },
          });
        } else if (
          observation.sequence > existing.sequence &&
          observation.scenario === existing.scenario &&
          observation.sessionId === existing.sessionId
        ) {
          mutations.push({
            op: 'entity.put',
            entityType: 'model_usage',
            scope: context.scope,
            key: observation.id,
            state: {
              id: existing.id,
              occurredAt: existing.occurredAt,
              sequence: observation.sequence,
              scenario: existing.scenario,
              sessionId: existing.sessionId,
              title: existing.title,
              model: observation.model ?? existing.model,
              provider: observation.provider ?? existing.provider,
              inputTokens: u?.inputTokens ?? existing.inputTokens,
              outputTokens: u?.outputTokens ?? existing.outputTokens,
              cachedInputTokens: u?.cachedInputTokens ?? existing.cachedInputTokens,
              cacheWriteTokens: u?.cacheWriteTokens ?? existing.cacheWriteTokens,
              reasoningOutputTokens: u?.reasoningOutputTokens ?? existing.reasoningOutputTokens,
              source: existing.source,
            },
          });
        }

        await commitMain(context, mutations);
        if (shouldCleanup) {
          nextCleanupAtByStream.set(streamKey, currentMs + DAY_MS);
        }
      });
    },

    async recordCall(context, observationId, call) {
      assertDataScope(context.scope);
      // CALL_RECEIPT_COLLECTION lives in `records` on the `main` stream; lock and commit on `main`
      // so concurrent conversation transactions serialize cleanly without false revision conflicts.
      const streamKey = agentStreamKey(context.scope, 'main');
      await locks.runExclusive(streamKey, async () => {
        const recordScope: RecordScope = {
          tenantId: context.scope.tenantId,
          accountId: context.scope.accountId,
          agentId: context.scope.agentId,
        };
        const id = JSON.stringify([context.principalId, observationId, call.capturedAt, call.id]);
        const cutoff = promptExpiry();
        const mutations: LogicalMutation[] = [];

        const existingRev = await readGateway.reader.records.getRevision(
          recordScope,
          CALL_RECEIPT_COLLECTION,
          id,
        );
        const incomingValid = existingRev === null && call.capturedAt >= cutoff;

        const prefix = callReceiptPrefix(context.principalId);
        const existingReceipts = await listReceiptsByPrefix(recordScope, prefix);
        const surviving: { id: string; capturedAt: string }[] = [];
        const toDelete = new Set<string>();

        for (const rec of existingReceipts) {
          const capturedAt = typeof rec.value?.capturedAt === 'string' ? rec.value.capturedAt : '';
          if (capturedAt < cutoff) {
            toDelete.add(rec.id);
          } else {
            surviving.push({ id: rec.id, capturedAt });
          }
        }
        if (incomingValid) {
          surviving.push({ id, capturedAt: call.capturedAt });
        }

        if (surviving.length > MAX_CALL_RECEIPTS_PER_PRINCIPAL) {
          surviving.sort((a, b) =>
            a.capturedAt < b.capturedAt
              ? -1
              : a.capturedAt > b.capturedAt
                ? 1
                : a.id < b.id
                  ? -1
                  : a.id > b.id
                    ? 1
                    : 0,
          );
          const overflowCount = surviving.length - MAX_CALL_RECEIPTS_PER_PRINCIPAL;
          for (let i = 0; i < overflowCount; i++) {
            toDelete.add(surviving[i]!.id);
          }
        }

        if (incomingValid && !toDelete.has(id)) {
          mutations.push({
            op: 'record.put',
            scope: recordScope,
            streamDomain: 'main',
            collection: CALL_RECEIPT_COLLECTION,
            id,
            revision: 1,
            expectedRevision: null,
            value: call as unknown as JsonValue,
          });
        }

        for (const deleteId of toDelete) {
          if (deleteId === id && existingRev === null) continue;
          mutations.push({
            op: 'record.delete',
            scope: recordScope,
            streamDomain: 'main',
            collection: CALL_RECEIPT_COLLECTION,
            id: deleteId,
          });
        }

        await commitStream(context, 'main', mutations);
      });
    },
  };

  const prompts: PlannedPromptCaptureStore = {
    async settings(context, enabled) {
      assertDataScope(context.scope);
      if (enabled === undefined) {
        const enabledAt = await readGateway.reader.stats.getPromptCaptureEnabledAt(context);
        return { ...PROMPT_CAPTURE_LIMITS, enabled: enabledAt !== null };
      }

      const streamKey = agentStreamKey(context.scope, 'stats');
      return locks.runExclusive(streamKey, async () => {
        if (enabled) {
          const existing = await readGateway.reader.stats.getPromptCaptureEnabledAt(context);
          if (existing === null) {
            const now = nowIso();
            await commitMain(
              context,
              [
                {
                  op: 'entity.put',
                  entityType: 'prompt_capture_setting',
                  scope: context.scope,
                  key: context.principalId,
                  state: {
                    principalId: context.principalId,
                    enabledAt: now,
                  },
                },
              ],
              now,
            );
          }
          return { ...PROMPT_CAPTURE_LIMITS, enabled: true };
        }

        await commitMain(context, [
          {
            op: 'entity.delete',
            entityType: 'prompt_capture_setting',
            scope: context.scope,
            target: { kind: 'key', key: context.principalId },
          },
        ]);
        return { ...PROMPT_CAPTURE_LIMITS, enabled: false };
      });
    },

    async record(context, observationId, source, content, capturedAt, captureId) {
      assertDataScope(context.scope);
      const resolvedCapturedAt = capturedAt ?? nowIso();
      if (resolvedCapturedAt < promptExpiry()) return;

      const enabledAtBefore = await readGateway.reader.stats.getPromptCaptureEnabledAt(context);
      if (enabledAtBefore === null || enabledAtBefore > resolvedCapturedAt) return;

      const value = content();
      const sections = Object.entries(value).map(([name, text]) => ({
        name,
        bytes: Buffer.byteLength(text, 'utf8'),
      }));
      if (
        sections.length === 0 ||
        sections.reduce((sum, section) => sum + section.bytes, 0) >
          PROMPT_CAPTURE_LIMITS.maxCaptureBytes
      ) {
        return;
      }

      const raw = JSON.stringify(value);
      if (Buffer.byteLength(raw, 'utf8') > PROMPT_CAPTURE_LIMITS.maxCaptureBytes) return;

      const compressed = await compress(raw);
      const body = new Uint8Array(compressed.buffer, compressed.byteOffset, compressed.byteLength);

      const streamKey = agentStreamKey(context.scope, 'stats');
      await locks.runExclusive(streamKey, async () => {
        // Re-check inside lock after compression so a disabled capture cannot be written late.
        const enabledAtNow = await readGateway.reader.stats.getPromptCaptureEnabledAt(context);
        if (enabledAtNow === null || enabledAtNow > resolvedCapturedAt) return;

        const cutoff = promptExpiry();
        if (resolvedCapturedAt < cutoff) return;

        const resolvedCaptureId = captureId ?? randomUUID();
        const mutations: LogicalMutation[] = [
          {
            op: 'entity.delete',
            entityType: 'prompt_capture',
            scope: context.scope,
            target: { kind: 'before', field: 'capturedAt', cutoff },
          },
        ];

        const statsReader = readGateway.reader.stats;
        if (statsReader.listPromptCaptureMetadata) {
          const existingRows = await statsReader.listPromptCaptureMetadata(context.scope, cutoff);
          if (existingRows.some((row) => row.id === resolvedCaptureId)) {
            throw new ApplicationError(
              'conflict',
              `Duplicate prompt capture id "${resolvedCaptureId}"`,
            );
          }
          // Rank incoming capture by its real capturedAt (with newest tie-breaker order) so
          // backdated captures are evicted accurately against the byte and entry budgets.
          const ranked = [
            ...existingRows.map((row, index) => ({
              id: row.id,
              capturedAt: row.capturedAt,
              bytes: row.bytes,
              order: existingRows.length - index,
              isIncoming: false,
            })),
            {
              id: resolvedCaptureId,
              capturedAt: resolvedCapturedAt,
              bytes: body.byteLength,
              order: existingRows.length + 1,
              isIncoming: true,
            },
          ].sort((a, b) =>
            a.capturedAt !== b.capturedAt
              ? b.capturedAt < a.capturedAt
                ? -1
                : 1
              : b.order - a.order,
          );

          let runningBytes = 0;
          let incomingEvicted = false;
          const evictIds: string[] = [];
          for (let i = 0; i < ranked.length; i++) {
            const entry = ranked[i]!;
            runningBytes += entry.bytes;
            if (
              runningBytes > PROMPT_CAPTURE_LIMITS.maxTotalBytes ||
              i + 1 > PROMPT_CAPTURE_MAX_ENTRIES
            ) {
              if (entry.isIncoming) {
                incomingEvicted = true;
              } else {
                evictIds.push(entry.id);
              }
            }
          }

          if (!incomingEvicted) {
            mutations.push({
              op: 'entity.put',
              entityType: 'prompt_capture',
              scope: context.scope,
              key: resolvedCaptureId,
              state: {
                id: resolvedCaptureId,
                principalId: context.principalId,
                observationId,
                capturedAt: resolvedCapturedAt,
                source,
                sections,
              },
              blobs: { body },
            });
          }
          for (const evictId of evictIds) {
            mutations.push({
              op: 'entity.delete',
              entityType: 'prompt_capture',
              scope: context.scope,
              target: { kind: 'key', key: evictId },
            });
          }
        } else {
          mutations.push({
            op: 'entity.put',
            entityType: 'prompt_capture',
            scope: context.scope,
            key: resolvedCaptureId,
            state: {
              id: resolvedCaptureId,
              principalId: context.principalId,
              observationId,
              capturedAt: resolvedCapturedAt,
              source,
              sections,
            },
            blobs: { body },
          });

          const evictIds = await statsReader.listPromptCaptureEvictionIds(
            context.scope,
            Math.max(0, PROMPT_CAPTURE_LIMITS.maxTotalBytes - body.byteLength),
            PROMPT_CAPTURE_MAX_ENTRIES - 1,
          );
          for (const evictId of evictIds) {
            if (evictId === resolvedCaptureId) continue;
            mutations.push({
              op: 'entity.delete',
              entityType: 'prompt_capture',
              scope: context.scope,
              target: { kind: 'key', key: evictId },
            });
          }
        }

        await commitMain(context, mutations);
      });
    },

    async prompt(context, id) {
      assertDataScope(context.scope);
      const row = await readGateway.reader.stats.getPromptCapture(context, id, promptExpiry());
      if (!row) {
        throw new ApplicationError('not_found', 'Prompt capture unavailable');
      }
      const decompressed = await decompress(row.body, {
        maxOutputLength: PROMPT_CAPTURE_LIMITS.maxCaptureBytes,
      });
      return {
        id: row.id,
        observationId: row.observationId,
        source: row.source,
        capturedAt: row.capturedAt,
        sections: row.sections,
        content: JSON.parse(decompressed.toString('utf8')) as PromptCapture['content'],
      };
    },
  };

  return { usage, prompts };
}
