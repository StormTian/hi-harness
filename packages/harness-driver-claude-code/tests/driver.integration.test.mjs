import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import { createHarness } from '@hi-harness/harness-adapter';
import { ClaudeCodeDriver } from '@hi-harness/harness-driver-claude-code';

const fixture = join(dirname(fileURLToPath(import.meta.url)), 'fixtures', 'mock-claude.mjs');

async function makeWorkspace(t) {
  const cwd = await mkdtemp(join(tmpdir(), 'hh-claude-code-test-'));
  t.after(() => rm(cwd, { recursive: true, force: true }));
  return cwd;
}

function makeHarness(cwd, extra = {}) {
  return createHarness('claude-code', {
    cwd,
    command: process.execPath,
    commandArgs: [fixture],
    ...extra,
  });
}

test('Claude Code driver reports ready state, capabilities, and native model catalog with efforts', async (t) => {
  const cwd = await makeWorkspace(t);
  const sdk = makeHarness(cwd);
  t.after(() => sdk.dispose());

  const info = await sdk.describe();
  assert.equal(info.name, 'claude-code');
  assert.equal(info.availability, 'ready');
  assert.equal(info.version, '2.1.337');
  assert.equal(info.capabilities.tools, true);
  assert.equal(info.capabilities.resume, true);
  assert.equal(info.capabilities.interrupt, true);
  assert.equal(info.capabilities.nativeApprovals, 'run');
  assert.equal(info.capabilities.imageInput, true);

  const actions = await sdk.describeActions();
  assert.equal(actions.actions.createConversation.available, true);
  assert.equal(actions.actions.continueConversation.available, true);
  assert.equal(actions.actions.forkConversation.available, true);
  assert.equal(actions.actions.searchHistory.available, false);

  const models = await sdk.listModels();
  assert.equal(models.length, 3);
  assert.equal(models[0]?.id, 'default');
  assert.equal(models[0]?.isDefault, true);
  assert.deepEqual(models[0]?.reasoningEfforts, ['low', 'medium', 'high', 'max']);
  assert.equal(models[2]?.id, 'haiku');
  assert.equal(models[2]?.reasoningEfforts, undefined);
});

test('Claude Code driver allows custom proxy setups with tokenSource=none and reports missing binary honestly', async (t) => {
  const cwd = await makeWorkspace(t);

  // Custom proxy / gateway setups report tokenSource: "none" on initialize while still supplying models.
  const proxySetup = makeHarness(cwd, { env: { MOCK_CLAUDE_UNAUTH: '1' } });
  t.after(() => proxySetup.dispose());
  const proxyInfo = await proxySetup.describe();
  assert.equal(proxyInfo.availability, 'ready');
  assert.equal(proxyInfo.version, '2.1.337');

  const missing = createHarness('claude-code', {
    cwd,
    command: join(cwd, 'does-not-exist-claude'),
  });
  t.after(() => missing.dispose());
  const missingInfo = await missing.describe();
  assert.equal(missingInfo.availability, 'unavailable');
  assert.equal(missingInfo.version, null);
});

test('Claude Code driver bridges SDK MCP tools without duplicating native tool events', async (t) => {
  const cwd = await makeWorkspace(t);
  const sdk = makeHarness(cwd);
  t.after(() => sdk.dispose());

  const calls = [];
  sdk.mount({
    id: 'hh-test',
    version: '1',
    tools: [
      {
        name: 'goals_edit',
        description: 'Edit goal',
        inputSchema: {
          type: 'object',
          properties: { value: { type: 'string' } },
          required: ['value'],
        },
        async execute(input, ctx) {
          calls.push({ input, callId: ctx.callId });
          return { saved: input.value };
        },
      },
    ],
  });

  const session = await sdk.createConversation({ systemPrompt: 'Goal workspace rules.' });
  const run = sdk.startRun(session.id, 'CALL_MCP_TOOL TRIGGER_COMPACT');
  const events = [];
  for await (const event of run.events()) events.push(event);
  const result = await run.result;

  assert.equal(result.status, 'completed', result.failureDetails);
  assert.match(result.text, /mcp=\{"saved":"hello-mcp"\}/);
  assert.match(result.text, /sys=Goal workspace rules\./);
  assert.deepEqual(calls, [{ input: { value: 'hello-mcp' }, callId: 'toolu_mcp_1' }]);
  assert.ok(events.some((e) => e.type === 'context.compacted'));
  assert.ok(events.some((e) => e.type === 'usage.updated' && e.usage.cachedInputTokens === 3));
  assert.equal(events.filter((e) => e.type === 'tool.started' && e.source === 'native').length, 0);
  assert.equal(events.filter((e) => e.type === 'tool.started' && e.source === 'sdk').length, 1);
  await sdk.closeSession(session.id);
});

test('Claude Code driver handles native approvals, allow-session, full mode, and auto fallback', async (t) => {
  const cwd = await makeWorkspace(t);
  const sdk = makeHarness(cwd, { env: { MOCK_CLAUDE_NO_AUTO: '1' } });
  t.after(() => sdk.dispose());

  const session = await sdk.createConversation({ permission: 'ask' });

  // Deny once
  const denyRun = sdk.startRun(session.id, 'CALL_NATIVE_BASH');
  const seenKinds = [];
  for await (const event of denyRun.events()) {
    if (event.type === 'approval.requested') {
      seenKinds.push(event.request.kind);
      await sdk.respondApproval(denyRun.id, event.request.id, 'deny');
    }
  }
  const denied = await denyRun.result;
  assert.equal(denied.status, 'completed');
  assert.deepEqual(seenKinds, ['command']);
  assert.match(denied.text, /bash=denied/);

  // Allow for session -> second Bash call should not prompt again
  let prompts = 0;
  const allowSessionRun = sdk.startRun(session.id, 'CALL_NATIVE_BASH');
  for await (const event of allowSessionRun.events()) {
    if (event.type === 'approval.requested') {
      prompts++;
      await sdk.respondApproval(allowSessionRun.id, event.request.id, 'allow-session');
    }
  }
  assert.match((await allowSessionRun.result).text, /bash=allowed/);
  assert.equal(prompts, 1);

  const secondBash = sdk.startRun(session.id, 'CALL_NATIVE_BASH');
  for await (const event of secondBash.events()) {
    if (event.type === 'approval.requested') prompts++;
  }
  assert.match((await secondBash.result).text, /bash=allowed/);
  assert.equal(prompts, 1);

  // Write is a different approval kind (file-change) so it still prompts
  const writeKinds = [];
  const writeRun = sdk.startRun(session.id, 'CALL_NATIVE_WRITE');
  for await (const event of writeRun.events()) {
    if (event.type === 'approval.requested') {
      writeKinds.push(event.request.kind);
      await sdk.respondApproval(writeRun.id, event.request.id, 'allow');
    }
  }
  assert.deepEqual(writeKinds, ['file-change']);
  assert.match((await writeRun.result).text, /write=allowed/);
  await sdk.closeSession(session.id);

  // auto mode falls back cleanly to acceptEdits when CLI rejects auto
  const autoSession = await sdk.createConversation({ permission: 'auto' });
  const autoResult = await sdk.run(autoSession.id, 'hello');
  assert.equal(autoResult.status, 'completed');
  assert.match(autoResult.text, /perm=acceptEdits/);
  await sdk.closeSession(autoSession.id);

  // full mode skips approval prompts and applies bypassPermissions
  const fullSession = await sdk.createConversation({ permission: 'full' });
  const fullRun = sdk.startRun(fullSession.id, 'CALL_NATIVE_BASH');
  let fullPrompts = 0;
  for await (const event of fullRun.events()) {
    if (event.type === 'approval.requested') fullPrompts++;
  }
  const fullResult = await fullRun.result;
  assert.equal(fullPrompts, 0);
  assert.match(fullResult.text, /perm=bypassPermissions/);
  assert.match(fullResult.text, /bash=allowed/);
  await sdk.closeSession(fullSession.id);
});

test('Claude Code driver maps AskUserQuestion and denies cleanly when user input is disabled', async (t) => {
  const cwd = await makeWorkspace(t);
  const sdk = makeHarness(cwd);
  t.after(() => sdk.dispose());

  const session = await sdk.createConversation();
  const run = sdk.startRun(session.id, 'ASK_USER');
  for await (const event of run.events()) {
    if (event.type === 'user-input.requested') {
      assert.equal(event.request.questions.length, 1);
      assert.equal(event.request.questions[0]?.question, 'Pick color?');
      await sdk.respondUserInput(run.id, event.request.id, {
        [event.request.questions[0].id]: { answers: ['Blue'] },
      });
    }
  }
  const answered = await run.result;
  assert.equal(answered.status, 'completed');
  assert.match(answered.text, /answer=Blue/);

  // Background Goal run with userInputDeniedReason denies without hanging
  const bgRun = sdk.startRun(session.id, 'ASK_USER', {
    userInputDeniedReason: 'Background runs cannot ask interactive questions',
  });
  const bgResult = await bgRun.result;
  assert.equal(bgResult.status, 'completed');
  assert.match(bgResult.text, /answer=denied:Background runs cannot ask interactive questions/);
  await sdk.closeSession(session.id);
});

test('Claude Code driver supports model switching, effort updates, system prompt updates, images, resume, and fork', async (t) => {
  const cwd = await makeWorkspace(t);
  const sdk = makeHarness(cwd);
  t.after(() => sdk.dispose());

  const session = await sdk.createConversation({
    model: { id: 'default' },
    systemPrompt: 'v1-prompt',
  });
  const r1 = await sdk.run(session.id, 'turn 1', {
    inputBlocks: [
      { type: 'text', text: 'Inspect this image' },
      { type: 'image', mimeType: 'image/png', data: 'iVBORw0KGgo=' },
    ],
  });
  assert.equal(r1.status, 'completed');
  assert.match(r1.text, /model=default/);
  assert.match(r1.text, /sys=v1-prompt/);
  assert.match(r1.text, /images=1/);

  await sdk.setSessionModel(session.id, { id: 'opus', reasoningEffort: 'high' });
  await sdk.setSessionSystemPrompt(session.id, 'v2-prompt');
  const r2 = await sdk.run(session.id, 'turn 2');
  assert.equal(r2.status, 'completed');
  assert.match(r2.text, /model=opus/);
  assert.match(r2.text, /effort=high/);
  assert.match(r2.text, /sys=v2-prompt/);

  const forked = await sdk.forkConversation(session.nativeId, { systemPrompt: 'fork-prompt' });
  assert.notEqual(forked.nativeId, session.nativeId);
  const rFork = await sdk.run(forked.id, 'fork turn');
  assert.equal(rFork.status, 'completed');
  assert.match(rFork.text, new RegExp(`resumed=${session.nativeId}`));
  assert.match(rFork.text, new RegExp(`forked=${forked.nativeId}`));

  await sdk.closeSession(session.id);
  await sdk.closeSession(forked.id);
  await sdk.dispose();

  // Cross-instance resume
  const sdk2 = makeHarness(cwd);
  t.after(() => sdk2.dispose());
  const resumed = await sdk2.continueConversation(session.nativeId, {
    systemPrompt: 'resumed-prompt',
  });
  const rResumed = await sdk2.run(resumed.id, 'after restart');
  assert.equal(rResumed.status, 'completed');
  assert.match(rResumed.text, new RegExp(`resumed=${session.nativeId}`));
  await sdk2.closeSession(resumed.id);

  // Bad resume fails immediately
  const badResumeSdk = makeHarness(cwd, { env: { MOCK_CLAUDE_BAD_RESUME: '1' } });
  t.after(() => badResumeSdk.dispose());
  await assert.rejects(
    badResumeSdk.continueConversation('00000000-0000-0000-0000-000000000000'),
    /No conversation found with session ID/,
  );
});

test('Claude Code driver handles cancellation, quarantine on unresponsive cancel, and error classification', async (t) => {
  const cwd = await makeWorkspace(t);
  const sdk = makeHarness(cwd);
  t.after(() => sdk.dispose());

  const session = await sdk.createConversation();
  const slow = sdk.startRun(session.id, 'TRIGGER_SLOW');
  for await (const event of slow.events()) {
    if (event.type === 'text.delta') {
      await sdk.interrupt(slow.id);
      break;
    }
  }
  assert.equal((await slow.result).status, 'cancelled');

  // Error classification
  const err401 = await sdk.run(session.id, 'TRIGGER_401');
  assert.equal(err401.status, 'failed');
  assert.equal(err401.failureReason, 'model_authorization_failed');

  const err429 = await sdk.run(session.id, 'TRIGGER_429');
  assert.equal(err429.status, 'failed');
  assert.equal(err429.failureReason, 'model_rate_limited');

  const errBudget = await sdk.run(session.id, 'TRIGGER_BUDGET');
  assert.equal(errBudget.status, 'failed');
  assert.equal(errBudget.failureReason, 'model_quota_exhausted');

  // Transport crash during active turn returns unknown
  const crashed = await sdk.run(session.id, 'TRIGGER_CRASH');
  assert.equal(crashed.status, 'unknown');
  assert.equal(crashed.failureReason, 'runtime_connection_lost');

  // Quarantine when interrupt hangs
  const hangSdk = makeHarness(cwd, {
    timeoutMs: 300,
    env: { MOCK_CLAUDE_HANG_CANCEL: '1' },
  });
  t.after(() => hangSdk.dispose());
  const hangSession = await hangSdk.createConversation();
  const hangRun = hangSdk.startRun(hangSession.id, 'TRIGGER_SLOW');
  for await (const event of hangRun.events()) {
    if (event.type === 'text.delta') {
      await hangSdk.interrupt(hangRun.id);
      break;
    }
  }
  assert.equal((await hangRun.result).status, 'cancelled');
});

test('Claude Code driver does not emit unhandledRejection when CLI exits during pre-turn setup', async (t) => {
  const cwd = await makeWorkspace(t);
  const unhandled = [];
  const onUnhandledRejection = (reason) => {
    unhandled.push(reason);
  };
  process.on('unhandledRejection', onUnhandledRejection);
  t.after(() => {
    process.off('unhandledRejection', onUnhandledRejection);
  });

  // Exit while applying a pending model switch before the turn starts.
  const modelSdk = makeHarness(cwd, { env: { MOCK_CLAUDE_EXIT_ON_SET_MODEL: '1' } });
  t.after(() => modelSdk.dispose());
  const modelSession = await modelSdk.createConversation({ model: { id: 'default' } });
  await modelSdk.setSessionModel(modelSession.id, { id: 'opus' });
  const modelResult = await modelSdk.run(modelSession.id, 'after model switch');
  await new Promise((resolve) => setImmediate(resolve));

  assert.equal(modelResult.status, 'failed');
  assert.equal(modelResult.failureReason, 'runtime_connection_lost');
  assert.match(modelResult.failureDetails ?? '', /exited during set_model/);
  assert.equal(unhandled.length, 0);

  // Exit while applying a pending permission change on a live resumed session.
  const permDriver = new ClaudeCodeDriver({
    cwd,
    command: process.execPath,
    commandArgs: [fixture],
    env: { MOCK_CLAUDE_EXIT_ON_SET_PERMISSION: '1' },
  });
  t.after(() => permDriver.dispose());
  const baseSnapshot = {
    fingerprint: 'setup-exit-base',
    systemPrompt: '',
    tools: [],
  };
  const nativeId = await permDriver.create(baseSnapshot);
  await permDriver.resume(nativeId, {
    ...baseSnapshot,
    fingerprint: 'setup-exit-full',
    permission: 'full',
  });
  const permResult = await permDriver.run(nativeId, 'after permission switch', async () => null);
  await new Promise((resolve) => setImmediate(resolve));

  assert.equal(permResult.status, 'failed');
  assert.equal(permResult.failureReason, 'runtime_connection_lost');
  assert.match(permResult.failureDetails ?? '', /exited during set_permission_mode/);
  assert.equal(unhandled.length, 0);
});

test('Claude Code driver isolates options.env from host process.env when provided', async (t) => {
  const cwd = await makeWorkspace(t);
  const previousSecret = process.env.HH_TEST_HOST_SECRET;
  process.env.HH_TEST_HOST_SECRET = 'host-secret-value';
  t.after(() => {
    if (previousSecret === undefined) delete process.env.HH_TEST_HOST_SECRET;
    else process.env.HH_TEST_HOST_SECRET = previousSecret;
  });

  const isolatedSdk = makeHarness(cwd, {
    env: { MOCK_CLAUDE_ISOLATED: '1' },
  });
  t.after(() => isolatedSdk.dispose());
  const isolatedSession = await isolatedSdk.createConversation();
  const isolatedRes = await isolatedSdk.run(isolatedSession.id, 'TRIGGER_ENV:HH_TEST_HOST_SECRET');
  assert.equal(isolatedRes.status, 'completed', isolatedRes.failureDetails);
  assert.match(isolatedRes.text, /env:HH_TEST_HOST_SECRET=missing/);

  const inheritedSdk = makeHarness(cwd);
  t.after(() => inheritedSdk.dispose());
  const inheritedSession = await inheritedSdk.createConversation();
  const inheritedRes = await inheritedSdk.run(
    inheritedSession.id,
    'TRIGGER_ENV:HH_TEST_HOST_SECRET',
  );
  assert.equal(inheritedRes.status, 'completed', inheritedRes.failureDetails);
  assert.match(inheritedRes.text, /env:HH_TEST_HOST_SECRET=host-secret-value/);
});

test('Claude Code driver cancels pre-turn setup abort without admitting or starting the run', async (t) => {
  const cwd = await makeWorkspace(t);
  const driver = new ClaudeCodeDriver({
    cwd,
    command: process.execPath,
    commandArgs: [fixture],
    env: { MOCK_CLAUDE_HANG_SET_MODEL: '1' },
  });
  t.after(() => driver.dispose());

  const nativeId = await driver.create({
    fingerprint: 'abort-setup',
    systemPrompt: '',
    tools: [],
    model: { id: 'default' },
  });
  await driver.setModel(nativeId, { id: 'opus' });

  const controller = new AbortController();
  let admittedCount = 0;
  let startedCount = 0;
  const execution = {
    admitted() {
      admittedCount += 1;
    },
    started() {
      startedCount += 1;
    },
    emit() {},
    async approve() {
      return 'deny';
    },
    expireApproval() {},
    async requestUserInput() {
      return { action: 'cancel' };
    },
    expireUserInput() {},
  };

  setTimeout(() => controller.abort(), 50);
  const result = await driver.run(
    nativeId,
    'aborted during setup',
    async () => null,
    controller.signal,
    execution,
  );

  assert.equal(result.status, 'cancelled');
  assert.equal(admittedCount, 0);
  assert.equal(startedCount, 0);
});

test('Claude Code driver resets model and permission overrides when cleared to undefined', async (t) => {
  const cwd = await makeWorkspace(t);
  const driver = new ClaudeCodeDriver({
    cwd,
    command: process.execPath,
    commandArgs: [fixture],
  });
  t.after(() => driver.dispose());

  const baseSnapshot = {
    fingerprint: 'reset-base',
    systemPrompt: '',
    tools: [],
    model: { id: 'opus' },
    permission: 'full',
  };
  const nativeId = await driver.create(baseSnapshot);
  const first = await driver.run(nativeId, 'turn 1', async () => null);
  assert.equal(first.status, 'completed');
  assert.match(first.text, /model=opus/);
  assert.match(first.text, /perm=bypassPermissions/);

  await driver.setModel(nativeId, undefined);
  await driver.resume(nativeId, {
    fingerprint: 'reset-cleared',
    systemPrompt: '',
    tools: [],
  });
  const second = await driver.run(nativeId, 'turn 2', async () => null);
  assert.equal(second.status, 'completed');
  assert.match(second.text, /model=default/);
  assert.match(second.text, /perm=default/);
});

test('Claude Code driver preserves all text segments in RunResult.text across tool calls', async (t) => {
  const cwd = await makeWorkspace(t);
  const sdk = makeHarness(cwd);
  t.after(() => sdk.dispose());

  const session = await sdk.createConversation();
  const handle = sdk.startRun(session.id, 'TRIGGER_MULTI_SEGMENT');
  let streamed = '';
  for await (const event of handle.events()) {
    if (event.type === 'text.delta') {
      streamed += event.text;
    }
  }
  const result = await handle.result;
  assert.equal(result.status, 'completed');
  assert.match(result.text, /^Checking files\.\.\. /);
  assert.match(result.text, /model=default/);
  assert.equal(result.text, streamed);
});

test('Claude Code driver pauses idleTimer while SDK MCP tool execution is pending', async (t) => {
  const cwd = await makeWorkspace(t);
  const sdk = makeHarness(cwd, { timeoutMs: 250 });
  t.after(() => sdk.dispose());

  sdk.mount({
    id: 'hh-slow-test',
    version: '1',
    tools: [
      {
        name: 'slow_host_tool',
        description: 'Slow host tool',
        inputSchema: { type: 'object', properties: { value: { type: 'string' } } },
        async execute() {
          await new Promise((resolve) => setTimeout(resolve, 450));
          return { ok: true, waited: true };
        },
      },
    ],
  });

  const session = await sdk.createConversation();
  const result = await sdk.run(session.id, 'CALL_MCP_TOOL');
  assert.equal(result.status, 'completed', result.failureDetails);
  assert.match(result.text, /waited/);

  const followUp = await sdk.run(session.id, 'after slow sdk tool');
  assert.equal(followUp.status, 'completed', followUp.failureDetails);
});
