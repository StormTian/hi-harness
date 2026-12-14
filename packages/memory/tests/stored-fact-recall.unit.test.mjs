import assert from 'node:assert/strict';
import test from 'node:test';
import { ApplicationError } from '@hi-harness/contracts';
import { parseMemoryConfiguration } from '../dist/config.js';
import { recallMemory } from '../dist/retrieval.js';

const context = {
  scope: { tenantId: 't', accountId: 'a', agentId: 'g' },
  principalId: 'a',
  requestId: 'r',
  traceId: 'r',
};
const config = parseMemoryConfiguration({ graph: { enabled: true } }, '/tmp/example');
const content =
  'Rollout review: Lin owns the Atlas rollout and the rollback window stays at 30 minutes.';
const document = {
  type: 'experience',
  title: 'Atlas rollout review',
  content,
  format: 'markdown',
  source: { kind: 'generated', id: 'm1', occurredAt: '2026-12-01T10:00:00+08:00' },
  tags: [],
  chunking: { strategy: 'auto', maxChars: 1200, overlapChars: 120 },
};
const chunk = {
  chunkId: 'c1',
  content,
  sourceSpan: { start: 0, end: content.length },
  headingPath: [],
  searchText: content.toLowerCase(),
};
const quote = 'Lin owns the Atlas rollout';
const entity = (key, name, type, subtype) => ({ key, name, type, subtype, identity: 'strong' });
const fact = {
  memoryId: 'm1',
  revision: 1,
  document,
  chunk,
  fact: {
    factId: 'f1',
    chunkId: 'c1',
    statement: 'Lin is responsible for the Atlas rollout.',
    predicate: 'responsible_for',
    subject: entity('person:lin', 'Lin', 'ACTOR', 'person'),
    object: entity('project:atlas', 'Atlas', 'CONCEPT', 'project'),
    polarity: 'affirmed',
    status: 'current',
    causes: [],
    quotes: [
      {
        start: content.indexOf(quote),
        end: content.indexOf(quote) + quote.length,
        text: quote,
      },
    ],
  },
};

function storage() {
  return {
    keywordSearch: async () => [],
    vectorCandidates: async () => [],
    timeCandidates: async () => [],
    graphCandidates: async () => [fact],
    memoryLinks: async () => ({ entities: [], facts: [] }),
    get: async () => ({ status: 'active', revision: 1, createdAt: '2026-12-01T02:00:00Z' }),
  };
}

test('stored facts join hybrid recall without checking the extraction model', async () => {
  let checks = 0;
  const options = {
    storage: storage(),
    config,
    graphProfile: 'graph-v1',
    graphAvailability: async () => {
      checks += 1;
      return 'graph_model_availability_timeout';
    },
  };
  const stored = await recallMemory(options, context, {
    query: 'Who owns Atlas?',
    mode: 'hybrid',
    includeGraph: 'stored',
    rerank: false,
  });
  assert.equal(checks, 0);
  assert.equal(stored.channels.graph.state, 'used', JSON.stringify(stored.channels));
  assert.deepEqual(
    stored.items.map((item) => item.memoryId),
    ['m1'],
  );
  assert.ok(stored.items[0].matchedBy.includes('graph'));

  const checked = await recallMemory(options, context, {
    query: 'Who owns Atlas?',
    mode: 'hybrid',
    rerank: false,
  });
  assert.equal(checks, 1, 'an omitted flag still checks the extraction model');
  assert.equal(checked.channels.graph.state, 'unavailable');

  const skipped = await recallMemory(options, context, {
    query: 'Who owns Atlas?',
    mode: 'hybrid',
    includeGraph: false,
    rerank: false,
  });
  assert.equal(checks, 1);
  assert.equal(skipped.channels.graph.state, 'not_requested');
});

test('stored facts stay off when the graph is turned off for the account', async () => {
  const result = await recallMemory(
    { storage: storage(), config, graphUnavailableReason: 'configured_off' },
    context,
    { query: 'Who owns Atlas?', mode: 'hybrid', includeGraph: 'stored', rerank: false },
  );
  assert.notEqual(result.channels.graph.state, 'used');
  assert.deepEqual(result.items, []);
});

test('vector recall scores late segments up to the 30,000 segment ceiling', async () => {
  const result = await recallMemory(
    {
      config,
      storage: {
        ...storage(),
        vectorCandidates: async (_scope, _profile, _filter, limit, visit) => {
          const emit = (memoryId, vector) => visit({ ...fact, memoryId, vector });
          assert.equal(limit, 30_000);
          emit('winner', [0.1, 1]);
          for (let i = 0; i < limit - 3; i++) emit('other-' + i, [0.8, 0.6]);
          emit('winner', [1, 0]);
          emit('winner', [0.2, 1]);
          return [];
        },
      },
      embedding: { profile: 'test', embedQuery: async () => [1, 0] },
    },
    context,
    { query: 'Atlas', mode: 'vector', topK: 1, rerank: false },
  );
  assert.equal(result.items[0].memoryId, 'winner');
  assert.equal(result.channels.vector.state, 'used');
});

test('an overflowing scan contributes no partial vector votes to hybrid recall', async () => {
  const result = await recallMemory(
    {
      config,
      storage: {
        ...storage(),
        keywordSearch: async () => [fact],
        vectorCandidates: async (_scope, _profile, _filter, _limit, visit) => {
          visit({ ...fact, memoryId: 'partial', vector: [1, 0] });
          throw new ApplicationError('unavailable', 'vector_capacity_exceeded');
        },
      },
      embedding: { profile: 'test', embedQuery: async () => [1, 0] },
    },
    context,
    { query: 'Atlas', mode: 'hybrid', includeGraph: false, rerank: false },
  );
  assert.equal(result.channels.vector.reason, 'vector_capacity_exceeded');
  assert.deepEqual(
    result.items.map((item) => item.memoryId),
    ['m1'],
  );
});
