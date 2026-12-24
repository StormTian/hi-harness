import assert from 'node:assert/strict';
import test from 'node:test';
import { createPromptService } from '@hi-harness/prompts';
import { withMemoryIdeaSuggestions } from '../dist/bootstrap/memory/memory-idea-suggestions.js';

const context = {
  scope: { tenantId: 't', accountId: 'a', agentId: 'g' },
  principalId: 'a',
  requestId: 'r',
  traceId: 'r',
};
const builtIn = {
  id: 'discover',
  placements: ['ideas'],
  icon: 'binoculars',
  order: 0,
  defaultLocale: 'zh-CN',
  copy: { title: '看看最近', description: '回顾最近的工作' },
  pluginId: 'hh-ideas',
  activationId: 'activation-1',
};

function memoryStorage() {
  const rows = new Map();
  return {
    transaction: async (_context, operation) =>
      operation({
        get: async (collection, id) => rows.get(collection + '/' + id) ?? null,
        put: async (collection, { id, expectedRevision, value }) => {
          const current = rows.get(collection + '/' + id);
          assert.equal(expectedRevision, current?.revision ?? null);
          const row = { id, revision: (current?.revision ?? 0) + 1, value };
          rows.set(collection + '/' + id, row);
          return row;
        },
      }),
  };
}

const recent = (id, title, daysAgo, now) => ({
  memoryId: id,
  title,
  content: title + ' details',
  changedAt: new Date(now.getTime() - daysAgo * 86_400_000).toISOString(),
});

function fixture({ memories, output, now = new Date('2026-12-04T09:00:00+08:00') }) {
  const calls = [];
  let started = 0;
  let memoryReads = 0;
  const host = {
    ui: async () => ({ revision: 'r1', items: [], ideas: [builtIn] }),
    startIdea: async () => {
      started += 1;
      return { draft: 'built-in draft' };
    },
  };
  let clock = now;
  const suggestions = withMemoryIdeaSuggestions(host, {
    storage: memoryStorage(),
    prompts: createPromptService(),
    memories: async () => {
      memoryReads += 1;
      return memories(clock);
    },
    activeGoals: async () => [{ title: 'Weekly report', description: 'Every Friday' }],
    locale: async () => 'zh-CN',
    complete: async (_context, prompt) => {
      calls.push(prompt);
      return typeof output === 'function' ? output() : output;
    },
    now: () => clock,
  });
  return {
    suggestions,
    calls,
    started: () => started,
    memoryReads: () => memoryReads,
    setNow: (value) => {
      clock = value;
    },
  };
}

// Generation runs in the background after the list is read.
const settle = () => new Promise((resolve) => setTimeout(resolve, 50));

test('a daily refresh shows at most two evidence-backed suggestions under the built-in ideas', async () => {
  const f = fixture({
    memories: (now) => [
      recent('m1', 'Rollout to 5%', 1, now),
      recent('m2', 'Rollback window', 2, now),
      recent('m3', 'On-call schedule', 3, now),
      recent('old', 'Last quarter review', 30, now),
    ],
    output: {
      suggestions: [
        {
          title: '确认灰度检查清单',
          description: '这两天提到要放量。',
          draft: '帮我整理灰度检查清单。',
          memoryIds: ['m1', 'm2'],
        },
        {
          title: '旧事重提',
          description: '引用了不在材料里的记忆。',
          draft: 'x',
          memoryIds: ['old'],
        },
        {
          title: '排好值班',
          description: '值班还没定。',
          draft: '帮我看看值班安排。',
          memoryIds: ['m3'],
        },
        { title: '第三条', description: '超出上限。', draft: 'y', memoryIds: ['m1'] },
      ],
    },
  });
  const first = await f.suggestions.ui(context, 'desktop');
  assert.deepEqual(first.ideas, [builtIn]);
  await settle();
  assert.equal(f.calls.length, 1);
  assert.match(f.calls[0], /Rollout to 5%/);
  assert.doesNotMatch(f.calls[0], /Last quarter review/);
  assert.match(f.calls[0], /Weekly report/);

  const shown = await f.suggestions.ui(context, 'desktop');
  const suggested = shown.ideas.filter((idea) => idea.group === 'suggested');
  assert.deepEqual(
    suggested.map((idea) => idea.copy.title),
    ['确认灰度检查清单', '排好值班'],
  );
  assert.equal(suggested[0].pluginId, 'hh-ideas');
  assert.equal(suggested[0].activationId, 'activation-1');
  assert.match(suggested[0].copy.how, /Rollout to 5%；Rollback window/);
  assert.notEqual(shown.revision, first.revision);
  await settle();
  assert.equal(f.calls.length, 1, 'the same day does not call the model again');
});

test('starting a suggestion returns its draft once and hides it afterwards', async () => {
  const f = fixture({
    memories: (now) => [
      recent('m1', 'A', 0, now),
      recent('m2', 'B', 0, now),
      recent('m3', 'C', 0, now),
    ],
    output: {
      suggestions: [
        { title: '跟进 A', description: '刚提到 A。', draft: '帮我跟进 A。', memoryIds: ['m1'] },
      ],
    },
  });
  await f.suggestions.ui(context, 'desktop');
  await settle();
  const [idea] = (await f.suggestions.ui(context, 'desktop')).ideas.filter(
    (item) => item.group === 'suggested',
  );
  const body = { requestId: 'q', activationId: idea.activationId, selection: {} };
  const preview = { ...body, previewOnly: true };
  assert.deepEqual(await f.suggestions.startIdea(context, 'hh-ideas', idea.id, preview), {
    draft: '帮我跟进 A。',
  });
  const reopened = await f.suggestions.ui(context, 'desktop');
  assert.ok(reopened.ideas.some((item) => item.id === idea.id));
  assert.deepEqual(await f.suggestions.startIdea(context, 'hh-ideas', idea.id, body), {
    draft: '帮我跟进 A。',
  });
  await assert.rejects(f.suggestions.startIdea(context, 'hh-ideas', idea.id, body), {
    code: 'not_found',
  });
  const after = await f.suggestions.ui(context, 'desktop');
  assert.deepEqual(after.ideas, [builtIn]);
  assert.deepEqual(await f.suggestions.startIdea(context, 'hh-ideas', 'discover', body), {
    draft: 'built-in draft',
  });
  assert.equal(f.started(), 1);
});

test('too little recent memory skips the model, and the next day passes earlier titles', async () => {
  let memories = [];
  const f = fixture({
    memories: () => memories,
    output: () => ({
      suggestions: [
        { title: '跟进 A', description: '刚提到 A。', draft: '帮我跟进 A。', memoryIds: ['m1'] },
      ],
    }),
  });
  await f.suggestions.ui(context, 'desktop');
  await settle();
  assert.equal(f.calls.length, 0);

  const nextDay = new Date('2026-12-05T09:00:00+08:00');
  f.setNow(nextDay);
  memories = [
    recent('m1', 'A', 0, nextDay),
    recent('m2', 'B', 0, nextDay),
    recent('m3', 'C', 0, nextDay),
  ];
  await f.suggestions.ui(context, 'desktop');
  await settle();
  assert.equal(f.calls.length, 1);

  f.setNow(new Date('2026-12-06T09:00:00+08:00'));
  const nextSnapshot = await f.suggestions.ui(context, 'desktop');
  assert.deepEqual(nextSnapshot.ideas, [builtIn], 'yesterday’s suggestions are no longer shown');
  await settle();
  assert.match(f.calls[1], /"previous":\["跟进 A"\]/);
});

test('reaching enough recent memories later on the same day still generates suggestions', async () => {
  const now = new Date('2026-12-04T09:00:00+08:00');
  let memories = [recent('m1', 'A', 0, now), recent('m2', 'B', 1, now)];
  const f = fixture({
    memories: () => memories,
    output: {
      suggestions: [
        { title: '跟进 A', description: '刚提到 A。', draft: '帮我跟进 A。', memoryIds: ['m1'] },
      ],
    },
  });
  const initial = await f.suggestions.ui(context, 'desktop');
  assert.deepEqual(initial.ideas, [builtIn]);
  await settle();
  assert.equal(f.calls.length, 0, 'fewer than three recent memories do not call the model');
  assert.equal(f.memoryReads(), 1);

  memories = [...memories, recent('m3', 'C', 2, now)];
  f.setNow(new Date(now.getTime() + 5_000));
  await f.suggestions.ui(context, 'desktop');
  await settle();
  assert.equal(f.memoryReads(), 1, 'desktop polls do not immediately read memory again');

  f.setNow(new Date(now.getTime() + 60_000));
  await f.suggestions.ui(context, 'desktop');
  await settle();
  assert.equal(f.calls.length, 1, 'the same day is not marked done while material is insufficient');

  const shown = await f.suggestions.ui(context, 'desktop');
  assert.deepEqual(
    shown.ideas.filter((idea) => idea.group === 'suggested').map((idea) => idea.copy.title),
    ['跟进 A'],
  );
  await settle();
  assert.equal(f.calls.length, 1, 'once generated, the same day does not call the model again');
});

test('an empty model answer is not retried later the same day', async () => {
  const now = new Date('2026-12-04T09:00:00+08:00');
  const f = fixture({
    now,
    memories: (now) => [
      recent('m1', 'A', 0, now),
      recent('m2', 'B', 0, now),
      recent('m3', 'C', 0, now),
    ],
    output: { suggestions: [] },
  });
  await f.suggestions.ui(context, 'desktop');
  await settle();
  assert.equal(f.calls.length, 1);

  f.setNow(new Date(now.getTime() + 120_000));
  const after = await f.suggestions.ui(context, 'desktop');
  await settle();
  assert.deepEqual(after.ideas, [builtIn]);
  assert.equal(f.calls.length, 1);
});

test('an unusable model answer leaves no suggestions and waits for the next day', async () => {
  const now = new Date('2026-12-04T09:00:00+08:00');
  const f = fixture({
    now,
    memories: (now) => [
      recent('m1', 'A', 0, now),
      recent('m2', 'B', 0, now),
      recent('m3', 'C', 0, now),
    ],
    output: { ideas: 'not the expected shape' },
  });
  await f.suggestions.ui(context, 'desktop');
  await settle();
  assert.equal(f.calls.length, 1);
  f.setNow(new Date(now.getTime() + 120_000));
  const after = await f.suggestions.ui(context, 'desktop');
  await settle();
  assert.deepEqual(after.ideas, [builtIn]);
  assert.equal(f.calls.length, 1);
});
