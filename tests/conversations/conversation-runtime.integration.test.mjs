import { testDirectory } from '../support/test-directory.mjs';
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { mkdir, rm, symlink, writeFile } from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import { openSqliteStorage } from '../../plugins/storage/sqlite/dist/index.js';
import {
  createConversationService,
  createRuntimeConversationService,
} from '../../packages/conversations/dist/index.js';
import { startGateway } from '../../packages/gateway/dist/index.js';
import { createApplicationHandler } from '../../packages/gateway/dist/routes.js';
import {
  chatInlineImagePath,
  createChatClient,
  createGatewayClient,
} from '../../packages/client-sdk/dist/index.js';
import { ApplicationError, ChannelError } from '../../packages/contracts/dist/index.js';
import { assembleRuntime } from '../../apps/runtime-service/dist/bootstrap/runtime.js';
import { withGoalContext } from '../../apps/runtime-service/dist/bootstrap/goals/goal-context.js';
import { withEventContext } from '../../apps/runtime-service/dist/bootstrap/events/event-routing.js';
import { eventSearchTool } from '../../packages/tools/dist/index.js';
import { compileConversationContext } from '../../packages/context/dist/index.js';
import { createHarnessRuntime } from '../../packages/execution/dist/index.js';
import { attachmentMarkdown } from '../../packages/contracts/dist/chat-attachment.js';
import { createAttentionReader } from '../../packages/notifications/dist/index.js';
import { acpReferences } from '../../packages/runtime/dist/index.js';
import { createChatInlineImages } from '../../apps/runtime-service/dist/bootstrap/conversations/chat-inline-images.js';
import {
  createSidechatDispatchToolService,
  createSidechatResultDelivery,
} from '../../apps/runtime-service/dist/bootstrap/conversations/sidechat-dispatch-tools.js';
import { runPluginCommandFromChat } from '../../apps/runtime-service/dist/plugins/install-command.js';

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
  answer = 'answer',
  approvals = false,
  beforeSession,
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
      if (beforeSession) await beforeSession;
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
      yield event({ type: 'text', text: answer, mode: 'replace', itemId: 'answer' });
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

test('a buffered runtime stream yields to the event loop before draining', async (t) => {
  const storage = await openSqliteStorage({ dataRoot: await directory(t) });
  const runtimes = fakeRuntimes();
  const adapter = await runtimes.acquire();
  const sequences = [];
  const checkpoint = Promise.withResolvers();
  adapter.observe = async function* ({ nativeRunId }) {
    yield { nativeRunId, sequence: 1, type: 'started' };
    setImmediate(() => checkpoint.resolve(sequences.length));
    for (let sequence = 2; sequence <= 129; sequence++) {
      yield { nativeRunId, sequence, type: 'text', itemId: 'reply', mode: 'append', text: 'x' };
    }
    yield { nativeRunId, sequence: 130, type: 'terminal', state: 'succeeded' };
  };
  const bundle = createRuntimeConversationService({
    storage,
    runtimes,
    runtimeProfileId: 'codex',
    onRunEvent: (_context, _runId, event) => sequences.push(event.sequence),
  });
  t.after(async () => {
    await bundle.close();
    await storage.close();
  });
  const { conversationId } = await bundle.chat.createHistoryDraft(owner, 'codex', randomUUID());
  await bundle.conversations.send(owner, {
    conversationId,
    text: 'stream',
    clientMessageId: 'stream',
  });
  const processed = await checkpoint.promise;
  await eventually(
    async () => (await bundle.chat.get(owner, conversationId)).status === 'succeeded',
  );
  assert.deepEqual(
    sequences,
    Array.from({ length: 130 }, (_, i) => i + 1),
  );
  assert.ok(processed < 129, 'the entire text backlog ran before the event loop checkpoint');
});

test('live chat shows only the active run while stored tool traces remain complete', async (t) => {
  const storage = await openSqliteStorage({ dataRoot: await directory(t) });
  const runtimes = fakeRuntimes();
  const adapter = await runtimes.acquire();
  const output = 'x'.repeat(16384);
  const result = { rows: [output] };
  const finish = Promise.withResolvers();
  adapter.observe = async function* ({ nativeRunId }) {
    yield { nativeRunId, sequence: 1, type: 'started' };
    const tool = { nativeRunId, callId: 'list', name: 'goals_list' };
    yield { ...tool, sequence: 2, type: 'tool_started' };
    yield { ...tool, sequence: 3, type: 'tool_completed', failed: false, output, result };
    if (runtimes.calls.length === 2) await finish.promise;
    yield { nativeRunId, sequence: 4, type: 'terminal', state: 'succeeded' };
  };
  const bundle = createRuntimeConversationService({
    storage,
    runtimes,
    runtimeProfileId: 'codex',
    pollIntervalMs: 10,
  });
  t.after(async () => {
    finish.resolve();
    await bundle.close();
    await storage.close();
  });
  const { conversationId } = await bundle.chat.main(owner, 'codex');
  const send = (text) => bundle.chat.append(owner, { conversationId, text, clientMessageId: text });
  await send('first');
  const first = await eventually(async () => {
    const chat = await bundle.chat.get(owner, conversationId);
    return chat.status === 'succeeded' && chat;
  });
  await send('second');
  const active = await eventually(async () => {
    const chat = await bundle.chat.get(owner, conversationId);
    return (
      chat.status === 'running' &&
      chat.events.some(
        ({ runId, event }) => runId === chat.runId && event.type === 'tool_completed',
      ) &&
      chat
    );
  });
  assert.notEqual(active.runId, first.runId);
  assert.ok(active.events.every(({ runId }) => runId === active.runId));
  const step = active.events.find(({ event }) => event.type === 'tool_completed').event;
  assert.ok(!('result' in step));
  assert.ok(step.output.length <= 512);
  const stored = await bundle.conversations.snapshot(owner, conversationId);
  assert.equal(stored.runtimeRuns.length, 2);
  for (const detail of stored.runtimeRuns) {
    const event = detail.events.find((e) => e.type === 'tool_completed');
    assert.equal(event.output, output);
    assert.deepEqual(event.result, result);
    const trace = await bundle.chat.run(owner, conversationId, detail.run.runId);
    const part = trace.messages.flatMap((m) => m.content).find((c) => c.type === 'tool_result');
    assert.equal(part.content, output);
    assert.deepEqual(part.result, result);
  }
});

test('inline images are bound to the visible assistant message and its original run', async (t) => {
  const dataRoot = await directory(t);
  const workspace = join(dataRoot, 'workspace');
  const codexHome = join(dataRoot, 'codex');
  const storage = await openSqliteStorage({ dataRoot });
  const runtimes = fakeRuntimes();
  const options = {
    storage,
    runtimes,
    runtimeProfileId: 'codex',
    pollIntervalMs: 10,
    context: {
      async compile(context, input) {
        return { ...(await compileConversationContext(context, input)), artifactRoot: workspace };
      },
    },
  };
  let bundle = createRuntimeConversationService(options);
  t.after(async () => {
    await bundle.close();
    await storage.close();
  });
  const { conversationId } = await bundle.chat.main(owner, 'codex');
  const user = await bundle.chat.append(
    owner,
    {
      conversationId,
      clientMessageId: 'test-images',
      text: '![request](file:///workspace/diagram.png)',
    },
    'receipt',
  );
  const snapshot = await eventually(async () => {
    const state = await bundle.chat.get(owner, conversationId);
    return state.status === 'succeeded' && state;
  });
  const generated = join(codexHome, 'generated_images', snapshot.nativeSessionId, 'output.png');
  const foreign = join(codexHome, 'generated_images', randomUUID(), 'output.png');
  const png = Buffer.from(
    'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=',
    'base64',
  );
  await mkdir(workspace);
  await writeFile(join(workspace, 'diagram.png'), png);
  const file = join(workspace, '图 A.png');
  await writeFile(file, png);
  const localURL = pathToFileURL(file).href;
  await writeFile(join(workspace, 'invalid.png'), 'invalid');
  await writeFile(join(dataRoot, 'outside.png'), png);
  await symlink(
    dataRoot,
    join(workspace, 'linked'),
    process.platform === 'win32' ? 'junction' : 'dir',
  );
  for (const file of [generated, foreign]) {
    await mkdir(join(file, '..'), { recursive: true });
    await writeFile(file, png);
  }
  await writeFile(join(workspace, '周报 A.md'), '# Summary');
  const original = [
    '![diagram](diagram.png)',
    '![generated](<' + generated.replaceAll('\\', '/') + '>)',
    '![other thread](<' + foreign.replaceAll('\\', '/') + '>)',
    '![outside](../outside.png)',
    '![invalid](invalid.png)',
    '![link](linked/outside.png)',
    'diagram.png',
    '`![example](diagram.png)`',
    '![File](' + localURL + ')',
    '[Location](' + localURL + ')',
    '[周报](周报%20A.md#summary)',
    '[详情][report]',
    '[report]: <周报 A.md>',
    '[Outside](../outside.png)',
    '[Symlink](linked/outside.png)',
    '[Website](https://example.com/)',
    '`[Example](diagram.png)`',
    '![outside](' + pathToFileURL(join(dataRoot, 'outside.png')).href + ')',
    '![network](file://other/share.png)',
    '![invalid](file:///work/%xx.png)',
  ].join('\n\n');
  const { messageId } = await bundle.conversations.appendExternalMessage(owner, {
    conversationId,
    messageKey: 'agent-output',
    sourceRef: 'speak:' + conversationId + ':' + snapshot.runId,
    text: original,
  });
  await bundle.close();
  bundle = createRuntimeConversationService(options);
  const images = createChatInlineImages(bundle.chatImageSource, async ({ principalId }, source) => {
    assert.equal(principalId, owner.principalId);
    assert.equal(source.root, workspace);
    return {
      root: source.root,
      generated: { codexHome, threadId: source.session.nativeSessionId },
    };
  });
  const read = (index) => images.read(owner, conversationId, messageId, index);
  assert.deepEqual(await read(0), { mimeType: 'image/png', bytes: png });
  assert.deepEqual(await read(1), { mimeType: 'image/png', bytes: png });
  for (const index of [2, 3, 4, 5, 7, 8, 9, 10])
    await assert.rejects(read(index), { code: 'not_found' });
  const gateway = await startGateway(
    { host: '127.0.0.1', port: 0 },
    {
      conversations: bundle.chat,
      chatInlineImages: images,
      previewMessageFile: images.previewMessageFile,
      authenticate: async () => owner,
    },
  );
  t.after(() => gateway.close());
  const get = (path) => fetch(gateway.url + path, { headers: { authorization: 'Bearer test' } });
  const history = await get('/v1/chat/conversations/' + conversationId);
  assert.equal(history.status, 200);
  const { messages } = await history.json();
  const reply = messages.find((message) => message.id === messageId);
  assert.equal(reply.text, original);
  assert.deepEqual(reply.inlineFileImages, [
    { url: generated.replaceAll('\\', '/'), index: 1 },
    { url: foreign.replaceAll('\\', '/'), index: 2 },
    { url: localURL, index: 6 },
    { url: pathToFileURL(join(dataRoot, 'outside.png')).href, index: 7 },
  ]);
  assert.equal(
    messages.find((message) => message.id === user.messageId).inlineFileImages,
    undefined,
  );
  const filePreview = (label, fields = {}) =>
    fetch(gateway.url + '/v1/chat/conversations/' + conversationId + '/preview-file', {
      method: 'POST',
      headers: { authorization: 'Bearer test', 'content-type': 'application/json' },
      body: JSON.stringify({ messageId, offset: original.indexOf('[' + label + ']'), ...fields }),
    });
  for (const label of ['周报', '详情']) {
    const response = await filePreview(label);
    assert.equal(response.status, 200);
    assert.equal(response.headers.get('cache-control'), 'private, no-store');
    assert.deepEqual(await response.json(), { kind: 'markdown', content: '# Summary' });
  }
  assert.equal((await (await filePreview('Location')).json()).kind, 'image');
  for (const label of ['diagram', 'Outside', 'Symlink', 'Website', 'Example']) {
    assert.equal((await (await filePreview(label)).json()).kind, 'unavailable', label);
  }
  assert.equal(
    (await (await filePreview('周报', { messageId: user.messageId })).json()).kind,
    'unavailable',
  );
  assert.equal((await filePreview('周报', { path: 'diagram.png' })).status, 400);
  assert.equal((await filePreview('周报', { offset: -1 })).status, 400);
  const preview = await get(
    chatInlineImagePath(conversationId, messageId, reply.inlineFileImages[2].index),
  );
  assert.equal(preview.status, 200);
  assert.equal(preview.headers.get('content-type'), 'image/png');
  assert.deepEqual(Buffer.from(await preview.arrayBuffer()), png);
  const outside = await get(
    chatInlineImagePath(conversationId, messageId, reply.inlineFileImages[3].index),
  );
  assert.equal(outside.status, 404);
  await assert.rejects(read(-1), { code: 'invalid_request' });
  await assert.rejects(images.read(owner, conversationId, user.messageId, 0), {
    code: 'not_found',
  });
  await assert.rejects(
    images.read({ ...owner, principalId: 'bob' }, conversationId, messageId, 0),
    { code: 'not_found' },
  );
  await assert.rejects(
    images.read(
      { ...owner, scope: { ...owner.scope, accountId: 'bob' } },
      conversationId,
      messageId,
      0,
    ),
    { code: 'not_found' },
  );
  const other = await bundle.chat.createHistoryDraft(owner, 'codex', 'unrelated');
  await assert.rejects(images.read(owner, other.conversationId, messageId, 0), {
    code: 'not_found',
  });
  const reopened = await bundle.chat.get(owner, conversationId);
  assert.equal(reopened.messages.find((item) => item.id === messageId).text, original);
  assert.deepEqual(reopened.artifacts, []);
  await rm(join(workspace, 'diagram.png'));
  await assert.rejects(read(0), { code: 'not_found' });
});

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

test('Codex selection without a default model returns the snapshot and does not open a session', async (t) => {
  const storage = await openSqliteStorage({ dataRoot: await directory(t) });
  const runtimes = fakeRuntimes();
  const bundle = createRuntimeConversationService({
    storage,
    runtimes,
    runtimeProfileId: 'codex',
    async defaultModel() {
      return undefined;
    },
  });
  t.after(async () => {
    await bundle.close();
    await storage.close();
  });

  const selected = await bundle.chat.main(owner, 'codex');
  assert.equal(selected.profileId, 'codex');
  assert.equal(selected.model, undefined);
  assert.equal(runtimes.sessions.length, 0);
  assert.equal((await bundle.conversations.main(owner)).runtimeProfileId, 'codex');
});

function dispatchTools(chat, conversations, beforeAppend) {
  const delivery = createSidechatResultDelivery({ conversations: () => conversations });
  return createSidechatDispatchToolService({
    historySources: chat.historySources,
    createDraft: chat.createHistoryDraft,
    mainConversation: chat.mainConversation,
    rename: (ctx, conversationId, name) =>
      chat.manageSidechats(ctx, { action: 'rename', conversationId, name }),
    append: async (ctx, input, permission) => {
      await beforeAppend?.(input.conversationId);
      return delivery.append(ctx, input, permission);
    },
    sidechats: chat.sidechats,
  });
}

for (const [outcome, expected] of [
  ['succeeded', 'review'],
  ['failed', 'attention'],
  ['cancelled', 'done'],
]) {
  test(`GET /v1/chat/sidechats tracks a dispatched worker through ${outcome}`, async (t) => {
    const start = Promise.withResolvers();
    const runtimes = fakeRuntimes({
      beforeSession: start.promise,
      ...(outcome === 'succeeded' ? { approvals: true } : { shutdown: outcome }),
    });
    const storage = await openSqliteStorage({ dataRoot: await directory(t) });
    const bundle = createRuntimeConversationService({
      storage,
      runtimes,
      runtimeProfileId: 'codex',
      pollIntervalMs: 10,
    });
    t.after(async () => {
      start.resolve();
      runtimes.approval.resolve();
      await bundle.close();
      await storage.close();
    });
    const { chat } = bundle;
    const handle = createApplicationHandler(
      { conversations: chat, authenticate: async () => owner },
      () => 'http://localhost',
    );
    const tools = dispatchTools(chat, bundle.conversations);
    const input = { harness: 'codex', title: 'Check release', prompt: 'Run the release checks' };
    const main = await bundle.conversations.main(owner);
    const cursor = await bundle.conversations.syncCursor(owner);
    const { output } = await tools.invoke(owner, {
      name: 'sidechat_dispatch',
      callId: 'dispatch',
      runId: 'main-run',
      origin: { conversationId: main.conversationId, runId: 'main-run', permission: 'auto' },
      input,
    });
    const { conversationId } = output;
    const row = async (query = '') => {
      let response;
      await handle(
        {
          method: 'GET',
          url: '/v1/chat/sidechats' + query,
          headers: { host: 'localhost', authorization: 'Bearer test' },
        },
        {
          writeHead: (status) => assert.equal(status, 200),
          end: (body) => (response = JSON.parse(body)),
        },
      );
      const session = response.sessions.find((item) => item.conversationId === conversationId);
      assert.ok(session, 'The dispatched worker should be listed immediately');
      return session;
    };
    const waitFor = (state) =>
      eventually(async () =>
        (await bundle.conversations.snapshot(owner, conversationId)).turns.some(
          (turn) => turn.state === state,
        ),
      );
    // The worker must appear before the harness even returns a native session.
    const first = await row();
    assert.equal(first.sidechatOrigin, 'hh');
    assert.equal(first.handoff.status, 'pending');
    assert.equal(first.title, input.title);
    assert.equal(first.runtimeKind, input.harness);
    assert.equal(first.sourceLabel, 'Codex');
    assert.equal(first.status, 'running');
    assert.equal(first.status, output.status);
    // The socket watching Main Chat must receive the worker ID on the same change stream.
    assert.notEqual(conversationId, main.conversationId);
    const initial = await bundle.conversations.changes(owner, cursor);
    assert.ok(
      initial.changes.some(
        (event) =>
          event.type === 'conversation.created' &&
          event.conversation.conversationId === conversationId,
      ),
    );
    start.resolve();
    if (outcome === 'succeeded') {
      await waitFor('awaiting_approval');
      assert.equal((await row()).status, 'attention');
    } else {
      await waitFor('running');
      assert.equal((await row('?limit=50')).status, 'running');
    }
    runtimes.approval.resolve();
    await waitFor(outcome);
    const completed = await row();
    assert.equal(completed.title, input.title);
    assert.equal(completed.status, expected);
    const updates = await bundle.conversations.changes(owner, initial.cursor);
    assert.ok(
      updates.changes.some(
        (event) =>
          event.type === 'turn.updated' &&
          event.turn.conversationId === conversationId &&
          event.turn.state === outcome,
      ),
    );
    if (outcome === 'succeeded') {
      const nextDay = Date.parse(completed.updatedAt) + 24 * 60 * 60_000;
      t.mock.method(Date, 'now', () => nextDay);
      assert.equal((await row()).status, 'done');
    }
  });
}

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
  const readAttention = createAttentionReader(bundle.conversations, await directory(t));
  await readAttention(owner);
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
  const approvalsPath = '/v1/chat/conversations/' + chat.conversationId + '/approvals';
  const runId = desktopSnapshots.at(-1).runId;
  const pending = await request(approvalsPath + '?runId=' + runId);
  assert.deepEqual(
    pending.requests.map((item) => item.id),
    ['approval'],
  );
  assert.deepEqual(
    (await request('/v1/chat/conversations/other/approvals?runId=' + runId)).requests,
    [],
  );
  const stale = await fetch(gateway.url + approvalsPath, {
    method: 'POST',
    headers: { authorization: 'Bearer test', 'content-type': 'application/json' },
    body: JSON.stringify({ runId: 'stale', approvalId: 'approval', decision: 'allow' }),
  });
  assert.equal(stale.status, 409);
  await request(approvalsPath, 'POST', {
    runId,
    approvalId: 'approval',
    decision: 'allow',
  });
  await eventually(async () =>
    (await bundle.conversations.snapshot(owner)).turns.every((turn) => turn.state === 'succeeded'),
  );
  assert.equal(runtimes.calls.length, 2);
  assert.deepEqual((await request(approvalsPath + '?runId=' + runId)).requests, []);
  const snapshot = await bundle.conversations.snapshot(owner);
  assert.deepEqual(
    snapshot.messages
      .filter((message) => message.role === 'assistant')
      .map((message) => message.text),
    ['answer', 'answer'],
  );
  // Hidden finals must stay out of both incremental reads and full snapshots.
  assert.deepEqual((await readAttention(owner)).items, []);
  assert.deepEqual((await request('/v1/notifications')).items, []);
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

for (const outcome of ['preparation rejection', 'lost acknowledgement', 'no native receipt']) {
  test('first dispatch recovery after ' + outcome, async (t) => {
    const workspace = await directory(t);
    const storage = await openSqliteStorage({ dataRoot: workspace });
    const runtimes = fakeRuntimes();
    const prompts = [];
    const reconciled = [];
    const nativeId = randomUUID();
    const lost = outcome !== 'preparation rejection';
    const recoverable = outcome === 'lost acknowledgement';
    let confirmed = false;
    const { adapter } = await createHarnessRuntime({
      context: owner,
      profile,
      extension: { tools: [] },
      product: {},
      activeToolNames: async () => [],
      bindSession() {},
      bindRun() {},
      harness: {
        describeCapabilities: async () => ({
          configuration: [],
          capabilities: {
            'session.updateModel': { status: 'unsupported' },
            'session.updateInstructions': { status: 'unsupported' },
            'turn.reconcile': { status: 'supported' },
          },
        }),
        describe: async () => ({ availability: 'ready', capabilities: { imageInput: true } }),
        subscribeSubagents: () => () => {},
        createConversation: async () => ({ id: randomUUID(), nativeId: randomUUID() }),
        sessionVersion: () => undefined,
        closeSession() {},
        releaseRun() {},
        startRun(sessionId, instruction, options) {
          prompts.push({ sessionId, instruction, blocks: options.inputBlocks });
          const uncertain = lost && prompts.length === 1;
          const result = uncertain
            ? { status: 'unknown', nativeId: recoverable ? nativeId : '', text: '' }
            : { status: 'completed', nativeId: randomUUID(), text: 'ok' };
          return {
            id: randomUUID(),
            sessionId,
            accepted: Promise.resolve({
              status: uncertain ? 'unknown' : 'accepted',
              nativeRunId: result.nativeId || null,
            }),
            result: Promise.resolve(result),
            async *events() {
              yield { sequence: 1, type: uncertain ? 'run.unknown' : 'run.finished', result };
            },
          };
        },
        getSession: (id) => ({
          id,
          outcomeUnknown: true,
          pendingRunId: recoverable ? nativeId : undefined,
        }),
        async reconcileRun(sessionId, runId) {
          reconciled.push({ sessionId, runId });
          return confirmed
            ? { status: 'completed', nativeId: runId, text: 'original result' }
            : { status: 'unknown', nativeId: runId, text: '' };
        },
      },
    });
    const create = () =>
      createRuntimeConversationService({
        storage,
        runtimes,
        runtimeProfileId: 'codex',
        pollIntervalMs: 10,
        context: {
          supportsIncrementalHistory: true,
          compile: (ctx, input) =>
            compileConversationContext(ctx, {
              ...input,
              agentDefinition: { scope: ctx.scope, name: 'Assistant', workspace },
            }),
        },
      });
    let bundle = create();
    t.after(async () => {
      await bundle.close();
      await storage.close();
    });
    const { conversationId } = await bundle.conversations.main(owner);
    const send = (text, clientMessageId) =>
      bundle.chat.append(owner, { conversationId, text, clientMessageId });
    const wait = (status) =>
      eventually(async () => (await bundle.chat.get(owner, conversationId)).status === status);
    await send('Remember metric 7312', 'seed');
    await wait('succeeded');
    await bundle.close();
    runtimes.acquire = async () => adapter;
    bundle = create();
    const path = join(workspace, '.hh-attachments', 'current', 'shot.png');
    await mkdir(join(path, '..'), { recursive: true });
    if (lost) await writeFile(path, 'pixels');
    const question =
      'Compare this chart\n' + attachmentMarkdown({ name: 'shot.png', path, kind: 'image' });
    await send(question, 'first');
    await wait('failed');
    assert.equal(prompts.length, lost ? 1 : 0);
    const failed = await bundle.chat.get(owner, conversationId);
    if (!lost) {
      assert.equal(failed.failureReason, 'image_input_unavailable');
      await writeFile(path, 'pixels');
      await send(question, 'retry');
      await wait('succeeded');
    } else {
      assert.equal((await bundle.chat.reconcile(owner, conversationId)).status, 'failed');
      const prior = reconciled.length;
      confirmed = true;
      const retried = await send(question, 'first');
      if (recoverable) {
        assert.equal(retried.status, 'succeeded');
        assert.equal(reconciled.length, prior + 1);
        assert.deepEqual(reconciled.at(-1), { sessionId: prompts[0].sessionId, runId: nativeId });
        assert.equal(retried.messages.filter((m) => m.text === 'original result').length, 1);
        await send(question, 'first');
      } else {
        assert.equal(retried.status, 'failed');
        assert.equal(reconciled.length, 0);
      }
    }
    assert.equal(prompts.length, 1);
    assert.equal(prompts[0].instruction.match(/Remember metric 7312/g)?.length, 1);
    assert.equal(prompts[0].blocks.filter((b) => b.type === 'image').length, 1);
    await send('Independent follow-up', 'follow-up');
    await wait('succeeded');
    assert.equal(prompts.length, 2);
    if (lost && !recoverable) {
      assert.notEqual(prompts[1].sessionId, prompts[0].sessionId);
      assert.match(prompts[1].instruction, /Remember metric 7312/);
      assert.doesNotMatch(prompts[1].instruction, /Compare this chart/);
    } else {
      assert.equal(prompts[1].sessionId, prompts[0].sessionId);
      assert.doesNotMatch(prompts[1].instruction, /Remember metric 7312/);
    }
    assert.equal(prompts[1].blocks, undefined);
  });
}

test('held attachments join their first turn only and reference text cannot nominate files', async (t) => {
  const workspace = await directory(t);
  const storage = await openSqliteStorage({ dataRoot: workspace });
  const runtimes = fakeRuntimes();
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
  const { conversations } = bundle;
  const { conversationId } = await conversations.main(owner);
  const image = (name) =>
    attachmentMarkdown({
      name,
      kind: 'image',
      path: join(workspace, '.hh-attachments', 'id', name),
    });
  await conversations.deliver(owner, {
    conversationId,
    clientMessageId: 'held',
    wake: 'next',
    steer: false,
    text: image('held.png'),
  });
  const send = async (text, displayText) => {
    const { turn } = await conversations.send(owner, {
      conversationId,
      text,
      displayText,
      clientMessageId: randomUUID(),
    });
    await eventually(async () =>
      (await conversations.snapshot(owner)).turns.find(
        (item) => item.turnId === turn.turnId && item.state === 'succeeded',
      ),
    );
    return runtimes.calls.at(-1).context;
  };
  const visible = 'compare\n' + image('new.png');
  const first = await send(image('reference.png') + '\n' + visible, visible);
  assert.deepEqual(
    first.turnAttachments.map((a) => a.name),
    ['held.png', 'new.png'],
  );
  assert.equal((await send('follow up')).turnAttachments, undefined);
});

test('a stale explicit continuation recompiles full history once before dispatch', async (t) => {
  const storage = await openSqliteStorage({ dataRoot: await directory(t) });
  const runtimes = fakeRuntimes();
  const adapter = await runtimes.acquire();
  const modes = [];
  const bundle = createRuntimeConversationService({
    storage,
    runtimes,
    runtimeProfileId: 'codex',
    pollIntervalMs: 10,
    context: {
      supportsIncrementalHistory: true,
      async compile(ctx, input) {
        modes.push(input.continuationOnly ?? false);
        const pack = await compileConversationContext(ctx, input);
        if (input.continuationOnly) {
          // Expire the retained adapter while the dispatcher awaits session history.
          let current = true;
          adapter.isCurrent = () => {
            queueMicrotask(() => {
              current = false;
            });
            return current;
          };
        }
        return pack;
      },
    },
  });
  t.after(async () => {
    await bundle.close();
    await storage.close();
  });
  const { conversationId } = await bundle.conversations.main(owner);
  for (const text of ['Keep metric 7312', 'Continue']) {
    const { turn } = await bundle.conversations.send(owner, {
      conversationId,
      clientMessageId: randomUUID(),
      text,
    });
    await eventually(async () =>
      (await bundle.conversations.snapshot(owner)).turns.find(
        (item) => item.turnId === turn.turnId && item.state === 'succeeded',
      ),
    );
  }
  assert.deepEqual(modes, [false, true, false]);
  assert.equal(runtimes.calls.length, 2);
  assert.notEqual(runtimes.calls[1].runtimeSessionId, runtimes.calls[0].runtimeSessionId);
  assert.match(runtimes.calls[1].context.instruction, /Keep metric 7312/);
});

test('chat reconciles an earlier unconfirmed turn after an independent turn succeeds', async (t) => {
  const storage = await openSqliteStorage({ dataRoot: await directory(t) });
  const runtimes = fakeRuntimes({ unknown: true });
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
  const { conversationId } = await bundle.conversations.main(owner);
  const send = async (text, state) => {
    const { turn } = await bundle.conversations.send(owner, {
      conversationId,
      clientMessageId: randomUUID(),
      text,
    });
    return eventually(async () => {
      const { turns } = await bundle.conversations.snapshot(owner, conversationId);
      return turns.find((item) => item.turnId === turn.turnId && item.state === state);
    });
  };
  const original = await send('Save the chart', 'failed');
  const completed = await send('Independent follow-up', 'succeeded');
  assert.equal((await bundle.conversations.getRun(owner, original.runId)).outcomeUnconfirmed, true);

  const snapshot = await bundle.chat.reconcile(owner, conversationId);
  assert.equal(snapshot.status, 'succeeded');
  assert.equal(snapshot.runId, completed.runId);
  const recovered = await bundle.conversations.getRun(owner, original.runId);
  assert.equal(recovered.state, 'succeeded');
  assert.equal(recovered.outcomeUnconfirmed, undefined);
  assert.deepEqual(await bundle.conversations.getRun(owner, completed.runId), completed);
  await assert.rejects(bundle.chat.reconcile(owner, conversationId), {
    code: 'conflict',
    message: 'No unknown execution',
  });
  assert.equal(runtimes.calls.length, 2);
});

test('retry after restart reconciles a settled unknown turn without creating a new session', async (t) => {
  const storage = await openSqliteStorage({ dataRoot: await directory(t) });
  const create = (runtimes) =>
    createRuntimeConversationService({
      storage,
      runtimes,
      runtimeProfileId: 'codex',
      pollIntervalMs: 10,
    });
  const before = fakeRuntimes({ unknown: true });
  let bundle = create(before);
  t.after(async () => {
    await bundle.close();
    await storage.close();
  });
  const { conversationId } = await bundle.conversations.main(owner);
  const input = { conversationId, clientMessageId: 'lost', text: 'Save the chart' };
  const { turn } = await bundle.conversations.send(owner, input);
  await eventually(
    async () => (await bundle.conversations.snapshot(owner)).turns.at(-1)?.outcomeUnconfirmed,
  );
  await bundle.close();
  const after = fakeRuntimes({ persisted: { state: 'succeeded', text: 'Saved once' } });
  bundle = create(after);
  const retried = await bundle.conversations.send(owner, input);
  assert.equal(retried.turn.turnId, turn.turnId);
  assert.equal(retried.turn.state, 'succeeded');
  assert.equal(retried.turn.outcomeUnconfirmed, undefined);
  assert.equal(before.calls.length, 1);
  assert.equal(after.calls.length, 0);
  assert.equal(after.sessions.length, 0);
  const snapshot = await bundle.chat.get(owner, conversationId);
  assert.equal(snapshot.messages.filter((m) => m.text === 'Saved once').length, 1);
});

test('idempotent duplicate retry keeps unconfirmed receipt when reconcile fails transiently or delegation changes', async (t) => {
  const storage = await openSqliteStorage({ dataRoot: await directory(t) });
  const before = fakeRuntimes({ unknown: true });
  let failReconcile = true;
  const origAcquire = before.acquire;
  before.acquire = async (...args) => {
    const adapter = await origAcquire(...args);
    const origReconcile = adapter.reconcile;
    adapter.reconcile = async (...reconcileArgs) => {
      if (failReconcile) throw new Error('provider temporarily unreachable');
      return { state: 'succeeded', text: 'Recovered reply' };
    };
    void origReconcile;
    return adapter;
  };
  const bundle = createRuntimeConversationService({
    storage,
    runtimes: before,
    runtimeProfileId: 'codex',
    pollIntervalMs: 10,
  });
  t.after(async () => {
    await bundle.close();
    await storage.close();
  });
  const { conversationId } = await bundle.conversations.main(owner);
  const input = { conversationId, clientMessageId: 'lost-retry', text: 'Save the chart' };
  const { turn } = await bundle.conversations.send(owner, input);
  await eventually(
    async () => (await bundle.conversations.snapshot(owner)).turns.at(-1)?.outcomeUnconfirmed,
  );

  // Provider unreachable during duplicate retry: return the unconfirmed receipt instead of 500.
  const transient = await bundle.conversations.send(owner, input);
  assert.equal(transient.duplicate, true);
  assert.equal(transient.turn.turnId, turn.turnId);
  assert.equal(transient.turn.outcomeUnconfirmed, true);
  assert.equal(before.calls.length, 1);

  // Rotated delegationRef on human duplicate retry: return the unconfirmed receipt instead of 403.
  failReconcile = false;
  const rotated = await bundle.conversations.send({ ...owner, delegationRef: 'refreshed' }, input);
  assert.equal(rotated.duplicate, true);
  assert.equal(rotated.turn.turnId, turn.turnId);
  assert.equal(rotated.turn.outcomeUnconfirmed, true);
  assert.equal(before.calls.length, 1);

  // Original authority succeeds once the provider is reachable again.
  const recovered = await bundle.conversations.send(owner, input);
  assert.equal(recovered.duplicate, true);
  assert.equal(recovered.turn.state, 'succeeded');
  assert.equal(recovered.turn.outcomeUnconfirmed, undefined);
  assert.equal(before.calls.length, 1);
});

function largeEventBatch(target) {
  const timestamp = new Date().toISOString();
  return {
    batch_id: 'test',
    events: [
      {
        event: {
          request_id: randomUUID(),
          timestamp,
          client: { app: 'mail', os: 'linux', detail: {} },
          body: 'a'.repeat(30000) + 'HIDDEN' + 'b'.repeat(30000) + 'DEADLINE',
        },
        receive_timestamp: timestamp,
        decision_result: { target, tag: 'do' },
      },
    ],
  };
}

async function sendLargeEvent(queue, conversationId) {
  const { turn } = await queue.enqueueBackground(owner, {
    conversationId,
    clientMessageId: randomUUID(),
    text: 'summary',
    trigger: { kind: 'event', sourceId: 'test', summary: 'summary' },
    policy: { sessionPolicy: 'reuse' },
  });
  await eventually(async () =>
    (await queue.snapshot(owner)).turns.some(
      (item) => item.turnId === turn.turnId && item.state === 'succeeded',
    ),
  );
}

test('session tool policy keeps full events when the adapter cannot page', async (t) => {
  const workspace = await directory(t);
  const storage = await openSqliteStorage({ dataRoot: workspace });
  const createGoal = (title) =>
    storage.goals.create(owner.scope, {
      ownerPrincipalId: owner.principalId,
      homeConversationId: 'home',
      title,
      description: 'Read status updates',
      kind: 'outcome',
      rules: [],
      doneWhen: ['Reviewed'],
    });
  const blocked = await createGoal('Restricted');
  const allowed = await createGoal('Default');
  const config = join(workspace, 'runtime.json');
  await writeFile(
    config,
    JSON.stringify({
      profiles: [{ profileId: 'codex', kind: 'codex', cwd: workspace }],
      sessions: {
        main: { toolNames: [] },
        goal: { toolNames: ['events_search'] },
        goals: { [blocked.goalId]: { toolNames: [] } },
      },
    }),
  );
  let batch;
  let excluded = [];
  const runtime = await assembleRuntime(storage, owner, config, {
    storage,
    createConversationIntegration: () => ({
      snapshotData: async () => ({}),
      excludedTools: () => excluded,
      close: async () => {},
    }),
    context: withGoalContext(
      storage,
      withEventContext(() => ({ getDelivery: async () => ({ batch }) }), {
        compile: (ctx, input) =>
          compileConversationContext(ctx, {
            ...input,
            agentDefinition: { scope: ctx.scope, name: 'Assistant', workspace },
          }),
      }),
    ),
  });
  t.after(async () => {
    await runtime.close();
    await storage.close();
  });
  const fake = fakeRuntimes();
  Object.assign(runtime.runtimes, {
    acquire: fake.acquire,
    release: fake.release,
    capabilities: fake.capabilities,
    models: async () => [],
    definition: async () => ({ systemPrompt: '', version: '3', tools: [eventSearchTool] }),
  });
  const queue = runtime.queue;
  const main = await queue.main(owner);
  for (const [goal, deny, canPage] of [
    [undefined, false, false],
    [blocked, false, false],
    [allowed, false, true],
    [allowed, true, false],
  ]) {
    excluded = deny ? ['events_search'] : [];
    const { conversationId } = goal
      ? await queue.goal(owner, { goalId: goal.goalId, title: goal.title })
      : main;
    const target = goal
      ? { type: 'goal_session', id: goal.goalSessionId }
      : { type: 'main_session', id: conversationId };
    batch = largeEventBatch(target);
    await sendLargeEvent(queue, conversationId);
    const { instruction, runtime: settings } = fake.calls.at(-1).context;
    assert.deepEqual(settings.toolNames, canPage ? ['events_search'] : []);
    assert.equal(instruction.includes('HIDDEN'), !canPage, goal?.title ?? 'Main');
    assert.equal(instruction.includes('"partial":true'), canPage);
  }
});

test('event previews reach the adapter only with a page-capable host tool', async (t) => {
  const workspace = await directory(t);
  const storage = await openSqliteStorage({ dataRoot: workspace });
  const runtimes = fakeRuntimes();
  let tools = [];
  runtimes.definition = async () => ({ systemPrompt: '', version: '3', tools });
  let batch;
  const bundle = createRuntimeConversationService({
    storage,
    runtimes,
    runtimeProfileId: 'codex',
    pollIntervalMs: 10,
    context: withEventContext(() => ({ getDelivery: async () => ({ batch }) }), {
      compile: (ctx, input) =>
        compileConversationContext(ctx, {
          ...input,
          agentDefinition: { scope: ctx.scope, name: 'Assistant', workspace },
        }),
    }),
  });
  t.after(async () => {
    await bundle.close();
    await storage.close();
  });
  const { conversationId } = await bundle.conversations.main(owner);
  batch = largeEventBatch({ type: 'main_session', id: conversationId });
  for (const reader of [
    eventSearchTool,
    {
      ...eventSearchTool,
      inputSchema: { type: 'object', properties: { eventId: { type: 'string' } } },
    },
    undefined,
  ]) {
    tools = reader ? [reader] : [];
    await sendLargeEvent(bundle.conversations, conversationId);
    const sent = runtimes.calls.at(-1).context.instruction;
    assert.match(sent, /DEADLINE/);
    assert.equal(sent.includes('HIDDEN'), reader !== eventSearchTool);
    assert.equal(sent.includes('"partial":true'), reader === eventSearchTool);
  }
});

test('reuse background turns continue without re-injecting prompt and keep first human turn full', async (t) => {
  const workspace = await directory(t);
  const storage = await openSqliteStorage({ dataRoot: workspace });
  const runtimes = fakeRuntimes();
  const bundle = createRuntimeConversationService({
    storage,
    runtimes,
    runtimeProfileId: 'codex',
    pollIntervalMs: 10,
    context: {
      supportsIncrementalHistory: true,
      compile: (ctx, input) =>
        compileConversationContext(ctx, {
          ...input,
          agentDefinition: { scope: ctx.scope, name: 'Assistant', workspace },
        }),
    },
  });
  t.after(async () => {
    await bundle.close();
    await storage.close();
  });
  const { conversationId } = await bundle.conversations.main(owner);
  const waitTurn = (turnId) =>
    eventually(async () =>
      (await bundle.conversations.snapshot(owner)).turns.find(
        (item) => item.turnId === turnId && item.state === 'succeeded',
      ),
    );
  const runBackground = async (text) => {
    const { turn } = await bundle.conversations.enqueueBackground(owner, {
      conversationId,
      clientMessageId: randomUUID(),
      text,
      trigger: { kind: 'event', sourceId: 'schedule', summary: text },
      policy: { sessionPolicy: 'reuse' },
    });
    await waitTurn(turn.turnId);
    return runtimes.calls.at(-1);
  };
  const firstBg = await runBackground('First background check');
  const secondBg = await runBackground('Second background check');
  assert.equal(secondBg.runtimeSessionId, firstBg.runtimeSessionId);
  assert.match(firstBg.context.instruction, /You are Assistant, the user/);
  assert.doesNotMatch(secondBg.context.instruction, /You are Assistant, the user/);

  const { turn: humanTurn } = await bundle.conversations.send(owner, {
    conversationId,
    clientMessageId: randomUUID(),
    text: 'First human message',
  });
  await waitTurn(humanTurn.turnId);
  const humanCall = runtimes.calls.at(-1);
  assert.equal(humanCall.runtimeSessionId, firstBg.runtimeSessionId);
  assert.match(humanCall.context.instruction, /You are Assistant, the user/);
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
  const config = {
    storage,
    runtimes,
    runtimeProfileId: 'codex',
    pollIntervalMs: 15,
    ...options,
  };
  let bundle = createRuntimeConversationService(config);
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
    get chat() {
      return bundle.chat;
    },
    get chatImageSource() {
      return bundle.chatImageSource;
    },
    get conversations() {
      return bundle.conversations;
    },
    async restart() {
      await bundle.close();
      bundle = createRuntimeConversationService(config);
    },
    conversationId: id,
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

test('a timed-out sidechat retries the same input before a queued follow-up and ignores late compilation', async (t) => {
  const runtimes = fakeRuntimes();
  const nativeIds = [];
  const adapter = await runtimes.acquire();
  const createSession = adapter.createSession;
  adapter.createSession = async (input) => {
    const session = await createSession(input);
    nativeIds.push(session.nativeSessionId);
    return session;
  };
  const slow = Promise.withResolvers();
  const retry = Promise.withResolvers();
  const attempts = [];
  const side = await titleFixture(t, {
    runtimes,
    preparationTimeoutMs: 500,
    context: {
      async compile(context, input) {
        if (input.trigger.text === 'Earlier topic')
          return compileConversationContext(context, input);
        attempts.push(input.trigger.messageId);
        if (attempts.length === 1) await slow.promise;
        if (attempts.length === 2) await retry.promise;
        return compileConversationContext(context, input);
      },
    },
  });
  await side.waitForTurn(await side.send('Earlier topic'), 'succeeded');
  const first = await side.send('Which files changed?');
  await eventually(() => attempts.length === 1);
  const second = await side.send('Continue');
  await eventually(() => attempts.length === 2);
  const pending = await side.chat.get(owner, side.conversationId);
  assert.equal(pending.status, 'queued');
  assert.equal(pending.retryingPreparationTurnId, first);
  assert.equal(
    pending.turnMessageId,
    pending.messages.find((m) => m.text === 'Which files changed?')?.id,
  );
  assert.deepEqual(attempts, [pending.turnMessageId, pending.turnMessageId]);
  assert.equal(runtimes.calls.length, 1);
  slow.resolve();
  retry.resolve();
  await side.waitForTurn(first, 'succeeded');
  await side.waitForTurn(second, 'succeeded');
  const done = await side.chat.get(owner, side.conversationId);
  assert.equal(done.retryingPreparationTurnId, undefined);
  assert.equal(runtimes.sessions[1].nativeSessionId, nativeIds[0]);
  assert.equal(runtimes.sessions[2].nativeSessionId, nativeIds[1]);
  assert.deepEqual(
    runtimes.calls.map((call) => call.context.instruction),
    ['Earlier topic', 'Which files changed?', 'Continue'],
  );
  assert.deepEqual(
    done.messages.filter((m) => m.role === 'user').map((m) => m.id),
    pending.messages.filter((m) => m.role === 'user').map((m) => m.id),
  );
});

test('a previously settled sidechat timeout stays visible without replay after restart', async (t) => {
  const runtimes = fakeRuntimes();
  const side = await titleFixture(t, {
    runtimes,
    context: {
      compile(context, input) {
        // Reproduce the stored failure reason without firing the queue's own deadline.
        if (input.trigger.text === 'Old question')
          throw new Error('Conversation preparation timed out');
        return compileConversationContext(context, input);
      },
    },
  });
  await side.waitForTurn(await side.send('Old question'), 'failed');
  await side.restart();
  await side.finishTurn('Continue');
  const reopened = await side.chat.get(owner, side.conversationId);
  assert.deepEqual(
    reopened.messages.filter((m) => m.preparationTimedOut).map((m) => m.text),
    ['Old question'],
  );
  assert.deepEqual(
    runtimes.calls.map((call) => call.context.instruction),
    ['Continue'],
  );
});

for (const action of ['cancel', 'restart', 'pause', 'aborted pause']) {
  test(`a slow sidechat preparation retry respects ${action}`, async (t) => {
    const runtimes = fakeRuntimes();
    const blocked = Promise.withResolvers();
    let attempts = 0;
    const side = await titleFixture(t, {
      runtimes,
      preparationTimeoutMs: 250,
      context: {
        async compile(context, input) {
          if (++attempts <= 2) await blocked.promise;
          return compileConversationContext(context, input);
        },
      },
    });
    const turn = await side.send('Original question');
    await eventually(() => attempts === 2);
    await new Promise((resolve) => setTimeout(resolve, 350));
    assert.equal(attempts, 2);
    if (action === 'cancel') {
      const next = await side.send('Next question');
      const gateway = await startGateway(
        { host: '127.0.0.1', port: 0 },
        {
          conversations: side.conversations,
          services: { conversations: side.chat, runtimes },
          authenticate: async () => owner,
          status: { protocolVersion: 1, persistence: 'sqlite', execution: 'external' },
        },
      );
      t.after(() => gateway.close());
      const desktop = createChatClient({
        async request(path, method, body) {
          const response = await fetch(gateway.url + path, {
            method,
            headers: { authorization: 'Bearer test', 'content-type': 'application/json' },
            body: JSON.stringify(body),
          });
          assert.ok(response.ok, path);
          return response.json();
        },
      });
      t.after(() => desktop.close());
      const pending = await desktop.get(side.conversationId);
      assert.equal(pending.retryingPreparationTurnId, turn);
      await desktop.cancelTurn(side.conversationId, pending.retryingPreparationTurnId);
      blocked.resolve();
      await side.waitForTurn(next, 'succeeded');
    } else {
      if (action.includes('pause')) {
        let checks = 0;
        assert.equal(
          await side.conversations.tryPauseDispatch(() => ++checks === 1 || action === 'pause'),
          action === 'pause',
        );
      }
      if (action !== 'aborted pause') {
        await side.restart();
        await side.conversations.resume(owner);
      }
      blocked.resolve();
    }
    await side.waitForTurn(turn, action === 'cancel' ? 'cancelled' : 'succeeded');
    assert.deepEqual(
      runtimes.calls.map((call) => call.context.instruction),
      action === 'cancel' ? ['Next question'] : ['Original question'],
    );
  });
}

test('forking a finished reply skips later queued inputs and cannot cross account or chat boundaries', async (t) => {
  const runtimes = fakeRuntimes({ approvals: true });
  let forks = 0;
  runtimes.sidechatForkCapabilities = () => ({ whole: false, throughTurn: true });
  runtimes.forkSidechat = async (_context, session, nativeTurnId, beforeDispatch) => {
    assert.equal(session.kind, 'codex');
    assert.ok(nativeTurnId);
    forks++;
    if (forks === 1) throw new Error('connection failed');
    await beforeDispatch();
    return randomUUID();
  };
  const { chat, conversationId, send, waitForTurn } = await titleFixture(t, { runtimes });
  const first = await send('first question');
  let queued;
  try {
    await waitForTurn(first, 'awaiting_approval');
    queued = await send('next question');
    assert.ok((await chat.get(owner, conversationId)).messages.every((m) => !m.canFork));
  } finally {
    runtimes.approval.resolve();
  }
  await waitForTurn(first, 'succeeded');
  await waitForTurn(queued, 'succeeded');
  const source = await chat.get(owner, conversationId);
  const boundary = source.messages.find((m) => m.canFork);
  assert.ok(boundary);
  assert.equal((await chat.sidechats(owner)).sessions[0].canCopy, undefined);
  await assert.rejects(
    chat.forkSidechat(owner, { action: 'fork', conversationId, requestId: randomUUID() }),
  );
  const input = {
    action: 'fork',
    conversationId,
    messageId: boundary.id,
    requestId: randomUUID(),
    title: 'Branch',
  };
  const foreign = { ...owner, scope: { ...owner.scope, accountId: 'another' } };
  await assert.rejects(chat.forkSidechat(foreign, input));
  const other = await chat.createHistoryDraft(owner, 'codex', randomUUID());
  await assert.rejects(
    chat.forkSidechat(owner, { ...input, conversationId: other.conversationId }),
  );
  assert.equal(forks, 0);
  await assert.rejects(chat.forkSidechat(owner, input), /connection failed/);
  assert.equal((await chat.sidechats(owner)).sessions.length, 2);
  const fork = await chat.forkSidechat(owner, input);
  assert.deepEqual(
    fork.messages.map((m) => m.text),
    ['first question', boundary.text],
  );
  assert.equal(fork.runs.length, 0);
  assert.equal(forks, 2);
  assert.deepEqual((await chat.get(owner, conversationId)).messages, source.messages);
});

test('inherited inline images stay bound to the original reply across forks and restarts', async (t) => {
  const image = '![chart](chart.png)';
  const runtimes = fakeRuntimes({ answer: image });
  runtimes.sidechatForkCapabilities = () => ({ whole: true, throughTurn: true });
  runtimes.forkSidechat = async (_context, _session, _turn, beforeDispatch) => {
    await beforeDispatch();
    return randomUUID();
  };
  const workspace = await directory(t);
  const side = await titleFixture(t, {
    runtimes,
    context: {
      async compile(context, input) {
        return { ...(await compileConversationContext(context, input)), artifactRoot: workspace };
      },
    },
  });
  await side.finishTurn('Show me a chart');
  const source = await side.chat.get(owner, side.conversationId);
  const original = await side.chatImageSource(
    owner,
    source.conversationId,
    source.messages.at(-1).id,
  );
  assert.equal(original.text, image);
  assert.equal(original.root, workspace);
  const copy = await side.chat.forkSidechat(owner, {
    action: 'fork',
    conversationId: source.conversationId,
    requestId: randomUUID(),
  });
  const nested = await side.chat.forkSidechat(owner, {
    action: 'fork',
    conversationId: copy.conversationId,
    messageId: copy.messages.at(-1).id,
    requestId: randomUUID(),
  });
  await side.restart();
  const gateway = await startGateway(
    { host: '127.0.0.1', port: 0 },
    { conversations: side.chat, authenticate: async () => owner },
  );
  t.after(() => gateway.close());
  const roots = (conversationId, query) =>
    fetch(
      gateway.url +
        '/v1/chat/conversations/' +
        conversationId +
        '/file-roots?' +
        new URLSearchParams(query),
      {
        headers: { authorization: 'Bearer test' },
      },
    );
  const runId = source.messages.at(-1).runId;
  assert.ok(runId);
  assert.deepEqual(await (await roots(source.conversationId, { runId })).json(), {
    roots: [workspace],
  });
  assert.deepEqual(await (await roots(copy.conversationId, { runId })).json(), { roots: [] });
  assert.equal((await roots(source.conversationId, { runId, artifactId: 'other' })).status, 400);
  for (const branch of [source, copy, nested]) {
    const messageId = branch.messages.at(-1).id;
    const response = await roots(branch.conversationId, { messageId });
    assert.equal(response.status, 200);
    assert.deepEqual(await response.json(), { roots: [workspace] });
    assert.deepEqual(
      await (await roots(branch.conversationId, { messageId: branch.messages[0].id })).json(),
      { roots: [] },
    );
  }
  assert.equal(
    (await roots(copy.conversationId, { messageId: copy.messages.at(-1).id, path: workspace }))
      .status,
    400,
  );
  assert.equal((await roots(copy.conversationId, { messageId: 'a', artifactId: 'b' })).status, 400);
  const [artifact] = await side.conversations.presentArtifacts(
    owner,
    { artifacts: [{ type: 'doc', title: 'Report', path: join(workspace, 'report.md') }] },
    {
      callId: 'preview',
      origin: { runId, conversationId: source.conversationId, artifactRoot: workspace },
    },
  );
  assert.deepEqual(await (await roots(source.conversationId, { artifactId: artifact.id })).json(), {
    roots: [workspace],
  });
  assert.deepEqual(await (await roots(copy.conversationId, { artifactId: artifact.id })).json(), {
    roots: [],
  });
  for (const branch of [copy, nested]) {
    const { conversationId, messages } = branch;
    const replyId = messages.at(-1).id;
    assert.notEqual(branch.nativeSessionId, original.session.nativeSessionId);
    assert.deepEqual(await side.chatImageSource(owner, conversationId, replyId), original);
    assert.equal(await side.chatImageSource(owner, conversationId, messages[0].id), null);
    assert.equal(
      await side.chatImageSource({ ...owner, principalId: 'bob' }, conversationId, replyId),
      null,
    );
    await assert.rejects(
      side.chatImageSource({ ...owner, delegationRef: 'other' }, conversationId, replyId),
      { code: 'forbidden' },
    );
  }
});

test('a fork with an unknown native outcome is not dispatched again after restart', async (t) => {
  const runtimes = fakeRuntimes();
  runtimes.sidechatForkCapabilities = () => ({ whole: false, throughTurn: true });
  let dispatches = 0;
  runtimes.forkSidechat = async (_context, _session, _turn, beforeDispatch) => {
    await beforeDispatch();
    dispatches++;
    throw new Error('native response lost');
  };
  const side = await titleFixture(t, { runtimes });
  await side.finishTurn('first question');
  const { conversationId, messages } = await side.chat.get(owner, side.conversationId);
  const input = {
    action: 'fork',
    conversationId,
    messageId: messages.at(-1).id,
    requestId: randomUUID(),
  };
  await assert.rejects(side.chat.forkSidechat(owner, input), { code: 'unknown_outcome' });
  await side.restart();
  await assert.rejects(side.chat.forkSidechat(owner, input), { code: 'unknown_outcome' });
  assert.equal(dispatches, 1);
  assert.equal((await side.chat.sidechats(owner)).sessions.length, 1);
});

test('a whole-chat copy reuses the confirmed thread and transcript boundary after a failed save', async (t) => {
  const runtimes = fakeRuntimes();
  runtimes.sidechatForkCapabilities = () => ({ whole: true, throughTurn: false });
  const nativeId = randomUUID();
  let dispatches = 0;
  runtimes.forkSidechat = async (_context, _session, turn, beforeDispatch) => {
    assert.equal(turn, undefined);
    await beforeDispatch();
    dispatches++;
    return nativeId;
  };
  const side = await titleFixture(t, { runtimes });
  assert.equal((await side.chat.sidechats(owner)).sessions[0].canCopy, undefined);
  await side.finishTurn('first question');
  const { conversationId, messages } = await side.chat.get(owner, side.conversationId);
  assert.equal((await side.chat.sidechats(owner)).sessions[0].canCopy, true);
  assert.equal(messages.at(-1).canFork, undefined);
  const input = { action: 'fork', conversationId, requestId: randomUUID() };
  await assert.rejects(side.chat.forkSidechat(owner, { ...input, messageId: messages.at(-1).id }));
  assert.equal(dispatches, 0);
  t.mock.method(side.conversations, 'saveSidechatFork', async () => {
    throw new Error('transcript copy failed');
  });
  await assert.rejects(side.chat.forkSidechat(owner, input), /transcript copy failed/);
  assert.equal((await side.chat.sidechats(owner)).sessions.length, 1);
  await side.finishTurn('original only');
  await side.restart();
  const copy = await side.chat.forkSidechat(owner, input);
  assert.equal(copy.nativeSessionId, nativeId);
  assert.deepEqual(
    copy.messages.map((m) => m.text),
    messages.map((m) => m.text),
  );
  // A lost response after the local commit must also return the same chat.
  const retry = await side.chat.forkSidechat(owner, input);
  assert.equal(retry.conversationId, copy.conversationId);
  assert.equal((await side.chat.sidechats(owner)).sessions.length, 2);
  assert.equal(dispatches, 1);
});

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

test('side chat title suggestion excludes attachment paths from the opening message', async (t) => {
  const runtimes = fakeRuntimes({});
  const prompts = [];
  runtimes.completeSidechatTitle = async (_ctx, _profile, request) => {
    prompts.push(request.prompt);
    return 'Chart review';
  };
  const side = await titleFixture(t, { runtimes });
  await side.finishTurn(
    'Describe this chart\n\n![demo.png](</demo/.hh-attachments/sample/demo.png>)',
  );
  await eventually(() => prompts.length === 1);
  assert.match(prompts[0], /Describe this chart/);
  assert.doesNotMatch(prompts[0], /\.hh-attachments/);
});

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

test('shutdown drains execution once while final conversation reads are still available', async (t) => {
  const storage = await openSqliteStorage({ dataRoot: await directory(t) });
  t.after(() => storage.close());
  const reads = [];
  const service = createConversationService({
    storage,
    runtimeProfileId: 'codex',
    execution: {
      async close() {
        reads.push((await service.get(owner, conversationId)).conversationId);
      },
    },
  });
  const { conversationId } = await service.main(owner);
  await Promise.all([service.close(), service.close()]);
  assert.deepEqual(reads, [conversationId]);
  await assert.rejects(service.get(owner, conversationId), { code: 'unavailable' });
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

test('plugin retries recognize completed pre-upgrade commands but not ordinary held messages', async (t) => {
  const storage = await openSqliteStorage({ dataRoot: await directory(t) });
  const bundle = createRuntimeConversationService({
    storage,
    runtimes: fakeRuntimes(),
    runtimeProfileId: 'codex',
  });
  t.after(async () => {
    await bundle.close();
    await storage.close();
  });
  const { conversations } = bundle;
  const { conversationId } = await conversations.main(owner);
  const input = { conversationId, clientMessageId: 'before-upgrade', text: 'hh update test-clock' };
  let updates = 0;
  const plugins = {
    update: async () => {
      updates++;
      return [];
    },
  };
  const retry = (request) =>
    runPluginCommandFromChat(owner, request, 'update', conversations, plugins, 'en');

  // Before transcriptOnly, the command was stored just like a held message.
  const held = (request) =>
    conversations.deliver(owner, { ...request, wake: 'next', steer: false });
  const { message } = await held(input);
  await assert.rejects(retry(input), { code: 'conflict' });
  await conversations.appendExternalMessage(owner, {
    conversationId,
    messageKey: 'update-' + message.messageId,
    sourceRef: 'plugin-update:' + message.messageId,
    text: 'test-clock@1.0.0 is up to date.',
  });

  await retry(input);
  await assert.rejects(retry({ ...input, text: 'hh update another-clock' }), { code: 'conflict' });
  const chat = await bundle.chat.get(owner, conversationId);
  assert.equal(chat.messages.length, 2);
  assert.equal(chat.messages[0].id, message.messageId);

  const ordinary = { ...input, clientMessageId: 'ordinary' };
  const other = await held(ordinary);
  await conversations.appendExternalMessage(owner, {
    conversationId,
    messageKey: 'update-' + other.message.messageId,
    sourceRef: 'plugin-update:' + message.messageId,
    text: 'Unrelated receipt',
  });
  await assert.rejects(retry(ordinary), { code: 'conflict' });
  assert.equal(updates, 0);
});

test('plugin commands and receipts stay in chat but never enter initial or continued model input', async (t) => {
  const storage = await openSqliteStorage({ dataRoot: await directory(t) });
  const runtimes = fakeRuntimes();
  const inputs = [];
  const bundle = createRuntimeConversationService({
    storage,
    runtimes,
    runtimeProfileId: 'codex',
    pollIntervalMs: 10,
    context: {
      supportsIncrementalHistory: true,
      prepareRecentMainMessages: true,
      compile(context, input) {
        inputs.push(input);
        return compileConversationContext(context, input);
      },
    },
  });
  t.after(async () => {
    await bundle.close();
    await storage.close();
  });
  const { conversations } = bundle;
  const { conversationId } = await conversations.main(owner);
  const plugins = {
    install: async () => ({ name: 'test-clock', version: '1.0.0', pluginId: 'clock' }),
    catalog: () => [],
    update: async () => [{ name: 'test-clock', currentVersion: '1.0.0', status: 'current' }],
  };
  for (const action of ['install', 'update']) {
    const text = 'hh ' + action + ' test-clock';
    await runPluginCommandFromChat(
      owner,
      { conversationId, clientMessageId: action, text },
      action,
      conversations,
      plugins,
      'en',
    );
    const chat = await bundle.chat.get(owner, conversationId);
    assert.equal(chat.messages.at(-2).text, text);
    assert.match(chat.messages.at(-1).text, /test-clock@1\.0\.0/);
    const { recentMessages } = await conversations.decisionState(owner, conversationId);
    assert.ok(!recentMessages.some((message) => message.text.includes('test-clock')));
    // An ordinary held message must still reach the next turn, even with command-like text.
    const held = 'hh install another-' + action;
    await conversations.deliver(owner, {
      conversationId,
      clientMessageId: randomUUID(),
      text: held,
      wake: 'next',
      steer: false,
    });
    const question = 'Tell me a joke after ' + action;
    await conversations.send(owner, {
      conversationId,
      clientMessageId: randomUUID(),
      text: question,
    });
    await eventually(
      async () => (await conversations.snapshot(owner)).turns.at(-1)?.state === 'succeeded',
    );
    const instruction = runtimes.calls.at(-1).context.instruction;
    assert.ok(instruction.includes(question));
    assert.ok(instruction.includes(held));
    assert.doesNotMatch(instruction, /test-clock/);
    assert.ok(!inputs.at(-1).recentMainMessages?.some((m) => m.text.includes('test-clock')));
  }
  assert.equal(runtimes.calls.length, 2);
  assert.equal(inputs.at(-1).continuationOnly, true);

  const before = await conversations.decisionState(owner, conversationId);
  assert.ok(
    before.recentMessages.some((message) => message.text === 'Tell me a joke after update'),
  );
  for (let i = 0; i < 20; i++) {
    await runPluginCommandFromChat(
      owner,
      { conversationId, clientMessageId: randomUUID(), text: 'hh update test-clock' },
      'update',
      conversations,
      plugins,
      'en',
    );
  }
  const after = await conversations.decisionState(owner, conversationId);
  assert.deepEqual(after.recentMessages, before.recentMessages);

  await conversations.send(owner, {
    conversationId,
    clientMessageId: randomUUID(),
    text: 'What was my previous question?',
  });
  await eventually(
    async () => (await conversations.snapshot(owner)).turns.at(-1)?.state === 'succeeded',
  );
  assert.deepEqual(
    inputs.at(-1).recentMainMessages?.map((message) => message.text),
    before.recentMessages.map((message) => message.text),
  );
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

test('the live session decides which target models can switch before saving the selection', async (t) => {
  const storage = await openSqliteStorage({ dataRoot: await directory(t) });
  const runtimes = fakeRuntimes();
  const first = { id: 'a', provider: 'initial' };
  const accepted = { id: 'b', provider: 'other' };
  const rejected = { id: 'rejected', provider: 'other' };
  const requiresNewSession = { id: 'c', provider: 'other' };
  runtimes.models = async () => [first, accepted, rejected, requiresNewSession];
  const adapter = await runtimes.acquire(owner, profile);
  const changes = [];
  adapter.canUpdateSessionModel = (session, model) =>
    session.nativeSessionId === initial.nativeSessionId && model.id !== requiresNewSession.id;
  adapter.updateSessionModel = async (session, pack) => {
    changes.push([session.nativeSessionId, pack.runtime.model]);
    if (pack.runtime.model.id === rejected.id) throw new Error('Native model rejected');
  };
  const bundle = createRuntimeConversationService({
    storage,
    runtimes,
    defaultModel: async () => first,
  });
  t.after(async () => {
    await bundle.close();
    await storage.close();
  });
  const initial = await bundle.chat.main(owner, profile.profileId);
  const select = (model) =>
    bundle.chat.selectRuntime(owner, initial.conversationId, {
      profileId: profile.profileId,
      model,
    });
  const switched = await select(accepted);
  assert.equal(switched.nativeSessionId, initial.nativeSessionId);
  assert.deepEqual(switched.sessions.at(-1).model, accepted);
  await assert.rejects(select(rejected), { code: 'unavailable', message: 'Native model rejected' });
  assert.deepEqual(
    (await bundle.conversations.get(owner, initial.conversationId)).runtimeModel,
    accepted,
  );
  const reopened = await select(requiresNewSession);
  assert.notEqual(reopened.nativeSessionId, initial.nativeSessionId);
  assert.deepEqual(reopened.sessions.at(-1).model, requiresNewSession);
  assert.deepEqual(changes, [
    [initial.nativeSessionId, accepted],
    [initial.nativeSessionId, rejected],
  ]);
});

async function transcriptFixture(t, runtimes, readReference, workspace) {
  const storage = await openSqliteStorage({ dataRoot: await directory(t) });
  const profileId = 'opencode';
  runtimes.list = () => [
    { profileId, kind: 'opencode', hostId: 'local', useConversationTranscript: true },
  ];
  runtimes.capabilities = async () => ({ actions: { readConversation: { available: true } } });
  const adapter = await runtimes.acquire();
  const createSession = adapter.createSession;
  adapter.createSession = async (input) => ({
    ...(await createSession(input)),
    kind: 'opencode',
    ...(input.nativeSessionId && { nativeSessionId: input.nativeSessionId }),
  });
  runtimes.referenceProviders = (_context, read) => [
    acpReferences(
      { id: 'opencode:fixture', profileId, label: 'OpenCode' },
      async () => ({ readReference }),
      { readTranscript: (nativeId) => read(profileId, nativeId) },
    ),
  ];
  const bundle = createRuntimeConversationService({
    storage,
    runtimes,
    pollIntervalMs: 10,
    ...(workspace && {
      context: {
        async compile(context, input) {
          return { ...(await compileConversationContext(context, input)), artifactRoot: workspace };
        },
      },
    }),
  });
  t.after(async () => {
    await bundle.close();
    await storage.close();
  });
  return { bundle, profileId };
}

test('locally saved OpenCode sidechat files require the same delegation for message, artifact and run', async (t) => {
  const workspace = await directory(t);
  const runtimes = fakeRuntimes({ answer: '[Report](report.md)' });
  const session = {
    nativeSessionId: 'imported',
    nativeSessionVersion: 'imported',
    title: 'Imported',
  };
  runtimes.readHistorySession = async () => ({ session, messages: [] });
  const { bundle, profileId } = await transcriptFixture(
    t,
    runtimes,
    () => assert.fail(),
    workspace,
  );
  const { conversationId } = await bundle.chat.resumeHistorySession(owner, profileId, session);
  await bundle.chat.append(owner, { conversationId, clientMessageId: randomUUID(), text: 'ask' });
  const snap = await eventually(async () => {
    const view = await bundle.chat.get(owner, conversationId);
    return view.status === 'succeeded' && view;
  });
  const { runId } = snap;
  const messageId = snap.messages.at(-1).id;
  assert.ok(!messageId.startsWith('native:'));
  const [artifact] = await bundle.conversations.presentArtifacts(
    owner,
    { artifacts: [{ type: 'doc', title: 'Report', path: join(workspace, 'report.md') }] },
    { callId: 'report', origin: { conversationId, runId, artifactRoot: workspace } },
  );
  const delegated = { ...owner, delegationRef: 'other' };
  for (const source of [{ messageId }, { artifactId: artifact.id }, { runId }]) {
    assert.equal(await bundle.chat.fileRoot(owner, conversationId, source), workspace);
    await assert.rejects(bundle.chat.fileRoot(delegated, conversationId, source), {
      code: 'forbidden',
    });
  }
  await assert.rejects(
    bundle.conversations.previewArtifact(delegated, conversationId, artifact.id),
    { code: 'forbidden' },
  );
  const files = createChatInlineImages(bundle.chatImageSource, async () =>
    assert.fail('File resolution must not start'),
  );
  await assert.rejects(files.previewMessageFile(delegated, conversationId, messageId, 0), {
    code: 'forbidden',
  });
});

test('OpenCode previews from Main re-read the saved transcript and original run', async (t) => {
  const runtimes = fakeRuntimes();
  runtimes.readHistorySession = async () =>
    assert.fail('A local transcript cursor must stay local');
  const { bundle, profileId } = await transcriptFixture(t, runtimes, () => assert.fail());
  const main = await bundle.chat.main(owner, profileId);
  await bundle.chat.append(owner, {
    conversationId: main.conversationId,
    clientMessageId: randomUUID(),
    text: 'test',
  });
  const snap = await eventually(async () => {
    const m = await bundle.chat.get(owner, main.conversationId);
    return m.status === 'succeeded' && m;
  });
  const workspace = await directory(t);
  const files = createChatInlineImages(bundle.chatImageSource, async () => ({ root: workspace }));
  const prefix = '<system-reminder/>\n\n';
  const ids = [];
  for (const key of ['first', 'second']) {
    await writeFile(join(workspace, key + '.md'), '# Verified');
    const { messageId } = await bundle.conversations.appendExternalMessage(owner, {
      conversationId: main.conversationId,
      messageKey: key,
      sourceRef: 'speak:' + main.conversationId + ':' + snap.runId,
      text: prefix + '[Report](' + key + '.md)',
    });
    ids.push(messageId);
  }
  const side = await bundle.chat.resumeHistorySession(owner, profileId, {
    nativeSessionId: snap.nativeSessionId,
    title: 'Main',
  });
  const page = await bundle.chat.get(owner, side.conversationId, 1, {
    paged: true,
    source: 'native',
  });
  assert.ok(page.nativeWindow.next);
  await bundle.chat.get(owner, side.conversationId, 1, {
    paged: true,
    source: 'native',
    nativeCursor: page.nativeWindow.next,
  });
  for (const id of ids) {
    const link = side.messages.find((m) => m.id === 'native:' + id);
    assert.ok(link);
    const source = await bundle.chatImageSource(owner, side.conversationId, link.id);
    assert.deepEqual(source, await bundle.chatImageSource(owner, main.conversationId, id));
    assert.equal(source.text, link.text);
    const expected = { kind: 'markdown', content: '# Verified' };
    assert.deepEqual(
      await files.previewMessageFile(owner, side.conversationId, link.id, 0),
      expected,
    );
    assert.deepEqual(
      await files.previewMessageFile(owner, main.conversationId, id, prefix.length),
      expected,
    );
  }
});

test('a reference interleaves Main and sidechat messages in the same native session', async (t) => {
  const runtimes = fakeRuntimes();
  const { bundle, profileId } = await transcriptFixture(t, runtimes, () =>
    assert.fail('Unexpected native read'),
  );
  const main = await bundle.chat.main(owner, profileId);
  async function send(chat, text) {
    await bundle.chat.append(owner, {
      conversationId: chat.conversationId,
      clientMessageId: randomUUID(),
      text,
    });
    return eventually(async () => {
      const snapshot = await bundle.chat.get(owner, chat.conversationId);
      return (
        snapshot.status === 'succeeded' &&
        snapshot.messages.some((m) => m.text === text) &&
        snapshot
      );
    });
  }
  await bundle.conversations.deliver(owner, {
    conversationId: main.conversationId,
    clientMessageId: 'held',
    wake: 'next',
    text: 'Hidden input context',
    displayText: 'Held for the first turn',
  });
  const first = await send(main, 'Main first');
  const id = first.nativeSessionId;
  const side = await bundle.chat.resumeHistorySession(owner, profileId, {
    nativeSessionId: id,
    title: 'From Main',
  });
  assert.equal((await send(side, 'Side next')).nativeSessionId, id);
  assert.equal((await send(main, 'Main again')).nativeSessionId, id);
  const reference = await bundle.referenceProviders(owner)[0].read({ id });
  assert.equal(
    reference.content,
    '用户：\nHeld for the first turn\n\n用户：\nMain first\n\n用户：\nSide next\n\n助手：\nanswer\n\n用户：\nMain again',
  );
});

test('an imported session keeps its external history and pages through the saved continuation once', async (t) => {
  const runtimes = fakeRuntimes();
  const id = 'ses_imported';
  const session = { nativeSessionId: id, nativeSessionVersion: id, title: 'Imported' };
  const messages = [
    { id: 'q', role: 'user', text: 'Original question', createdAt: new Date(1).toISOString() },
    { id: 'a', role: 'assistant', text: 'Original reply', createdAt: new Date(2).toISOString() },
  ];
  runtimes.readHistorySession = async (_context, _profileId, _id, cursor, limit = 1) => {
    const end = cursor ? Number(cursor) : messages.length;
    const start = Math.max(0, end - limit);
    return {
      session,
      messages: messages.slice(start, end),
      ...(start && { nextCursor: String(start) }),
    };
  };
  const { bundle, profileId } = await transcriptFixture(t, runtimes, async () => ({
    id,
    title: session.title,
    messages,
  }));
  const { conversationId } = await bundle.chat.resumeHistorySession(owner, profileId, session);
  await bundle.chat.append(owner, {
    conversationId,
    clientMessageId: 'follow-up',
    text: 'Continue with private context',
    displayText: 'Continue',
  });
  const completed = await eventually(async () => {
    const chat = await bundle.chat.get(owner, conversationId);
    return chat.status === 'succeeded' && chat;
  });
  const nativeRunId = completed.events.find(({ event }) => event.nativeRunId).event.nativeRunId;
  messages.push(
    { id: 'echo', role: 'user', text: 'Compiled prompt', nativeRunId },
    { id: 'ack', role: 'assistant', text: 'Hidden acknowledgement', nativeRunId },
  );
  const reference = (context) => bundle.referenceProviders(context)[0].read({ id });
  assert.equal(
    (await reference(owner)).content,
    '用户：\nOriginal question\n\n助手：\nOriginal reply\n\n用户：\nContinue\n\n助手：\nanswer',
  );
  await assert.rejects(reference({ ...owner, principalId: 'bob' }), { code: 'forbidden' });
  const delegated = { ...owner, delegationRef: 'other' };
  await assert.rejects(reference(delegated), { code: 'forbidden' });
  await assert.rejects(
    bundle.chat.get(delegated, conversationId, 1, { paged: true, source: 'conversation' }),
    { code: 'forbidden' },
  );

  const expected = ['Original question', 'Original reply', 'Continue', 'answer'];
  // Desktop grows the window. A cursor client should not have to request an empty page.
  const recent = await bundle.chat.get(owner, conversationId, 2);
  assert.deepEqual(
    recent.messages.map((m) => m.text),
    expected.slice(-2),
  );
  assert.ok(recent.hasEarlier);
  const expanded = await bundle.chat.get(owner, conversationId, 4);
  assert.deepEqual(
    expanded.messages.map((m) => m.text),
    expected,
  );
  assert.ok(!expanded.hasEarlier);

  messages[1].text = '[Report](report.md)';
  const visible = await bundle.chat.get(owner, conversationId, 4);
  assert.ok(visible.messages.some((m) => m.id === 'native:a'));
  assert.equal(await bundle.chatImageSource(delegated, conversationId, 'native:a'), null);
  messages[1].nativeRunId = nativeRunId;
  assert.equal(await bundle.chatImageSource(owner, conversationId, 'native:a'), null);
  delete messages[1].nativeRunId;
  messages[1].text = 'Original reply';
  const texts = [];
  let window = { paged: true };
  for (let i = 0; ; i++) {
    assert.ok(i < messages.length + 2, 'History pagination did not terminate');
    const page = await bundle.chat.get(owner, conversationId, 1, window);
    assert.equal(page.messages.length, 1);
    texts.unshift(...page.messages.map((m) => m.text));
    if (!page.hasEarlier) break;
    window =
      page.messageWindow?.firstSeq > 1
        ? { paged: true, source: 'conversation', beforeSeq: page.messageWindow.firstSeq }
        : { paged: true, source: 'native', nativeCursor: page.nativeWindow?.next };
  }
  assert.deepEqual(texts, expected);

  runtimes.readHistorySession = async (_ctx, _profile, _id, cursor) => ({
    session,
    messages: messages.slice(-1),
    nextCursor: cursor === 'older' ? 'newer' : 'older',
  });
  await assert.rejects(
    bundle.chat.get(owner, conversationId, 1, { paged: true, source: 'native' }),
    /Invalid native history pagination/,
  );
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

test('picker probes only the target through the Gateway and switches a managed draft in place', async (t) => {
  const storage = await openSqliteStorage({ dataRoot: await directory(t) });
  const runtimes = fakeRuntimes();
  const probes = [];
  runtimes.list = () => [
    profile,
    { profileId: 'pi', kind: 'pi', hostId: 'local', defaultPermission: 'ask' },
  ];
  runtimes.capabilities = async (_context, id) => {
    probes.push(id);
    return { kind: id };
  };
  runtimes.models = async (_context, id) => [
    {
      id: 'model',
      name: 'Model',
      source: 'native',
      ...(id === 'codex' ? { reasoningEfforts: ['high'] } : {}),
    },
  ];
  const bundle = createRuntimeConversationService({ storage, runtimes, runtimeProfileId: 'codex' });
  const gateway = await startGateway(
    { host: '127.0.0.1', port: 0 },
    {
      conversations: bundle.conversations,
      services: { conversations: bundle.chat, runtimes },
      authenticate: async () => owner,
      status: { protocolVersion: 1, persistence: 'sqlite', execution: 'external' },
    },
  );
  t.after(async () => {
    await gateway.close();
    await bundle.close();
    await storage.close();
  });
  const headers = { authorization: 'Bearer picker', 'content-type': 'application/json' };
  const desktop = createChatClient({
    request: async (path, method = 'GET', body) => {
      const response = await fetch(gateway.url + path, {
        method,
        headers,
        body: JSON.stringify(body),
      });
      assert.equal(response.status, 200, path);
      return response.json();
    },
  });
  t.after(() => desktop.close());
  const directoryEntries = await desktop.profiles(undefined, 'selection');
  assert.equal(directoryEntries.length, 2);
  assert.deepEqual(probes, []);
  const target = directoryEntries.find((p) => p.kind === 'pi');
  assert.equal(
    (await desktop.profiles(target.kind, true, target.profileId))[0].availability,
    'ready',
  );
  assert.deepEqual(probes, ['pi']);
  const main = await desktop.mainConversation();
  const initial = await desktop.selectRuntime(main.conversationId, {
    profileId: 'codex',
    model: { id: 'model', reasoningEffort: 'high' },
    permission: 'auto',
  });
  assert.equal(initial.model.reasoningEffort, 'high');
  const switched = await desktop.selectRuntime(main.conversationId, {
    profileId: 'pi',
    model: { id: 'model' },
    permission: 'auto',
  });
  assert.equal(switched.permission, 'ask');
  assert.deepEqual(switched.model, { id: 'model' });
  const history = await bundle.chat.createHistoryDraft(owner, 'codex', randomUUID());
  assert.deepEqual(history.sidechatRuntimeIds, ['codex', 'pi']);
  const updated = await desktop.selectRuntime(history.conversationId, {
    profileId: 'pi',
    model: { id: 'model' },
  });
  assert.equal(updated.profileId, 'pi');
  assert.equal(updated.conversationId, history.conversationId);
  assert.equal(updated.nativeSessionId, '');
});

test('sidechat resumes only the latest profile and hands off once per switch across restarts', async (t) => {
  const runtimes = fakeRuntimes();
  runtimes.list = () => [profile, { ...profile, profileId: 'second', kind: 'pi' }];
  const adapter = await runtimes.acquire();
  runtimes.acquire = async (_context, target) => ({
    ...adapter,
    async createSession(input) {
      const result = await adapter.createSession(input);
      return {
        ...result,
        kind: target.kind,
        nativeSessionId: input.nativeSessionId ?? result.nativeSessionId,
      };
    },
  });
  const side = await titleFixture(t, {
    runtimes,
    context: {
      async compile(context, input) {
        const pack = await compileConversationContext(context, input);
        return {
          ...pack,
          nativeInstruction: 'memory\n\n' + input.trigger.text,
          promptMemoryPrefix: { initial: 6, continuation: 6 },
        };
      },
    },
  });
  const id = side.conversationId;
  await side.finishTurn('first prompt');
  for (const actor of [
    { ...owner, delegationRef: 'other' },
    { ...owner, principalId: 'other' },
  ])
    await assert.rejects(side.chat.selectRuntime(actor, id, { profileId: 'second' }), {
      code: 'forbidden',
    });
  await assert.rejects(side.chat.selectRuntime(owner, id, { profileId: 'unknown' }), {
    code: 'forbidden',
  });
  const next = await side.chat.selectRuntime(owner, id, { profileId: 'second' });
  assert.equal(next.conversationId, id);
  assert.equal(next.nativeSessionId, '');
  await side.restart();
  await side.finishTurn('second prompt');
  const second = await side.chat.get(owner, id);
  assert.equal(second.profileId, 'second');
  assert.equal(runtimes.sessions[1].nativeSessionId, undefined);
  assert.equal(runtimes.sessions[1].nativeHistoryRootId, undefined);
  const instruction = runtimes.calls[1].context.instruction;
  assert.match(
    instruction,
    /^memory\n\nThe saved chat history.*Original runtime: codex\/codex.*User: first prompt.*Assistant: answer.*second prompt$/s,
  );
  assert.equal(instruction.split('second prompt').length, 2);
  await side.finishTurn('third prompt');
  assert.equal(runtimes.sessions[2].nativeSessionId, second.nativeSessionId);
  assert.equal(runtimes.calls[2].context.instruction, 'memory\n\nthird prompt');
  await side.chat.selectRuntime(owner, id, { profileId: 'codex' });
  await side.finishTurn('last prompt');
  assert.equal(runtimes.sessions[3].nativeSessionId, undefined);
  assert.equal(runtimes.sessions[3].nativeHistoryRootId, undefined);
  assert.match(
    runtimes.calls[3].context.instruction,
    /Original runtime: second\/pi.*User: third prompt.*last prompt$/s,
  );
  assert.deepEqual(
    (await side.chat.get(owner, id)).messages.filter((m) => m.role === 'user').map((m) => m.text),
    ['first prompt', 'second prompt', 'third prompt', 'last prompt'],
  );
});

test('a running sidechat cannot change profiles', async (t) => {
  const runtimes = fakeRuntimes({ approvals: true });
  runtimes.list = () => [profile, { ...profile, profileId: 'second' }];
  const side = await titleFixture(t, { runtimes });
  await side.send('wait');
  await eventually(() => runtimes.calls.length);
  try {
    await assert.rejects(
      side.chat.selectRuntime(owner, side.conversationId, { profileId: 'second' }),
      { code: 'conflict' },
    );
  } finally {
    runtimes.approval.resolve();
  }
});

test('forked sidechat verifies inherited ownership and never resumes a stale Codex root', async (t) => {
  const runtimes = fakeRuntimes();
  runtimes.list = () => [profile, { ...profile, profileId: 'other' }];
  runtimes.sidechatForkCapabilities = () => ({ whole: true, throughTurn: true });
  let duringFork;
  runtimes.forkSidechat = async (_ctx, _session, _turn, reserve) => {
    await reserve();
    await duringFork?.();
    return 'fork-root';
  };
  const side = await titleFixture(t, { runtimes });
  await side.finishTurn('inherited');
  const fork = () =>
    side.chat.forkSidechat(owner, {
      action: 'fork',
      conversationId: side.conversationId,
      requestId: randomUUID(),
    });
  const { conversationId } = await fork();
  const select = (profileId) => side.chat.selectRuntime(owner, conversationId, { profileId });
  await select('other');
  const input = { conversationId, clientMessageId: randomUUID(), text: 'next' };
  await assert.rejects(side.chat.append({ ...owner, principalId: 'other' }, input), {
    code: 'forbidden',
  });
  await assert.rejects(side.conversations.send({ ...owner, delegationRef: 'other' }, input), {
    code: 'forbidden',
  });
  for (const text of ['next', 'back', 'again']) {
    if (text === 'back') await select('codex');
    const { turn } = await side.conversations.send(owner, {
      conversationId,
      clientMessageId: randomUUID(),
      text,
    });
    await eventually(async () =>
      (await side.conversations.snapshot(owner, conversationId)).turns.some(
        (t) => t.turnId === turn.turnId && t.state === 'succeeded',
      ),
    );
    assert.equal(runtimes.sessions.at(-1).nativeHistoryRootId, undefined);
  }
  assert.match(runtimes.calls[1].context.instruction, /User: inherited/);
  assert.equal(runtimes.sessions[2].nativeSessionId, undefined);
  assert.equal(runtimes.calls[3].context.instruction, 'again');
  assert.ok((await side.chat.get(owner, conversationId)).messages.every((m) => !m.canFork));
  assert.equal(
    (await side.chat.sidechats(owner)).sessions.find((s) => s.conversationId === conversationId)
      .canCopy,
    undefined,
  );
  await assert.rejects(
    side.chat.forkSidechat(owner, { action: 'fork', conversationId, requestId: randomUUID() }),
    /Native fork unavailable/,
  );
  duringFork = () => side.chat.selectRuntime(owner, side.conversationId, { profileId: 'other' });
  await assert.rejects(fork(), /Runtime changed during fork/);
});

test('replaying Pi draft creation preserves the profile chosen through the runtime route', async (t) => {
  const runtimes = fakeRuntimes();
  runtimes.list = () => [profile, { ...profile, kind: 'pi', profileId: 'pi' }];
  const started = Promise.withResolvers();
  const result = Promise.withResolvers();
  const side = await titleFixture(t, {
    runtimes,
    defaultModel: async (_ctx, id) => {
      if (id !== 'pi') return;
      started.resolve();
      return result.promise;
    },
  });
  const key = randomUUID();
  const create = () => side.chat.createHistoryDraft(owner, 'pi', key);
  const { conversationId } = await side.conversations.create(owner, {
    clientConversationId: key,
    historyProfileId: 'pi',
    title: '',
  });
  const delayed = create();
  await started.promise;
  const handle = createApplicationHandler(
    { conversations: side.chat, authenticate: async () => owner },
    () => 'http://localhost',
  );
  let updated;
  await handle(
    {
      method: 'POST',
      url: '/v1/chat/conversations/' + conversationId + '/runtime',
      headers: {
        host: 'localhost',
        authorization: 'Bearer test',
        'content-type': 'application/json',
      },
      async *iterator() {
        yield Buffer.from(JSON.stringify({ profileId: 'codex' }));
      },
    },
    {
      writeHead: (code) => assert.equal(code, 200),
      end: (body) => {
        updated = JSON.parse(body);
      },
    },
  );
  assert.equal(updated.conversationId, conversationId);
  assert.equal(updated.profileId, 'codex');
  result.resolve({ id: 'pi-default' });
  assert.equal((await delayed).profileId, 'codex');
  assert.equal((await create()).profileId, 'codex');
});

test('a failed idle session close leaves the handoff available to the next turn', async (t) => {
  const runtimes = fakeRuntimes();
  runtimes.list = () => [
    { ...profile, kind: 'opencode' },
    { ...profile, profileId: 'second' },
  ];
  const adapter = await runtimes.acquire();
  let attempts = 0;
  runtimes.acquire = async (_ctx, target) => ({
    ...adapter,
    async createSession(input) {
      return { ...(await adapter.createSession(input)), kind: target.kind };
    },
    async closeSession() {
      if (++attempts === 1) throw new Error('close failed');
    },
  });
  const side = await titleFixture(t, { runtimes });
  await side.finishTurn('source prompt');
  await side.chat.selectRuntime(owner, side.conversationId, { profileId: 'second' });
  await side.waitForTurn(await side.send('failed attempt'), 'failed');
  await side.finishTurn('retry');
  assert.match(
    runtimes.calls.at(-1).context.instruction,
    /Original runtime: codex\/opencode.*User: source prompt.*retry$/s,
  );
  assert.equal(runtimes.sessions.at(-1).nativeSessionId, undefined);
});

// Bind the prepared Main request to a live host session with a controlled SDK.
async function bindMainRun(runtimes) {
  const result = Promise.withResolvers();
  const host = await createHarnessRuntime({
    context: owner,
    profile: runtimes.list()[0],
    extension: { tools: [] },
    product: {},
    activeToolNames: async () => [],
    bindSession() {},
    bindRun() {},
    harness: {
      describeCapabilities: async () => ({
        configuration: [],
        capabilities: {
          'session.updateModel': { status: 'unsupported' },
          'session.updateInstructions': { status: 'unsupported' },
          'turn.reconcile': { status: 'unsupported' },
        },
      }),
      describe: async () => ({ availability: 'ready', capabilities: { imageInput: true } }),
      subscribeSubagents: () => () => {},
      createConversation: async () => ({ id: randomUUID(), nativeId: randomUUID() }),
      sessionVersion: () => undefined,
      startRun: () => ({
        accepted: Promise.resolve({ nativeRunId: randomUUID() }),
        result: result.promise,
      }),
      getSession: () => ({}),
      closeSession() {},
      releaseRun() {},
    },
  });
  const { runtimeSessionId } = await host.adapter.createSession(runtimes.sessions[0]);
  await host.adapter.send({ ...runtimes.calls[0], runtimeSessionId });
  return {
    origin: () => host.resolveToolOrigin(runtimeSessionId),
    async finish() {
      result.resolve({ status: 'completed', text: 'done' });
      await result.promise;
      await host.close();
    },
  };
}

for (const [saved, defaultPermission, expected] of [
  [undefined, 'auto', 'auto'],
  ['ask', 'auto', 'ask'],
  ['auto', 'ask', 'auto'],
  ['full', 'auto', 'full'],
  [undefined, undefined, undefined],
]) {
  test(`dispatch uses Main's first turn permission (saved ${saved}, default ${defaultPermission})`, async (t) => {
    const storage = await openSqliteStorage({ dataRoot: await directory(t) });
    const runtimes = fakeRuntimes();
    runtimes.list = () => [{ ...profile, defaultPermission }];
    const { chat, conversations, close } = createRuntimeConversationService({
      storage,
      runtimes,
      runtimeProfileId: 'codex',
      pollIntervalMs: 10,
    });
    t.after(async () => {
      await close();
      await storage.close();
    });
    const { conversationId } = await conversations.main(owner);
    if (saved)
      await chat.selectRuntime(owner, conversationId, { profileId: 'codex', permission: saved });
    await chat.append(owner, { conversationId, clientMessageId: 'main', text: 'start' });
    await eventually(() => runtimes.calls.length);
    const main = await bindMainRun(runtimes);
    const tools = dispatchTools(chat, conversations);
    const dispatch = () =>
      tools.invoke(owner, {
        name: 'sidechat_dispatch',
        callId: 'dispatch',
        runId: runtimes.calls[0].runId,
        origin: main.origin(),
        input: { title: 'Check', prompt: 'Run checks' },
      });
    assert.equal(main.origin().permission, expected ?? null);
    const { output } = await dispatch().finally(main.finish);
    await assert.rejects(dispatch(), /verified Main Chat run/);
    await eventually(() => runtimes.calls.length === 2);
    assert.equal(
      runtimes.sessions.find((s) => s.purpose === 'sidechat').context.runtime?.permission,
      expected,
    );
    assert.equal(runtimes.calls[1].context.runtime?.permission, expected);
    assert.equal(output.permission, expected ?? null);
    assert.equal((await conversations.main(owner)).runtimePermission, saved);
  });
}

test('dispatch respects frozen ask and never falls back to a more permissive worker mode', async (t) => {
  const storage = await openSqliteStorage({ dataRoot: await directory(t) });
  const runtimes = fakeRuntimes({ wakeFailure: true });
  let permissionModes = ['ask', 'full'];
  runtimes.list = () => [{ ...profile, permissionModes, defaultPermission: 'full' }];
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
  const { chat, conversations } = bundle;
  const main = await conversations.main(owner);
  await chat.selectRuntime(owner, main.conversationId, { profileId: 'codex', permission: 'full' });
  let concurrentPermission = 'full';
  const tools = dispatchTools(chat, conversations, (id) =>
    chat.selectRuntime(owner, id, { profileId: 'codex', permission: concurrentPermission }),
  );
  const dispatch = (permission) =>
    tools.invoke(owner, {
      name: 'sidechat_dispatch',
      callId: 'dispatch',
      runId: 'main',
      origin: { conversationId: main.conversationId, runId: 'main', permission },
      input: { title: 'Check', prompt: 'Run checks' },
    });
  for (const permission of ['ask', 'auto']) {
    const { output } = await dispatch(permission);
    assert.equal(output.permission, 'ask');
    // The first worker resumes automatically after an interrupted send.
    if (permission === 'ask') await eventually(() => runtimes.calls.length === 2);
    assert.equal(output.permissionFallback, permission === 'auto' ? 'ask' : undefined);
  }
  await eventually(() => runtimes.calls.length === 3);
  assert.deepEqual(
    runtimes.calls.map((call) => call.context.runtime.permission),
    ['ask', 'ask', 'ask'],
  );
  assert.ok(runtimes.sessions.length >= 2);
  for (const session of runtimes.sessions) assert.equal(session.context.runtime.permission, 'ask');
  concurrentPermission = 'ask';
  const { output } = await dispatch('full');
  const failed = await eventually(async () =>
    (await conversations.snapshot(owner, output.conversationId)).turns.find(
      (turn) => turn.state === 'failed',
    ),
  );
  assert.match(failed.reason, /permission changed/);
  const count = async () => (await chat.sidechats(owner, { limit: 20 })).sessions.length;
  const before = await count();
  permissionModes = ['full'];
  await assert.rejects(dispatch('ask'), /cannot enforce/);
  permissionModes = [];
  await assert.rejects(dispatch('auto'), /cannot enforce/);
  runtimes.list = () => [{ ...profile, kind: 'claude-code', defaultPermission: 'full' }];
  await assert.rejects(dispatch(null), /requires an explicit dispatch permission/);
  assert.equal(await count(), before);
  assert.equal((await conversations.main(owner)).runtimePermission, 'full');
  assert.equal(runtimes.calls.length, 3);
});

test('digest review regression: live Main receives a digest once', async (t) => {
  const runtimes = fakeRuntimes();
  const packs = [];
  const { conversations } = await titleFixture(t, {
    runtimes,
    context: {
      supportsIncrementalHistory: true,
      async compile(ctx, input) {
        const pack = await compileConversationContext(ctx, input);
        packs.push(pack);
        return pack;
      },
    },
  });
  const { conversationId } = await conversations.main(owner);
  async function ask(text) {
    const { turn } = await conversations.send(owner, {
      conversationId,
      clientMessageId: randomUUID(),
      text,
    });
    await eventually(async () =>
      (await conversations.snapshot(owner)).turns.some(
        (x) => x.turnId === turn.turnId && x.state === 'succeeded',
      ),
    );
  }
  await ask('Hello');
  await conversations.appendExternalMessage(owner, {
    conversationId,
    messageKey: 'batch',
    sourceRef: 'output-digest:batch',
    text: '- orchard update',
  });
  await conversations.appendExternalMessage(owner, {
    conversationId,
    messageKey: 'hidden',
    sourceRef: 'private:hidden',
    text: 'hidden receipt',
  });
  await ask('Tell me more about the first item');
  const next = packs.at(-1).continuation;
  assert.equal(next.split('orchard update').length, 2);
  assert.doesNotMatch(next, /hidden receipt/);
  await ask('Thanks');
  assert.doesNotMatch(packs.at(-1).continuation, /orchard update/);
});

test('digest review regression: reviewer lists and expands only eligible digests', async (t) => {
  const side = await titleFixture(t, {});
  const { conversations } = side;
  const { conversationId } = await conversations.main(owner);
  assert.notEqual(conversationId, side.conversationId);
  const append = (key, id = conversationId, source = 'output-digest:') =>
    conversations.appendExternalMessage(owner, {
      conversationId: id,
      messageKey: key,
      sourceRef: source + key,
      text: '- ' + key,
    });
  const digest = await append('batch');
  assert.equal(digest.role, 'system');
  assert.equal(digest.origin, undefined);
  const hidden = await append('hidden', conversationId, 'private:');
  const other = await append('other', side.conversationId);
  const list = async (refs) =>
    (await conversations.outputMessages(owner, { conversationId, refs })).map((m) => m.messageId);
  const refs = [digest.messageId, other.messageId];
  assert.deepEqual(await list([]), [digest.messageId]);
  assert.deepEqual(await list(refs), [digest.messageId]);
  assert.deepEqual(await list([hidden.messageId]), [digest.messageId]);
  for (let i = 0; i < 14; i++) await append('later' + i);
  assert.ok(!(await list([])).includes(digest.messageId));
  const expanded = await list(refs);
  assert.equal(expanded.filter((id) => id === digest.messageId).length, 1);
  assert.ok(!expanded.includes(other.messageId));
});
