import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  currentModelUsageSource,
  withModelUsageSource,
  createModelUsageService,
  parseModelUsage,
  captureTokenUsage,
} from '@hi-harness/model-usage';
const context = {
  scope: { tenantId: 'tenant', accountId: 'alice', agentId: 'agent' },
  principalId: 'alice',
  requestId: 'request',
  traceId: 'trace',
};
const identity = (id, scenario = 'main_chat') => ({
  id,
  scenario,
  sessionId: 'session',
  title: 'Synthetic session',
  model: 'model-a',
  occurredAt: '2026-11-17T00:00:00.000Z',
});
test('normalizes provider cache semantics, leaves omitted fields absent and rejects invalid counts', () => {
  assert.deepEqual(
    parseModelUsage('openai', {
      usage: {
        prompt_tokens: 100,
        completion_tokens: 20,
        prompt_tokens_details: { cached_tokens: 80 },
        completion_tokens_details: { reasoning_tokens: 10 },
      },
    }),
    { inputTokens: 100, outputTokens: 20, cachedInputTokens: 80, reasoningOutputTokens: 10 },
  );
  assert.deepEqual(
    parseModelUsage('anthropic', {
      usage: {
        input_tokens: 10,
        cache_creation_input_tokens: 30,
        cache_read_input_tokens: 60,
        output_tokens: 20,
      },
    }),
    { inputTokens: 100, outputTokens: 20, cachedInputTokens: 60, cacheWriteTokens: 30 },
  );
  assert.deepEqual(
    parseModelUsage('google', {
      usageMetadata: {
        promptTokenCount: 100,
        candidatesTokenCount: 10,
        thoughtsTokenCount: 5,
        cachedContentTokenCount: 20,
      },
    }),
    { inputTokens: 100, outputTokens: 15, cachedInputTokens: 20, reasoningOutputTokens: 5 },
  );
  assert.deepEqual(
    parseModelUsage('responses', { usage: { input_tokens: 10, output_tokens: 2 } }),
    { inputTokens: 10, outputTokens: 2 },
  );
  assert.equal(
    parseModelUsage('openai', { usage: { prompt_tokens: -1, completion_tokens: 3 } }),
    undefined,
  );
  assert.equal(
    parseModelUsage('openai', {
      usage: {
        prompt_tokens: 1,
        completion_tokens: 3,
        prompt_tokens_details: { cached_tokens: 2 },
      },
    }),
    undefined,
  );
  assert.equal(parseModelUsage('responses', {}), undefined);
});

test('a failed observation sink never retries or changes a model result or exception', async () => {
  const errors = [];
  let dispatched = 0;
  const usage = createModelUsageService({
    store: {
      async upsert() {
        throw Error('database-failed');
      },
    },
    onError: (e) => errors.push(e),
  });
  assert.equal(
    await usage.observe(context, identity('sink'), async () => {
      dispatched++;
      return 42;
    }),
    42,
  );
  const original = Error('model-failed');
  await assert.rejects(
    usage.observe(context, identity('sink2'), async () => {
      dispatched++;
      throw original;
    }),
    (e) => e === original,
  );
  assert.equal(dispatched, 2);
  assert.equal(errors.length, 2);
});

test('embedding input is billed without generated output and missing usage stays unknown', () => {
  assert.deepEqual(
    parseModelUsage('embeddings', { usage: { prompt_tokens: 123, total_tokens: 123 } }),
    { inputTokens: 123, outputTokens: 0 },
  );
  assert.equal(parseModelUsage('embeddings', {}), undefined);
  assert.equal(parseModelUsage('openai', { usage: { prompt_tokens: 123 } }), undefined);
});

test('independent observations retain operation start time rather than completion time', async (t) => {
  const rows = [];
  const usage = createModelUsageService({
    store: { upsert: async (_context, row) => rows.push(row) },
    onError: assert.fail,
  });
  const started = Date.parse('2026-11-17T12:00:00.000Z');
  t.mock.timers.enable({ apis: ['Date'], now: started });
  await usage.observe(
    context,
    {
      id: 'standalone',
      scenario: 'event_decision',
      sessionId: 'events',
      title: '',
      source: 'background',
    },
    async () => {
      t.mock.timers.tick(10_000);
      captureTokenUsage({ inputTokens: 10, outputTokens: 1 });
    },
  );
  assert.equal(Date.parse(rows[0].occurredAt), started);
  assert.equal(rows[0].source, 'background');
});

test('concurrent work inherits usage attribution only for its original scope and principal', async () => {
  const gate = Promise.withResolvers();
  const sources = ['background', 'user'].map((source) =>
    withModelUsageSource(context, source, async () => {
      await gate.promise;
      assert.equal(currentModelUsageSource(context), source);
      assert.equal(currentModelUsageSource({ ...context, principalId: 'other' }), undefined);
      assert.equal(
        currentModelUsageSource({ ...context, scope: { ...context.scope, agentId: 'other' } }),
        undefined,
      );
    }),
  );
  gate.resolve();
  await Promise.all(sources);
  assert.equal(currentModelUsageSource(context), undefined);
});
