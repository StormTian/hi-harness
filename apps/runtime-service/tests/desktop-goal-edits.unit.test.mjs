import assert from 'node:assert/strict';
import test from 'node:test';
import { createDesktopGoals } from '../dist/bootstrap/goals/desktop-goals.js';

test('a failed notification reports saved state, still attempts the other session, and never repeats the mutation', async (t) => {
  // Delivery to the second session must start without waiting for a timeout.
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const context = {
    scope: { tenantId: 't', accountId: 'a', agentId: 'pa' },
    principalId: 'owner',
    requestId: 'request',
    traceId: 'trace',
  };
  let goal = {
    goalId: 'g',
    scope: context.scope,
    title: 'Goal',
    ownerPrincipalId: 'owner',
    homeConversationId: 'main',
    state: 'active',
    rules: ['Before'],
    revision: 1,
  };
  let edits = 0;
  const deliveries = [];
  const goalDeliveryStarted = Promise.withResolvers();
  const service = createDesktopGoals(
    {
      goals: {
        get: async () => goal,
        update: async () => {
          edits++;
          goal = { ...goal, revision: 2, rules: ['After'] };
          return { status: 'updated', goal };
        },
      },
    },
    {
      goal: async () => ({ conversationId: 'goal-session' }),
      deliver: async (_, message) => {
        deliveries.push(message);
        if (message.conversationId === 'main') {
          // The Goal notification must start while the main chat delivery is still pending.
          await goalDeliveryStarted.promise;
          throw new Error('storage unavailable');
        }
        goalDeliveryStarted.resolve();
        return { status: 'held' };
      },
    },
    { refresh() {} },
    {},
  );
  const call = {
    name: 'goals_edit',
    callId: 'edit',
    runId: 'edit',
    input: {
      goalId: 'g',
      expectedRevision: 1,
      patch: { rules: { replace: [{ number: 1, text: 'After' }] } },
    },
  };
  const denied = await service({ ...context, principalId: 'stranger' }).updateGoal(call.input);
  assert.equal(denied.isError, true);
  assert.equal(edits, 0);
  const result = await service(context).updateGoal(call.input);
  assert.equal(result.isError, false);
  assert.deepEqual(result.output.rules, ['After']);
  assert.equal(result.output.notificationWarnings.length, 1);
  assert.match(result.output.notificationWarnings[0], /变更已保存.*主聊/);
  assert.equal(edits, 1);
  assert.deepEqual(
    deliveries.map((x) => x.conversationId),
    ['main', 'goal-session', 'main'],
  );
  assert.deepEqual(result.output.notificationUnconfirmed, ['main']);
  assert.deepEqual(deliveries[2], deliveries[0]);
  assert.equal(deliveries[1].trigger.kind, 'platform');
  assert.match(
    deliveries[1].text,
    /^<system-reminder>[\s\S]*Continue the active work[\s\S]*<\/system-reminder>$/,
  );
});

test('invalid desktop Goal input neither initializes main chat nor writes a Goal', async () => {
  let mainCalls = 0;
  let writes = 0;
  const api = createDesktopGoals(
    {
      goals: {
        create() {
          writes++;
        },
      },
    },
    {
      main() {
        mainCalls++;
        return { conversationId: 'main' };
      },
    },
    {},
    {},
  )({});
  for (const invalid of [{ rules: 23 }, { title: '   ' }, { homeConversationId: 'untrusted' }]) {
    const reply = await api.createGoal({
      title: 'Goal',
      description: 'Scope',
      kind: 'ongoing',
      ...invalid,
    });
    assert.equal(reply.isError, true);
    assert.equal(reply.output.error, 'invalid_input');
  }
  assert.equal(mainCalls, 0);
  assert.equal(writes, 0);
});
