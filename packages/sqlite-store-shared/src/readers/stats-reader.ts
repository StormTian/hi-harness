import { prepareCached } from '../stmt-cache.js';
import type { DatabaseSync } from 'node:sqlite';
import {
  modelUsageSources,
  type BackgroundBudgetUsage,
  type DataScope,
  type ModelUsageCall,
  type ModelUsageOperation,
  type ModelUsageOperationQuery,
  type ModelUsageScenario,
  type ModelUsageSource,
  type ModelUsageStage,
  type ModelUsageTotals,
  type PromptCaptureSource,
  type PromptCaptureSummary,
  type RequestContext,
} from '@hi-harness/contracts';
import type {
  BackendPromptCaptureRow,
  BackendUsageAggregate,
  BackendUsageObservationRow,
  StatsBackendReader,
} from '@hi-harness/storage';
import { assertSqlIdentifier } from '../schema.js';

const SCENARIO_SQL = `CASE
  WHEN scenario='memory_generation' AND id LIKE 'memory-graph:%' THEN 'memory_graph'
  ELSE scenario END`;
const STAGE_SQL = `CASE
  WHEN id LIKE 'subagent:%' THEN 'subagent'
  WHEN scenario='memory_generation' AND id LIKE 'memory-recall:%' THEN 'memory_recall'
  WHEN scenario='memory_generation' AND id LIKE 'memory-embedding:%' THEN 'memory_embedding'
  ELSE ${SCENARIO_SQL} END`;

const CALL_COLLECTION = 'model-call-receipts';
const PROMPT_RETENTION_DAYS = 7;
const DAY_MS = 86_400_000;

function callPrefix(...parts: string[]): string {
  return JSON.stringify(parts).slice(0, -1) + ',';
}

function unpackCapture({ sections, ...row }: Record<string, unknown>): PromptCaptureSummary {
  return {
    ...row,
    sections: JSON.parse(String(sections)),
  } as PromptCaptureSummary;
}

function sumNullable(a: number | null, b: number | null): number | null {
  if (a === null && b === null) return null;
  return (a ?? 0) + (b ?? 0);
}

function toNullableNumber(value: unknown): number | null {
  return value === null || value === undefined ? null : Number(value);
}

export interface StatsDbSource {
  getDb(scope: DataScope): DatabaseSync | null;
  listAccountDbs(
    tenantId: string,
    accountId: string,
  ): readonly DatabaseSync[] | Promise<readonly DatabaseSync[]>;
}

export interface SqliteStatsReaderOptions {
  readonly recordTable?: string;
  readonly nowMs?: () => number;
}

/**
 * Shared SQLite `StatsBackendReader` covering `model_usage`, `prompt_capture_enabled`,
 * `prompt_captures`, and call-receipt joins in `records`.
 */
export function createSqliteStatsReader(
  dbOrSource: DatabaseSync | StatsDbSource,
  options: SqliteStatsReaderOptions = {},
): StatsBackendReader {
  const table = assertSqlIdentifier(options.recordTable ?? 'records', 'record table');
  const nowMs = options.nowMs ?? (() => Date.now());
  const promptExpiry = () => new Date(nowMs() - PROMPT_RETENTION_DAYS * DAY_MS).toISOString();

  const source: StatsDbSource =
    'getDb' in dbOrSource
      ? dbOrSource
      : {
          getDb: () => dbOrSource,
          listAccountDbs: () => [dbOrSource],
        };

  return {
    async accountTotals(
      context: RequestContext,
      start: string,
      end: string,
    ): Promise<Record<ModelUsageSource, BackgroundBudgetUsage>> {
      const result = {} as Record<ModelUsageSource, BackgroundBudgetUsage>;
      for (const usageSource of modelUsageSources) {
        result[usageSource] = { calls: 0, usageCalls: 0, totalTokens: null };
      }
      const dbs = await source.listAccountDbs(context.scope.tenantId, context.scope.accountId);
      for (const db of dbs) {
        for (const usageSource of modelUsageSources) {
          const row = prepareCached(
            db,
            `SELECT COUNT(*) AS calls, COUNT(input_tokens) AS usageCalls,
          SUM(input_tokens + output_tokens) AS totalTokens FROM model_usage
          WHERE tenant=? AND account=? AND source=? AND occurred_at>=? AND occurred_at<?`,
          ).get(context.scope.tenantId, context.scope.accountId, usageSource, start, end);
          if (!row) continue;
          const acc = result[usageSource];
          acc.calls += Number(row['calls'] ?? 0);
          acc.usageCalls += Number(row['usageCalls'] ?? 0);
          acc.totalTokens = sumNullable(acc.totalTokens, toNullableNumber(row['totalTokens']));
        }
      }
      return result;
    },

    async operations(
      context: RequestContext,
      start: string,
      end: string,
      filters: Pick<ModelUsageOperationQuery, 'scenario' | 'sessionId' | 'stage'>,
    ): Promise<{ items: ModelUsageOperation[]; hasMore: boolean }> {
      const db = source.getDb(context.scope);
      if (!db) return { items: [], hasMore: false };
      const scope = [
        context.scope.tenantId,
        context.scope.accountId,
        context.scope.agentId,
      ] as const;
      const rows = prepareCached(
        db,
        `SELECT id, occurred_at AS occurredAt, model, provider, title,
        ${SCENARIO_SQL} AS scenario, ${STAGE_SQL} AS stage, session_id AS sessionId,
        input_tokens AS inputTokens, output_tokens AS outputTokens, cache_read_tokens AS cachedInputTokens,
        cache_write_tokens AS cacheWriteTokens, reasoning_tokens AS reasoningOutputTokens
        FROM model_usage WHERE tenant=? AND account=? AND agent=? AND occurred_at>=? AND occurred_at<?
        ${filters.scenario ? `AND ${SCENARIO_SQL}=?` : ''}
        ${filters.sessionId ? 'AND session_id=?' : ''}
        ${filters.stage ? `AND ${STAGE_SQL}=?` : ''}
        ORDER BY occurred_at DESC, id DESC LIMIT 101`,
      ).all(
        ...scope,
        start,
        end,
        ...(filters.scenario ? [filters.scenario] : []),
        ...(filters.sessionId ? [filters.sessionId] : []),
        ...(filters.stage ? [filters.stage] : []),
      );
      const runTrigger = prepareCached(
        db,
        `
        SELECT coalesce(json_extract(work.value, '$.trigger.kind'),
          CASE WHEN json_extract(message.value, '$.role')='user'
            AND json_extract(message.value, '$.origin') IS NULL THEN 'human' END) AS kind,
          substr(coalesce(json_extract(work.value, '$.trigger.summary'),
            CASE WHEN json_extract(message.value, '$.role')='user'
              AND json_extract(message.value, '$.origin') IS NULL
            THEN coalesce(json_extract(message.value, '$.displayText'),
              json_extract(message.value, '$.text')) END), 1, 160) AS summary
        FROM ${table} AS work
        LEFT JOIN ${table} AS message ON message.tenant=work.tenant AND message.account=work.account
          AND message.agent=work.agent AND message.collection='conversation-messages'
          AND json_extract(message.value, '$.messageId')=json_extract(work.value, '$.view.messageId')
          AND json_extract(message.value, '$.conversationId')=json_extract(work.value, '$.view.conversationId')
        WHERE work.tenant=? AND work.account=? AND work.agent=? AND work.collection='conversation-work'
          AND json_extract(work.value, '$.view.runId')=?
          AND json_extract(work.value, '$.origin.principalId')=?
          AND json_extract(work.value, '$.view.conversationId')=?
        LIMIT 1
      `,
      );
      const cutoff = promptExpiry();
      const prompts = prepareCached(
        db,
        `SELECT id, source, captured_at AS capturedAt, sections FROM prompt_captures
        WHERE tenant=? AND account=? AND agent=? AND principal=? AND observation_id=?
        AND captured_at>=? ORDER BY captured_at DESC, rowid DESC`,
      );
      const calls = prepareCached(
        db,
        `SELECT value FROM ${table}
        WHERE tenant=? AND account=? AND agent=? AND collection=? AND id>=? AND id<?
        ORDER BY id DESC LIMIT 100`,
      );
      const response = prepareCached(
        db,
        `SELECT id, source, captured_at AS capturedAt, sections
        FROM prompt_captures WHERE tenant=? AND account=? AND agent=? AND principal=?
        AND observation_id=? AND source='provider_response' AND captured_at>=? LIMIT 1`,
      );
      return {
        hasMore: rows.length > 100,
        items: rows
          .slice(0, 100)
          .map(
            ({ id, occurredAt, model, provider, title, scenario, stage, sessionId, ...fields }) => {
              const observed = String(id).startsWith('run:')
                ? runTrigger.get(
                    ...scope,
                    String(id).slice(4),
                    context.principalId,
                    String(sessionId),
                  )
                : undefined;
              const summary =
                typeof observed?.['summary'] === 'string'
                  ? observed['summary'].replace(/\s+/g, ' ').trim()
                  : '';
              return {
                id,
                occurredAt,
                scenario,
                stage,
                sessionId,
                title,
                ...(observed?.['kind']
                  ? { trigger: { kind: observed['kind'], ...(summary ? { summary } : {}) } }
                  : {}),
                model,
                provider,
                usage:
                  fields['inputTokens'] === null
                    ? null
                    : Object.fromEntries(
                        Object.entries(fields).filter(([, value]) => value !== null),
                      ),
                prompts: prompts
                  .all(...scope, context.principalId, String(id), cutoff)
                  .map(unpackCapture),
                ...(String(id).startsWith('run:')
                  ? {
                      calls: calls
                        .all(
                          ...scope,
                          CALL_COLLECTION,
                          callPrefix(context.principalId, String(id)) + '"' + cutoff,
                          callPrefix(context.principalId, String(id)) + '~',
                        )
                        .reverse()
                        .map(({ value }) => {
                          const call = JSON.parse(String(value)) as ModelUsageCall;
                          const captured = response.get(
                            ...scope,
                            context.principalId,
                            call.id,
                            cutoff,
                          );
                          return {
                            ...call,
                            ...(captured ? { response: unpackCapture(captured) } : {}),
                          };
                        }),
                    }
                  : {}),
              } as ModelUsageOperation;
            },
          ),
      };
    },

    async aggregate(
      context: RequestContext,
      start: string,
      end: string,
      utcOffsetMinutes: number,
      filter?: { source?: ModelUsageSource; allAgents?: boolean },
    ): Promise<BackendUsageAggregate[]> {
      const dbs: readonly DatabaseSync[] = filter?.allAgents
        ? await source.listAccountDbs(context.scope.tenantId, context.scope.accountId)
        : (() => {
            const db = source.getDb(context.scope);
            return db ? [db] : [];
          })();
      if (dbs.length === 0) return [];

      const queryDb = (db: DatabaseSync): BackendUsageAggregate[] => {
        const rows = prepareCached(
          db,
          `SELECT
        strftime('%Y-%m-%d', occurred_at, ?) AS date, ${SCENARIO_SQL} AS scenario, ${STAGE_SQL} AS stage,
        session_id AS sessionId, MAX(title) AS title, model, provider,
        COUNT(*) AS calls, COUNT(input_tokens) AS usageCalls, COUNT(cache_read_tokens) AS cacheCalls,
        SUM(input_tokens) AS inputTokens, SUM(output_tokens) AS outputTokens,
        SUM(input_tokens + output_tokens) AS totalTokens, SUM(cache_read_tokens) AS cachedInputTokens,
        SUM(cache_write_tokens) AS cacheWriteTokens, SUM(reasoning_tokens) AS reasoningOutputTokens,
        SUM(CASE WHEN cache_read_tokens IS NOT NULL THEN input_tokens END) AS cacheEligibleInputTokens
        FROM model_usage WHERE tenant=? AND account=? ${filter?.allAgents ? '' : 'AND agent=?'} AND occurred_at>=? AND occurred_at<?
        ${filter?.source ? 'AND source=?' : ''}
        GROUP BY date, ${SCENARIO_SQL}, stage, session_id, model, provider ORDER BY date, scenario, stage, session_id, model, provider`,
        ).all(
          `${utcOffsetMinutes} minutes`,
          context.scope.tenantId,
          context.scope.accountId,
          ...(filter?.allAgents ? [] : [context.scope.agentId]),
          start,
          end,
          ...(filter?.source ? [filter.source] : []),
        );
        return rows.map((row) => {
          const cachedInputTokens = toNullableNumber(row['cachedInputTokens']);
          const cacheEligibleInputTokens = toNullableNumber(row['cacheEligibleInputTokens']);
          const totals: ModelUsageTotals = {
            calls: Number(row['calls'] ?? 0),
            usageCalls: Number(row['usageCalls'] ?? 0),
            cacheCalls: Number(row['cacheCalls'] ?? 0),
            inputTokens: toNullableNumber(row['inputTokens']),
            outputTokens: toNullableNumber(row['outputTokens']),
            totalTokens: toNullableNumber(row['totalTokens']),
            cachedInputTokens,
            cacheWriteTokens: toNullableNumber(row['cacheWriteTokens']),
            reasoningOutputTokens: toNullableNumber(row['reasoningOutputTokens']),
            cacheEligibleInputTokens,
            cacheHitRate:
              cacheEligibleInputTokens !== null && cacheEligibleInputTokens > 0
                ? Number(cachedInputTokens ?? 0) / cacheEligibleInputTokens
                : null,
          };
          return {
            date: String(row['date']),
            scenario: row['scenario'] as ModelUsageScenario,
            stage: row['stage'] as ModelUsageStage,
            sessionId: String(row['sessionId']),
            title: String(row['title']),
            model: row['model'] === null ? null : String(row['model']),
            provider: row['provider'] === null ? null : String(row['provider']),
            totals,
          };
        });
      };

      if (dbs.length === 1) {
        return queryDb(dbs[0]!);
      }

      const merged = new Map<string, BackendUsageAggregate>();
      for (const db of dbs) {
        for (const item of queryDb(db)) {
          const key = JSON.stringify([
            item.date,
            item.scenario,
            item.stage,
            item.sessionId,
            item.model,
            item.provider,
          ]);
          const prev = merged.get(key);
          if (!prev) {
            merged.set(key, item);
            continue;
          }
          const cachedInputTokens = sumNullable(
            prev.totals.cachedInputTokens,
            item.totals.cachedInputTokens,
          );
          const cacheEligibleInputTokens = sumNullable(
            prev.totals.cacheEligibleInputTokens,
            item.totals.cacheEligibleInputTokens,
          );
          merged.set(key, {
            ...prev,
            title: prev.title >= item.title ? prev.title : item.title,
            totals: {
              calls: prev.totals.calls + item.totals.calls,
              usageCalls: prev.totals.usageCalls + item.totals.usageCalls,
              cacheCalls: prev.totals.cacheCalls + item.totals.cacheCalls,
              inputTokens: sumNullable(prev.totals.inputTokens, item.totals.inputTokens),
              outputTokens: sumNullable(prev.totals.outputTokens, item.totals.outputTokens),
              totalTokens: sumNullable(prev.totals.totalTokens, item.totals.totalTokens),
              cachedInputTokens,
              cacheWriteTokens: sumNullable(
                prev.totals.cacheWriteTokens,
                item.totals.cacheWriteTokens,
              ),
              reasoningOutputTokens: sumNullable(
                prev.totals.reasoningOutputTokens,
                item.totals.reasoningOutputTokens,
              ),
              cacheEligibleInputTokens,
              cacheHitRate:
                cacheEligibleInputTokens !== null && cacheEligibleInputTokens > 0
                  ? Number(cachedInputTokens ?? 0) / cacheEligibleInputTokens
                  : null,
            },
          });
        }
      }

      return [...merged.values()].sort((a, b) => {
        const compareStr = (x: string | null, y: string | null) => {
          if (x === y) return 0;
          if (x === null) return -1;
          if (y === null) return 1;
          return x < y ? -1 : 1;
        };
        return (
          compareStr(a.date, b.date) ||
          compareStr(a.scenario, b.scenario) ||
          compareStr(a.stage, b.stage) ||
          compareStr(a.sessionId, b.sessionId) ||
          compareStr(a.model, b.model) ||
          compareStr(a.provider, b.provider)
        );
      });
    },

    async getUsageObservation(
      scope: DataScope,
      id: string,
    ): Promise<BackendUsageObservationRow | null> {
      const db = source.getDb(scope);
      if (!db) return null;
      const row = prepareCached(
        db,
        `SELECT id, occurred_at, sequence, scenario, session_id, title, model, provider,
            input_tokens, output_tokens, cache_read_tokens, cache_write_tokens, reasoning_tokens, source
           FROM model_usage WHERE tenant=? AND account=? AND agent=? AND id=?`,
      ).get(scope.tenantId, scope.accountId, scope.agentId, id);
      if (!row) return null;
      return {
        id: String(row['id']),
        occurredAt: String(row['occurred_at']),
        sequence: Number(row['sequence']),
        scenario: row['scenario'] as ModelUsageScenario,
        sessionId: String(row['session_id']),
        title: String(row['title']),
        model: row['model'] === null ? null : String(row['model']),
        provider: row['provider'] === null ? null : String(row['provider']),
        inputTokens: toNullableNumber(row['input_tokens']),
        outputTokens: toNullableNumber(row['output_tokens']),
        cachedInputTokens: toNullableNumber(row['cache_read_tokens']),
        cacheWriteTokens: toNullableNumber(row['cache_write_tokens']),
        reasoningOutputTokens: toNullableNumber(row['reasoning_tokens']),
        source: row['source'] as ModelUsageSource,
      };
    },

    async getPromptCapture(
      context: RequestContext,
      id: string,
      expiryCutoff: string,
    ): Promise<BackendPromptCaptureRow | null> {
      const db = source.getDb(context.scope);
      if (!db) return null;
      const row = prepareCached(
        db,
        `SELECT id, observation_id AS observationId, source, captured_at AS capturedAt, sections, body
           FROM prompt_captures
           WHERE tenant=? AND account=? AND agent=? AND principal=? AND id=? AND captured_at>=?`,
      ).get(
        context.scope.tenantId,
        context.scope.accountId,
        context.scope.agentId,
        context.principalId,
        id,
        expiryCutoff,
      );
      if (!row) return null;
      const bodyRaw = row['body'] as Uint8Array;
      return {
        id: String(row['id']),
        observationId: String(row['observationId']),
        source: row['source'] as PromptCaptureSource,
        capturedAt: String(row['capturedAt']),
        sections: JSON.parse(String(row['sections'])) as PromptCaptureSummary['sections'],
        body: new Uint8Array(bodyRaw.buffer, bodyRaw.byteOffset, bodyRaw.byteLength),
      };
    },

    async getPromptCaptureEnabledAt(context: RequestContext): Promise<string | null> {
      const db = source.getDb(context.scope);
      if (!db) return null;
      const row = prepareCached(
        db,
        `SELECT enabled_at FROM prompt_capture_enabled
           WHERE tenant=? AND account=? AND agent=? AND principal=?`,
      ).get(
        context.scope.tenantId,
        context.scope.accountId,
        context.scope.agentId,
        context.principalId,
      );
      return row ? String(row['enabled_at']) : null;
    },

    async listPromptCaptureEvictionIds(
      scope: DataScope,
      maxTotalBytes: number,
      maxEntries: number,
    ): Promise<readonly string[]> {
      const db = source.getDb(scope);
      if (!db) return [];
      const rows = prepareCached(
        db,
        `SELECT id FROM (
          SELECT id, SUM(length(body)) OVER newest AS bytes, ROW_NUMBER() OVER newest AS entries
          FROM prompt_captures
          WHERE tenant=? AND account=? AND agent=?
          WINDOW newest AS (ORDER BY captured_at DESC, rowid DESC ROWS UNBOUNDED PRECEDING)
        ) WHERE bytes > ? OR entries > ?`,
      ).all(scope.tenantId, scope.accountId, scope.agentId, maxTotalBytes, maxEntries);
      return rows.map((row) => String(row['id']));
    },

    async listPromptCaptureMetadata(
      scope: DataScope,
      expiryCutoff: string,
    ): Promise<
      readonly { readonly id: string; readonly capturedAt: string; readonly bytes: number }[]
    > {
      const db = source.getDb(scope);
      if (!db) return [];
      const rows = prepareCached(
        db,
        `SELECT id, captured_at AS capturedAt, length(body) AS bytes
           FROM prompt_captures
           WHERE tenant=? AND account=? AND agent=? AND captured_at>=?
           ORDER BY captured_at DESC, rowid DESC`,
      ).all(scope.tenantId, scope.accountId, scope.agentId, expiryCutoff);
      return rows.map((row) => ({
        id: String(row['id']),
        capturedAt: String(row['capturedAt']),
        bytes: Number(row['bytes'] ?? 0),
      }));
    },
  };
}
