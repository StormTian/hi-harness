import { piInstallations } from '../fixtures/pi-cli.mjs';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { createServer } from 'node:http';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { readConfig, startRuntimeService } from '../../apps/runtime-service/dist/index.js';
import { createGatewayClient, createChatClient } from '../../packages/client-sdk/dist/index.js';

function nextModelOutput(messages) {
  const reply = messages.filter((message) => message.role === 'tool').at(-1);
  if (!reply) return { name: 'tasks_list', args: { scope: 'current', state: 'open' } };
  if (reply.tool_call_id === 'read_tasks') {
    const result = JSON.parse(reply.content);
    const [task] = result.items;
    return {
      name: 'goals_publish_progress',
      args: {
        goalId: task.goalId,
        summary: '发布还有一项待办',
        content: task.title + '：' + task.description,
      },
    };
  }
  assert.equal(reply.tool_call_id, 'publish_progress');
  assert.equal(JSON.parse(reply.content).status, 'created');
  return { text: '进展已发布。' };
}
function streamModel(res, model, output) {
  const tool = output.name;
  const id = tool === 'tasks_list' ? 'read_tasks' : 'publish_progress';
  const delta = tool
    ? {
        tool_calls: [
          {
            index: 0,
            id,
            type: 'function',
            function: { name: tool, arguments: JSON.stringify(output.args) },
          },
        ],
      }
    : { content: output.text };
  res.writeHead(200, { 'content-type': 'text/event-stream' });
  for (const [value, reason] of [
    [{ role: 'assistant' }, null],
    [delta, null],
    [{}, tool ? 'tool_calls' : 'stop'],
  ]) {
    res.write(
      'data: ' +
        JSON.stringify({
          id: 'cmpl-fixture',
          object: 'chat.completion.chunk',
          created: 1,
          model,
          choices: [{ index: 0, delta: value, finish_reason: reason }],
        }) +
        '\n\n',
    );
  }
  res.end('data: [DONE]\n\n');
}

async function goalRuntime(t, respond) {
  const root = await mkdtemp(join(tmpdir(), 'hh-goal-progress-'));
  let service;
  const provider = createServer(async (req, res) => {
    try {
      assert.equal(req.url, '/v1/chat/completions');
      const chunks = [];
      for await (const chunk of req) chunks.push(chunk);
      const { model, messages } = JSON.parse(Buffer.concat(chunks));
      streamModel(res, model, respond(messages));
    } catch (error) {
      res.writeHead(400);
      res.end(String(error));
    }
  });
  await new Promise((resolve) => provider.listen(0, '127.0.0.1', resolve));
  t.after(async () => {
    await service?.stop();
    provider.closeAllConnections();
    await new Promise((resolve) => provider.close(resolve));
    await rm(root, { recursive: true, force: true });
  });
  const runtimeConfigPath = join(root, 'runtime.json');
  await writeFile(
    runtimeConfigPath,
    JSON.stringify({ profiles: [{ kind: 'pi', profileId: 'pi', cwd: root }] }),
  );
  const token = randomUUID();
  return async function start() {
    await service?.stop();
    service = await startRuntimeService(
      readConfig(
        {},
        {
          version: 1,
          logLevel: 'silent',
          storage: { dataRoot: root },
          gateway: { port: 0 },
          accounts: [{ tenantId: 'test', accountId: 'owner', token }],
          runtimeConfigPath,
          models: {
            providers: {
              local: {
                protocol: 'chat-completions',
                model: 'release-reader',
                baseUrl: `http://127.0.0.1:${provider.address().port}/v1`,
                apiKey: 'fixture',
              },
            },
          },
        },
      ),
      { harnessInstallations: piInstallations },
    );
    const gateway = createGatewayClient({ baseUrl: service.url, token });
    const chat = createChatClient({
      request: (path, method = 'GET', body) => gateway.request(method, path, body),
    });
    return { chat, gateway };
  };
}

test(
  'the Goal progress page shows the outstanding task reported by an executed Goal session',
  { timeout: 18000 },
  async (t) => {
    const start = await goalRuntime(t, nextModelOutput);
    const { chat } = await start();
    const goal = await chat.followGoal({
      title: 'Release readiness',
      description: 'Keep track of the work before release.',
    });
    const title = 'Review candidate ' + randomUUID().slice(0, 8);
    const description = 'Sign off on the packaging manifest';
    await chat.createTask(goal.goalId, {
      worker: 'human',
      title,
      description,
      doneWhen: [],
      dependsOn: [],
    });
    const conversation = await chat.goalConversation(goal.goalId, 'pi');
    await chat.selectRuntime(conversation.conversationId, {
      profileId: 'pi',
      model: { provider: 'hh-local', id: 'release-reader' },
      permission: 'ask',
    });
    await chat.send(
      conversation.conversationId,
      'Read the open tasks for this Goal and publish a progress update with the remaining work.',
      'report',
    );
    await t.waitFor(
      async () => {
        const view = await chat.get(conversation.conversationId);
        assert.equal(view.status, 'succeeded', JSON.stringify(view.runs.at(-1)));
        assert.ok(
          view.messages.some(
            (message) => message.role === 'assistant' && message.text === '进展已发布。',
          ),
        );
      },
      { timeout: 12000, interval: 35 },
    );
    const { items } = await chat.progress(goal.goalId);
    const feed = await chat.goalUpdatesFeedV2({ goalId: goal.goalId, limit: 1 });
    assert.deepEqual(
      feed.items.map((row) => row.goalId),
      [goal.goalId],
    );
    assert.equal(feed.totalCount, 1);
    const other = await chat.goalUpdatesFeedV2({ goalId: 'other-goal' });
    assert.deepEqual(other.items, []);
    assert.equal(other.totalCount, 0);
    await assert.rejects(chat.goalUpdatesFeedV2({ goalId: '' }), { code: 'invalid_input' });
    assert.deepEqual(
      items.map((item) => [item.summary, item.content, item.subject.id, item.actor.type]),
      [['发布还有一项待办', title + '：' + description, goal.goalId, 'agent']],
    );
    assert.equal((await chat.run(conversation.conversationId, items[0].runId)).status, 'succeeded');
  },
);

test(
  'manual edits reach main and only the owning goal in the next model request after restart',
  { timeout: 30000 },
  async (t) => {
    const requests = [];
    const start = await goalRuntime(t, (messages) => {
      requests.push(messages);
      return { text: 'Ready.' };
    });
    const { chat: client, gateway } = await start();
    const a = await client.followGoal({
      title: 'A',
      description: 'Old scope',
      rules: ['Keep', 'Remove'],
    });
    const b = await client.followGoal({ title: 'B', description: 'Other goal' });
    const task = await client.createTask(a.goalId, {
      worker: 'human',
      title: 'Review draft',
      description: 'Check assumptions',
      dueAt: { date: '2030-04-23', time: '09:30', timezone: 'UTC' },
      doneWhen: [],
      dependsOn: [],
    });
    const details = {
      title: 'A revised',
      description: 'Revised scope',
      rules: ['Changed', 'Keep', 'Third'],
    };
    const save = (expectedRevision, form = details) =>
      gateway.request('POST', '/v1/goals/' + a.goalId + '/edit', { ...form, expectedRevision });
    const saved = await save(a.revision);
    assert.deepEqual(saved.notificationUnconfirmed, []);
    await save(saved.revision);
    await assert.rejects(save(a.revision, { ...details, title: 'Stale draft' }), { status: 409 });
    const updated = await client.updateTask(
      a.goalId,
      task.taskId,
      { dueAt: { date: '2030-04-25', time: '14:00', timezone: 'UTC' } },
      task.revision,
    );
    assert.deepEqual(updated.notificationUnconfirmed, []);
    const [schedule] = (await client.schedules(undefined, a.goalId)).items;
    const rule = { kind: 'cron', expression: '17 11 * * 1-5' };
    const change = await client.editGoalSchedule(schedule.scheduleId, schedule.version, {
      instruction: 'Check only the release notes.',
      rule,
    });
    assert.deepEqual(change.notificationUnconfirmed, []);
    const timezone = change.timezone === 'Asia/Tokyo' ? 'Europe/Paris' : 'Asia/Tokyo';
    await client.previewGoalSchedule(change.scheduleId, change.version, { rule, timezone });
    const moved = await client.editGoalSchedule(change.scheduleId, change.version, { timezone });
    assert.deepEqual(moved.notificationUnconfirmed, []);
    assert.equal(moved.timezone, timezone);
    await client.editGoalSchedule(moved.scheduleId, moved.version, { timezone });
    assert.equal(requests.length, 0);
    const { chat } = await start();
    async function review(goal) {
      requests.length = 0;
      const { conversationId } = goal
        ? await chat.goalConversation(goal.goalId, 'pi')
        : await chat.main('pi');
      await chat.selectRuntime(conversationId, {
        profileId: 'pi',
        model: { provider: 'hh-local', id: 'release-reader' },
        permission: 'ask',
      });
      await chat.send(conversationId, 'Review my last changes.', randomUUID());
      await t.waitFor(
        async () => assert.equal((await chat.get(conversationId)).status, 'succeeded'),
        { timeout: 12000, interval: 50 },
      );
      assert.ok(requests.length > 0);
      return JSON.stringify(requests[0]);
    }
    await review(b);
    assert.doesNotMatch(
      JSON.stringify(requests),
      /Goal page edit|Old scope|Revised scope|Check only the release notes|2030-04-25/,
    );
    const input = await review(a);
    const main = await review();
    for (const request of [input, main]) {
      assert.equal(request.match(/Goal page edit/g)?.length, 5);
      assert.ok(request.includes(change.timezone));
      assert.ok(request.includes(timezone));
      assert.ok(request.includes('Check only the release notes.'));
      assert.doesNotMatch(request, /Stale draft/);
    }
    assert.equal(input.split(rule.expression).length - 1, 1);
    assert.ok(input.includes(schedule.rule.expression));
    assert.ok(input.includes(schedule.scheduleId));
    assert.equal(input.match(/Old scope/g)?.length, 1);
    for (const field of [
      'Revised scope',
      'Remove',
      'Changed',
      'Third',
      'dueAt',
      '2030-04-23',
      '2030-04-25',
    ])
      assert.ok(input.includes(field), field);
  },
);

test(
  'changing a conversation task in Tasks informs the owner without starting a run',
  { timeout: 30000 },
  async (t) => {
    const requests = [];
    const start = await goalRuntime(t, (messages) => {
      requests.push(messages);
      if (requests.length === 1)
        return {
          name: 'tasks_create',
          args: {
            title: 'Read draft',
            worker: 'human',
            description: 'Check the draft before sharing.',
          },
        };
      return { text: 'Ready.' };
    });
    const { chat } = await start();
    const { conversationId } = await chat.main('pi');
    await chat.selectRuntime(conversationId, {
      profileId: 'pi',
      model: { provider: 'hh-local', id: 'release-reader' },
      permission: 'ask',
    });
    async function run(message) {
      await chat.send(conversationId, message, randomUUID());
      await t.waitFor(
        async () => assert.equal((await chat.get(conversationId)).status, 'succeeded'),
        {
          timeout: 12000,
          interval: 50,
        },
      );
    }
    await run('Track my draft review.');
    const [task] = (await chat.allTasks()).items;
    assert.equal(task.conversationId, conversationId);
    const count = requests.length;
    const done = await chat.setTaskState(task.taskId, 'done', task.revision);
    assert.deepEqual(done.notificationWarnings, []);
    assert.equal(done.state, 'done');
    await assert.rejects(chat.setTaskState(task.taskId, 'closed', task.revision));
    assert.equal(requests.length, count);
    await run('What changed?');
    const input = requests[count]
      .flatMap(({ content }) =>
        Array.isArray(content) ? content.map((part) => part.text) : content,
      )
      .join('\n');
    const changes = [...input.matchAll(/Task state changed[^\n]*\n(\{[^\n]+\})/g)].map(
      ([, change]) => JSON.parse(change),
    );
    assert.deepEqual(changes, [
      { taskId: task.taskId, revision: done.revision, before: task.state, after: 'done' },
    ]);
  },
);
