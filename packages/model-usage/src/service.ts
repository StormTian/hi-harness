import { currentModelUsageSource, withModelUsageSource } from './source.js';
import { conversationObservation } from './conversation.js';
import { sumUsageTotals } from './totals.js';
import { z } from 'zod';
import {
  ApplicationError,
  assertDataScope,
  modelUsageScenarios,
  modelUsageSources,
  type ModelUsageQuery,
  type RequestContext,
} from '@hi-harness/contracts';
import { usageCapture } from './protocol.js';
import type {
  ModelUsageService,
  ModelUsageStore,
  PromptCaptureStore,
  UsageAggregate,
} from './api.js';

const token = z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER);
const usageSchema = z
  .object({
    inputTokens: token,
    outputTokens: token,
    cachedInputTokens: token.optional(),
    cacheWriteTokens: token.optional(),
    reasoningOutputTokens: token.optional(),
  })
  .refine(
    (v) =>
      (v.cachedInputTokens ?? 0) <= v.inputTokens &&
      (v.cacheWriteTokens ?? 0) <= v.inputTokens &&
      (v.reasoningOutputTokens ?? 0) <= v.outputTokens &&
      Number.isSafeInteger(v.inputTokens + v.outputTokens),
  );
const identitySchema = z.object({
  id: z.string().min(1).max(512),
  scenario: z.enum(modelUsageScenarios),
  source: z.enum(modelUsageSources).optional(),
  sessionId: z.string().min(1).max(512),
  title: z.string().max(512),
  model: z.string().min(1).max(512).optional(),
  provider: z.string().min(1).max(256).optional(),
  occurredAt: z.iso.datetime().optional(),
  sequence: token,
  usage: usageSchema.optional(),
});
const day = z
  .string()
  .regex(/^\d{4}-\d{2}-\d{2}$/)
  .refine((v) => !Number.isNaN(Date.parse(v)) && new Date(v).toISOString().slice(0, 10) === v);
const querySchema = z
  .object({
    startDate: day,
    endDate: day,
    utcOffsetMinutes: z.number().int().min(-720).max(840),
    source: z.enum(modelUsageSources).optional(),
  })
  .refine(
    (v) =>
      v.endDate >= v.startDate && Date.parse(v.endDate) - Date.parse(v.startDate) < 366 * 86400000,
  );
function dateRange(input: ModelUsageQuery) {
  const parsed = querySchema.safeParse(input);
  if (!parsed.success)
    throw new ApplicationError(
      'invalid_request',
      'Invalid model usage date range (maximum 366 days)',
    );
  const { source, ...range } = parsed.data;
  const query: ModelUsageQuery = { ...range, ...(source ? { source } : {}) };
  const start = new Date(
    Date.parse(query.startDate) - query.utcOffsetMinutes * 60000,
  ).toISOString();
  const end = new Date(
    Date.parse(query.endDate) + 86400000 - query.utcOffsetMinutes * 60000,
  ).toISOString();
  return { query, start, end };
}

export function createModelUsageService(options: {
  store: ModelUsageStore;
  prompts?: PromptCaptureStore;
  onError(error: unknown): void;
}): ModelUsageService {
  const service: ModelUsageService = {
    async record(context, input) {
      assertDataScope(context.scope);
      identitySchema.parse(input);
      const value = input;
      try {
        await options.store.upsert(context, {
          ...value,
          source: value.source ?? currentModelUsageSource(context) ?? 'unknown',
          occurredAt: value.occurredAt ?? new Date().toISOString(),
        });
      } catch (error) {
        options.onError(error);
      }
    },
    async observe(context, identity, operation) {
      const capture: NonNullable<ReturnType<typeof usageCapture.getStore>> = {};
      const related = conversationObservation.getStore();
      const session =
        related &&
        related.context === context &&
        /^(memory-recall|memory-embedding):/.test(identity.id)
          ? { sessionId: related.id, title: related.title }
          : {};
      const source = identity.source ?? currentModelUsageSource(context) ?? 'unknown';
      const occurredAt = identity.occurredAt ?? new Date().toISOString();
      return withModelUsageSource(context, source, () =>
        usageCapture.run(capture, async () => {
          try {
            return await operation();
          } finally {
            try {
              const { prompt, modelOutput, ...usage } = capture;
              await service.record(context, {
                ...identity,
                ...session,
                ...usage,
                source,
                occurredAt,
                sequence: 1,
              });
              if (prompt)
                await service.capturePrompt(
                  context,
                  identity.id,
                  prompt.source,
                  () => ({
                    ...prompt.content(),
                    ...(modelOutput === undefined ? {} : { modelOutput }),
                  }),
                  prompt.capturedAt,
                );
            } catch (error) {
              options.onError(error);
            }
          }
        }),
      );
    },
    async capturePrompt(context, id, source, content, capturedAt, captureId) {
      try {
        await options.prompts?.record(context, id, source, content, capturedAt, captureId);
      } catch (error) {
        options.onError(error);
      }
    },
    async isPromptRetentionEnabled(context) {
      return (await options.prompts?.settings(context))?.enabled ?? false;
    },
    async recordCall(context, observationId, call) {
      try {
        await options.store.recordCall(context, observationId, call);
      } catch (error) {
        options.onError(error);
      }
    },
    settings(context, enabled) {
      if (!options.prompts) throw new ApplicationError('unavailable', 'Prompt capture unavailable');
      return options.prompts.settings(context, enabled);
    },
    prompt(context, id) {
      if (!options.prompts) throw new ApplicationError('unavailable', 'Prompt capture unavailable');
      return options.prompts.prompt(context, id);
    },
    async operations(context, input) {
      assertDataScope(context.scope);
      const { start, end } = dateRange(input);
      if (
        (input.scenario !== undefined && !modelUsageScenarios.includes(input.scenario)) ||
        (input.sessionId !== undefined &&
          (typeof input.sessionId !== 'string' || !input.sessionId || input.sessionId.length > 512))
      )
        throw new ApplicationError('invalid_request', 'Invalid model usage group');
      if (
        input.stage !== undefined &&
        ![...modelUsageScenarios, 'memory_recall', 'memory_embedding', 'subagent'].includes(
          input.stage,
        )
      )
        throw new ApplicationError('invalid_request', 'Invalid model usage stage');
      return options.store.operations(context, start, end, {
        ...input,
        ...(input.scenario === 'memory_generation' && input.stage === 'memory_graph'
          ? { scenario: 'memory_graph' }
          : {}),
      });
    },
    async report(context: RequestContext, input: ModelUsageQuery) {
      assertDataScope(context.scope);
      const { query, start, end } = dateRange(input);
      const rows = await options.store.aggregate(
        context,
        start,
        end,
        query.utcOffsetMinutes,
        query.source ? { source: query.source } : undefined,
      );
      const scenarios = (items: UsageAggregate[]) =>
        modelUsageScenarios.map((scenario) => ({
          scenario,
          totals: sumUsageTotals(items.filter((r) => r.scenario === scenario).map((r) => r.totals)),
        }));
      const groups = new Map<string, UsageAggregate[]>();
      for (const row of rows) {
        const key = JSON.stringify([
          row.scenario,
          row.stage,
          row.sessionId,
          row.model,
          row.provider,
        ]);
        const group = groups.get(key) ?? [];
        group.push(row);
        groups.set(key, group);
      }
      const days = [];
      for (let t = Date.parse(query.startDate); t <= Date.parse(query.endDate); t += 86400000) {
        const date = new Date(t).toISOString().slice(0, 10);
        days.push({ date, scenarios: scenarios(rows.filter((r) => r.date === date)) });
      }
      return {
        query,
        totals: sumUsageTotals(rows.map((r) => r.totals)),
        scenarios: scenarios(rows),
        days,
        groups: [...groups.values()]
          .map((items) => {
            const { date: _date, ...first } = items[0]!;
            return { ...first, totals: sumUsageTotals(items.map((r) => r.totals)) };
          })
          .sort((a, b) => (b.totals.totalTokens ?? -1) - (a.totals.totalTokens ?? -1)),
      };
    },
  };
  return service;
}
