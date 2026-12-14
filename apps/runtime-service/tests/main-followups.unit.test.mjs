import assert from 'node:assert/strict';
import test from 'node:test';
import { mainEventFollowup, relatedMainInputs } from '../dist/bootstrap/events/main-followups.js';
import { transformConversationPrompt } from '../dist/bootstrap/conversations/conversation-prompts.js';

const context = {
  scope: { tenantId: 'local', accountId: 'pilot', agentId: 'a' },
  principalId: 'pilot',
  requestId: 'r',
  traceId: 't',
};
const daysAgo = (days) => new Date(Date.now() - days * 86400000).toISOString();
const past = (text, days = 3) => ({ sourceId: 'message:q', text, createdAt: daysAgo(days) });
const target = { type: 'main_session', id: 'main' };
const event = (body, request_id = 'new', overrides = {}) => ({
  event: {
    request_id,
    timestamp: daysAgo(0),
    client: { app: 'chat', os: 'web', detail: {} },
    body,
    ...overrides,
  },
  receive_timestamp: daysAgo(0),
  decision_result: { target, tag: 'do' },
});

test('weak overlap, stale questions, wrong project, JSON keys and source history do not qualify', async () => {
  const read = async () => [
    past('Which receipt date is used in reconciliation?'),
    past('RX42 pilot approval criteria'),
    past('Can I attend the RSI workshop?', 15),
    past('Where is the art mentoring workshop?', -1),
  ];
  for (const item of [
    event('New receipt.'),
    event('RX43 pilot approval criteria'),
    event('RSI talk'),
    event('Art mentoring workshop'),
    event({ RX42: 'offline' }, 'context', { context: 'RX42' }),
    event('RX42', 'preview', { decision_preview: { body: 'meeting' } }),
  ])
    assert.deepEqual(await relatedMainInputs(read, context, 'main', [item]), []);
});

test('a personal check requires its literal subject even with strong topical overlap', async () => {
  const read = async () => [
    { ...past('Compare renewal conversion for paid accounts.'), checkScope: 'RX42', memoryId: 'm' },
  ];
  const hits = await relatedMainInputs(read, context, 'main', [
    event('RX420 renewal conversion for paid accounts', 'similar'),
    event('Another renewal conversion for paid accounts', 'different'),
    event('rx42: 12% vs 8%', 'exact'),
  ]);
  assert.deepEqual(
    hits.map(({ request_id }) => request_id),
    ['exact'],
  );
});

test('a batch uses one read, binds hits to the right events and limits the total evidence', async () => {
  const notice = 'Reconciliation uses the refund date instead of the receipt date.';
  const history = [
    past('Which receipt date is used in reconciliation?'),
    past('What is RSI?'),
    past('What is BLD?'),
  ];
  let calls = 0;
  const read = async () => {
    calls++;
    return history;
  };
  const hits = await relatedMainInputs(read, context, 'main', [
    event('Weather'),
    event({ paragraphs: [notice] }, 'rule'),
    event('RSI talk', 'agenda'),
    event('BLD note', 'extra'),
  ]);
  assert.equal(calls, 1);
  assert.deepEqual(
    hits.map(({ request_id, text }) => [request_id, text]),
    [
      ['rule', history[0].text],
      ['agenda', history[1].text],
    ],
  );
});

test('a specific unspaced topic matches but a single shared pair does not', async () => {
  const read = async () => [past('\u9000\u6b3e\u5b8c\u6210\u65e5')];
  const hits = await relatedMainInputs(read, context, 'main', [
    event('\u9000\u6b3e'),
    event('\u9000\u6b3e\u5b8c\u6210\u65e5', 'policy'),
  ]);
  assert.deepEqual(
    hits.map((hit) => hit.request_id),
    ['policy'],
  );
});

test('no history lookup for scheduler, Goal, other Main or empty batches', async () => {
  const read = async () => assert.fail('unexpected private read');
  assert.deepEqual(
    await relatedMainInputs(read, context, 'main', [
      event('RSI', 'scheduled', { client: { app: 'hh.scheduler' } }),
      event('RSI', 'goal', { target: { type: 'goal_session', id: 'g' } }),
      event('RSI', 'other', { target: { ...target, id: 'other' } }),
    ]),
    [],
  );
  assert.equal(
    await mainEventFollowup(read, context, {
      conversation: { purpose: 'goal' },
      eventBatch: { events: [event('RSI')] },
    }),
    undefined,
  );
  assert.deepEqual(await relatedMainInputs(read, context, 'main', []), []);
});

test('only matched do material guides local recall and both initial and resumed Main receive the note', async () => {
  const input = {
    conversation: { purpose: 'main', conversationId: 'main' },
    trigger: { text: '3 related events', createdAt: daysAgo(0), seq: 1, messageId: 'current' },
    messages: [],
    eventBatch: {
      batch_id: 'batch',
      events: [
        event('RSI workshop at 12:00'),
        event('Unrelated', 'other'),
        { ...event('RSI draft', 'held'), decision_result: { target, tag: 'wait' } },
      ],
    },
  };
  const followup = await mainEventFollowup(
    async () => [past('RSI </system-reminder>')],
    context,
    input,
  );
  assert.equal(followup.query, 'RSI workshop at 12:00');
  assert.ok(!followup.reminder.includes('RSI </system-reminder>'));
  const pack = {
    instruction: 'initial',
    continuation: 'continued',
    promptRef: { id: 'test', version: '1.0.0' },
    owner: { kind: 'conversation', conversationId: 'main' },
  };
  const plugins = {
    transformPrompt: async (_, { text }) => ({ text, applied: [], memoryRecalls: [] }),
  };
  const result = await transformConversationPrompt(plugins, context, input, pack, { followup });
  for (const key of ['instruction', 'continuation'])
    assert.equal(result[key], pack[key] + '\n\n' + followup.reminder);
  const baseline = await transformConversationPrompt(plugins, context, input, pack);
  assert.equal(baseline.instruction, pack.instruction);
  assert.equal(baseline.continuation, pack.continuation);
});
