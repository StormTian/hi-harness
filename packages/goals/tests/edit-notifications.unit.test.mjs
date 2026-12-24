import assert from 'node:assert/strict';
import test from 'node:test';
import { notifyConversationTaskState, notifyGoalEdit } from '../dist/index.js';

test('a saved goal edit exposes unconfirmed destinations while keeping older clients readable', async () => {
  const targetIds = [];
  const conversations = {
    async goal() {
      return { conversationId: 'goal-chat' };
    },
    async deliver(_context, delivery) {
      targetIds.push(delivery.conversationId);
      if (delivery.conversationId === 'goal-chat') throw new Error('simulated unavailable');
    },
  };
  const before = { homeConversationId: 'main-chat', goalId: 'g1', title: 'UTF-8 项目', rules: [] };
  const after = { ...before, title: 'UTF-8 项目 / R&D' };
  const result = await notifyGoalEdit(
    conversations,
    { requestId: 'goal-edit-locale-fixture' },
    before,
    'goals_edit',
    { patch: { title: after.title } },
    after,
  );
  assert.deepEqual(targetIds.sort(), ['goal-chat', 'goal-chat', 'main-chat']);
  assert.deepEqual(result.notificationUnconfirmed, ['goal']);
  assert.equal(result.notificationWarnings.length, 1);
  assert.match(result.notificationWarnings[0], /Goal session/);
});

test('a lost reply retries only the unconfirmed fragment with its original identity', async () => {
  const before = { homeConversationId: 'main', goalId: 'g', title: 'Goal', rules: [] };
  const after = { ...before, description: 'D'.repeat(13000) };
  const accepted = new Map();
  const attempts = { main: [], goal: [] };
  const result = await notifyGoalEdit(
    {
      goal: async () => ({ conversationId: 'goal' }),
      async deliver(_, message) {
        const { conversationId, clientMessageId, text } = message;
        assert.equal(message.wake, 'next');
        assert.equal(message.sourceRef, 'user-goal-edit:g');
        attempts[conversationId].push(clientMessageId);
        const key = conversationId + '/' + clientMessageId;
        if (accepted.has(key)) assert.equal(accepted.get(key), text);
        accepted.set(key, text);
        if (conversationId === 'goal' && attempts.goal.length === 2)
          throw new Error('reply lost after accepting the second fragment');
      },
    },
    { requestId: 'lost-reply' },
    before,
    'goals_edit',
    { patch: { description: after.description } },
    after,
  );
  assert.deepEqual(result.notificationUnconfirmed, []);
  assert.equal(accepted.size, 4);
  assert.equal(attempts.main.length, 2);
  assert.deepEqual(attempts.goal, [...attempts.main, attempts.main[1]]);
});

test('an in-flight delivery is reported as unconfirmed without sending it again', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const started = Promise.withResolvers();
  const pending = Promise.withResolvers();
  const before = { homeConversationId: 'main', goalId: 'g', title: 'Before', rules: [] };
  const calls = [];
  const receipt = notifyGoalEdit(
    {
      goal: async () => ({ conversationId: 'goal' }),
      async deliver(_, { conversationId }) {
        calls.push(conversationId);
        if (conversationId === 'goal') {
          started.resolve();
          await pending.promise;
        }
      },
    },
    { requestId: 'slow-goal' },
    before,
    'goals_edit',
    { patch: { title: 'After' } },
    { ...before, title: 'After' },
  );
  await started.promise;
  await new Promise((resolve) => setImmediate(resolve));
  t.mock.timers.tick(2001);
  const result = await receipt;
  pending.resolve();
  assert.deepEqual(result.notificationUnconfirmed, ['goal']);
  assert.deepEqual(calls, ['main', 'goal']);
});

test('a task outside a goal notifies only its owner on a real change and retries with the same key', async () => {
  const calls = [];
  const conversations = {
    async deliver(_, message) {
      calls.push(message);
      throw new Error('delivery unavailable');
    },
  };
  const before = { taskId: 't', conversationId: 'owner-chat', state: 'open', revision: 1 };
  const notify = (task) =>
    notifyConversationTaskState(conversations, { requestId: 'task-edit' }, before, task);
  await notify(before);
  assert.equal(calls.length, 0);
  const result = await notify({ ...before, state: 'done', revision: 2 });
  assert.deepEqual(result.notificationWarnings, ['conversation_delivery_unconfirmed']);
  assert.deepEqual(result.notificationUnconfirmed, ['conversation']);
  assert.equal(calls.length, 2);
  assert.deepEqual(calls[0], calls[1]);
  assert.equal(calls[0].conversationId, before.conversationId);
  assert.equal(calls[0].wake, 'next');
  assert.equal(calls[0].trigger.kind, 'platform');
});

test('a slow first delivery cannot be overtaken by the next edit to that session', async () => {
  const gate = Promise.withResolvers();
  const started = Promise.withResolvers();
  const seen = [];
  const service = {
    goal: async () => ({ conversationId: 'goal' }),
    async deliver(ctx, msg) {
      if (msg.conversationId !== 'goal') return;
      if (ctx.requestId === 'B') {
        started.resolve();
        await gate.promise;
      }
      seen.push(ctx.requestId);
    },
  };
  const send = (before, title) =>
    notifyGoalEdit(
      service,
      { requestId: title },
      { goalId: 'g', homeConversationId: 'main', title: before },
      'goals_edit',
      { patch: { title } },
      { title, goalId: 'g' },
    );
  const first = send('A', 'B');
  await started.promise;
  const second = send('B', 'C');
  await new Promise((resolve) => setImmediate(resolve));
  gate.resolve();
  await Promise.all([first, second]);
  assert.deepEqual(seen, ['B', 'C']);
});
