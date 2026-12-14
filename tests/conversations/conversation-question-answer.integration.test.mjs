import { Harness } from '../../packages/harness-adapter/dist/index.js';
import { fixtureCapabilities } from '../../packages/harness-adapter/tests/driver-capabilities.mjs';
import { createHarnessRuntime, runHarnessInference } from '@hi-harness/execution';
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { randomUUID } from 'node:crypto';
import { openSqliteStorage } from '../../plugins/storage/sqlite/dist/index.js';
import { createGoalToolService } from '../../packages/tools/dist/index.js';
import { createRuntimeHost } from '../../apps/runtime-service/dist/harnesses.js';
import { createRuntimeConversationService } from '../../packages/conversations/dist/index.js';
import { startGateway } from '../../packages/gateway/dist/index.js';
import { createChatClient } from '../../packages/client-sdk/dist/index.js';

const owner = {
  scope: { tenantId: 'test', accountId: 'test', agentId: 'test' },
  principalId: 'alice',
  requestId: 'test',
  traceId: 'test',
};
const questions = [
  {
    id: 'frequency',
    header: '频率',
    question: '多久汇总一次？',
    options: [{ label: '每周一次（推荐）', description: '每周汇总' }],
  },
  { id: 'scope', header: '范围', question: '关注什么内容？', options: null },
];
async function until(read, predicate) {
  for (let n = 0; n < 300; n++) {
    const value = await read();
    if (predicate(value)) return value;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  throw Error('Timed out waiting for question state');
}
async function fixture(t) {
  const dir = await mkdtemp(tmpdir() + '/hh-user-input-');
  const storage = await openSqliteStorage({ dataRoot: dir });
  const interrupted = new Set();
  const calls = { queries: [], runs: 0, steers: [], answers: [] };
  const host = createRuntimeHost({
    bindRuntime: createHarnessRuntime,
    completeInference: runHarnessInference,
    tools: createGoalToolService(storage),
    systemPrompt: 'Synthetic question acceptance.',
    profiles: [
      {
        profileId: 'codex',
        kind: 'codex',
        hostId: 'test',
        driver: {
          kind: 'registered',
          create: () =>
            new Harness({
              name: 'codex',
              describeCapabilities: async () => fixtureCapabilities(),
              capabilities: {
                tools: true,
                systemPrompt: true,
                resume: true,
                events: true,
                permission: true,
              },
              describe: async () => ({
                name: 'codex',
                version: 'fixture',
                availability: 'ready',
                capabilities: {
                  events: true,
                  interrupt: true,
                  steer: true,
                  currentRunSteer: true,
                  nativeApprovals: false,
                  tools: true,
                  systemPrompt: true,
                  resume: true,
                },
              }),
              create: async () => randomUUID(),
              resume: async () => {},
              close: async () => {},
              dispose: async () => {},
              interrupt: async (_session, id) => {
                interrupted.add(id);
              },
              steer: async (...args) => {
                calls.steers.push(args);
                if (calls.steerGate) await calls.steerGate.promise;
                return { status: 'accepted' };
              },
              run: async (session, input, invoke, signal, execution) => {
                calls.runs++;
                const nativeId = randomUUID();
                execution.started(nativeId);
                const answers = await execution.requestUserInput({
                  id: 'question',
                  callId: 'call',
                  questions,
                });
                calls.answers.push(answers);
                const text = '收到：' + JSON.stringify(answers);
                execution.emit({ type: 'text.replace', itemId: 'final', text });
                return {
                  nativeId,
                  text,
                  status: signal.aborted || interrupted.has(nativeId) ? 'cancelled' : 'completed',
                };
              },
            }),
        },
        defaultPermission: 'auto',
      },
    ],
  });
  const bundle = createRuntimeConversationService({
    storage,
    runtimes: host,
    pollIntervalMs: 5,
    onQuery: (_context, query) => {
      calls.queries.push(query);
    },
  });
  const token = 'synthetic-user-input-token-123456789';
  const gateway = await startGateway(
    { host: '127.0.0.1', port: 0 },
    {
      token,
      context: owner,
      conversations: bundle.chat,
      tools: createGoalToolService(storage),
      runtimes: host,
    },
  );
  const client = createChatClient({
    request: async (path, method = 'GET', body) => {
      const response = await fetch(gateway.url + path, {
        method,
        headers: { authorization: 'Bearer ' + token, 'content-type': 'application/json' },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      });
      if (!response.ok) throw Error('http_' + response.status);
      return response.json();
    },
  });
  t.after(async () => {
    await gateway.close();
    await bundle.close();
    await host.close();
    await storage.close();
    await rm(dir, { recursive: true, force: true });
  });
  const chat = await client.main('codex');
  await client.send(chat.conversationId, '询问汇总偏好', 'start');
  const pending = await until(
    () => client.get(chat.conversationId),
    (s) => s.userInputRequests?.length === 1 && s.messages.some((m) => m.userInputRequest),
  );
  return { client, bundle, calls, id: chat.conversationId, request: pending.userInputRequests[0] };
}

test('real gateway/SDK question answers preserve interleaved chat order, once-only delivery and original run identity', async (t) => {
  const f = await fixture(t);
  await f.client.send(f.id, '只关注项目甲', 'interleave');
  await assert.rejects(
    f.client.respondUserInput(f.id, f.request.runId, f.request.id, {}),
    /http_400/,
  );
  await assert.rejects(f.client.respondUserInput(f.id, 'wrong-run', f.request.id, {}), /http_409/);
  const answers = { frequency: { answers: ['每周一次'] }, scope: { answers: ['项目甲 123'] } };
  await assert.rejects(
    f.bundle.chat.respondUserInput(
      { ...owner, principalId: 'bob' },
      { conversationId: f.id, runId: f.request.runId, requestId: f.request.id, answers },
    ),
    /owner mismatch/,
  );
  const goal = await f.bundle.conversations.goal(owner, { goalId: 'different', title: '另一会话' });
  await assert.rejects(
    f.client.respondUserInput(goal.conversationId, f.request.runId, f.request.id, answers),
    /http_409/,
  );
  await Promise.all([
    f.client.respondUserInput(f.id, f.request.runId, f.request.id, answers),
    f.client.respondUserInput(f.id, f.request.runId, f.request.id, answers),
  ]);
  const done = await until(
    () => f.client.get(f.id),
    (s) => s.status === 'succeeded',
  );
  assert.deepEqual(f.calls.answers, [answers]);
  assert.deepEqual(
    f.calls.queries.map((query) => query.queryContent),
    ['询问汇总偏好', '只关注项目甲'],
  );
  assert.equal(f.calls.runs, 1);
  assert.equal(f.calls.steers.length, 1);
  assert.deepEqual(
    done.messages.map((m) =>
      m.userInputRequest
        ? 'question'
        : m.userInputReply
          ? 'answer'
          : m.text.startsWith('收到：')
            ? 'final'
            : m.text,
    ),
    ['询问汇总偏好', 'question', '只关注项目甲', 'answer'],
  );
  assert.equal(done.userInputRequests.length, 0);
  assert.equal(
    done.messages.find((m) => m.userInputReply).userInputReply.receipt.status,
    'accepted',
  );
  await f.client.respondUserInput(f.id, f.request.runId, f.request.id, answers);
  await assert.rejects(
    f.client.respondUserInput(f.id, f.request.runId, f.request.id, {
      ...answers,
      frequency: { answers: [] },
    }),
    /http_409/,
  );
  assert.equal(f.calls.answers.length, 1);
});
