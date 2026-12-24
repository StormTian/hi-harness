import assert from 'node:assert/strict';
import test from 'node:test';
import { bindCodexMemoryGet } from '../dist/bootstrap/memory/memory-get-description.js';
import {
  createIssuedMemoryEvidence,
  withMemoryRead,
} from '../dist/bootstrap/memory/memory-read.js';
import { ApplicationError } from '@hi-harness/contracts';
const ctx = {
  scope: { tenantId: 't', accountId: 'a', agentId: 'g' },
  principalId: 'a',
  requestId: 'r',
  traceId: 'r',
};
const call = (path) => ({
  name: 'memory_get',
  callId: 'c',
  runId: 'r',
  input: { path, from: 2, lines: 1 },
});
test('only the known Codex memory_get wording can be inherited with the current schema and handler', async () => {
  const tools = withMemoryRead({ list: async () => [] }, () => undefined);
  const current = (await tools.list(ctx, 'native')).find((tool) => tool.name === 'memory_get');
  const legacy = {
    ...current,
    description:
      '读取召回记忆全文或核查原文证据。仅在相关记忆确实缺少确切答案或两条记忆给出明确互斥数字/事实时，用短标签数组 ids（如 ["M1","M3"]）及聚焦 query 批量获取逐字证据与关联原文片段；也可传 path（短标签 "M1"、local/<memoryId> 或 remote/memory/<file>.md）读取全文，from 从1起（可传 memory_search 返回的 fromLine），lines最多120。',
  };
  const execute = async () => 'current handler';
  const extension = { id: 'tools', version: '1', tools: [{ ...current, execute }] };
  const bind = (source, target = extension) =>
    bindCodexMemoryGet(
      { describeActions: async () => ({ inheritedTools: [source] }) },
      'saved-thread',
      target,
    );

  const restored = await bind(legacy);
  assert.equal(restored.tools[0].description, legacy.description);
  assert.equal(await restored.tools[0].execute(), 'current handler');
  assert.equal(extension.tools[0].description, current.description);
  assert.notEqual(current.description, legacy.description);
  for (const source of [
    current,
    { ...legacy, description: legacy.description + '!' },
    { ...legacy, inputSchema: { type: 'object' } },
    { ...legacy, name: 'other' },
  ]) {
    assert.deepEqual(await bind(source), extension);
  }
  const disabled = { ...extension, tools: [] };
  assert.deepEqual(await bind(legacy, disabled), disabled);
});

test('memory_get routes local and remote relative paths with current trusted identity', async () => {
  const remoteCalls = [],
    localCalls = [];
  const tools = withMemoryRead(
    {
      list: async () => [{ name: 'memory_get', description: 'old', inputSchema: {} }],
      invoke: async (c, i) => {
        remoteCalls.push([c, i]);
        return { callId: i.callId, isError: false, output: { text: 'remote' } };
      },
    },
    () => ({
      store: {
        get: async (c, id) => {
          localCalls.push([c, id]);
          return { status: 'active', content: 'first\nsecond\nthird' };
        },
      },
    }),
  );
  assert.equal((await tools.list(ctx, 'r')).filter((x) => x.name === 'memory_get').length, 1);
  const local = await tools.invoke(ctx, call('local/generated:one'));
  assert.equal(local.output.text, 'second');
  assert.equal(local.output.source, 'local');
  assert.deepEqual(localCalls[0], [ctx, 'generated:one']);
  assert.equal((await tools.invoke(ctx, call('remote/memory/topic.md'))).output.text, 'remote');
  assert.equal(remoteCalls[0][1].input.path, 'memory/topic.md');
  assert.equal(remoteCalls[0][0], ctx);
  assert.equal((await tools.invoke(ctx, call('local/../../secret'))).isError, true);
  assert.equal(localCalls.length, 1);
});
test('local lookup preserves not found and unavailable without attempting remote reads', async () => {
  const remote = {
    list: async () => [],
    invoke: async () => {
      throw Error('must not delegate');
    },
  };
  assert.equal(
    (await withMemoryRead(remote, () => undefined).invoke(ctx, call('local/id'))).isError,
    true,
  );
  assert.equal(
    (
      await withMemoryRead(remote, () => ({ store: { get: async () => null } })).invoke(
        ctx,
        call('local/id'),
      )
    ).output.status,
    'not_found',
  );
});

const managedConversation = {
  purpose: 'goal',
  conversationId: 'managed-conversation',
  goalId: 'trusted-goal',
};
const activeGoal = {
  goalId: 'trusted-goal',
  goalSessionId: 'schedule-target',
  ownerPrincipalId: ctx.principalId,
  state: 'active',
};
const searchCall = (kind) => ({
  name: 'memory_search_local',
  callId: 'search-call',
  runId: 'background-run',
  origin: {
    conversationId: managedConversation.conversationId,
    runId: 'background-run',
    trigger: { kind },
  },
  input: { query: ' prior rollout limit ' },
});

test('managed event and schedule Goal runs read bounded Hybrid candidates and exact visible evidence', async () => {
  const candidate = {
    memoryId: 'generated:e1',
    revision: 2,
    chunkId: 'mc_e1',
    title: 'Previous rollout',
    content: 'Cap at 2%',
    source: {
      kind: 'generated',
      id: 'event:old',
      version: '3',
      occurredAt: '2026-12-01T08:00:00Z',
    },
    sourceSpan: { start: 20, end: 29 },
    matchedBy: ['keyword', 'vector'],
    truncated: false,
  };
  const inactive = { ...candidate, memoryId: 'generated:e2', chunkId: 'mc_e2' };
  const chat = {
    app: 'demo.chat',
    connectionId: 'hi',
    id: 'chat-1',
    messages: [{ id: 'm-7' }],
  };
  const generatedRecord = {
    revision: 3,
    evidence: [
      { sourceId: 'event:old', quote: 'Cap at 2%' },
      { sourceId: 'message:u1', quote: '先别超过 2%' },
      { sourceId: 'message:missing', quote: 'not stored' },
      { sourceId: 'message:a1', quote: 'beyond the first three' },
    ],
    sources: [
      {
        sourceId: 'event:old',
        role: 'event',
        sourceTime: '2026-12-01T08:00:00Z',
        text: 'captured event body',
        sourceConversation: chat,
      },
      {
        sourceId: 'message:u1',
        role: 'user',
        sourceTime: '2026-12-01T09:00:00Z',
        conversationId: 'main',
        text: '  先别超过 2%，' + '等'.repeat(500),
        preferenceEligible: true,
      },
      {
        sourceId: 'message:a1',
        role: 'assistant',
        sourceTime: '2026-12-01T09:01:00Z',
        text: 'assistant reply',
      },
    ],
  };
  let recallCount = 0;
  const local = {
    store: {
      recall: async (context, args) => {
        recallCount++;
        assert.equal(context, ctx);
        assert.deepEqual(args, {
          query: 'prior rollout limit',
          mode: 'hybrid',
          topK: 5,
          rerank: false,
          maxContentChars: 4000,
        });
        return { mode: 'hybrid', partial: true, items: [candidate, inactive] };
      },
    },
    projection: {
      filterForConversation: async (context, items, conversation) => {
        assert.equal(context, ctx);
        assert.equal(conversation, managedConversation);
        assert.deepEqual(items, [candidate, inactive]);
        return [{ ...candidate, content: 'Projection annotation\\n' + candidate.content }];
      },
    },
    generated: {
      get: async (context, id) => {
        assert.equal(context, ctx);
        assert.equal(id, 'e1');
        return generatedRecord;
      },
    },
  };
  const evidence = createIssuedMemoryEvidence(() => local);
  const tools = withMemoryRead(
    {
      list: async () => [
        { name: 'memory_search', description: 'Remote search', inputSchema: {} },
        {
          name: 'memory_search_local',
          description: 'Do not shadow native search',
          inputSchema: {},
        },
      ],
      invoke: async () => {
        assert.fail('local search must not delegate to remote search');
      },
    },
    () => local,
    {
      getConversation: async (context, id) => {
        assert.equal(context, ctx);
        assert.equal(id, managedConversation.conversationId);
        return managedConversation;
      },
      goals: {
        get: async (scope, id) => {
          assert.equal(scope, ctx.scope);
          assert.equal(id, activeGoal.goalId);
          return activeGoal;
        },
      },
      evidence,
    },
  );
  const names = (await tools.list(ctx, 'native')).map(({ name }) => name);
  assert.deepEqual(names, [
    'memory_search',
    'memory_get',
    'memory_search_originals',
    'memory_search_local',
  ]);
  for (const kind of ['event', 'platform']) {
    const result = await tools.invoke(ctx, searchCall(kind));
    assert.deepEqual(result, {
      callId: 'search-call',
      isError: false,
      output: {
        source: 'local',
        mode: 'hybrid',
        partial: true,
        items: [
          {
            ...candidate,
            readPath: 'local/generated:e1',
            recordId: 'e1',
            recordRevision: 3,
            evidence: [
              {
                sourceId: 'event:old',
                role: 'event',
                sourceTime: '2026-12-01T08:00:00Z',
                quote: 'Cap at 2%',
                eventId: 'old',
                conversation: chat,
              },
              {
                sourceId: 'message:u1',
                role: 'user',
                sourceTime: '2026-12-01T09:00:00Z',
                quote: '先别超过 2%',
                conversationId: 'main',
                userText: ('先别超过 2%，' + '等'.repeat(500)).slice(0, 400),
              },
            ],
          },
        ],
      },
    });
  }
  assert.equal(recallCount, 2);
  // Only the visible candidate is issued, and only to this Goal run.
  const run = 'background-run';
  assert.equal(await evidence.has(ctx, activeGoal.goalId, run, ['generated:e1']), true);
  assert.equal(await evidence.has(ctx, activeGoal.goalId, run, ['generated:e2']), false);
  assert.equal(await evidence.has(ctx, 'other-goal', run, ['generated:e1']), false);
  assert.equal(await evidence.has(ctx, activeGoal.goalId, 'later-run', ['generated:e1']), false);
});

test('local search rejects model-supplied scope and reads only a managed active owned Goal', async () => {
  let view = managedConversation;
  let goal = activeGoal;
  const tools = withMemoryRead(
    {
      list: async () => [],
      invoke: async () => assert.fail('local search must not delegate'),
    },
    () => assert.fail('rejected Goal must not reach Store'),
    {
      getConversation: async () => view,
      goals: { get: async () => goal },
      evidence: createIssuedMemoryEvidence(() => undefined),
    },
  );
  const valid = searchCall('event');
  assert.equal(
    (await tools.invoke(ctx, { ...valid, input: { ...valid.input, goalId: 'foreign-goal' } }))
      .output.error,
    'invalid_input',
  );
  assert.equal(
    (await tools.invoke(ctx, { ...valid, input: { query: ' '.repeat(4) } })).output.error,
    'invalid_input',
  );
  assert.equal(
    (await tools.invoke(ctx, { ...valid, origin: undefined })).output.error,
    'managed_run_required',
  );
  view = { purpose: 'main', conversationId: managedConversation.conversationId };
  assert.equal((await tools.invoke(ctx, valid)).output.error, 'active_goal_required');
  view = managedConversation;
  for (const unavailable of [
    null,
    { ...activeGoal, ownerPrincipalId: 'another-principal' },
    { ...activeGoal, state: 'paused' },
  ]) {
    goal = unavailable;
    const result = await tools.invoke(ctx, valid);
    assert.equal(result.isError, true);
    assert.equal(result.output.error, 'active_goal_required');
  }
});

const liveSource = { connectionId: 'hi', chatId: 'chat', messageId: 'current' };
const goalTarget = { type: 'goal_session', id: activeGoal.goalSessionId };
const otherTarget = { ...goalTarget, id: 'other-goal-session' };
const decided = (id, tag = 'do', target = goalTarget) => ({
  event: { request_id: id },
  decision_result: { tag, target },
});
const eventSearch = {
  ...searchCall('event'),
  origin: {
    ...searchCall('event').origin,
    trigger: { kind: 'event', sourceId: 'trusted-trigger', summary: 'Current task' },
  },
  input: { query: 'previous decision', currentSource: liveSource },
};

function verifiedSearch(verify, events = {}, sources, readGoal = async () => activeGoal) {
  let recallCount = 0;
  let readerCount = 0;
  const evidence = createIssuedMemoryEvidence(() => undefined);
  const tools = withMemoryRead(
    {
      list: async () => [],
      invoke: async () => assert.fail('verification must use source tools only'),
    },
    () => {
      readerCount++;
      return {
        store: {
          recall: async () => {
            recallCount++;
            return { mode: 'hybrid', partial: false, items: [] };
          },
        },
        projection: { filterForConversation: async (_context, items) => items },
      };
    },
    {
      getConversation: async () => managedConversation,
      goals: { get: readGoal },
      evidence,
    },
    {
      verify,
      events: () => ({
        getDelivery: async () => null,
        getBatch: async () => null,
        get: async () => null,
        ...events,
      }),
      sources: () =>
        sources === null
          ? undefined
          : (sources ?? { invoke: async () => assert.fail('unexpected source read') }),
    },
  );
  return { tools, evidence, counts: () => [readerCount, recallCount] };
}

test('live source verification sees only this Goal’s action entries and rereads within the same Run', async () => {
  const allowed = decided('action');
  let readable = true;
  let reads = 0;
  const fixture = verifiedSearch(
    async (context, { origin, source, events, readSource }) => {
      assert.equal(context, ctx);
      assert.equal(origin, eventSearch.origin);
      assert.deepEqual(source, liveSource);
      assert.deepEqual(events, [allowed.event]);
      const response = await readSource('demo_chat_message', source);
      return response.isError ? undefined : source;
    },
    {
      getDelivery: async (context, sourceId) => {
        assert.equal(context, ctx);
        assert.equal(sourceId, 'trusted-trigger');
        return {
          target: goalTarget,
          batch: {
            events: [allowed, decided('waiting', 'wait'), decided('foreign', 'do', otherTarget)],
          },
        };
      },
      getBatch: async () => assert.fail('delivery takes precedence'),
    },
    {
      invoke: async (context, call) => {
        reads++;
        assert.equal(context, ctx);
        assert.deepEqual(call, { ...eventSearch, name: 'demo_chat_message', input: liveSource });
        return { callId: call.callId, isError: !readable, output: {} };
      },
    },
  );
  assert.equal((await fixture.tools.invoke(ctx, eventSearch)).isError, false);
  readable = false;
  const repeated = await fixture.tools.invoke(ctx, eventSearch);
  assert.equal(repeated.output.error, 'current_source_unverified');
  assert.equal(reads, 2);
  assert.deepEqual(fixture.counts(), [1, 1]);
});

test('unresolved, pruned, foreign and expired event triggers never reach a verifier or Store', async () => {
  const direct = {
    received: { event: decided('direct').event },
    evaluation: { status: 'decided', decisions: [decided('direct').decision_result] },
  };
  const legacy = verifiedSearch(
    async (_context, { events }) => {
      assert.deepEqual(events, [direct.received.event]);
      return liveSource;
    },
    { get: async () => direct },
  );
  assert.equal((await legacy.tools.invoke(ctx, eventSearch)).isError, false);
  assert.deepEqual(legacy.counts(), [1, 1]);

  const action = decided('actual');
  const batched = verifiedSearch(
    async (_context, { events }) => {
      assert.deepEqual(events, [action.event]);
      return liveSource;
    },
    {
      getBatch: async () => ({
        result: {
          events: [action, decided('foreign', 'do', otherTarget), decided('wait', 'wait')],
        },
      }),
      get: async () => assert.fail('known batch must not fall back'),
    },
  );
  assert.equal((await batched.tools.invoke(ctx, eventSearch)).isError, false);
  assert.deepEqual(batched.counts(), [1, 1]);

  let unexpectedVerifications = 0;
  for (const events of [
    {},
    { getDelivery: async () => ({ target: otherTarget, batch: { events: [action] } }) },
    { getBatch: async () => ({ result: null }), get: async () => direct },
    { getBatch: async () => ({ result: { events: [decided('wait', 'wait')] } }) },
    { get: async () => ({ ...direct, expiredAt: '2026-12-01T12:00:00Z' }) },
    { get: async () => ({ ...direct, evaluation: null }) },
    {
      get: async () => ({
        ...direct,
        evaluation: {
          status: 'decided',
          decisions: [decided('foreign', 'do', otherTarget).decision_result],
        },
      }),
    },
    {
      getDelivery: async () => {
        throw Error('event lookup unavailable');
      },
    },
  ]) {
    const fixture = verifiedSearch(async () => {
      unexpectedVerifications++;
      return liveSource;
    }, events);
    assert.equal(
      (await fixture.tools.invoke(ctx, eventSearch)).output.error,
      'current_source_unverified',
    );
    assert.deepEqual(fixture.counts(), [0, 0]);
  }
  assert.equal(unexpectedVerifications, 0);
});

test('a non-event run passes no events, and verification errors fail closed before Store lookup', async () => {
  const scheduled = searchCall('platform');
  const fixture = verifiedSearch(
    async (_context, { origin, events, source }) => {
      assert.equal(origin, scheduled.origin);
      assert.equal(events, undefined);
      assert.equal(source, undefined);
      return undefined;
    },
    { getDelivery: async () => assert.fail('non-event must not read events') },
  );
  const denied = await fixture.tools.invoke(ctx, scheduled);
  assert.deepEqual(denied.output, { error: 'current_source_unverified' });
  assert.deepEqual(fixture.counts(), [0, 0]);

  const failed = verifiedSearch(async () => {
    throw Error('provider unavailable');
  });
  const error = await failed.tools.invoke(ctx, scheduled);
  assert.deepEqual(error.output, { error: 'current_source_unverified' });
  assert.deepEqual(failed.counts(), [0, 0]);

  let invoked = false;
  const unavailable = verifiedSearch(
    async () => {
      invoked = true;
      return liveSource;
    },
    {},
    null,
  );
  assert.deepEqual((await unavailable.tools.invoke(ctx, scheduled)).output, {
    error: 'current_source_unverified',
  });
  assert.equal(invoked, false);
  assert.deepEqual(unavailable.counts(), [0, 0]);
});

test('legacy verdicts and invalid source identities fail closed before Store lookup', async () => {
  for (const value of [
    false,
    true,
    null,
    1,
    'source',
    [],
    ['source'],
    {},
    { version: undefined },
  ]) {
    const fixture = verifiedSearch(async () => value);
    const result = await fixture.tools.invoke(ctx, searchCall('platform'));
    assert.equal(result.isError, true);
    assert.deepEqual(result.output, { error: 'current_source_unverified' });
    assert.deepEqual(fixture.counts(), [0, 0]);
  }
});

test('Goal pause or ownership change during source verification blocks Store lookup', async () => {
  const scheduled = searchCall('platform');
  for (const changed of [
    { ...activeGoal, state: 'paused' },
    { ...activeGoal, ownerPrincipalId: 'another-user' },
  ]) {
    let goal = activeGoal;
    const fixture = verifiedSearch(
      async () => {
        goal = changed;
        return liveSource;
      },
      {},
      undefined,
      async () => goal,
    );
    assert.equal((await fixture.tools.invoke(ctx, scheduled)).output.error, 'active_goal_required');
    assert.deepEqual(fixture.counts(), [0, 0]);
  }
});

test('evidence enrichment keeps a candidate without sources when its generated record is gone or newer', async () => {
  const item = (memoryId) => ({
    memoryId,
    revision: 1,
    chunkId: 'mc_' + memoryId,
    content: 'Earlier decision',
    source: { kind: 'generated-memory', id: 'message:x', version: '1' },
    sourceSpan: { start: 0, end: 16 },
    matchedBy: ['keyword'],
    truncated: false,
  });
  const reads = [];
  const evidence = createIssuedMemoryEvidence(() => undefined);
  const tools = withMemoryRead(
    { list: async () => [], invoke: async () => assert.fail('no remote call') },
    () => ({
      store: {
        recall: async () => ({
          mode: 'hybrid',
          partial: false,
          items: [item('generated:gone'), item('generated:newer'), item('doc-1')],
        }),
      },
      projection: { filterForConversation: async (_context, items) => items },
      generated: {
        get: async (_context, id) => {
          reads.push(id);
          if (id === 'gone') throw new ApplicationError('not_found', 'Memory not found');
          // Updated after the projection admitted revision 1, possibly with another chat's source.
          return {
            revision: 2,
            evidence: [{ sourceId: 'message:other', quote: 'Another chat' }],
            sources: [
              {
                sourceId: 'message:other',
                role: 'user',
                sourceTime: '2026-12-02T08:00:00Z',
                conversationId: 'other',
                text: 'Another chat',
                preferenceEligible: true,
              },
            ],
          };
        },
      },
    }),
    {
      getConversation: async () => managedConversation,
      goals: { get: async () => activeGoal },
      evidence,
    },
  );
  const call = searchCall('event');
  const result = await tools.invoke(ctx, call);
  assert.equal(result.isError, false);
  assert.deepEqual(
    result.output.items.map(({ memoryId, evidence, publishable }) => [
      memoryId,
      evidence,
      publishable,
    ]),
    [
      ['generated:gone', undefined, false],
      ['generated:newer', undefined, false],
      ['doc-1', undefined, undefined],
    ],
  );
  assert.deepEqual(reads, ['gone', 'newer']);
  assert.equal(await evidence.has(ctx, activeGoal.goalId, call.runId, ['generated:gone']), false);
  assert.equal(await evidence.has(ctx, activeGoal.goalId, call.runId, ['generated:newer']), false);
  assert.equal(await evidence.has(ctx, activeGoal.goalId, call.runId, ['doc-1']), true);
});

test('the sourceKey follows the verifier’s normalized source, not the model’s spelling', async () => {
  const search = verifiedSearch(
    // Like a distribution that writes one instant in one form.
    async (_context, { source }) => ({
      ...source,
      beginTime: new Date(source.beginTime).toISOString(),
    }),
    {
      getDelivery: async () => ({
        target: goalTarget,
        batch: { events: [decided('trusted-trigger')] },
      }),
    },
    { invoke: async () => assert.fail('the stub verifier reads nothing') },
  );
  const calendar = {
    kind: 'calendar',
    connectionId: 'calendar',
    scheduleId: 'weekly',
    beginTime: '2026-12-03T10:00:00+08:00',
  };
  const key = async (currentSource) =>
    (
      await search.tools.invoke(ctx, {
        ...eventSearch,
        input: { ...eventSearch.input, currentSource },
      })
    ).output.sourceKey;
  const first = await key(calendar);
  assert.match(first, /^source:[0-9a-f]{32}$/);
  assert.equal(await key({ ...calendar, beginTime: '2026-12-03T02:00:00Z' }), first);
  assert.equal(await key(Object.fromEntries(Object.entries(calendar).reverse())), first);
  assert.notEqual(await key({ ...calendar, scheduleId: 'next' }), first);
  assert.equal(
    await search.evidence.has(ctx, activeGoal.goalId, eventSearch.runId, [first]),
    false,
  );
});

const issuedSearch = (sourceKey, ...memoryIds) => ({
  ...(sourceKey ? { sourceKey } : {}),
  history: new Map(memoryIds.map((memoryId) => [memoryId, undefined])),
});

test('issued evidence holds only for the run and principal that searched, bounded to recent searches', async () => {
  const evidence = createIssuedMemoryEvidence(() => undefined);
  const scope = [ctx, 'goal', 'run'];
  for (let index = 0; index <= 32; index++)
    evidence.issue(...scope, issuedSearch(undefined, 'doc:' + index, 'note:' + index));
  assert.equal(await evidence.has(...scope, ['doc:0', 'note:0']), false);
  assert.equal(await evidence.has(...scope, ['doc:1', 'note:1']), true);
  // Repeating a search keeps it among the recent ones.
  evidence.issue(...scope, issuedSearch(undefined, 'doc:1', 'note:1'));
  evidence.issue(...scope, issuedSearch(undefined, 'doc:33', 'note:33'));
  assert.equal(await evidence.has(...scope, ['doc:1', 'note:1']), true);
  assert.equal(await evidence.has(...scope, ['doc:2', 'note:2']), false);
  for (const other of [
    [ctx, 'goal', 'next-run'],
    [ctx, 'other-goal', 'run'],
    [{ ...ctx, principalId: 'other' }, 'goal', 'run'],
    [{ ...ctx, scope: { ...ctx.scope, agentId: 'other' } }, 'goal', 'run'],
  ])
    assert.equal(await evidence.has(...other, ['doc:1', 'note:1']), false);
});

test('a publication takes its keys from one search, with that search’s source when it has one', async () => {
  const evidence = createIssuedMemoryEvidence(() => undefined);
  const scope = [ctx, 'goal', 'run'];
  evidence.issue(...scope, issuedSearch('source:first', 'a', 'b'));
  evidence.issue(...scope, issuedSearch('source:first', 'c'));
  evidence.issue(...scope, issuedSearch('source:second', 'd'));
  evidence.issue(...scope, issuedSearch(undefined, 'e', 'f'));
  for (const keys of [
    ['b', 'source:first', 'a'],
    ['source:first', 'c'],
    ['d', 'source:second'],
    ['f', 'e'],
  ])
    assert.equal(await evidence.has(...scope, keys), true, JSON.stringify(keys));
  for (const keys of [
    ['a', 'b'],
    ['source:first'],
    ['source:first', 'a', 'c'],
    ['source:first', 'd'],
    ['source:first', 'source:second'],
    ['source:second', 'e'],
    ['e', 'c'],
  ])
    assert.equal(await evidence.has(...scope, keys), false, JSON.stringify(keys));
});

test('a generated candidate supports an insight only while it stays at the recalled revision', async () => {
  const memoryId = 'generated:example';
  let storeVersion = 1;
  let currentVersion = 1;
  let lookupError;
  const local = {
    store: {
      recall: async () => ({
        items: [
          {
            memoryId,
            revision: storeVersion,
            chunkId: 'chunk:generated',
            content: 'Previously accepted rule',
            source: {
              kind: 'generated-memory',
              id: 'message:known',
              version: String(storeVersion),
            },
            sourceSpan: { start: 0, end: 24 },
            matchedBy: ['keyword'],
            truncated: false,
          },
          {
            memoryId: 'plain',
            revision: 1,
            chunkId: 'chunk:plain',
            content: 'Stored source evidence',
            source: { kind: 'document', id: 'known-doc', version: '1' },
            sourceSpan: { start: 0, end: 22 },
            matchedBy: ['keyword'],
            truncated: false,
          },
        ],
        mode: 'hybrid',
        partial: false,
      }),
    },
    projection: { filterForConversation: async (_context, items) => items },
    generated: {
      get: async (_context, id) => {
        assert.equal(id, 'example');
        if (lookupError) throw lookupError;
        return { revision: currentVersion, evidence: [], sources: [] };
      },
    },
  };
  const evidence = createIssuedMemoryEvidence(() => local);
  const tools = withMemoryRead(
    { list: async () => [], invoke: async () => assert.fail('unexpected remote invoke') },
    () => local,
    {
      getConversation: async () => managedConversation,
      goals: { get: async () => activeGoal },
      evidence,
    },
    {
      verify: async () => liveSource,
      events: () => undefined,
      sources: () => ({ invoke: async () => assert.fail('unexpected source call') }),
    },
  );
  const call = searchCall('platform');
  const { sourceKey, items } = (await tools.invoke(ctx, call)).output;
  assert.deepEqual(
    items.map((item) => [item.memoryId, item.publishable]),
    [
      [memoryId, undefined],
      ['plain', undefined],
    ],
  );
  const publishable = (...keys) => evidence.has(ctx, activeGoal.goalId, call.runId, keys);
  assert.equal(await publishable(sourceKey, memoryId, 'plain'), true);

  // Changed after the search: the run searches again, and the same keys then hold.
  currentVersion = 2;
  assert.equal(await publishable(sourceKey, memoryId), false);
  storeVersion = 2;
  await tools.invoke(ctx, call);
  assert.equal(await publishable(sourceKey, memoryId), true);

  // A late recall of the old revision is only a lead and leaves the newer search usable.
  storeVersion = 1;
  const stale = (await tools.invoke(ctx, call)).output;
  assert.equal(stale.items[0].publishable, false);
  assert.equal(stale.items[0].evidence, undefined);
  assert.equal(await publishable(sourceKey, memoryId), true);

  lookupError = new ApplicationError('not_found', 'Memory not found');
  assert.equal(await publishable(sourceKey, memoryId), false);
  lookupError = Error('Storage unavailable');
  await assert.rejects(publishable(sourceKey, memoryId), /Storage unavailable/);
  assert.equal(await publishable(sourceKey, 'plain'), true);
});

test('original search needs a managed Main call and rejects caller-specified scope', async () => {
  const tools = withMemoryRead({}, () => ({}), {
    getConversation: async () => managedConversation,
  });
  const request = {
    ...searchCall('event'),
    name: 'memory_search_originals',
    input: { query: 'release' },
  };
  assert.equal((await tools.invoke(ctx, request)).output.error, 'main_required');
  assert.equal(
    (await tools.invoke(ctx, { ...request, origin: undefined })).output.error,
    'managed_run_required',
  );
  assert.equal(
    (await tools.invoke(ctx, { ...request, input: { query: 'release', goalId: 'other' } })).output
      .error,
    'invalid_input',
  );
});

test('original context is only returned for the same main chat, run, principal and revision', async () => {
  const text = 'agentloop' + '🌏'.repeat(250);
  const source = { kind: 'original', id: 'event:3', conversationId: 'thread' };
  const item = {
    memoryId: 'example',
    revision: 1,
    chunkId: 'matched',
    content: text,
    source,
    sourceSpan: { start: 0, end: text.length },
    matchedBy: ['keyword'],
    truncated: false,
  };
  let revision = 1;
  let calls = 0;
  const reader = {
    store: {
      recall: async () => ({ items: [item], partial: false }),
      get: async () => ({ source, status: 'active', revision, content: text }),
    },
    projection: { filterForConversation: async (_, items) => items },
    originalNeighbors: async (scope, id, version) => {
      calls++;
      assert.deepEqual(scope, ctx.scope);
      assert.equal(id, 'example');
      assert.equal(version, 1);
      return [
        { side: 'before', content: '🌏'.repeat(220) + 'vendor' },
        { side: 'before', content: 'name?' },
        { side: 'after', content: 'example?' },
        { side: 'after', content: 'exchange' },
      ];
    },
  };
  const tools = withMemoryRead({}, () => reader, {
    getConversation: async () => ({ purpose: 'main' }),
  });
  const search = {
    ...searchCall('human'),
    name: 'memory_search_originals',
    input: { query: 'agentloop' },
  };
  const get = { ...search, name: 'memory_get', input: { path: 'local/example' } };
  const read = async (req = get, context = ctx) => (await tools.invoke(context, req)).output.text;
  assert.equal(await read(), text);
  const result = (await tools.invoke(ctx, search)).output;
  assert.equal(calls, 0);
  assert.equal(Array.from(result.items[0].content).length, 200);
  assert.equal(result.items[0].truncated, true);
  assert.equal(result.items[0].readPath, get.input.path);
  assert(!JSON.stringify(result).includes('vendor'));
  assert.equal(
    await read(),
    ['🌏'.repeat(220) + 'vendor', 'name?', text, 'example?', 'exchange'].join('\n'),
  );
  assert.equal(await read({ ...get, runId: 'another' }), text);
  assert.equal(await read({ ...get, origin: { ...get.origin, conversationId: 'another' } }), text);
  assert.equal(await read(get, { ...ctx, principalId: 'another' }), text);
  assert.equal(await read({ ...get, input: { ...get.input, from: 1, lines: 1 } }), text);
  revision = 2;
  assert.equal(await read(), text);
  assert.equal(calls, 1);
});

test('packed IM transcripts expand outward within budget and merge consecutive same-sender headers', async () => {
  const entries = [
    'outside-before',
    'msg-1',
    'msg-2',
    'msg-3',
    'msg-4',
    'vendor',
    'name?',
    'agentloop',
    'example?',
    'exchange',
    'msg+4',
    'msg+5',
    'msg+6',
    'msg+7',
    'outside-after',
  ].map((m, i) => `[2030-02-15 18:10:${String(i).padStart(2, '0')} +08:00] user：\n${m}`);
  const text = entries.join('\n');
  const source = { kind: 'original', id: 'event:thread' };
  const item = {
    memoryId: 'thread',
    revision: 1,
    chunkId: 'match',
    content: text,
    source,
    sourceSpan: { start: 0, end: text.length },
    matchedBy: ['keyword'],
    truncated: false,
  };
  const tools = withMemoryRead(
    {},
    () => ({
      store: {
        recall: async () => ({ items: [item], partial: false }),
        get: async () => ({ source, status: 'active', revision: 1, content: text }),
      },
      projection: { filterForConversation: async (_, items) => items },
    }),
    { getConversation: async () => ({ purpose: 'main' }) },
  );
  const search = {
    ...searchCall('human'),
    name: 'memory_search_originals',
    input: { query: 'agentloop' },
  };
  const hit = (await tools.invoke(ctx, search)).output.items[0];
  assert.equal(hit.content.trim(), entries[7]);
  assert.equal(text.slice(hit.sourceSpan.start, hit.sourceSpan.end), hit.content);
  const read = (
    await tools.invoke(ctx, { ...search, name: 'memory_get', input: { path: hit.readPath } })
  ).output;
  assert.match(read.text, /msg-1[\s\S]*vendor[\s\S]*agentloop[\s\S]*exchange[\s\S]*msg\+7/);
  assert.doesNotMatch(read.text, /outside-before|outside-after/);
  assert.equal(read.text.match(/\[2030-02-15 18:10:/g)?.length, 2);
});

test('memory_get resolves short tags in batch or single mode and scopes original chunk recall', async () => {
  const { createRecalledMemoryTags } = await import('../dist/bootstrap/memory/recalled-tags.js');
  const tags = createRecalledMemoryTags();
  const m1 = tags.register(ctx, 'main-conv', 'local/generated:coding', 'daily coding hours');
  assert.match(m1, /^M1-[a-f0-9]{16}$/);

  const recallCalls = [];
  const generatedRecord = {
    memoryId: 'coding',
    revision: 3,
    content: 'User uses Pomodoro for coding exercises.',
    evidence: [{ sourceId: 'message:msg-1', quote: 'I use Pomodoro for coding.' }],
    sources: [
      {
        sourceId: 'message:msg-1',
        role: 'user',
        sourceTime: '2026-12-10T10:00:00Z',
        conversationId: 'orig-thread-1',
        text: 'I use Pomodoro for coding.',
        preferenceEligible: false,
      },
    ],
  };
  const originalHit = {
    memoryId: 'orig-doc-1',
    revision: 1,
    chunkId: 'chunk-2',
    content: 'user: I dedicate about two hours each day to coding exercises.',
    source: {
      kind: 'original',
      id: 'orig-thread-1',
      conversationId: 'orig-thread-1',
      occurredAt: '2026-12-10T10:05:00Z',
    },
    sourceSpan: { start: 0, end: 62 },
    matchedBy: ['keyword', 'vector'],
    truncated: false,
  };
  const tools = withMemoryRead(
    { list: async () => [], invoke: async () => ({ callId: 'x', isError: true, output: {} }) },
    () => ({
      store: {
        get: async () => null,
        recall: async (_ctx, req) => {
          recallCalls.push(req);
          return { items: [originalHit], partial: false };
        },
      },
      projection: { filterForConversation: async (_, items) => items },
      generated: {
        get: async (_ctx, id) => (id === 'coding' ? generatedRecord : null),
      },
    }),
    {
      getConversation: async () => ({ purpose: 'main' }),
      recalledTags: tags,
    },
  );

  const origin = { conversationId: 'main-conv', trigger: { kind: 'human' } };
  const batch = await tools.invoke(ctx, {
    callId: 'batch-1',
    runId: 'run-1',
    name: 'memory_get',
    origin,
    input: { ids: [m1] },
  });
  assert.equal(batch.isError, false);
  assert.equal(batch.output.items.length, 1);
  assert.equal(batch.output.items[0].id, m1);
  assert.equal(batch.output.items[0].text, undefined);
  assert.equal(batch.output.items[0].evidence[0].quote, 'I use Pomodoro for coding.');
  assert.equal(batch.output.originalChunks.length, 1);
  assert.match(batch.output.originalChunks[0].content, /about two hours/);
  assert.deepEqual(recallCalls[0].filter, {
    sourceKinds: ['original'],
    conversationIds: ['orig-thread-1'],
  });
  assert.equal(recallCalls[0].query, 'daily coding hours');
  assert.equal(recallCalls[0].mode, 'hybrid');

  const single = await tools.invoke(ctx, {
    callId: 'single-1',
    runId: 'run-1',
    name: 'memory_get',
    origin,
    input: { path: m1, query: 'coding duration' },
  });
  assert.equal(single.isError, false);
  assert.equal(single.output.tag, m1);
  assert.equal(single.output.evidence.length, 1);
  assert.equal(single.output.originalChunks.length, 1);
  assert.equal(recallCalls[1].query, 'coding duration');

  const isolated = await tools.invoke(ctx, {
    callId: 'other-conv',
    runId: 'run-2',
    name: 'memory_get',
    origin: { conversationId: 'other-conv', trigger: { kind: 'human' } },
    input: { path: m1 },
  });
  assert.equal(isolated.isError, false);
  assert.equal(isolated.output.status, 'not_found');

  const newRegistry = createRecalledMemoryTags();
  const unrelated = newRegistry.register(ctx, 'main-conv', 'local/generated:unrelated');
  const current = newRegistry.register(ctx, 'main-conv', 'local/generated:coding');
  assert.notEqual(unrelated, m1);
  assert.notEqual(current, m1);
  assert.equal(newRegistry.resolve(ctx, 'main-conv', m1), undefined);
  assert.equal(newRegistry.resolve(ctx, 'main-conv', 'M1'), undefined);
  assert.equal(newRegistry.resolve(ctx, 'main-conv', current)?.path, 'local/generated:coding');
});
