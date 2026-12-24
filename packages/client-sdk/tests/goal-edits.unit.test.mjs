import assert from 'node:assert/strict';
import test from 'node:test';
import { createChatClient } from '../dist/index.js';

test('a manual goal edit submits only the form and loaded revision and preserves delivery feedback', async () => {
  const form = { title: 'Updated goal', description: 'New scope', rules: [] };
  const saved = { ...form, revision: 8, notificationUnconfirmed: ['goal'] };
  const requests = [];
  const client = createChatClient({
    async request(path, method, body) {
      requests.push({ path, method, body });
      return saved;
    },
  });
  const receipt = await client.editGoal(
    'goal-1',
    { ...form, state: 'cancelled', homeConversationId: 'ignored', revision: 99 },
    7,
  );
  assert.deepEqual(requests, [
    { path: '/v1/goals/goal-1/edit', method: 'POST', body: { ...form, expectedRevision: 7 } },
  ]);
  assert.deepEqual(receipt, saved);
});

test('an uncertain save is returned to the caller without resubmitting the goal', async () => {
  let calls = 0;
  const client = createChatClient({
    async request() {
      calls++;
      throw new Error('connection lost');
    },
  });
  await assert.rejects(
    client.editGoal('goal-1', { title: 'Goal', description: 'Scope', rules: ['Rule'] }, 1),
    /connection lost/,
  );
  assert.equal(calls, 1);
});

test('preview and edit send disjoint payloads for the same goal schedule version', async () => {
  const sent = [];
  const client = createChatClient({
    async request(path, method, body) {
      sent.push({ path, method, body });
      return body.preview ? { upcoming: ['2030-01-01T03:30:00Z'] } : { version: 8 };
    },
  });
  const timing = {
    rule: { kind: 'cron', expression: '30 11 * * *', additionalExpressions: ['15 18 * * *'] },
    timezone: 'Asia/Shanghai',
  };
  const preview = await client.previewGoalSchedule('check-in', 7, timing);
  assert.deepEqual(preview.upcoming, ['2030-01-01T03:30:00Z']);
  assert.equal((await client.editGoalSchedule('check-in', 7, timing)).version, 8);
  assert.deepEqual(sent, [
    {
      path: '/v1/schedules/check-in/edit',
      method: 'POST',
      body: { expectedVersion: 7, preview: timing },
    },
    {
      path: '/v1/schedules/check-in/edit',
      method: 'POST',
      body: { expectedVersion: 7, patch: timing },
    },
  ]);
});
