import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openSqliteStorage } from '../../plugins/storage/sqlite/dist/index.js';
import { createRuntimeConversationService } from '../../packages/conversations/dist/index.js';
import { startGateway } from '../../packages/gateway/dist/index.js';
import { createChatClient, createGatewayClient } from '../../packages/client-sdk/dist/index.js';

const owner = {
  scope: { tenantId: 'sidechat-test', accountId: 'alice', agentId: 'pa' },
  principalId: 'alice',
  requestId: 'test',
  traceId: 'test',
};
async function fixture(
  t,
  {
    models,
    readHistorySession,
    defaultModel,
    listProfiles,
    sidechatProfiles,
    historyProfiles,
  } = {},
) {
  const root = await mkdtemp(join(tmpdir(), 'hh-sidechats-'));
  const storage = await openSqliteStorage({ dataRoot: root });
  const profiles = ['codex', 'pi'].map((kind) => ({
    profileId: kind,
    kind,
    hostId: 'test',
  }));
  const nativeReads = [];
  const native = new Map();
  const runtimes = {
    list: () => listProfiles ?? profiles,
    sidechatSources: () =>
      (sidechatProfiles ?? profiles).map(({ profileId, kind }) => ({ profileId, kind })),
    historySources: () =>
      (historyProfiles ?? profiles).map(({ profileId, kind }) => ({ profileId, kind })),
    listHistorySessions: async () => assert.fail('Must not enumerate native history'),
    ...(models && { models }),
    readHistorySession:
      readHistorySession ??
      (async () => assert.fail('Listing hi harness chats must not read transcripts')),
    async workspace(_context, profileId) {
      assert.equal(profileId, 'codex');
      return {
        thread: async (id) => {
          nativeReads.push(id);
          assert.ok(native.has(id));
          return native.get(id);
        },
      };
    },
  };
  const options = { storage, runtimes, defaultModel };
  let bundle = createRuntimeConversationService(options);
  t.after(async () => {
    await bundle.close();
    await storage.close();
    await rm(root, { recursive: true, force: true });
  });
  return {
    storage,
    native,
    nativeReads,
    get bundle() {
      return bundle;
    },
    async restart() {
      await bundle.close();
      bundle = createRuntimeConversationService(options);
    },
  };
}

test('Gateway exposes only hi harness sidechat management, validates commands, and removes native import routes', async (t) => {
  const f = await fixture(t);
  const gateway = await startGateway(
    { host: '127.0.0.1', port: 0 },
    {
      conversations: f.bundle.conversations,
      services: { conversations: f.bundle.chat },
      authenticate: async () => owner,
      status: { protocolVersion: 1, persistence: 'sqlite', execution: 'external' },
    },
  );
  t.after(() => gateway.close());
  const transport = createGatewayClient({ baseUrl: gateway.url, token: 'isolated-sidechat-test' });
  const client = createChatClient({
    request: (path, method = 'GET', body) => transport.request(method, path, body),
  });
  await client.manageSidechats({ action: 'folder-create', folderId: 'folder', name: 'Local' });
  await client.manageSidechats({
    action: 'folder-create',
    folderId: 'nested',
    name: 'Nested',
    parentId: 'folder',
  });
  assert.equal(
    (await client.sidechats()).folders.find((folder) => folder.id === 'nested').parentId,
    'folder',
  );
  await client.manageSidechats({ action: 'folder-move', folderId: 'nested', parentId: null });
  assert.equal(
    (await client.sidechats()).folders.find((folder) => folder.id === 'nested').parentId,
    null,
  );
  const created = await client.createHistoryDraft('codex', 'client-draft');
  // Recovering an unknown response with the same key must return the original draft.
  const recovered = await Promise.all([
    client.createHistoryDraft('codex', 'client-draft'),
    client.createHistoryDraft('codex', 'client-draft'),
  ]);
  assert.ok(recovered.every((draft) => draft.conversationId === created.conversationId));
  assert.equal((await client.sidechats()).sessions.length, 1);

  const missingModel = await fetch(gateway.url + '/v1/chat/history-sessions/create', {
    method: 'POST',
    headers: {
      authorization: 'Bearer isolated-sidechat-test',
      'content-type': 'application/json',
    },
    body: JSON.stringify({ profileId: 'pi', clientConversationId: 'pi-without-model' }),
  });
  assert.equal(missingModel.status, 409);
  assert.equal((await missingModel.json()).error, 'sidechat_model_required');
  assert.equal((await client.sidechats()).sessions.length, 1);

  await client.manageSidechats({
    action: 'move',
    conversationId: created.conversationId,
    folderId: 'folder',
  });
  assert.equal((await client.sidechats()).sessions[0].folderId, 'folder');
  for (const body of [
    { action: 'folder-create', folderId: 'x', name: ' ' },
    { action: 'folder-create', folderId: 'x', name: 'X', roots: ['/tmp'] },
    { action: 'folder-create', folderId: 'x', name: 'X', parentId: 12 },
    { action: 'folder-move', folderId: 'folder' },
    { action: 'rename', conversationId: created.conversationId, name: 'x'.repeat(121) },
  ]) {
    const response = await fetch(gateway.url + '/v1/chat/sidechats', {
      method: 'POST',
      headers: {
        authorization: 'Bearer isolated-sidechat-test',
        'content-type': 'application/json',
      },
      body: JSON.stringify(body),
    });
    assert.equal(response.status, 400);
    assert.equal((await response.json()).error, 'invalid_input');
  }
  for (const path of ['codex-workspace', 'history-sessions/list', 'history-sessions/open']) {
    const response = await fetch(gateway.url + '/v1/chat/' + path, {
      method: 'POST',
      headers: {
        authorization: 'Bearer isolated-sidechat-test',
        'content-type': 'application/json',
      },
      body: '{}',
    });
    assert.equal(response.status, 404, path);
  }
});

test('Pi requires a usable model for new drafts and recovers committed drafts by their original key', async (t) => {
  const model = { id: 'configured', provider: 'hh-pi' };
  let defaultModel;
  let catalogReads = 0;
  const f = await fixture(t, {
    defaultModel: async () => {
      catalogReads++;
      return defaultModel;
    },
  });
  const create = (clientKey) => f.bundle.chat.createHistoryDraft(owner, 'pi', clientKey);
  const list = () => f.bundle.chat.sidechats(owner);
  const missing = { code: 'sidechat_model_required' };

  await assert.rejects(create('unwritten'), missing);
  assert.deepEqual((await list()).sessions, []);

  defaultModel = model;
  const [draft, concurrent] = await Promise.all([create('committed'), create('committed')]);
  assert.equal(concurrent.conversationId, draft.conversationId);
  assert.deepEqual(draft.model, model);

  defaultModel = undefined;
  await f.restart();
  const readsBeforeRecovery = catalogReads;
  assert.equal((await create('committed')).conversationId, draft.conversationId);
  assert.equal(catalogReads, readsBeforeRecovery);
  await assert.rejects(create('unwritten'), missing);
  assert.equal((await list()).sessions.length, 1);

  defaultModel = model;
  const created = await create('unwritten');
  assert.notEqual(created.conversationId, draft.conversationId);
  assert.deepEqual(created.model, model);
  assert.equal((await list()).sessions.length, 2);
});

test('restoring an unconfigured sidechat commits its native model or the available default without replacing an explicit choice', async (t) => {
  const profileId = 'codex';
  const defaultModel = { id: 'default-model' };
  const other = { id: 'same-id', provider: 'hh-account', accountProviderId: 'account' };
  const available = [defaultModel, { id: 'same-id' }, other].map((model) => ({
    ...model,
    name: model.id,
    source: model.provider ? 'custom' : 'native',
  }));
  let readModel = { id: 'same-id', provider: 'openai' };
  let loadDefault = async () => defaultModel;
  const f = await fixture(t, {
    models: async () => available,
    defaultModel: () => loadDefault(),
    readHistorySession: async (_context, _profile, id) => ({
      session: { nativeSessionId: id, nativeSessionVersion: id, title: 'history' },
      model: readModel,
      messages: [],
    }),
  });
  const bind = async (nativeSessionId) =>
    (
      await f.bundle.conversations.bindConversation(owner, {
        nativeSessionId,
        nativeSessionVersion: nativeSessionId,
        profileId,
        title: 'history',
      })
    ).conversationId;
  const choose = (id, model) => f.bundle.chat.selectRuntime(owner, id, { profileId, model });
  const id = await bind('native-a');
  assert.deepEqual((await choose(id)).model, { id: 'same-id' });
  readModel = { id: 'same-id', provider: 'hh-account' };
  assert.deepEqual((await choose(await bind('native-b'))).model, other);
  readModel = { id: 'gone' };
  assert.deepEqual((await choose(await bind('native-c'))).model, defaultModel);
  assert.deepEqual((await choose(id, other)).model, other);
  await f.restart();
  assert.deepEqual((await choose(id)).model, other);
  const draft = await f.bundle.chat.createHistoryDraft(owner, profileId, 'empty-draft');
  const pendingDefault = Promise.withResolvers();
  const started = Promise.withResolvers();
  loadDefault = () => {
    started.resolve();
    return pendingDefault.promise;
  };
  const automatic = choose(draft.conversationId);
  await started.promise;
  await choose(draft.conversationId, other);
  pendingDefault.resolve(defaultModel);
  assert.deepEqual((await automatic).model, other);
  loadDefault = async () => {
    throw Error('catalog offline');
  };
  const empty = await bind('native-d');
  await assert.rejects(choose(empty), /catalog offline/);
  assert.equal((await f.bundle.chat.get(owner, empty)).model, undefined);
  loadDefault = async () => undefined;
  assert.equal((await choose(empty)).model, undefined);
});

test('decouples sidechat creation from native history browsing for antigravity, claude-code, and opencode', async (t) => {
  const sidechatProfiles = [
    { profileId: 'codex', kind: 'codex', hostId: 'test' },
    { profileId: 'antigravity', kind: 'antigravity', hostId: 'test', defaultPermission: 'auto' },
    { profileId: 'claude-code', kind: 'claude-code', hostId: 'test' },
    { profileId: 'opencode', kind: 'opencode', hostId: 'test' },
  ];
  const historyProfiles = [{ profileId: 'codex', kind: 'codex', hostId: 'test' }];
  const openclaw = { profileId: 'openclaw', kind: 'openclaw', hostId: 'test' };
  const f = await fixture(t, {
    listProfiles: [...sidechatProfiles, openclaw],
    sidechatProfiles,
    historyProfiles,
  });

  const gateway = await startGateway(
    { host: '127.0.0.1', port: 0 },
    {
      conversations: f.bundle.conversations,
      services: { conversations: f.bundle.chat },
      authenticate: async () => owner,
      status: { protocolVersion: 1, persistence: 'sqlite', execution: 'external' },
    },
  );
  t.after(() => gateway.close());
  const transport = createGatewayClient({ baseUrl: gateway.url, token: 'decoupled-sidechat-test' });
  const request = (path, method = 'GET', body) => transport.request(method, path, body);
  const client = createChatClient({ request });

  assert.deepEqual(
    (await client.historySources()).map((s) => s.profileId),
    ['codex', 'antigravity', 'claude-code', 'opencode'],
  );
  const workspace = await client.sidechats();
  assert.deepEqual(
    workspace.sources.map((s) => s.profileId),
    ['codex', 'antigravity', 'claude-code', 'opencode'],
  );

  for (const kind of ['antigravity', 'claude-code', 'opencode']) {
    const draft = await client.createHistoryDraft(kind, 'draft-' + kind);
    assert.equal(draft.purpose, 'history');
    assert.equal(draft.profileId, kind);
    assert.equal(draft.kind, kind);
  }

  const sessions = (await client.sidechats()).sessions;
  assert.deepEqual(sessions.map((s) => s.profileId).sort(), [
    'antigravity',
    'claude-code',
    'opencode',
  ]);

  await assert.rejects(client.createHistoryDraft('openclaw', 'draft-openclaw'), { status: 400 });
  await assert.rejects(f.bundle.chat.createHistoryDraft(owner, 'openclaw', 'draft-openclaw-2'), {
    code: 'invalid_request',
    message: 'Runtime does not support native sidechats',
  });

  for (const kind of ['antigravity', 'claude-code', 'opencode', 'openclaw']) {
    await assert.rejects(client.historySessions(kind), { status: 400 });
    await assert.rejects(f.bundle.chat.historySessions(owner, kind), {
      code: 'invalid_request',
      message: 'Runtime does not support native history',
    });
    await assert.rejects(client.resumeHistorySession(kind, { nativeSessionId: 'ext-1' }), {
      status: 400,
    });
    await assert.rejects(
      f.bundle.chat.resumeHistorySession(owner, kind, { nativeSessionId: 'ext-1' }),
      {
        code: 'invalid_request',
        message: 'Runtime does not support native history',
      },
    );
  }
});

test('rejects a model switch on a bound OpenClaw side chat', async (t) => {
  const openclaw = { profileId: 'openclaw', kind: 'openclaw', hostId: 'test' };
  const f = await fixture(t, {
    listProfiles: [openclaw],
    sidechatProfiles: [openclaw],
    historyProfiles: [],
  });
  const bound = (
    await f.bundle.conversations.bindConversation(owner, {
      nativeSessionId: 'native-openclaw',
      nativeSessionVersion: 'native-openclaw',
      profileId: 'openclaw',
      title: 'history',
    })
  ).conversationId;

  // OpenClaw cannot update a bound session's model in place, and resuming with a different model
  // fails the native label/fingerprint check, so the switch is rejected up front (issue #312).
  await assert.rejects(
    f.bundle.chat.selectRuntime(owner, bound, {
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
