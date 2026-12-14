import assert from 'node:assert/strict';
import { dirname, join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { createHarness } from '@hi-harness/harness-adapter';

const fixture = join(dirname(fileURLToPath(import.meta.url)), 'fixtures/mock-acp.mjs');

function createScriptedHarness(overrides = {}) {
  // Pass mock script path as the first argument to node, avoiding injecting `acp` before the script.
  return createHarness('antigravity', {
    cwd: process.cwd(),
    command: process.execPath,
    commandArgs: [fixture, 'acp'],
    ...overrides,
  });
}

test('Antigravity driver discovers version, models, runs turns with systemPrompt & model selection, and handles MCP tools', async (t) => {
  const harness = createScriptedHarness();
  t.after(() => harness.dispose());

  const info = await harness.describe();
  assert.equal(info.name, 'antigravity');
  assert.equal(info.availability, 'ready');
  assert.equal(info.version, '1.5.27');

  const models = await harness.listModels();
  assert.equal(models.length, 2);
  assert.equal(models[0]?.id, 'gemini-4-neon-high');
  assert.equal(models[0]?.isDefault, true);

  harness.mount({
    id: 'test-ext',
    version: '1.0.0',
    systemPrompt: 'SYS_EXT',
    tools: [
      {
        name: 'echo_tool',
        description: 'Echo text',
        inputSchema: {
          type: 'object',
          properties: { text: { type: 'string' } },
          required: ['text'],
        },
        execute: async (input) => ({ echoed: input.text }),
      },
    ],
  });

  await assert.rejects(
    () => harness.createConversation({ permission: 'auto' }),
    /Antigravity supports ask or full permission/,
  );

  const session = await harness.createConversation({
    model: { id: 'claude-opus-5-5-high' },
    permission: 'full',
    systemPrompt: 'SYS_SESSION',
  });

  const res1 = await harness.run(session.id, 'HELLO');
  assert.equal(res1.status, 'completed');
  assert.match(res1.text, /model=claude-opus-5-5-high/);
  assert.match(res1.text, /mode=auto/);
  assert.match(res1.text, /pps=1/);
  assert.match(res1.text, /SYS_EXT/);
  assert.match(res1.text, /SYS_SESSION/);

  const res2 = await harness.run(session.id, 'CALL_MCP');
  assert.equal(res2.status, 'completed');
  assert.equal(res2.text, 'MCP={"echoed":"hello-mcp"}');

  await harness.closeSession(session.id);
});

test('Antigravity driver routes ACP permission requests and supports cancellation & resume', async (t) => {
  const harness = createScriptedHarness();
  t.after(() => harness.dispose());

  const session = await harness.createConversation({ permission: 'ask' });

  const handle = harness.startRun(session.id, 'NEED_PERMISSION');
  const events = [];
  for await (const event of handle.events()) {
    events.push(event);
    if (event.type === 'approval.requested') {
      await harness.respondApproval(handle.id, event.request.id, 'allow');
    }
  }
  const res = await handle.result;
  assert.equal(res.status, 'completed');
  assert.equal(res.text, 'APPROVED');
  assert.ok(events.some((e) => e.type === 'approval.requested'));

  const cancelHandle = harness.startRun(session.id, 'HANG');
  await cancelHandle.accepted;
  await harness.interrupt(cancelHandle.id);
  const cancelled = await cancelHandle.result;
  assert.equal(cancelled.status, 'cancelled');

  // Re-open with a fresh harness instance via resumeSession
  await harness.closeSession(session.id);
  const harness2 = createScriptedHarness();
  t.after(() => harness2.dispose());
  const resumed = await harness2.resumeSession(session, { permission: 'ask' });
  const afterResume = await harness2.run(resumed.id, 'AFTER_RESUME');
  assert.equal(afterResume.status, 'completed');
  assert.match(afterResume.text, /msg=AFTER_RESUME/);
});

test('Antigravity driver quarantines session when cancellation times out', async (t) => {
  const harness = createScriptedHarness({ timeoutMs: 250 });
  t.after(() => harness.dispose());

  const session = await harness.createConversation();
  const receipt = { ...session };
  const handle = harness.startRun(session.id, 'STUCK_CANCEL');
  await handle.accepted;
  await harness.interrupt(handle.id);

  const cancelled = await handle.result;
  assert.equal(cancelled.status, 'cancelled');

  await assert.rejects(() => harness.run(session.id, 'AFTER_TIMEOUT'), /Native session not bound/);

  const harness2 = createScriptedHarness({ timeoutMs: 250 });
  t.after(() => harness2.dispose());
  const recovered = await harness2.resumeSession(receipt);
  const afterRecover = await harness2.run(recovered.id, 'RECOVERED');
  assert.equal(afterRecover.status, 'completed');
  assert.match(afterRecover.text, /msg=RECOVERED/);
});

test('Antigravity driver discovers models and switches via configOptions fallback', async (t) => {
  const harness = createScriptedHarness({
    env: { ...process.env, MOCK_ACP_CONFIG_ONLY: '1' },
  });
  t.after(() => harness.dispose());

  const models = await harness.listModels();
  assert.equal(models.length, 2);
  assert.equal(models[0]?.id, 'gemini-4-neon-high');
  assert.equal(models[0]?.isDefault, true);

  const session = await harness.createConversation({
    model: { id: 'claude-opus-5-5-high' },
  });
  const res = await harness.run(session.id, 'HELLO');
  assert.equal(res.status, 'completed');
  assert.match(res.text, /model=claude-opus-5-5-high/);

  await harness.closeSession(session.id);
});

test('Antigravity driver rejects HTTP MCP tools when peer does not advertise http capability', async (t) => {
  const harness = createScriptedHarness({
    env: { ...process.env, MOCK_ACP_NO_HTTP_MCP: '1' },
  });
  t.after(() => harness.dispose());
  harness.mount({
    id: 'test-http-check',
    version: '1.0.0',
    tools: [
      {
        name: 'ping',
        description: 'Ping',
        inputSchema: { type: 'object', properties: {} },
        execute: async () => ({ ok: true }),
      },
    ],
  });

  await assert.rejects(() => harness.createConversation(), /does not advertise HTTP MCP support/);
});

test('Antigravity driver strictly maps allow_once, denial, unmatched approval cancellation, and stopReason failures', async (t) => {
  const harness = createScriptedHarness();
  t.after(() => harness.dispose());

  const session = await harness.createConversation({ permission: 'ask' });

  const allowHandle = harness.startRun(session.id, 'NEED_PERMISSION_ALWAYS_FIRST');
  for await (const event of allowHandle.events()) {
    if (event.type === 'approval.requested') {
      await harness.respondApproval(allowHandle.id, event.request.id, 'allow');
    }
  }
  const allowRes = await allowHandle.result;
  assert.equal(allowRes.status, 'completed');
  assert.equal(allowRes.text, 'OUTCOME=once');

  const denyHandle = harness.startRun(session.id, 'NEED_PERMISSION_ALWAYS_FIRST');
  for await (const event of denyHandle.events()) {
    if (event.type === 'approval.requested') {
      await harness.respondApproval(denyHandle.id, event.request.id, 'deny');
    }
  }
  const denyRes = await denyHandle.result;
  assert.equal(denyRes.status, 'completed');
  assert.equal(denyRes.text, 'OUTCOME=deny');

  const unmatchedHandle = harness.startRun(session.id, 'NEED_PERMISSION_UNMATCHED');
  for await (const event of unmatchedHandle.events()) {
    if (event.type === 'approval.requested') {
      await harness.respondApproval(unmatchedHandle.id, event.request.id, 'allow');
    }
  }
  const unmatchedRes = await unmatchedHandle.result;
  assert.equal(unmatchedRes.status, 'completed');
  assert.equal(unmatchedRes.text, 'OUTCOME=cancelled');

  const refusal = await harness.run(session.id, 'STOP_REFUSAL');
  assert.equal(refusal.status, 'failed');
  assert.equal(refusal.failureReason, 'model_request_rejected');

  const maxTokens = await harness.run(session.id, 'STOP_MAX_TOKENS');
  assert.equal(maxTokens.status, 'failed');
  assert.equal(maxTokens.failureReason, 'model_context_exceeded');

  await harness.closeSession(session.id);
});

test('Antigravity driver applies setSystemPrompt across turns while preserving native session ID', async (t) => {
  const harness = createScriptedHarness();
  t.after(() => harness.dispose());

  const session = await harness.createConversation({ systemPrompt: 'SYS_A' });
  const first = await harness.run(session.id, 'TURN_1');
  assert.equal(first.status, 'completed');
  assert.match(first.text, /sys=SYS_A/);

  const updated = await harness.setSessionSystemPrompt(session.id, 'SYS_B');
  assert.equal(updated.nativeId, session.nativeId);

  const second = await harness.run(session.id, 'TURN_2');
  assert.equal(second.status, 'completed');
  assert.match(second.text, /sys=SYS_B/);
  assert.doesNotMatch(second.text, /SYS_A/);

  await harness.closeSession(session.id);
});
