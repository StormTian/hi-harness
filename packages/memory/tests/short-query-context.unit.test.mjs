import assert from 'node:assert/strict';
import test from 'node:test';
import { parseMemoryConfiguration } from '../dist/config.js';
import { recallMemory } from '../dist/retrieval.js';

const context = {
  scope: { tenantId: 't', accountId: 'a', agentId: 'g' },
  principalId: 'a',
  requestId: 'r',
  traceId: 'r',
};
const earlier = '周五团建定在静安寺附近，大家投票选了火锅，预算人均两百元。';

async function searchedTerms(query, conversation = earlier) {
  let terms;
  await recallMemory(
    {
      config: parseMemoryConfiguration({}, '/tmp/example'),
      storage: {
        keywordSearch: async (_scope, searched) => {
          terms = searched;
          return [];
        },
      },
    },
    context,
    { query, context: conversation, mode: 'keyword', rerank: false },
  );
  return terms;
}

test('a short question with a new acronym or code searches on its own words', async () => {
  assert.deepEqual(await searchedTerms('RSI 是什么口径'), ['rsi', '是什', '什么', '么口', '口径']);
  assert.deepEqual(await searchedTerms('GMV_NET 怎么算'), [
    'gmv_net',
    'gmv',
    'net',
    '怎么',
    '么算',
  ]);
});

test('short follow-ups and identifiers already in the conversation still borrow its context', async () => {
  for (const [query, conversation, contextTerm] of [
    ['继续', earlier, '火锅'],
    ['send it', earlier, '火锅'],
    ['把 id 给我', earlier, '火锅'],
    ['RSI 怎么算', 'RSI 指递归式自我改进，上周周会定的口径。', '口径'],
  ])
    assert.ok((await searchedTerms(query, conversation)).includes(contextTerm), query);
});
