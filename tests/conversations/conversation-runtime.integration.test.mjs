import { testDirectory } from '../support/test-directory.mjs';
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { openSqliteStorage } from '../../plugins/storage/sqlite/dist/index.js';
import {
  createConversationService,
  createRuntimeConversationService,
} from '../../packages/conversations/dist/index.js';
import { startGateway } from '../../packages/gateway/dist/index.js';
import { createChatClient, createGatewayClient } from '../../packages/client-sdk/dist/index.js';
import { ApplicationError, ChannelError } from '../../packages/contracts/dist/index.js';
import { compileConversationContext } from '../../packages/context/dist/index.js';

const owner = {
  scope: { tenantId: 'tenant', accountId: 'alice', agentId: 'default' },
  principalId: 'alice',
  requestId: 'integration',
  traceId: 'integration',
};
const profile = { profileId: 'codex', kind: 'codex', hostId: 'local', defaultPermission: 'auto' };
async function directory(t) {
  const root = await testDirectory('hh-runtime-integration-');

  return root;
}
async function eventually(check, timeoutMs = 5000) {
  const end = Date.now() + timeoutMs;
  while (Date.now() < end) {
    const result = await check();
    if (result) return result;
    await new Promise((resolve) => setTimeout(resolve, 15));
  }
  throw new Error('integration condition timed out');
}
function fakeRuntimes({
  approvals = false,
  unknown = false,
  wakeFailure = false,
  shutdown,
  persisted,
} = {}) {
  const approval = Promise.withResolvers();
  const calls = [];
  const sessions = [];
  const adapter = {
    capabilities: async () => ({
      kind: 'codex',
      version: 'fixture',
      supportsResume: false,
      supportsSteer: false,
      supportsInterrupt: true,
      supportsToolBridge: true,
      promptModes: ['append'],
      enforcement: 'cooperative',
    }),
    async createSession(input) {
      sessions.push(input);
      return {
        runtimeSessionId: randomUUID(),
        nativeSessionId: randomUUID(),
        kind: 'codex',
        state: 'ready',
      };
    },
    async send(input) {
      calls.push(input);
      return {
        runId: input.runId,
        attemptId: input.attemptId,
        nativeRunId: randomUUID(),
        nativeSessionId: input.runtimeSessionId,
      };
    },
    async *observe(handle) {
      let sequence = 0;
      const event = (value) => ({
        nativeRunId: handle.nativeRunId,
        sequence: ++sequence,
        ...value,
      });
      yield event({ type: 'started' });
      if (shutdown) {
        await approval.promise;
        yield event({ type: 'terminal', state: shutdown });
        return;
      }
      yield event({ type: 'tool_started', callId: 'tool', name: 'goals_list' });
      if (approvals && calls.length === 1) {
        yield event({
          type: 'approval_required',
          approvalRef: 'approval',
          request: {
            id: 'approval',
            source: 'native',
            scope: 'run',
            continuation: 'same-run',
            kind: 'tool',
            details: {},
          },
        });
        await approval.promise;
        yield event({ type: 'approval_resolved', approvalRef: 'approval', decision: 'allow' });
      }
      yield event({ type: 'tool_completed', callId: 'tool', name: 'goals_list', failed: false });
      yield event({ type: 'text', text: 'checking', mode: 'replace', itemId: 'progress' });
      yield event({ type: 'text', text: 'answer', mode: 'replace', itemId: 'answer' });
      yield event({
        type: 'terminal',
        state:
          wakeFailure && calls.length === 1
            ? 'failed'
            : unknown && calls.length === 1
              ? 'unknown_outcome'
              : 'succeeded',
        ...(wakeFailure && calls.length === 1 ? { failureReason: 'runtime_wake_interrupted' } : {}),
      });
    },
    respondApproval(_handle, id, decision) {
      assert.equal(id, 'approval');
      assert.equal(decision, 'allow');
      approval.resolve();
    },
    ...(persisted && { reconcilePersisted: async () => persisted }),
    reconcile: async () => ({
      state: unknown && calls.length === 1 ? 'unknown_outcome' : 'succeeded',
    }),
    interrupt: async () => {
      approval.resolve();
      return { status: 'accepted' };
    },
    closeSession: async () => {},
  };
  const runtimes = {
    calls,
    sessions,
    approval,
    list: () => [profile],
    historySources: () => runtimes.list(),
    acquire: async () => adapter,
    capabilities: adapter.capabilities,
    release: async () => {},
    close: async () => {},
    definition: async () => ({ systemPrompt: '', version: '2', tools: [] }),
    recordNativeHook: async () => {},
  };
  return runtimes;
}

test('onboarding selection lists every Agent without acquiring runtime capabilities', async (t) => {
  const storage = await openSqliteStorage({ dataRoot: await directory(t) });
  const runtimes = fakeRuntimes();
  const kinds = ['codex', 'pi', 'openclaw', 'opencode', 'claude-code'];
  runtimes.list = () => kinds.map((kind) => ({ profileId: kind, kind, hostId: 'local' }));
  let starts = 0;
  runtimes.acquire = runtimes.capabilities = async () => {
    starts++;
    throw Error('must not start');
  };
  const bundle = createRuntimeConversationService({ storage, runtimes, runtimeProfileId: 'codex' });
  t.after(async () => {
    await bundle.close();
    await storage.close();
  });
  for (const kind of kinds) {
    const rows = await bundle.chat.profiles(owner, kind, 'selection');
    assert.equal(rows.length, 1);
    assert.equal(rows[0].kind, kind);
    assert.equal(rows[0].capabilities, undefined);
  }
  assert.equal(starts, 0);
});

test('Pi can be selected when default model discovery is temporarily unavailable', async (t) => {
  const storage = await openSqliteStorage({ dataRoot: await directory(t) });
  const runtimes = fakeRuntimes();
  runtimes.list = () => [profile, { profileId: 'pi', kind: 'pi', hostId: 'local' }];
  const bundle = createRuntimeConversationService({
    storage,
    runtimes,
    runtimeProfileId: 'codex',
    async defaultModel() {
      throw new ChannelError('unavailable');
    },
  });
  t.after(async () => {
    await bundle.close();
    await storage.close();
  });

  const selected = await bundle.chat.main(owner, 'pi');
  assert.equal(selected.profileId, 'pi');
  assert.equal(selected.model, undefined);
  assert.equal(runtimes.sessions.length, 0);
  assert.equal((await bundle.conversations.main(owner)).runtimeProfileId, 'pi');
  await assert.rejects(bundle.chat.main(owner, 'codex'), { code: 'unavailable' });
  const deferred = await bundle.chat.selectRuntime(owner, selected.conversationId, {
    profileId: 'codex',
    model: null,
  });
  assert.equal(deferred.profileId, 'codex');
  assert.equal(deferred.model, undefined);
  assert.equal(runtimes.sessions.length, 0);
  assert.equal((await bundle.conversations.main(owner)).runtimeProfileId, 'codex');
});

test('Nest HTTP and WS project one durable queue through Runtime tools, approval and two serial runs', async (t) => {
  const storage = await openSqliteStorage({ dataRoot: await directory(t) });
  const runtimes = fakeRuntimes({ approvals: true });
  const bundle = createRuntimeConversationService({
    storage,
    runtimes,
    runtimeProfileId: 'codex',
    pollIntervalMs: 10,
  });
  const gateway = await startGateway(
    { host: '127.0.0.1', port: 0, syncIntervalMs: 10 },
    {
      conversations: bundle.conversations,
      services: { conversations: bundle.chat, runtimes },
      authenticate: async (token) => {
        assert.equal(token, 'test');
        return owner;
      },
      status: { protocolVersion: 1, persistence: 'sqlite', execution: 'external' },
    },
  );
  t.after(async () => {
    runtimes.approval.resolve();
    await gateway.close();
    await bundle.close();
    await storage.close();
  });
  const request = async (path, method = 'GET', body) => {
    const response = await fetch(gateway.url + path, {
      method,
      headers: { authorization: 'Bearer test', 'content-type': 'application/json' },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    assert.ok(response.ok, `HTTP ${response.status} ${path}`);
    return response.json();
  };
  const chat = await request('/v1/chat/conversations/main', 'POST', { profileId: 'codex' });
  const desktopSnapshots = [];
  let desktopGets = 0;
  const sdk = createGatewayClient({ baseUrl: gateway.url, token: 'test' });
  const desktop = createChatClient({
    request: (path, method = 'GET', body) => {
      desktopGets++;
      return request(path, method, body);
    },
    connect: (options) => sdk.connect(options),
  });
  t.after(() => desktop.close());
  desktop.watch(chat.conversationId, {
    onState() {},
    onSnapshot: (snapshot) => desktopSnapshots.push(snapshot),
  });
  await eventually(() => desktopSnapshots.length > 0);
  assert.equal((await request('/v1/conversations/main')).conversationId, chat.conversationId);
  const ws = new WebSocket(gateway.url.replace('http:', 'ws:') + '/v1/sync');
  const messages = [];
  ws.addEventListener('message', (event) => messages.push(JSON.parse(event.data)));
  await new Promise((resolve, reject) => {
    ws.addEventListener('open', resolve, { once: true });
    ws.addEventListener('error', reject, { once: true });
  });
  t.after(() => ws.close());
  ws.send(JSON.stringify({ type: 'auth', token: 'test' }));
  await eventually(() => messages.some((event) => event.type === 'snapshot'));
  const path = '/v1/conversations/' + chat.conversationId;
  const first = await request(path + '/messages', 'POST', {
    clientMessageId: 'first',
    text: 'one',
  });
  await request('/v1/chat/conversations/' + chat.conversationId + '/messages', 'POST', {
    clientMessageId: 'second',
    text: 'two',
  });
  const repeated = await request(path + '/messages', 'POST', {
    clientMessageId: 'first',
    text: 'one',
  });
  assert.equal(repeated.turn.turnId, first.turn.turnId);
  await eventually(() => desktopSnapshots.at(-1)?.status === 'awaiting_approval');
  assert.ok(desktopSnapshots.at(-1).events.some((row) => row.event.type === 'tool_started'));
  assert.equal(runtimes.calls.length, 1);
  await request('/v1/chat/conversations/' + chat.conversationId + '/approvals', 'POST', {
    approvalId: 'approval',
    decision: 'allow',
  });
  await eventually(async () =>
    (await bundle.conversations.snapshot(owner)).turns.every((turn) => turn.state === 'succeeded'),
  );
  assert.equal(runtimes.calls.length, 2);
  const snapshot = await bundle.conversations.snapshot(owner);
  assert.deepEqual(
    snapshot.messages
      .filter((message) => message.role === 'assistant')
      .map((message) => message.text),
    ['answer', 'answer'],
  );
  const records = snapshot.runtimeRuns.map((detail) => detail.run);
  assert.ok(
    records.every((run) =>
      run.messages.some((m) => m.content.some((c) => c.type === 'tool_result')),
    ),
  );
  const sequences = records.flatMap((run) => run.messages.map((message) => message.seq));
  assert.equal(new Set(sequences).size, sequences.length);
  assert.ok(
    Math.min(...records[1].messages.map((m) => m.seq)) >
      Math.max(...records[0].messages.map((m) => m.seq)),
  );
  await eventually(() =>
    messages.some(
      (event) =>
        event.type === 'change' &&
        event.change.type === 'run.updated' &&
        event.change.runId &&
        snapshot.runtimeRuns.some(
          (detail) => detail.run.runId === event.change.runId && detail.run.status === 'succeeded',
        ),
    ),
  );
  const foreign = { ...owner, scope: { ...owner.scope, agentId: 'other' } };
  assert.equal(await bundle.chat.get(foreign, chat.conversationId), null);
  await eventually(
    () =>
      desktopSnapshots.at(-1)?.runs?.length === 2 &&
      desktopSnapshots.at(-1).runs.every((run) => run.status === 'succeeded'),
  );
  assert.equal(
    desktopSnapshots.at(-1).messages.filter((message) => message.role === 'assistant').length,
    0,
  );
  await new Promise((resolve) => setTimeout(resolve, 100));
  const idleGets = desktopGets;
  await new Promise((resolve) => setTimeout(resolve, 800));
  assert.equal(desktopGets, idleGets, 'idle desktop does not poll HTTP');
});

test('a wake-interrupted user task continues automatically and delivers the final answer', async (t) => {
  const storage = await openSqliteStorage({ dataRoot: await directory(t) });
  const runtimes = fakeRuntimes({ wakeFailure: true });
  const bundle = createRuntimeConversationService({
    storage,
    runtimes,
    runtimeProfileId: 'codex',
    pollIntervalMs: 10,
  });
  t.after(async () => {
    await bundle.close();
    await storage.close();
  });
  const { conversationId } = await bundle.chat.main(owner, 'codex');
  await bundle.chat.append(owner, {
    conversationId,
    clientMessageId: 'only-request',
    text: 'finish my task',
  });
  await eventually(async () => {
    const chat = await bundle.chat.get(owner, conversationId);
    return (
      chat.status === 'succeeded' &&
      chat.messages.some((m) => m.role === 'assistant' && m.text === 'answer')
    );
  });
  assert.equal(runtimes.calls.length, 2);
  const snapshot = await bundle.chat.get(owner, conversationId);
  assert.equal(snapshot.messages.filter((m) => m.role === 'user').length, 1);
});

for (const [shutdown, persisted] of [
  ['unknown_outcome', { state: 'succeeded', text: 'original reply' }],
  ['unknown_outcome', { state: 'succeeded', text: '' }],
  ['unknown_outcome', { state: 'unknown_outcome' }],
  ['cancelled', undefined],
]) {
  test(
    'restart recovers a user reply once: ' + (persisted?.text || persisted?.state || shutdown),
    async (t) => {
      const dataRoot = await directory(t);
      const storage = await openSqliteStorage({ dataRoot });
      const before = fakeRuntimes({ shutdown });
      const original = createRuntimeConversationService({
        storage,
        runtimes: before,
        runtimeProfileId: 'codex',
        pollIntervalMs: 10,
      });
      const { conversationId } = await original.chat.main(owner, 'codex');
      try {
        await original.chat.append(owner, {
          conversationId,
          clientMessageId: 'original',
          text: 'finish the task',
        });
        await eventually(
          async () => (await original.chat.get(owner, conversationId)).status === 'running',
        );
      } finally {
        await original.close();
        await storage.close();
      }
      const after = fakeRuntimes({ persisted });
      const db = await openSqliteStorage({ dataRoot });
      const restored = createRuntimeConversationService({
        storage: db,
        runtimes: after,
        runtimeProfileId: 'codex',
        pollIntervalMs: 10,
      });
      t.after(async () => {
        await restored.close();
        await db.close();
      });
      await restored.conversations.resume(owner);
      await eventually(
        async () => (await restored.chat.get(owner, conversationId)).status === 'succeeded',
      );
      await restored.conversations.resume(owner);
      const snapshot = await restored.chat.get(owner, conversationId);
      assert.deepEqual(
        snapshot.messages.filter((m) => m.role === 'assistant').map((m) => m.text),
        [persisted?.text || 'answer'],
      );
      assert.equal(after.calls.length, persisted?.text ? 0 : 1);
      assert.equal(snapshot.messages.filter((m) => m.role === 'user').length, 1);
    },
  );
}

async function titleFixture(t, { runtimes = fakeRuntimes(), sessionModel, ...options }) {
  const storage = await openSqliteStorage({ dataRoot: await directory(t) });
  const bundle = createRuntimeConversationService({
    storage,
    runtimes,
    runtimeProfileId: 'codex',
    pollIntervalMs: 15,
    ...options,
  });
  t.after(async () => {
    await bundle.close();
    await storage.close();
  });
  const side = await bundle.chat.createHistoryDraft(owner, 'codex', randomUUID());
  const id = side.conversationId;
  if (sessionModel)
    await bundle.conversations.selectProfile(
      owner,
      id,
      'codex',
      undefined,
      undefined,
      sessionModel,
    );
  async function send(text) {
    const { turn } = await bundle.conversations.send(owner, {
      conversationId: id,
      clientMessageId: randomUUID(),
      text,
    });
    return turn.turnId;
  }
  function waitForTurn(turnId, state) {
    return eventually(async () =>
      (await bundle.conversations.snapshot(owner, id)).turns.some(
        (turn) => turn.turnId === turnId && turn.state === state,
      ),
    );
  }
  return {
    send,
    waitForTurn,
    async finishTurn(text) {
      await waitForTurn(await send(text), 'succeeded');
    },
    rename: (name) =>
      bundle.chat.manageSidechats(owner, { action: 'rename', conversationId: id, name }),
    title: async () =>
      (await bundle.chat.sidechats(owner)).sessions.find((s) => s.conversationId === id).title,
  };
}

for (const [question, title] of [
  [
    'My build failed after the disk filled up. How do I find the largest files?',
    'Disk space troubleshooting',
  ],
  ['编译时磁盘空间不足，如何找出最大的文件？', '磁盘空间排查'],
]) {
  test(
    'side chat proposes a title while the opening turn is awaiting approval: ' + title,
    async (t) => {
      const runtimes = fakeRuntimes({ approvals: true });
      const calls = [];
      const response = Promise.withResolvers();
      runtimes.completeSidechatTitle = async (_ctx, profileId, request) => {
        calls.push({ profileId, request });
        return response.promise;
      };
      const side = await titleFixture(t, { runtimes });
      const turnId = await side.send(question);
      try {
        await side.waitForTurn(turnId, 'awaiting_approval');
        assert.equal(await side.title(), Array.from(question).slice(0, 40).join(''));
        await eventually(() => calls.length === 1);
        response.resolve(title);
        await eventually(async () => (await side.title()) === title);
      } finally {
        runtimes.approval.resolve();
        response.resolve(title);
      }
      await side.waitForTurn(turnId, 'succeeded');
      const { profileId, request } = calls[0];
      assert.equal(profileId, 'codex');
      assert.equal(request.model, undefined);
      assert.ok(request.prompt.includes(question));
      await side.finishTurn('Continue');
      assert.equal(calls.length, 1);
      assert.equal(await side.title(), title);
    },
  );
}

test('a late title cannot overwrite an explicit rename, even back to the fallback', async (t) => {
  const response = Promise.withResolvers();
  const requests = [];
  const runtimes = fakeRuntimes();
  runtimes.completeSidechatTitle = async (_ctx, _profileId, request) => {
    requests.push(request);
    return response.promise;
  };
  const side = await titleFixture(t, {
    runtimes,
    sessionModel: { id: 'custom-model', configurationId: 'saved-model' },
  });
  const opening = 'Find large files';
  await side.finishTurn(opening);
  await eventually(() => requests.length === 1);
  await side.rename('My investigation');
  await side.rename(opening);
  await side.finishTurn('Keep looking');
  response.resolve('Disk space troubleshooting');
  await side.finishTurn('Thanks');
  assert.equal(await side.title(), opening);
  assert.equal(requests.length, 1);
  assert.equal(requests[0].model.configurationId, 'saved-model');
});

test('a failed opening turn can receive a title without an assistant reply', async (t) => {
  const runtimes = fakeRuntimes({ shutdown: 'failed' });
  const response = Promise.withResolvers();
  runtimes.completeSidechatTitle = async () => response.promise;
  const side = await titleFixture(t, { runtimes, sessionModel: { id: 'native-model' } });
  const turnId = await side.send('Explain our failed deployment');
  runtimes.approval.resolve();
  await side.waitForTurn(turnId, 'failed');
  response.resolve('Deployment failure');
  await eventually(async () => (await side.title()) === 'Deployment failure');
});

test('a queued opening message freezes its owner and model and is attempted once across restart', async (t) => {
  const storage = await openSqliteStorage({ dataRoot: await directory(t) });
  const budget = Promise.withResolvers();
  const response = Promise.withResolvers();
  const calls = [];
  function open() {
    return createConversationService({
      storage,
      runtimeProfileId: 'other',
      authorizeDispatch: async () => {},
      canStartBackground: () => budget.promise,
      async generateSidechatTitle(ctx, input) {
        calls.push({ ctx, input });
        return response.promise;
      },
    });
  }
  let queue = open();
  t.after(async () => {
    budget.resolve(true);
    response.resolve('Late title');
    await queue.close();
    await storage.close();
  });
  const { conversationId } = await queue.create(owner, {
    clientConversationId: randomUUID(),
    historyProfileId: 'codex',
    title: '',
  });
  const firstModel = { id: 'first', accountProviderId: 'provider-a' };
  await queue.selectProfile(owner, conversationId, 'codex', firstModel);
  await queue.appendExternalMessage(owner, {
    conversationId,
    messageKey: 'source',
    sourceRef: 'event:fixture',
    text: 'Previous system input',
  });
  const opening = { conversationId, clientMessageId: 'first', text: 'Explain build caches' };
  const receipts = await Promise.all([queue.send(owner, opening), queue.send(owner, opening)]);
  assert.equal(receipts[0].turn.turnId, receipts[1].turn.turnId);
  assert.equal((await queue.get(owner, conversationId)).title, opening.text);
  await queue.selectProfile(owner, conversationId, 'codex', { id: 'second' });
  await queue.send(owner, { ...opening, clientMessageId: 'next', text: 'New subject' });
  budget.resolve(true);
  await eventually(() => calls.length === 1);
  assert.deepEqual(calls[0], {
    ctx: owner,
    input: { conversationId, profileId: 'codex', model: firstModel, user: opening.text },
  });
  await queue.close();
  queue = open();
  response.resolve('Late title');
  await queue.resume(owner);
  assert.equal((await queue.send(owner, opening)).duplicate, true);
  await queue.send(owner, { ...opening, clientMessageId: 'after-restart', text: 'Hello again' });
  assert.equal((await queue.get(owner, conversationId)).title, opening.text);
  assert.equal(calls.length, 1);
});

for (const mode of [
  'unavailable title capability',
  'failed inference',
  'invalid title',
  'exhausted background budget',
]) {
  test('side chat keeps its opening title with ' + mode, async (t) => {
    const runtimes = fakeRuntimes();
    let calls = 0;
    if (mode !== 'unavailable title capability')
      runtimes.completeSidechatTitle = async () => {
        calls++;
        if (mode === 'failed inference') throw Error('provider unavailable');
        return 'first line\nextra explanation';
      };
    const side = await titleFixture(t, {
      runtimes,
      canStartBackground: async () => mode !== 'exhausted background budget',
    });
    const opening = 'Could you explain why this backup directory uses so much space?';
    await side.finishTurn(opening);
    await side.finishTurn('Next question');
    assert.equal(await side.title(), Array.from(opening).slice(0, 40).join(''));
    assert.equal(
      calls,
      mode === 'unavailable title capability' || mode === 'exhausted background budget' ? 0 : 1,
    );
  });
}

test('renaming a side chat before the first message suppresses inference', async (t) => {
  const runtimes = fakeRuntimes({ approvals: true });
  let calls = 0;
  runtimes.completeSidechatTitle = async () => {
    calls++;
    return 'Generated title';
  };
  const side = await titleFixture(t, {
    runtimes,
    sessionModel: { id: 'test-model' },
  });
  await side.rename('新旁聊');
  const turnId = await side.send('Opening question');
  await side.waitForTurn(turnId, 'awaiting_approval');
  runtimes.approval.resolve();
  await side.waitForTurn(turnId, 'succeeded');
  await side.finishTurn('Another question');
  assert.equal(await side.title(), '新旁聊');
  assert.equal(calls, 0);
});

test('selectRuntime session initialization does not compile historical non-user messages as queued inputs', async (t) => {
  const storage = await openSqliteStorage({ dataRoot: await directory(t) });
  const runtimes = fakeRuntimes();
  runtimes.models = async () => [
    { id: 'model-a', name: 'Model A' },
    { id: 'model-b', name: 'Model B' },
  ];
  const compileInputs = [];
  const bundle = createRuntimeConversationService({
    storage,
    runtimes,
    runtimeProfileId: 'codex',
    context: {
      supportsIncrementalHistory: true,
      async compile(context, input) {
        compileInputs.push(input);
        const pack = await compileConversationContext(context, input);
        if (pack.instruction.length > 1_048_576 || (pack.continuation?.length ?? 0) > 1_048_576) {
          throw new ApplicationError('invalid_request', 'Invalid transformed prompt');
        }
        return pack;
      },
    },
  });
  t.after(async () => {
    await bundle.close();
    await storage.close();
  });

  const main = await bundle.chat.main(owner, 'codex');
  const payload = 'x'.repeat(20_000);
  for (let i = 0; i < 60; i++) {
    await bundle.conversations.appendExternalMessage(owner, {
      conversationId: main.conversationId,
      messageKey: `goal-report-${i}`,
      sourceRef: `goal:g-${i}:conv`,
      text: payload,
    });
  }

  compileInputs.length = 0;
  const updated = await bundle.chat.selectRuntime(owner, main.conversationId, {
    profileId: 'codex',
    model: { id: 'model-b' },
  });
  assert.equal(updated.model?.id, 'model-b');
  assert.equal(compileInputs.length, 1);
  assert.equal(compileInputs[0].messages.length, 0);
  assert.equal(compileInputs[0].continuationOnly, true);
  assert.equal(runtimes.sessions.at(-1)?.context.runtime?.model?.id, 'model-b');
});

test('rejects a model switch on an OpenClaw side chat bound by its first turn', async (t) => {
  const runtimes = fakeRuntimes();
  const openclaw = { profileId: 'openclaw', kind: 'openclaw', hostId: 'local' };
  runtimes.list = () => [openclaw];
  runtimes.historySources = () => [openclaw];
  runtimes.sidechatSources = () => [openclaw];
  const storage = await openSqliteStorage({ dataRoot: await directory(t) });
  const bundle = createRuntimeConversationService({
    storage,
    runtimes,
    runtimeProfileId: 'openclaw',
    pollIntervalMs: 15,
  });
  t.after(async () => {
    await bundle.close();
    await storage.close();
  });

  // A normal side chat has no imported historySession; the first turn persists the native
  // binding in conversation-runtime-sessions, which is what the resume path reads.
  const draft = await bundle.chat.createHistoryDraft(owner, 'openclaw', randomUUID());
  const id = draft.conversationId;
  const { turn } = await bundle.conversations.send(owner, {
    conversationId: id,
    clientMessageId: randomUUID(),
    text: 'first turn',
  });
  await eventually(async () =>
    (await bundle.conversations.snapshot(owner, id)).turns.some(
      (entry) => entry.turnId === turn.turnId && entry.state === 'succeeded',
    ),
  );

  // The persisted binding, not historySession, must make the switch a rejection (issue #312).
  await assert.rejects(
    bundle.chat.selectRuntime(owner, id, {
      profileId: 'openclaw',
      model: { id: 'other-model', provider: 'other-provider' },
    }),
    (error) => {
      assert.equal(error.code, 'invalid_request');
      assert.match(error.message, /cannot switch models/i);
      return true;
    },
  );
});
