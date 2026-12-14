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
import { compileConversationContext } from '../../packages/context/dist/index.js';
const owner = {
  scope: { tenantId: 'default', accountId: 'default', agentId: 'default' },
  principalId: 'alice',
  requestId: 'test',
  traceId: 'test',
};

async function fixture(t) {
  const dir = await mkdtemp(tmpdir() + '/hh-runtime-steering-');
  const storage = await openSqliteStorage({ dataRoot: dir });
  const calls = { dispatch: 0, steers: [], steerGate: Promise.withResolvers(), steerError: false };
  const gate = Promise.withResolvers();
  const driver = {
    name: 'codex',
    describeCapabilities: async () => fixtureCapabilities(),
    capabilities: {
      tools: true,
      systemPrompt: true,
      resume: true,
      events: true,
      sessionCwd: true,
      permission: true,
      modelSelection: true,
    },
    describe: async () => ({
      name: 'codex',
      version: 'fixture',
      availability: 'ready',
      capabilities: {
        tools: true,
        systemPrompt: true,
        resume: true,
        events: true,
        interrupt: true,
        steer: true,
        currentRunSteer: true,
        nativeApprovals: false,
      },
    }),
    listModels: async () => [{ id: 'first', name: 'First', source: 'native' }],
    create: async () => randomUUID(),
    resume: async () => {},
    close: async () => {},
    dispose: async () => {},
    interrupt: async () => gate.resolve(),
    steer: async (...args) => {
      calls.steers.push(args);
      if (calls.steerError) throw new Error('lost native reply');
      await calls.steerGate.promise;
      return { status: 'accepted' };
    },
    run: async (_session, _input, _invoke, _signal, execution) => {
      calls.dispatch++;
      const nativeId = randomUUID();
      execution.started(nativeId);
      await gate.promise;
      return { nativeId, status: 'completed', text: 'done' };
    },
  };
  const tools = createGoalToolService(storage, { names: ['goals_list', 'goals_get'] });
  const host = createRuntimeHost({
    bindRuntime: createHarnessRuntime,
    completeInference: runHarnessInference,
    profiles: [
      {
        profileId: 'codex',
        kind: 'codex',
        hostId: 'local',
        principalId: 'alice',
        scope: owner.scope,
        sidechat: true,
        nativeHistory: true,
        artifactRoot: dir,
        driver: { kind: 'registered', create: () => new Harness(driver) },
        defaultPermission: 'auto',
      },
    ],
    tools,
    systemPrompt: 'Steering fixture',
  });
  const { chat } = createRuntimeConversationService({
    storage,
    runtimes: host,
    context: { compile: compileConversationContext },
  });
  const token = 'synthetic-runtime-token-'.padEnd(40, 'x');
  const gateway = await startGateway(
    { host: '127.0.0.1', port: 0 },
    { token, context: owner, conversations: chat, tools, runtimes: host },
  );
  const transport = {
    request: async (path, method = 'GET', body) => {
      const r = await fetch(gateway.url + path, {
        method,
        headers: { authorization: 'Bearer ' + token, 'content-type': 'application/json' },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      });
      if (!r.ok) throw Error('http_' + r.status);
      return r.json();
    },
  };
  const client = createChatClient(transport);
  t.after(async () => {
    gate.resolve();
    await gateway.close();
    await chat.close();
    await host.close();
    await storage.close();
    await rm(dir, { recursive: true, force: true });
  });
  return { client, calls, gate };
}
async function terminal(client, id) {
  for (let n = 0; n < 150; n++) {
    const chat = await client.get(id);
    if (['succeeded', 'failed', 'cancelled', 'unknown_outcome'].includes(chat.status)) return chat;
    await new Promise((r) => setTimeout(r, 10));
  }
  throw Error('fixture deadline');
}

test('concurrent duplicate steer reads pending custody; a lost reply stays unknown and is never queued', async (t) => {
  const f = await fixture(t);
  const { conversationId: id } = await f.client.main('codex');
  await f.client.send(id, 'Read Goal', 'initial');
  let running;
  for (let n = 0; n < 100; n++) {
    running = await f.client.get(id);
    if (running.status === 'running') break;
    await new Promise((r) => setTimeout(r, 10));
  }
  const sending = f.client.steer(id, running.runId, 'Read only', 'pending');
  for (let n = 0; n < 100 && !f.calls.steers.length; n++)
    await new Promise((r) => setTimeout(r, 10));
  const duplicate = await f.client.steer(id, running.runId, 'Read only', 'pending');
  assert.equal(duplicate.messages.find((m) => m.steering).steering.receipt.status, 'unknown');
  assert.equal(f.calls.steers.length, 1);
  f.calls.steerGate.resolve();
  assert.equal(
    (await sending).messages.find((m) => m.steering).steering.receipt.status,
    'accepted',
  );
  f.calls.steerError = true;
  const uncertain = await f.client.steer(id, running.runId, 'Another requirement', 'lost');
  assert.equal(
    uncertain.messages.find((m) => m.text === 'Another requirement').steering.receipt.status,
    'unknown',
  );
  await f.client.steer(id, running.runId, 'Another requirement', 'lost');
  assert.equal(f.calls.steers.length, 2);
  f.gate.resolve();
  const done = await terminal(f.client, id);
  assert.equal(done.runs.length, 1);
  assert.equal(f.calls.dispatch, 1);
});
