import { Harness } from '../../packages/harness-adapter/dist/index.js';
import { fixtureCapabilities } from '../../packages/harness-adapter/tests/driver-capabilities.mjs';
import { createHarnessRuntime, runHarnessInference } from '@hi-harness/execution';
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { randomUUID } from 'node:crypto';
import { openSqliteStorage } from '../../plugins/storage/sqlite/dist/index.js';
import { createUnifiedOutput } from '../../apps/runtime-service/dist/bootstrap/conversations/unified-output.js';
import { createOutputToolService } from '../../packages/tools/dist/index.js';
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
const params = {
  title: '偏好',
  questions: [
    { title: '选择方向', options: ['方向甲', { title: '方向乙', description: '补充说明' }] },
  ],
};
async function until(read, predicate) {
  for (let n = 0; n < 300; n++) {
    const value = await read();
    if (predicate(value)) return value;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  throw Error('Timed out waiting for card');
}

async function fixture(t) {
  const dir = await mkdtemp(tmpdir() + '/hh-card-');
  const storage = await openSqliteStorage({ dataRoot: dir });
  const calls = { runs: 0, steers: [] };
  let finish;
  const gate = new Promise((resolve) => {
    finish = resolve;
  });
  let host;
  let outputTools;
  const tools = {
    list: (...args) => outputTools.list(...args),
    async invoke(context, invocation) {
      const origin = await host.resolveToolOrigin(context, invocation.runId);
      return outputTools.invoke(context, { ...invocation, origin });
    },
  };
  host = createRuntimeHost({
    bindRuntime: createHarnessRuntime,
    completeInference: runHarnessInference,
    tools,
    systemPrompt: '',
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
                  currentRunSteer: false,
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
              interrupt: async () => finish(),
              steer: async (_session, _run, text) => {
                calls.steers.push(text);
                return { status: 'accepted' };
              },
              run: async (_session, _input, invoke, _signal, execution) => {
                calls.runs++;
                const nativeId = randomUUID();
                execution.started(nativeId);
                if (calls.runs === 1) {
                  await invoke(
                    'request_output',
                    { reason: 'direct_reply', content: { type: 'questionnaire', data: params } },
                    'card-call',
                  );
                  await gate;
                }
                const text = calls.steers[0]?.includes('方向甲')
                  ? '已选择方向甲。'
                  : '未收到选择。';
                await invoke(
                  'request_output',
                  { reason: 'direct_reply', content: { type: 'text', text } },
                  'reply',
                );
                return { nativeId, text, status: 'completed' };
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
  });
  const outputs = createUnifiedOutput({
    storage,
    conversations: bundle.conversations,
    runtimes: host,
    scheduler: () => undefined,
  });
  outputTools = createOutputToolService(outputs);
  const token = 'synthetic-card-token-123456789-abcdefghij';
  const gateway = await startGateway(
    { host: '127.0.0.1', port: 0 },
    { token, context: owner, conversations: bundle.chat, tools, runtimes: host },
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
    finish();
    await gateway.close();
    await outputs.close();
    await bundle.close();
    await host.close();
    await storage.close();
    await rm(dir, { recursive: true, force: true });
  });
  const chat = await client.main('codex');
  await client.send(chat.conversationId, '请展示卡片', 'start');
  const pending = await until(
    () => client.get(chat.conversationId),
    (s) => s.messages.some((m) => m.card),
  );
  const card = pending.messages.find((m) => m.card).card;
  return { client, calls, finish, id: chat.conversationId, card, pending };
}
test('submitting a live card twice gives the user one answer to the selected option', async (t) => {
  const f = await fixture(t);
  assert.equal(f.pending.status, 'running');
  const reply = {
    runId: f.card.runId,
    callId: f.card.callId,
    cardId: f.card.payload.cardId,
    action: 'submit',
    data: { questionnaireResult: { answers: ['方向甲'] } },
  };
  await Promise.all([f.client.submitCard(f.id, reply), f.client.submitCard(f.id, reply)]);
  f.finish();
  const saved = await until(
    () => f.client.get(f.id),
    (snapshot) => snapshot.status === 'succeeded',
  );
  assert.deepEqual(
    saved.messages
      .filter((message) => message.role === 'assistant' && message.text)
      .map((message) => message.text),
    ['已选择方向甲。'],
  );
  assert.equal(f.calls.steers.length, 1);
  assert.equal(saved.messages.filter((message) => message.cardResponse).length, 1);
});
