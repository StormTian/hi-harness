import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openMemorySqlite } from '../support/memory-sqlite.mjs';
import {
  createMemoryService as openStore,
  parseMemoryConfiguration,
} from '../../packages/memory/dist/index.js';
import {
  createMemoryService,
  createMemoryGenerationProjection,
  memoryGenerationPrompt,
  parseMemoryGenerationOutput,
} from '../../packages/memory/dist/generation.js';

const ctx = {
  scope: { tenantId: 't', accountId: 'a', agentId: 'g' },
  principalId: 'a',
  requestId: 'r',
  traceId: 'r',
};
const stamp = '2026-12-07T17:00:00Z';
async function setup(t, onIndex) {
  const root = await mkdtemp(join(tmpdir(), 'hh-operations-'));
  const userFile = join(root, 'USER.md');
  await writeFile(userFile, '# 人工维护内容\n');
  const storage = await openMemorySqlite({ dataRoot: root });
  const store = await openStore({
    storage: storage.memory,
    config: parseMemoryConfiguration({}, root, {}),
  });
  t.after(async () => {
    await store.close();
    await storage.close();
    await rm(root, { recursive: true, force: true });
  });
  let reply;
  const calls = [],
    indexes = [];
  const reopen = () =>
    createMemoryService(
      storage,
      {
        model: 'fixture',
        contextWindow: 128000,
        async generate(_, request) {
          assert(!request.adjudication);
          const prompt = memoryGenerationPrompt(request);
          assert(!prompt.includes('只写下次能用的个人细节'));
          const payload = JSON.parse(prompt.split('<input>\n')[1].split('\n</input>')[0]);
          if (request.globalMemories) {
            indexes.push(payload.global_memories);
            await onIndex?.();
            return {
              output: { memory_paths: payload.global_memories.map((m) => m.memory_path).reverse() },
            };
          }
          calls.push(payload);
          return { output: parseMemoryGenerationOutput(JSON.stringify(reply)) };
        },
      },
      {
        userFile,
        wikiDir: join(root, 'wiki'),
        recallProjection: createMemoryGenerationProjection(storage, store),
      },
    );
  const svc = reopen();
  async function send(id, text, ops, source = {}) {
    const msg = {
      role: 'user',
      origin: 'session',
      preferenceEligible: true,
      sourceId: id,
      sourceTime: stamp,
      receivedAt: stamp,
      timezone: 'Asia/Shanghai',
      text,
      ...source,
    };
    reply = ops.map((o) =>
      o.type === 'forget' || o.type === 'delete'
        ? o
        : {
            type: 'add',
            memory_type: 'user',
            title: '回复风格',
            description: text,
            content: text,
            confidence: 0.7,
            target: [],
            occur_date: null,
            valid_to: null,
            update_time: '2026-12-08 01:00:00',
            evidence: [{ sourceId: id, quote: text }],
            ...o,
          },
    );
    return svc.generate(ctx, {
      environment: { now: stamp, timezone: 'Asia/Shanghai', goals: [], user: '' },
      events: [],
      sessions: [{ conversationId: 'one', messages: [msg] }],
    });
  }
  return {
    send,
    root,
    storage,
    setReply: (value) => {
      reply = value;
    },
    calls,
    indexes,
    reopen,
    svc,
    store,
    user: () => readFile(userFile, 'utf8'),
    list: async () => (await svc.search(ctx, { limit: 100 })).items,
  };
}
test('global edits and removals update visible links without rerunning the organizer', async (t) => {
  let now = Date.parse(stamp);
  t.mock.method(Date, 'now', () => now);
  const { send, calls, indexes, svc, list, user } = await setup(t);
  await send('a', '以后先给结论。', [{ global: true }]);
  const [m] = await list();
  const path = m.memoryId.replaceAll(':', '-') + '.md';
  const target = { memory_path: path, type: 'merge', global: true };
  assert.equal(m.confidence, 0.7);
  assert.match(await user(), /人工维护内容[\s\S]*\*\*回复风格\*\*：以后先给结论。.*wiki/);
  await send('b', '任何回答都先给结论。', [
    {
      type: 'edit',
      edit_target: path,
      global: true,
      target: [target],
      confidence: 0.8,
      title: '结论优先',
    },
  ]);
  assert.equal(calls[1].existing_memories[0].memory_path, 'M1');
  assert.equal((await list()).length, 1);
  const updated = await svc.get(ctx, m.memoryId);
  assert.equal(updated.confidence, 0.94);
  assert.equal(updated.sources.length, 2);
  assert.match(await user(), /\*\*结论优先\*\*：.*wiki/);
  await send('c', '任何回答都先给结论。', [{ global: true, target: [target] }]);
  assert.equal((await svc.get(ctx, m.memoryId)).confidence, 0.94);
  await send('d', '我希望开头直接给出结果。', [{ global: true, target: [target] }]);
  assert.equal((await list()).length, 1);
  assert.equal((await svc.get(ctx, m.memoryId)).confidence, 0.94 + 0.7 * (1 - 0.94));
  await send('e', '我现在希望先说背景。', [
    { global: true, confidence: 0.9, target: [{ ...target, type: 'conflict' }] },
  ]);
  assert.equal((await list()).length, 1);
  await assert.rejects(svc.get(ctx, m.memoryId), /not found/i);
  assert.deepEqual(await svc.bySource(ctx, 'a'), []);
  assert.equal((await svc.bySource(ctx, 'e')).length, 1);
  assert.doesNotMatch(await user(), /结论优先/);
  assert.doesNotMatch(await user(), /先说背景/);
  assert.equal(calls.length, 5);
  assert.equal(indexes.length, 1);
  await send('f', '我喜欢中文回复。', [{ global: true, title: '中文回复' }]);
  assert.equal(indexes.length, 1);
  now += 12 * 60 * 60 * 1000;
  await svc.flushProfileProjections(ctx);
  assert.equal(indexes.length, 2);
  assert.equal(indexes.at(-1).length, 2);
  assert.match(await user(), /中文回复[\s\S]*先说背景/);
  assert.equal(calls.at(-1).existing_memories.filter((m) => m.global).length, 1);
});
test('an invented scope and ordinary edits never turn questions into personal checks', async (t) => {
  const { send, svc, list } = await setup(t);
  const subject = 'Keep updates short. When does the workshop start?';
  const input = { global: false, confidence: 0.9 };
  await send('message:q', subject, [{ ...input, check_scope: 'Unmentioned project' }]);
  const [item] = await list();
  assert.equal(item.checkScope, undefined);
  const path = item.memoryId.replaceAll(':', '-') + '.md';
  await send('message:edit', 'Use one paragraph for updates.', [
    { ...input, type: 'edit', edit_target: path, check_scope: null },
  ]);
  const sources = await svc.recentFollowupSources(ctx, 'one');
  assert.ok(sources.some((s) => s.text === subject));
  assert.ok(sources.every((s) => !s.checkScope));
});

test('operations preserve source evidence and local calendar dates, support global reflection, and recall contextual preferences', async (t) => {
  const { send, list, user, store, svc } = await setup(t);
  const text = '昨天我吃了西红柿，明天结束试吃。以后写周报请列出风险。';
  const ops = [
    {
      memory_type: 'observation',
      title: '试吃',
      content: '吃了西红柿',
      occur_date: '昨天',
      valid_to: '明天',
      confidence: 0.9,
    },
    { global: false, title: '周报', content: '写周报请列出风险。' },
    {
      memory_type: 'reflection',
      global: true,
      title: '核实范围',
      description: '先核实适用场景',
      content: 'When：用户纠正范围\n判断：可能需要收窄\nHow：先核实\nWhy：用户明确纠正',
    },
  ];
  await send('fruit', text, ops);
  const a = (await list()).find((m) => m.type === 'observation');
  assert.equal(a.occurDate, '2026-12-07');
  assert.equal(a.validToDate, '2026-12-09');
  assert.equal(a.sources[0].text, text);
  assert.equal((await svc.bySource(ctx, 'fruit')).length, 3);
  assert.match(await user(), /核实范围/);
  assert.doesNotMatch(await user(), /周报/);
  const hit = await store.recall(ctx, { query: '周报', mode: 'keyword', rerank: false });
  assert(hit.items.some((m) => m.type === 'user'));
  assert.equal((await send('fruit', text, ops)).reused, 1);
});
test('false and null on observations and experiences produce the same unpinned records', async (t) => {
  const { send, list, indexes, user } = await setup(t);
  for (const flag of [false, null]) {
    await send('batch-' + flag, '我今天练习了拉伸，随后我们一起整理了练习记录。', [
      { memory_type: 'observation', title: '练习拉伸', global: flag },
      { memory_type: 'experience', title: '整理练习记录', global: flag },
      { memory_type: 'user', title: '练习场景', global: false },
    ]);
  }
  const records = await list();
  assert.equal(records.length, 6);
  for (const record of records) {
    if (record.type === 'user') {
      assert.equal(record.global, false);
      assert.equal(record.preferenceScope, 'situational');
    } else {
      assert.equal(record.global, undefined);
    }
  }
  assert.equal(indexes.length, 0);
  assert.equal(await user(), '# 人工维护内容\n');
});
test('invalid items and untrusted global flags are gracefully degraded per-item without failing the batch', async (t) => {
  const { send, list, user } = await setup(t);
  assert.equal(
    (await send('a', '凭证', [{ global: true, evidence: [{ sourceId: 'a', quote: '伪造' }] }]))
      .created,
    0,
  );
  assert.equal((await list()).length, 0);
  assert.equal(await user(), '# 人工维护内容\n');
  const degraded = await send('b', '凭证', [
    {
      global: true,
      type: 'edit',
      edit_target: '../other.md',
      confidence: 1,
      title: 'X'.repeat(21),
      occur_date: '2026|02|30',
      target: [{ memory_path: 'bad', type: 'merge', global: false }],
    },
    { global: true, evidence: [{ sourceId: 'b', quote: '伪造' }] },
  ]);
  assert.equal(degraded.created, 1);
  const [saved] = await list();
  assert.equal(saved.title.length, 20);
  assert.equal(saved.confidence, 0.95);
  assert.equal(saved.occurredAt, null);
  const untrusted = await send(
    'c',
    '凭证',
    [{ global: true, confidence: 0.92, title: '非可信偏好' }],
    { preferenceEligible: false },
  );
  assert.equal(untrusted.created, 1);
  const items = await list();
  assert.equal(items.length, 2);
  const degradedUntrusted = items.find((m) => m.title === '非可信偏好');
  assert.equal(degradedUntrusted.global, false);
  assert.equal(degradedUntrusted.preferenceScope, 'situational');
  assert.equal(degradedUntrusted.confidence, 0.75);
  assert.equal(degradedUntrusted.certainty, 'inferred');
  assert.doesNotMatch(await user(), /非可信偏好/);
  assert.deepEqual(parseMemoryGenerationOutput('[]'), []);
});

test('forgetting retires the previous document, its sources, wiki, recall and global index without storing a withdrawal', async (t) => {
  const { send, root, svc, list, user, store, storage } = await setup(t);
  await send('old', '我喜欢黑咖啡。', [
    { title: '黑咖啡偏好', global: true, content: '用户喜欢黑咖啡。' },
  ]);
  const [old] = await list();
  const path = old.memoryId.replaceAll(':', '-') + '.md';
  const wiki = join(root, 'wiki', path);
  assert.match(await readFile(wiki, 'utf8'), /黑咖啡/);
  assert.match(await user(), /黑咖啡/);
  const hits = async () =>
    (await store.recall(ctx, { query: '黑咖啡', mode: 'keyword', rerank: false })).items;
  assert.equal((await hits()).length, 1);
  const ops = [{ memory_type: 'observation', title: '撤回黑咖啡偏好', global: false }];
  const forget = () => send('remove', '请忘记我喜欢黑咖啡这件事。', ops);
  assert.equal((await forget()).created, 0);
  assert.equal((await forget()).reused, 1);
  assert.deepEqual(await list(), []);
  assert.deepEqual(await hits(), []);
  await assert.rejects(svc.get(ctx, old.memoryId), /not found/i);
  assert.deepEqual(await svc.bySource(ctx, 'old'), []);
  assert.deepEqual(await svc.bySource(ctx, 'remove'), []);
  await assert.rejects(readFile(wiki), { code: 'ENOENT' });
  assert.doesNotMatch(await user(), /黑咖啡/);
  const state = await storage.transaction(ctx, (tx) => tx.get('memory-state', 'current'));
  assert.deepEqual(state.value.attentionSources, []);
});

for (const { name, clarification, quoteClarification, third, targets, kept } of [
  {
    name: 'respects the clarified target',
    clarification: 'Only remove Pine. Keep Yew.',
    targets: ['Pine'],
    kept: ['Yew'],
  },
  { name: 'removes both selected records', targets: ['Pine', 'Yew'], kept: [] },
  { name: 'removes all direct matches without suggestions', targets: [], kept: [] },
  {
    name: 'removes only two of three visible matches',
    third: true,
    targets: ['Pine', 'Yew'],
    kept: ['Cedar'],
  },
  {
    name: 'ignores a selection quoting the clarification instead of the request',
    clarification: 'Only remove Pine. Keep Yew.',
    quoteClarification: true,
    targets: ['Pine'],
    kept: [],
  },
]) {
  test(`forgetting a shared title ${name}`, async (t) => {
    let now = Date.parse(stamp);
    t.mock.method(Date, 'now', () => now);
    const { send, svc, setReply, list, user, store } = await setup(t);
    const preference = { title: 'Weekly report', global: true };
    await send('pine', 'Pine uses tables.', [preference]);
    // Let each preference enter the resident index before the request.
    now += 24 * 60 * 60 * 1000;
    await send('yew', 'Yew uses lists.', [preference]);
    if (third) {
      now += 24 * 60 * 60 * 1000;
      await send('cedar', 'Cedar uses charts.', [preference]);
    }
    const projects = third ? ['Cedar', 'Pine', 'Yew'] : ['Pine', 'Yew'];
    async function assertVisible(expected) {
      const records = await list();
      const profile = await user();
      assert.deepEqual(records.map((m) => m.content.split(' ')[0]).sort(), expected);
      for (const query of projects) {
        const visible = expected.includes(query);
        assert.equal(profile.includes(query), visible, profile);
        const hits = await store.recall(ctx, { query, mode: 'keyword', rerank: false });
        assert.equal(hits.items.length, visible ? 1 : 0);
      }
      return records;
    }
    const records = await assertVisible(projects);
    const request = 'Forget weekly report.';
    const texts = clarification ? [request, clarification] : [request];
    const messages = texts.map((text, i) => ({
      sourceId: 'request-' + i,
      role: 'user',
      origin: 'session',
      preferenceEligible: true,
      sourceTime: stamp,
      receivedAt: stamp,
      timezone: 'UTC',
      text,
    }));
    setReply(
      targets.length
        ? [
            {
              type: 'delete',
              content: quoteClarification ? clarification : request,
              confidence: 0.9,
              global: true,
              update_time: '2026-12-07 17:00:00',
              target: targets.map((project) => {
                const doc = records.find((m) => m.content.includes(project));
                return {
                  type: 'conflict',
                  memory_path: doc.memoryId.replaceAll(':', '-') + '.md',
                  global: true,
                };
              }),
            },
          ]
        : [],
    );
    await svc.generate(ctx, {
      environment: { now: stamp, timezone: 'UTC', goals: [], user: '' },
      events: [],
      sessions: [{ conversationId: 'one', messages }],
    });
    await assertVisible(kept);
  });
}

async function assertReportRemoval({ send, list, user, store }, target) {
  assert.equal((await list()).length, 2);
  assert.match(await user(), /Pine/);
  for (const query of ['Pine', 'Yew']) {
    const hits = await store.recall(ctx, { query, mode: 'keyword', rerank: false });
    assert.equal(hits.items.length, 1);
  }
  const request = 'Forget weekly report.';
  await send('request', request, [
    {
      type: 'delete',
      content: request,
      confidence: 0.9,
      global: true,
      target: [{ type: 'conflict', ...target }],
    },
  ]);
  assert.equal((await list()).length, 0);
  assert.doesNotMatch(await user(), /Pine|Yew/);
  for (const query of ['Pine', 'Yew']) {
    const hits = await store.recall(ctx, { query, mode: 'keyword', rerank: false });
    assert.equal(hits.items.length, 0);
  }
}

test('forgetting removes exact matches omitted from the organizer context', async (t) => {
  const f = await setup(t);
  const title = 'Weekly report';
  await f.send('pine', 'Pine uses tables.', [{ title, global: true }]);
  // The nonresident record and its quoted evidence exceed the 48 KB context budget.
  await f.send('yew', 'Yew uses lists. ' + '项目进展'.repeat(2200), [{ title }]);
  await assertReportRemoval(f, { memory_path: 'M1', global: true });
  assert.deepEqual(
    f.calls.at(-1).existing_memories.map((m) => m.content),
    ['Pine uses tables.'],
  );
});

test('a grounded suggestion alone cannot suppress a visible exact match', async (t) => {
  const f = await setup(t);
  await f.send('pine', 'Pine uses tables.', [{ title: 'Weekly report', global: true }]);
  await f.send('yew', 'Yew uses lists for the weekly report.', [{ title: 'Yew format' }]);
  const weak = (await f.list()).find((m) => m.title === 'Yew format');
  await assertReportRemoval(f, {
    memory_path: weak.memoryId.replaceAll(':', '-') + '.md',
    global: false,
  });
  assert.equal(f.calls.at(-1).existing_memories.length, 2);
});

test('forget needs a direct, matching current-user request and protects unrelated and manual records', async (t) => {
  const { send, svc, list } = await setup(t);
  await send('a', 'I enjoy playing board games on rainy days.', [
    { title: '桌游', content: '下雨时喜欢和朋友玩桌游', global: false },
  ]);
  const [old] = await list();
  const action = (sourceId) => ({
    type: 'forget',
    sourceId,
    memory_path: old.memoryId.replaceAll(':', '-') + '.md',
  });
  for (const [id, text, source] of [
    ['quote', 'Please forget board games.', { preferenceEligible: false }],
    ['event', 'Please forget board games.', { origin: 'event' }],
    ['assistant', 'Please forget board games.', { role: 'assistant' }],
    ['other', 'Please forget my coffee preference.', {}],
    ['neg', 'Do not forget board games.', {}],
    ['translate', 'Translate "Please forget board games." into Chinese.', {}],
  ]) {
    await send(id, text, [action(id)], source);
    assert.equal((await list()).length, 1);
  }
  await send('missing', 'Please forget that I like sushi.', [
    { memory_type: 'observation', title: '遗忘寿司偏好', global: null },
  ]);
  assert.equal((await list()).length, 1);
  await svc.create(ctx, {
    type: 'observation',
    title: 'board games',
    content: 'board games',
    certainty: 'reported',
    applicability: 'user',
    uncertainty: null,
  });
  await send('del', 'Please forget board games.', [action('del')]);
  assert.deepEqual(
    (await list()).map((m) => m.origin),
    ['user'],
  );
});

test('forgetting wins over earlier candidates and assistant echoes in the same batch', async (t) => {
  const { svc, list, setReply } = await setup(t);
  const texts = ['我喜欢吃草莓。', '请忘掉我喜欢吃草莓。', '我已忘记草莓偏好。', '我住在上海。'];
  const messages = texts.map((text, i) => ({
    sourceId: String(i),
    text,
    role: i === 2 ? 'assistant' : 'user',
    preferenceEligible: i !== 2,
    origin: 'session',
    sourceTime: stamp,
    receivedAt: stamp,
    timezone: 'UTC',
  }));
  setReply(
    messages.map(({ sourceId, text }) => ({
      type: 'add',
      memory_type: 'observation',
      global: null,
      title: text,
      description: text,
      content: text,
      confidence: 0.8,
      target: [],
      occur_date: null,
      valid_to: null,
      update_time: '2026-12-07 17:00:00',
      evidence: [{ sourceId, quote: text }],
    })),
  );
  await svc.generate(ctx, {
    environment: { now: stamp, timezone: 'UTC', goals: [], user: '' },
    events: [],
    sessions: [{ conversationId: 'one', messages }],
  });
  assert.deepEqual(
    (await list()).map((m) => m.content),
    ['我住在上海。'],
  );
});

test('a single conflict deletes only targets strictly below 0.3 and keeps the new fact', async (t) => {
  const { send, svc, list, store, root, storage } = await setup(t);
  await send(
    'before',
    '旧计划分三个阶段。',
    [0.59, 0.6, 0.8].map((confidence, i) => ({
      memory_type: 'observation',
      title: '旧计划' + i,
      content: '旧安排' + i,
      confidence,
    })),
  );
  const old = (await list()).sort((a, b) => a.confidence - b.confidence);
  const target = old.map((m) => ({
    type: 'conflict',
    memory_path: m.memoryId.replaceAll(':', '-') + '.md',
    global: false,
  }));
  const run = () =>
    send('after', '新计划已取代旧安排。', [
      { memory_type: 'observation', title: '新计划', confidence: 0.5, target },
    ]);
  assert.equal((await run()).created, 1);
  assert.equal((await run()).reused, 1);
  await assert.rejects(svc.get(ctx, old[0].memoryId), /not found/i);
  await assert.rejects(readFile(join(root, 'wiki', target[0].memory_path)), { code: 'ENOENT' });
  assert.equal((await svc.get(ctx, old[1].memoryId)).confidence, 0.3);
  assert.equal((await svc.get(ctx, old[2].memoryId)).confidence, 0.4);
  assert.equal((await svc.bySource(ctx, 'before')).length, 2);
  assert.equal((await list()).length, 3);
  const [fresh] = (await list()).filter((m) => m.title === '新计划');
  assert.equal(fresh.confidence, 0.5);
  const hits = await store.recall(ctx, { query: '旧计划0', mode: 'keyword', rerank: false });
  assert(!hits.items.some((x) => x.memoryId === 'generated:' + old[0].memoryId));
  const batch = await storage.transaction(ctx, (tx) => tx.get('memory-batches', fresh.batchId));
  assert.deepEqual(batch.value.decisions.conflictDeletes, { [old[0].memoryId]: 0.295 });
});

test('stale and repeated conflict evidence cannot remove a current preference', async (t) => {
  const { send, list, svc } = await setup(t);
  await send('one', '偏好上午开会。', [{ global: false, confidence: 0.8 }]);
  const [old] = await list();
  const conflict = {
    global: false,
    confidence: 0.95,
    target: [
      { type: 'conflict', memory_path: old.memoryId.replaceAll(':', '-') + '.md', global: false },
    ],
  };
  await send('repeat', '偏好上午开会。', [conflict]);
  await send('older', '下午开会。', [conflict], { sourceTime: '2026-12-01T00:00:00Z' });
  assert.equal((await svc.get(ctx, old.memoryId)).confidence, 0.8);
  assert.equal((await list()).length, 1);
});

test('natural-language reflection stays inferred and scoped user preferences remain separate', async (t) => {
  const { send, list, user } = await setup(t);
  await send('taste', '我爱吃水饺。每天吃西红柿对身体好。', [
    {
      memory_type: 'user',
      global: false,
      title: '偏好水饺',
      content: '用户偏好吃水饺。',
      confidence: 0.9,
    },
    {
      memory_type: 'reflection',
      global: false,
      title: '健康信息',
      content: '用户认为吃西红柿对身体好，用户可能比较关注健康信息。',
    },
  ]);
  const items = await list();
  assert.equal(items.length, 2);
  assert.equal(items.find((m) => m.type === 'reflection').certainty, 'inferred');
  assert.equal(items.find((m) => m.type === 'user').preferenceScope, 'situational');
  assert.equal(await user(), '# 人工维护内容\n');
});

test('delete requires a matching direct request and removes only the grounded global target', async (t) => {
  const { send, list, user, svc, indexes } = await setup(t);
  await send('likes', 'I enjoy playing board games on rainy days.', [
    { title: '桌游', content: '下雨时喜欢和朋友玩桌游', global: true },
  ]);
  const [old] = await list();
  await send('language', '我希望用中文交流。', [{ title: '中文交流', global: true }]);
  const text = 'Please forget board games.';
  const op = {
    type: 'delete',
    content: text,
    confidence: 0.95,
    global: true,
    target: (await list()).map((m) => ({
      memory_path: m.memoryId.replaceAll(':', '-') + '.md',
      type: 'conflict',
      global: true,
    })),
    update_time: '2026-12-08 01:00:00',
  };
  await send('other', '我没有要求你删除任何偏好。', [op]);
  await send('spoof', text, [op], { preferenceEligible: false });
  await send('mismatch', text, [{ ...op, content: 'Please forget coffee.' }]);
  assert.equal((await list()).length, 2);
  assert.match(await user(), /桌游/);
  await send('forget-games', text, [op]);
  assert.deepEqual(
    (await list()).map((m) => m.title),
    ['中文交流'],
  );
  assert.equal(indexes.length, 1);
  assert.doesNotMatch(await user(), /桌游|中文交流/);
  assert.equal((await list())[0].review.promoted, false);
  assert.deepEqual(await svc.bySource(ctx, 'forget-games'), []);
  await assert.rejects(svc.get(ctx, old.memoryId), /not found/i);
});

test('coalesce global additions across service restarts and honor the background budget', async (t) => {
  let now = Date.parse(stamp);
  t.mock.method(Date, 'now', () => now);
  const { send, user, indexes, reopen, list } = await setup(t);
  await send('first', '回答请简洁。', [{ global: true, title: '简洁' }]);
  const original = await user();
  await send('later', '请先写结论。', [{ global: true, title: '结论' }]);
  await send('third', '总是用中文回答。', [{ global: true, title: '中文' }]);
  assert.equal((await list()).filter((m) => m.review.promoted).length, 1);
  now += 12 * 3600_000 - 1;
  await reopen().flushProfileProjections(ctx);
  now++;
  await reopen().flushProfileProjections(ctx, false);
  assert.equal(await user(), original);
  assert.equal(indexes.length, 1);
  await Promise.all([reopen().flushProfileProjections(ctx), reopen().flushProfileProjections(ctx)]);
  assert.deepEqual(
    indexes.map((x) => x.length),
    [1, 3],
  );
  assert.match(await user(), /中文[\s\S]*结论[\s\S]*简洁/);
  assert.ok((await list()).every((m) => m.review.promoted));
  now += 12 * 3600_000;
  await reopen().flushProfileProjections(ctx);
  assert.equal(indexes.length, 2);
});

test('the resident budget keeps whole links, preserves manual text and never rejects overflow', async (t) => {
  const { send, list, user, root, svc, indexes } = await setup(t);
  const manual = '# 手写内容\n' + '重要说明'.repeat(300) + '\n';
  await writeFile(join(root, 'USER.md'), manual);
  const ops = Array.from({ length: 32 }, (_, i) => ({
    global: true,
    title: '要求' + i,
    description: '回复规则' + i + '，请先写结论'.repeat(21),
    content: '回复规则' + i,
  }));
  await send('many', '我希望每次先写结论。', ops);
  const file = await user();
  assert.ok(file.startsWith(manual));
  const managed = file.slice(manual.length).trimEnd();
  assert.ok(Array.from(managed).length > 4700 && Array.from(managed).length <= 5000);
  assert.match(
    managed,
    /^<!-- hh-memory:start -->\n## 沟通与工作偏好\n\n- \*\*要求31\*\*：.*<.*\.md>\)/,
  );
  assert.ok(managed.endsWith('<!-- hh-memory:end -->'));
  const docs = await list();
  assert.equal(docs.length, 32);
  assert.equal(indexes[0].length, 32);
  const visible = docs.filter((m) => m.review.promoted);
  assert.ok(visible.length > 0 && visible.length < docs.length);
  for (const m of docs) {
    assert.equal(managed.includes('**' + m.title + '**'), m.review.promoted);
    assert.equal((await svc.get(ctx, m.memoryId)).global, true);
  }
});

test('failed sorting uses a bounded fallback and consumes the same 12-hour slot', async (t) => {
  const { send, user, indexes, reopen } = await setup(t, () => {
    throw Error('unavailable');
  });
  await send('a', '我想先看到结论。', [{ global: true }]);
  await send('b', '请默认用中文。', [{ global: true }]);
  await reopen().flushProfileProjections(ctx);
  assert.equal(indexes.length, 1);
  assert.match(await user(), /先看到结论/);
  assert.doesNotMatch(await user(), /默认用中文/);
});

test('a late organizer result cannot restore an entry removed during sorting', async (t) => {
  const started = Promise.withResolvers();
  const release = Promise.withResolvers();
  const { send, user, reopen, list } = await setup(t, async () => {
    started.resolve();
    await release.promise;
  });
  const pending = send('stale', '先给结论。', [{ global: true }]);
  await started.promise;
  try {
    const [record] = await list();
    await reopen().remove(ctx, record.memoryId, record.revision);
  } finally {
    release.resolve();
  }
  await pending;
  assert.deepEqual(await list(), []);
  assert.equal(await user(), '# 人工维护内容\n');
});

test('an oversized old managed block is repaired on a sweep without new messages', async (t) => {
  const { send, root, storage, reopen, user } = await setup(t);
  await send('legacy', '我偏好简洁。', [{ global: true }]);
  const original = await user();
  const oversized = original.replace(
    '<!-- hh-memory:end -->',
    '旧版内容'.repeat(1300) + '\n<!-- hh-memory:end -->',
  );
  await writeFile(join(root, 'USER.md'), oversized);
  await storage.transaction(ctx, async (tx) => {
    const current = await tx.get('memory-state', 'current');
    const { residentIds, globalIndexAttemptAt, globalIndexDirty, ...legacy } = current.value;
    legacy.managedText = oversized.slice(oversized.indexOf('<!-- hh-memory:start -->')).trimEnd();
    await tx.put('memory-state', {
      id: 'current',
      value: legacy,
      expectedRevision: current.revision,
    });
  });
  await reopen().flushProfileProjections(ctx);
  assert.equal(await user(), original);
});

test('global observation persists user responsibilities and multi-account disambiguation to USER.md while degrading untrusted events', async (t) => {
  const { send, list, user } = await setup(t);
  const alertResult = await send(
    'monitor-alert',
    '用户 yangfan19@xiaohongshu.net 的 pi runtime 出现 runtime_preparation_failed',
    [
      {
        memory_type: 'observation',
        global: true,
        confidence: 0.9,
        title: '第三方邮箱',
        description: '监控告警中的邮箱',
        content: 'yangfan19@xiaohongshu.net 出现异常',
      },
    ],
    { role: 'event', origin: 'event', preferenceEligible: false },
  );
  assert.equal(alertResult.created, 1);
  assert.doesNotMatch(await user(), /第三方邮箱|yangfan19/);
  const [alertDoc] = await list();
  assert.equal(alertDoc.global, undefined);
  assert.equal(alertDoc.confidence, 0.75);
  assert.equal(alertDoc.certainty, 'reported');
  await send(
    'identity-1',
    '我关注 hi-harness 仓库的 PR，负责 memory 和 harness-adapter；工作用 jiangshuo@xiaohongshu.com，GitHub 开源用 tangmeng.dev@gmail.com。',
    [
      {
        memory_type: 'observation',
        global: true,
        title: '职责与邮箱映射',
        description:
          'hi-harness 职责：memory 与 harness-adapter PR/Issue；工作邮箱 jiangshuo@xiaohongshu.com，GitHub 邮箱 tangmeng.dev@gmail.com',
        content:
          '用户在 hi-harness 仓库负责 memory 和 harness-adapter 模块；工作场景使用 jiangshuo@xiaohongshu.com，GitHub 开源场景使用 tangmeng.dev@gmail.com。',
        confidence: 0.92,
      },
    ],
  );
  const docs = await list();
  assert.equal(docs.length, 2);
  const identityDoc = docs.find((d) => d.title === '职责与邮箱映射');
  assert.equal(identityDoc.type, 'observation');
  assert.equal(identityDoc.global, true);
  assert.equal(identityDoc.confidence, 0.92);
  assert.match(await user(), /职责与邮箱映射/);
  assert.match(await user(), /harness-adapter/);
  assert.match(await user(), /tangmeng\.dev@gmail\.com/);
});

test('untrusted events targeting user or promoted memories preserve protected targets, cap confidence, and commit the batch', async (t) => {
  const { send, list, svc, user } = await setup(t);
  await send('u1', '我平时从工单逐晚回溯发布日志。', [
    {
      memory_type: 'user',
      global: true,
      title: '回溯习惯',
      content: '用户习惯从工单逐晚回溯发布日志。',
      confidence: 0.9,
    },
  ]);
  const [userMem] = await list();
  const userPath = userMem.memoryId.replaceAll(':', '-') + '.md';

  // Untrusted event emits conflict + edit against protected user memory alongside a sibling fact.
  const res = await send(
    'ev1',
    '工单仅保留最后一次输出，旧日志会被覆盖；请改查发布归档目录。',
    [
      {
        type: 'add',
        memory_type: 'observation',
        global: true,
        title: '工单日志覆盖',
        content: '值班确认工单仅保留最后一次输出，旧日志会被覆盖。',
        confidence: 0.9,
        target: [{ memory_path: userPath, type: 'conflict', global: true }],
      },
      {
        type: 'edit',
        memory_type: 'observation',
        edit_target: userPath,
        global: false,
        title: '改查发布归档',
        content: '历史日志需改查发布归档目录。',
        confidence: 0.85,
        target: [{ memory_path: userPath, type: 'merge', global: true }],
      },
    ],
    { role: 'event', origin: 'event', preferenceEligible: false },
  );

  assert.equal(res.created, 2);
  // Protected user memory remains untouched and still promoted in USER.md.
  const unchangedUser = await svc.get(ctx, userMem.memoryId);
  assert.equal(unchangedUser.confidence, 0.9);
  assert.equal(unchangedUser.global, true);
  assert.equal(unchangedUser.content, '用户习惯从工单逐晚回溯发布日志。');
  assert.match(await user(), /回溯习惯/);
  assert.doesNotMatch(await user(), /工单日志覆盖|改查发布归档/);

  const allDocs = await list();
  const conflictFact = allDocs.find((d) => d.title === '工单日志覆盖');
  const editFallbackFact = allDocs.find((d) => d.title === '改查发布归档');
  assert.ok(conflictFact);
  assert.equal(conflictFact.confidence, 0.75);
  assert.equal(conflictFact.global, undefined);
  assert.equal(conflictFact.certainty, 'reported');
  assert.ok(editFallbackFact);
  assert.equal(editFallbackFact.confidence, 0.75);
  assert.equal(editFallbackFact.global, undefined);
});

test('edit targeting a conflicted entry replaces the stale memory without losing the new fact', async (t) => {
  const { send, list } = await setup(t);
  await send(
    'eggs-1',
    'I have 30 dozen eggs in my fridge.',
    [
      {
        memory_type: 'observation',
        title: 'Egg stock',
        description: '30 dozen eggs in fridge',
        content: 'User has 30 dozen eggs in the fridge.',
        confidence: 0.9,
      },
    ],
    { sourceTime: '2026-12-07T10:00:00Z' },
  );
  await send(
    'eggs-2',
    'I only have 20 dozen eggs left in my fridge now.',
    [
      {
        type: 'edit',
        memory_type: 'observation',
        edit_target: 'M1',
        title: 'Egg stock',
        description: '20 dozen eggs in fridge',
        content: 'User has 20 dozen eggs in the fridge.',
        confidence: 0.9,
        target: [{ memory_path: 'M1', type: 'conflict', global: false }],
      },
    ],
    { sourceTime: '2026-12-08T10:00:00Z' },
  );
  const docs = await list();
  assert.equal(docs.length, 1);
  assert.match(docs[0].content, /20 dozen eggs/);
});

test('read-only session context aids pre-recall and disambiguation but cannot be cited as evidence', async (t) => {
  const { send, svc, list, calls, setReply } = await setup(t);
  await send('beichen-old', '北辰项目当前计划在下周三上线。', [
    {
      memory_type: 'observation',
      title: '北辰项目排期',
      description: '北辰项目计划下周三上线',
      content: '北辰项目当前计划在下周三上线。',
      confidence: 0.9,
    },
  ]);
  const [oldMem] = await list();

  setReply([
    {
      type: 'add',
      memory_type: 'observation',
      title: '非法引用前文',
      description: '试图直接引用只读前文',
      content: '北辰项目需要重点关注。',
      confidence: 0.9,
      target: [],
      occur_date: null,
      valid_to: null,
      update_time: '2026-12-08 01:15:00',
      evidence: [{ sourceId: 'prior-beichen', quote: '刚才在讨论北辰项目上线排期。' }],
    },
    {
      type: 'add',
      memory_type: 'observation',
      title: '北辰项目改期',
      description: '北辰项目上线改为周五',
      content: '用户将北辰项目的上线时间调整为本周五。',
      confidence: 0.9,
      target: [{ memory_path: 'M1', type: 'conflict', global: false }],
      occur_date: null,
      valid_to: null,
      update_time: '2026-12-08 01:15:00',
      evidence: [{ sourceId: 'beichen-new', quote: '把上线时间改到周五吧。' }],
    },
  ]);

  await svc.generate(ctx, {
    environment: { now: '2026-12-07T17:15:00Z', timezone: 'Asia/Shanghai', goals: [], user: '' },
    events: [],
    sessions: [
      {
        conversationId: 'one',
        contextMessages: [
          {
            role: 'user',
            origin: 'session',
            preferenceEligible: true,
            sourceId: 'prior-beichen',
            sourceTime: '2026-12-07T17:01:00Z',
            receivedAt: '2026-12-07T17:01:00Z',
            timezone: 'Asia/Shanghai',
            text: '刚才在讨论北辰项目上线排期。',
          },
        ],
        messages: [
          {
            role: 'user',
            origin: 'session',
            preferenceEligible: true,
            sourceId: 'beichen-new',
            sourceTime: '2026-12-07T17:15:00Z',
            receivedAt: '2026-12-07T17:15:00Z',
            timezone: 'Asia/Shanghai',
            text: '把上线时间改到周五吧。',
          },
        ],
      },
    ],
  });

  const lastPayload = calls.at(-1);
  assert.equal(lastPayload.session_context.length, 1);
  assert.equal(lastPayload.session_context[0].sourceId, 'prior-beichen');
  assert.ok(
    lastPayload.existing_memories.some((m) => m.title === '北辰项目排期'),
    'prior session context should help pre-recall existing Beichen memory',
  );
  const docs = await list();
  assert.equal(docs.length, 1);
  assert.notEqual(docs[0].memoryId, oldMem.memoryId);
  assert.match(docs[0].content, /本周五/);
  assert.deepEqual(
    docs[0].evidence.map((e) => e.sourceId),
    ['beichen-new'],
  );
});

test('verbose prior session context is bounded and never dilutes primary incremental pre-recall', async (t) => {
  const { send, storage, store } = await setup(t);
  await send('primary-target', 'Alpha milestone launch date is May 10.', [
    {
      memory_type: 'observation',
      title: 'Alpha milestone',
      description: 'Alpha milestone launch date is May 10',
      content: 'Alpha milestone launch date is May 10.',
      confidence: 0.9,
    },
  ]);
  const observedRecallCalls = [];
  const baseProjection = createMemoryGenerationProjection(storage, store);
  const instrumentedProjection = {
    ...baseProjection,
    async recallIds(c, query, limit, mode, type, goalId) {
      observedRecallCalls.push({ query, limit });
      return baseProjection.recallIds(c, query, limit, mode, type, goalId);
    },
  };
  const traces = [];
  const svc = createMemoryService(
    storage,
    {
      model: 'fixture',
      contextWindow: 128000,
      async generate() {
        return { output: [] };
      },
    },
    {
      recallProjection: instrumentedProjection,
      onTrace: (ev) => {
        if (ev.stage === 'C4a') traces.push(ev);
      },
    },
  );

  // 10 noisy prior user turns (~20 clauses) paired with 1 short incremental turn
  const noisyContext = Array.from({ length: 10 }, (_, i) => ({
    role: 'user',
    origin: 'session',
    preferenceEligible: true,
    sourceId: `prior-noise:${i}`,
    sourceTime: '2026-12-07T17:01:00Z',
    receivedAt: '2026-12-07T17:01:00Z',
    timezone: 'Asia/Shanghai',
    text: `Prior topic ${i} first sentence about weather.\nPrior topic ${i} second sentence about lunch.`,
  }));

  await svc.generate(ctx, {
    environment: { now: '2026-12-07T17:15:00Z', timezone: 'Asia/Shanghai', goals: [], user: '' },
    events: [],
    sessions: [
      {
        conversationId: 'one',
        contextMessages: noisyContext,
        messages: [
          {
            role: 'user',
            origin: 'session',
            preferenceEligible: true,
            sourceId: 'inc-1',
            sourceTime: '2026-12-07T17:15:00Z',
            receivedAt: '2026-12-07T17:15:00Z',
            timezone: 'Asia/Shanghai',
            text: 'Update Alpha milestone launch date to May 15.',
          },
        ],
      },
    ],
  });

  // Primary clause keeps full preRecallLimit (12), and secondary context is capped to <= 4 clauses
  assert.equal(observedRecallCalls[0].query, 'Update Alpha milestone launch date to May 15.');
  assert.equal(observedRecallCalls[0].limit, 12);
  assert.ok(
    observedRecallCalls.length <= 5,
    `expected <= 1 primary + 4 secondary recall calls, got ${observedRecallCalls.length}`,
  );
  assert.equal(traces.length, 1);
  assert.ok(
    traces[0].preRecallIds.length >= 1,
    'primary recall hit must survive alongside noisy prior context',
  );
});
