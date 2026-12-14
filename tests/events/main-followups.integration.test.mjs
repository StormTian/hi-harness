import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { liveDecisionSnapshot } from '../../apps/runtime-service/dist/bootstrap/events/event-routing.js';
import { mainEventFollowup } from '../../apps/runtime-service/dist/bootstrap/events/main-followups.js';
import { compileDecisionContext, compileEventDispatch } from '../../packages/context/dist/index.js';
import { createConversationService } from '../../packages/conversations/dist/index.js';
import {
  createMemoryService,
  memorySourceFromEvent,
} from '../../packages/memory/dist/generation.js';
import { openSqliteStorage } from '../../plugins/storage/sqlite/dist/index.js';

const context = {
  scope: { tenantId: 'local', accountId: 'test', agentId: 'default' },
  principalId: 'user',
  requestId: 'r',
  traceId: 't',
};

async function setup(t) {
  const dataRoot = await mkdtemp(join(tmpdir(), 'hh-main-followups-'));
  const storage = await openSqliteStorage({ dataRoot });
  const conversations = createConversationService({
    storage,
    runtimeProfileId: 'test',
    authorizeDispatch: async () => {},
  });
  t.after(async () => {
    await conversations.close();
    await storage.close();
    await rm(dataRoot, { recursive: true, force: true });
  });
  return { storage, conversations, conversation: await conversations.main(context) };
}

function updatePreview({ storage, conversations, conversation }, memory, received) {
  const snapshot = async () => {
    const { routing_rules } = await liveDecisionSnapshot(
      storage,
      conversations,
      context,
      undefined,
      {},
      {
        read: memory.recentFollowupSources,
        events: [received],
      },
    );
    return JSON.parse(routing_rules[0].progress).relatedInputs;
  };
  const turn = {
    conversation,
    eventBatch: {
      batch_id: received.event.request_id,
      events: [
        {
          ...received,
          decision_result: {
            tag: 'do',
            target: { type: 'main_session', id: conversation.conversationId },
          },
        },
      ],
    },
  };
  const prepare = () => mainEventFollowup(memory.recentFollowupSources, context, turn);
  return { snapshot, prepare };
}

test('a past Main question without a saved memory reaches both routing modes and a do turn', async (t) => {
  const { storage, conversations, conversation } = await setup(t);
  const memory = createMemoryService(storage, {
    model: 'fixture',
    contextWindow: 128000,
    generate: async () => ({ output: [] }),
  });
  const { conversationId } = conversation;
  const createdAt = new Date(Date.now() - 3 * 86400000).toISOString();
  const text = 'How does recursive self-improvement (RSI) work?';
  const message = {
    sourceId: 'message:question',
    sourceTime: createdAt,
    receivedAt: createdAt,
    timezone: 'UTC',
    role: 'user',
    origin: 'session',
    preferenceEligible: true,
    text,
  };
  const generated = await memory.generate(context, {
    environment: { now: createdAt, timezone: 'UTC', user: 'Test', goals: [] },
    events: [],
    sessions: [{ conversationId, messages: [message] }],
  });
  assert.equal(generated.created, 0);

  const now = new Date().toISOString();
  const announcement = 'Tomorrow at 16:50: a twenty-minute talk on RSI.';
  const received = {
    event: {
      request_id: 'agenda',
      timestamp: now,
      client: { app: 'messenger', os: 'macos', detail: {} },
      body: { text: announcement },
    },
    receive_timestamp: now,
  };
  const events = [received];
  const followups = { read: memory.recentFollowupSources, events };
  const snapshot = (ctx, options) =>
    liveDecisionSnapshot(storage, conversations, ctx, undefined, {}, options);
  const input = { ...(await snapshot(context, followups)), batch_id: 'agenda', events };
  const target = { type: 'main_session', id: conversationId };
  assert.equal(input.routing_rules.length, 1);
  assert.deepEqual(input.routing_rules[0].target, target);
  const progress = JSON.parse(input.routing_rules[0].progress);
  assert.deepEqual(progress.recentMessages, []);
  assert.deepEqual(progress.relatedInputs, [
    { request_id: 'agenda', createdAt, text, messageId: 'question' },
  ]);
  const dedicated = await compileDecisionContext(input);
  assert.ok(dedicated.questions[0].instructions.includes(text));
  assert.ok((await compileEventDispatch(input, 'events.json', 1)).includes(text));

  const turn = (tag) => ({
    conversation,
    eventBatch: {
      batch_id: 'agenda',
      events: [{ ...received, decision_result: { target, tag } }],
    },
  });
  const result = await mainEventFollowup(memory.recentFollowupSources, context, turn('do'));
  assert.equal(result.query, announcement);
  assert.ok(result.reminder.includes(text));
  assert.ok(result.reminder.includes('"messageId":"question"'));
  assert.equal(
    await mainEventFollowup(memory.recentFollowupSources, context, turn('wait')),
    undefined,
  );

  const other = { ...context, scope: { ...context.scope, agentId: 'other' } };
  assert.ok(!JSON.stringify(await snapshot(other, followups)).includes(text));
  assert.ok(!JSON.stringify(await snapshot(context, undefined)).includes(text));
});

test('a confirmed meeting fact can surface an update without a Main question until removed', async (t) => {
  const { storage, conversations, conversation } = await setup(t);
  const createdAt = new Date(Date.now() - 3 * 86400000).toISOString();
  const text = 'I own the RX42 study. At the planning meeting we still needed an interpreter.';
  const client = {
    app: 'messenger',
    os: 'macos',
    detail: { source_conversation: { app: 'messenger', id: 'study-group', kind: 'group' } },
  };
  const meeting = {
    eventId: 'meeting',
    received: {
      event: { request_id: 'minutes', timestamp: createdAt, client, body: text },
      receive_timestamp: createdAt,
    },
    evaluation: null,
  };
  const goalMeeting = {
    eventId: 'goal-meeting',
    received: {
      event: {
        ...meeting.received.event,
        request_id: 'goal-minutes',
        target: { type: 'goal_session', id: 'research' },
        body: 'RX42 private funding decision belongs to a Goal.',
      },
      receive_timestamp: createdAt,
    },
    evaluation: null,
  };
  // Legacy evidence lacks the target. The original event must still prevent Goal reuse.
  await storage.transaction(
    context,
    (tx) =>
      tx.put('events', { id: goalMeeting.eventId, expectedRevision: null, value: goalMeeting }),
    { stream: 'events' },
  );
  const sources = [meeting, goalMeeting].map((record) => memorySourceFromEvent(record, 'UTC'));
  const memory = createMemoryService(storage, {
    model: 'fixture',
    contextWindow: 128000,
    generate: async () => ({
      output: sources.map(({ sourceId, text }) => ({
        type: 'add',
        memory_type: 'observation',
        title: 'RX42 meeting',
        description: 'Open research dependency',
        content: text,
        confidence: 0.9,
        global: false,
        edit_target: null,
        target: [],
        occur_date: null,
        valid_to: null,
        update_time: createdAt.slice(0, 19).replace('T', ' '),
        evidence: [{ sourceId, quote: text }],
      })),
    }),
  });
  const generated = await memory.generate(context, {
    environment: { now: createdAt, timezone: 'UTC', user: 'Test', goals: [] },
    events: sources,
    sessions: [],
  });
  assert.equal(generated.created, 2);
  const eligible = await memory.recentFollowupSources(context, conversation.conversationId);
  assert.equal(eligible.length, 1);
  const [fact] = eligible;
  assert.equal(fact.sourceId, 'event:meeting');
  assert.ok(fact.memoryId);
  const now = new Date().toISOString();
  const received = {
    event: { request_id: 'update', timestamp: now, client, body: 'RX42 interpreter confirmed.' },
    receive_timestamp: now,
  };
  const { snapshot, prepare } = updatePreview(
    { storage, conversations, conversation },
    memory,
    received,
  );
  assert.deepEqual(await snapshot(), [
    { request_id: 'update', createdAt, text, memoryId: fact.memoryId },
  ]);
  assert.ok((await prepare()).reminder.includes(fact.memoryId));
  await memory.remove(context, fact.memoryId, null);
  assert.equal(await snapshot(), undefined);
  assert.equal(await prepare(), undefined);
});

test('Main reuses only the current personal check, including after its messages leave the cache', async (t) => {
  const env = await setup(t);
  const { conversationId } = env.conversation;
  const now = new Date().toISOString();
  const past = (days) => new Date(Date.now() - days * 86400000).toISOString();
  const message = (id, text, sourceTime) => ({
    sourceId: 'message:' + id,
    sourceTime,
    receivedAt: sourceTime,
    timezone: 'UTC',
    role: 'user',
    origin: 'session',
    preferenceEligible: true,
    text,
  });
  const check = ({ sourceId, text, sourceTime }, content, edit_target = null) => ({
    type: edit_target ? 'edit' : 'add',
    memory_type: 'user',
    check_scope: 'RX42',
    title: 'RX42 conversion',
    description: 'How to compare RX42 cohorts',
    content,
    confidence: 0.9,
    global: false,
    edit_target,
    target: edit_target ? [{ memory_path: edit_target, type: 'merge', global: false }] : [],
    occur_date: null,
    valid_to: null,
    update_time: sourceTime.slice(0, 19).replace('T', ' '),
    evidence: [{ sourceId, quote: text }],
  });
  let output;
  const memory = createMemoryService(env.storage, {
    model: 'fixture',
    contextWindow: 128000,
    generate: async () => ({ output }),
  });
  const generate = (messages, operations, id = conversationId) => {
    output = operations;
    return memory.generate(context, {
      environment: { now, timezone: 'UTC', user: 'Test', goals: [] },
      events: [],
      sessions: [{ conversationId: id, messages }],
    });
  };

  const old = message('old', 'Always compare RX42 conversion across all accounts.', past(3));
  const goal = { ...message('goal', 'Check RX42 renewal costs.', past(3)), goalId: 'renewals' };
  await generate([old, goal], [check(old, old.text), check(goal, goal.text)]);
  const [{ memoryId }] = await memory.bySource(context, old.sourceId);
  const createdAt = past(2);
  const correction = message('correction', 'For RX42 always exclude trials instead.', createdAt);
  const text = 'Compare RX42 conversion for paid accounts only.';
  await generate([correction], [check(correction, text, memoryId.replaceAll(':', '-') + '.md')]);
  const read = memory.recentFollowupSources;
  const expected = [
    { sourceId: correction.sourceId, memoryId, createdAt, text, checkScope: 'RX42' },
  ];
  assert.deepEqual(await read(context, conversationId), expected);
  assert.deepEqual(await read(context, 'other'), []);

  const filler = Array.from({ length: 40 }, (_, i) => message('other-' + i, 'Thanks', past(1)));
  await generate(filler, [], 'other');
  assert.deepEqual(await read(context, conversationId), expected);
  const { snapshot, prepare } = updatePreview(env, memory, {
    event: {
      request_id: 'update',
      timestamp: now,
      client: { app: 'messenger', os: 'macos', detail: {} },
      body: 'RX42 conversion: all 12%, paid 8%, previously 10% and 9% respectively.',
    },
    receive_timestamp: now,
  });
  assert.deepEqual(await snapshot(), [
    { request_id: 'update', createdAt, text, messageId: 'correction', checkScope: 'RX42' },
  ]);
  const { reminder } = await prepare();
  assert.ok(reminder.includes(text));
  assert.ok(reminder.includes('"messageId":"correction"'));
  assert.ok(reminder.includes('"checkScope":"RX42"'));
  await memory.remove(context, memoryId, null);
  assert.equal(await snapshot(), undefined);
  assert.equal(await prepare(), undefined);
});
