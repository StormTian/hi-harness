import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { openSqliteStorage } from '../../plugins/storage/sqlite/dist/index.js';
import { createRuntimeConversationService } from '../../packages/conversations/dist/index.js';
import { startGateway } from '../../packages/gateway/dist/index.js';
import { createChatClient, createGatewayClient } from '../../packages/client-sdk/dist/index.js';
import { createChatInlineImages } from '../../apps/runtime-service/dist/bootstrap/conversations/chat-inline-images.js';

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

  // Paginated first page must include workspace folders (B3), and archived=true lists archived sidechats.
  const firstPage = await client.sidechats({ limit: 50 });
  assert.ok(firstPage.folders.some((folder) => folder.id === 'folder'));
  assert.equal(firstPage.sessions.length, 1);
  assert.equal(firstPage.sessions[0].folderId, 'folder');

  await client.manageSidechats({
    action: 'archive',
    conversationId: created.conversationId,
    archived: true,
  });
  const activeAfterArchive = await client.sidechats({ limit: 50 });
  assert.equal(activeAfterArchive.sessions.length, 0);
  assert.ok(activeAfterArchive.folders.some((folder) => folder.id === 'folder'));

  const archivedPage = await client.sidechats({ limit: 50, archived: true });
  assert.equal(archivedPage.sessions.length, 1);
  assert.equal(archivedPage.sessions[0].conversationId, created.conversationId);
  assert.equal(archivedPage.sessions[0].archived, true);

  await client.manageSidechats({
    action: 'archive',
    conversationId: created.conversationId,
    archived: false,
  });
  assert.equal((await client.sidechats({ limit: 50 })).sessions.length, 1);
  assert.equal((await client.sidechats({ limit: 50, archived: true })).sessions.length, 0);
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

test('Pi recovers a legacy draft without a model when the catalog is offline', async (t) => {
  const model = { id: 'configured', provider: 'hh-pi' };
  let catalogOffline = true;
  const f = await fixture(t, {
    models: async () => {
      if (catalogOffline) throw Error('catalog offline');
      return [model];
    },
  });
  const main = await f.bundle.conversations.main(owner);
  await f.bundle.conversations.selectProfile(owner, main.conversationId, 'pi', model);
  const clientConversationId = 'legacy-pi-draft';
  const draft = await f.bundle.conversations.create(owner, {
    clientConversationId,
    title: '',
    historyProfileId: 'pi',
  });
  assert.equal(draft.runtimeModel, undefined);
  await f.restart();

  const recover = () => f.bundle.chat.createHistoryDraft(owner, 'pi', clientConversationId);
  const recovered = await recover();
  assert.equal(recovered.conversationId, draft.conversationId);
  assert.equal(recovered.profileId, 'pi');
  assert.equal(recovered.model, undefined);
  await assert.rejects(
    f.bundle.chat.createHistoryDraft(owner, 'pi', 'new-draft'),
    /catalog offline/,
  );
  assert.deepEqual(
    (await f.bundle.chat.sidechats(owner)).sessions.map(({ conversationId }) => conversationId),
    [draft.conversationId],
  );

  catalogOffline = false;
  assert.deepEqual((await recover()).model, model);
});

test('inline image reads recheck one native history page and its session identity', async (t) => {
  const calls = [];
  let version = 'v1';
  const f = await fixture(t, {
    async readHistorySession(_context, profileId, id, cursor, limit) {
      calls.push({ profileId, id, cursor, limit });
      return {
        session: {
          nativeSessionId: id,
          nativeSessionVersion: version,
          cwd: '/project',
          title: 'Test',
        },
        messages: [
          { id: 'one', role: 'assistant', text: '![image](' + id + '.png)' },
          { id: 'two', role: 'user', text: '![image](user.png)' },
          { id: 'three', role: 'assistant', text: '[Report](report.md)' },
        ],
        nextCursor: 'deeper',
      };
    },
  });
  const bind = async (id) => {
    const { conversationId } = await f.bundle.conversations.bindConversation(owner, {
      nativeSessionId: id,
      nativeSessionVersion: version,
      profileId: 'codex',
      title: 'Test',
    });
    await f.bundle.chat.get(owner, conversationId, 5, {
      paged: true,
      source: 'native',
      nativeCursor: 'older-' + id,
    });
    return conversationId;
  };
  const first = await bind('first');
  await bind('second');
  calls.length = 0;
  const source = await f.bundle.chatImageSource(owner, first, 'native:one');
  assert.equal(source.text, '![image](first.png)');
  assert.equal(source.root, '/project');
  assert.deepEqual(calls, [{ profileId: 'codex', id: 'first', cursor: 'older-first', limit: 5 }]);
  assert.equal(await f.bundle.chatImageSource(owner, first, 'native:two'), null);
  assert.equal(
    await f.bundle.chatImageSource({ ...owner, principalId: 'other' }, first, 'native:one'),
    null,
  );
  assert.equal(calls.length, 1);
  const report = await f.bundle.chatImageSource(owner, first, 'native:three');
  assert.equal(report.text, '[Report](report.md)');
  assert.equal(report.root, '/project');
  version = 'v2';
  assert.equal(await f.bundle.chatImageSource(owner, first, 'native:one'), null);
  assert.equal(calls.length, 3);
});

test('file previews use the visible sidechat Markdown and only a verified history root', async (t) => {
  const trusted = await mkdtemp(join(tmpdir(), 'hh-verified-'));
  const submitted = await mkdtemp(join(tmpdir(), 'hh-submitted-'));
  for (const dir of [trusted, submitted]) t.after(() => rm(dir, { recursive: true, force: true }));
  await writeFile(join(trusted, 'report.md'), '# Verified');
  await writeFile(join(submitted, 'report.md'), '# Untrusted');
  await writeFile(join(trusted, 'second.md'), '# Second');
  const session = { nativeSessionId: 'history', nativeSessionVersion: 'v1', title: 'History' };
  const prefix = '<system-reminder/>\n\n';
  const visible = '[First](report.md) 🗂️ [Second](second.md)';
  const text = prefix + visible.replace(' 🗂️ ', ' 🗂️ <!--serverRequestId=x-->');
  const f = await fixture(t, {
    async readHistorySession() {
      return {
        session,
        messages: [
          { id: 'report', role: 'assistant', text },
          {
            id: 'auto',
            role: 'assistant',
            text: '<' + pathToFileURL(join(trusted, 'report.md')).href + '>',
          },
        ],
      };
    },
  });
  const { conversationId } = await f.bundle.conversations.bindConversation(owner, {
    ...session,
    profileId: 'pi',
    cwd: submitted,
  });
  const files = createChatInlineImages(f.bundle.chatImageSource, async (_, source) => ({
    root: source.root ?? source.conversation.historySession.cwd,
  }));
  const preview = (offset) =>
    files.previewMessageFile(owner, conversationId, 'native:report', offset);
  assert.equal((await f.bundle.chat.get(owner, conversationId)).fileRoots, undefined);
  assert.equal((await preview(0)).kind, 'unavailable');
  session.cwd = trusted;
  assert.deepEqual((await f.bundle.chat.get(owner, conversationId)).fileRoots, [trusted]);
  assert.deepEqual(await preview(0), { kind: 'markdown', content: '# Verified' });
  assert.deepEqual(await files.previewMessageFile(owner, conversationId, 'native:auto', 0), {
    kind: 'markdown',
    content: '# Verified',
  });
  assert.deepEqual(await preview(visible.indexOf('[Second]')), {
    kind: 'markdown',
    content: '# Second',
  });
  assert.equal((await preview(text.indexOf('[First]'))).kind, 'unavailable');
  delete session.cwd;
  assert.equal((await preview(0)).kind, 'unavailable');
});

test('an unnamed Pi session keeps Q1 when the latest 200 messages start with the answer to Q1', async (t) => {
  const history = Array.from({ length: 201 }, (_, index) => {
    const user = index % 2 === 0;
    return {
      id: String(index),
      role: user ? 'user' : 'assistant',
      text: (user ? 'Q' : 'A') + (Math.floor(index / 2) + 1),
    };
  });
  const session = { nativeSessionId: 'unnamed', nativeSessionVersion: 'unnamed' };
  const titles = [];
  const f = await fixture(t, {
    async readHistorySession(_context, _profile, _id, cursor, limit) {
      const end = cursor ? Number(cursor) : history.length;
      const start = Math.max(0, end - limit);
      const messages = history.slice(start, end);
      const title = messages.find((message) => message.role === 'user').text;
      titles.push(title);
      return {
        session: { ...session, title },
        messages,
        ...(start && { nextCursor: String(start) }),
      };
    },
  });
  const { conversationId } = await f.bundle.conversations.bindConversation(owner, {
    ...session,
    profileId: 'pi',
    title: 'Q1',
  });
  const view = await f.bundle.chat.get(owner, conversationId, 201);
  assert.deepEqual(titles, ['Q2', 'Q1']);
  assert.equal(view.messages.length, 201);
  assert.equal(view.messages[0].text, 'Q1');
  assert.equal(view.messages.at(-1).text, 'Q101');
  assert.equal(view.title, 'Q1');
});

test('an expanded desktop history reopens the first image and link using their provider cursor', async (t) => {
  const calls = [];
  const session = {
    nativeSessionId: 'long',
    nativeSessionVersion: 'v1',
    title: 'History',
    cwd: '/project',
  };
  const messages = Array.from({ length: 201 }, (_, i) => ({
    id: String(i),
    role: 'assistant',
    text: i === 0 ? '![Chart](chart.png) [Report](report.md)' : 'Turn ' + i,
  }));
  const f = await fixture(t, {
    async readHistorySession(_context, _profile, id, cursor, limit) {
      assert.equal(id, session.nativeSessionId);
      assert.ok(limit > 0 && limit <= 200);
      calls.push([cursor, limit]);
      const end = cursor === 'older-page' ? 1 : messages.length;
      const start = Math.max(0, end - limit);
      return {
        session,
        messages: messages.slice(start, end),
        ...(start && { nextCursor: 'older-page' }),
      };
    },
  });
  const { conversationId } = await f.bundle.conversations.bindConversation(owner, {
    ...session,
    profileId: 'pi',
  });
  const view = await f.bundle.chat.get(owner, conversationId, 201);
  assert.equal(view.messages.length, 201);
  assert.equal(view.messages[0].id, 'native:0');
  assert.deepEqual(calls, [
    [undefined, 200],
    ['older-page', 1],
  ]);
  calls.length = 0;
  const source = await f.bundle.chatImageSource(owner, conversationId, 'native:0');
  assert.equal(source.text, messages[0].text);
  assert.deepEqual(calls, [['older-page', 1]]);
});

test('link-heavy pages survive narrow reads, appends and eviction by other conversations', async (t) => {
  const calls = [];
  const history = Array.from({ length: 1602 }, (_, i) => ({
    id: String(i),
    role: 'assistant',
    text: '[Report](' + i + '.md)',
  }));
  const f = await fixture(t, {
    async readHistorySession(_context, _profile, id, cursor, limit) {
      assert.ok(limit > 0 && limit <= 200);
      calls.push({ cursor, limit });
      const end = cursor ? Number(cursor) : history.length;
      const start = Math.max(0, end - limit);
      return {
        session: {
          nativeSessionId: id,
          nativeSessionVersion: 'v1',
          title: 'Page at ' + start,
          cwd: '/project',
        },
        messages: history.slice(start, end),
        ...(start && { nextCursor: String(start) }),
      };
    },
  });
  const bind = async (nativeSessionId) => {
    const { conversationId } = await f.bundle.conversations.bindConversation(owner, {
      profileId: 'pi',
      nativeSessionId,
      nativeSessionVersion: 'v1',
      title: 'History',
    });
    return conversationId;
  };
  const id = await bind('long');
  const snapshot = await f.bundle.chat.get(owner, id, 1602);
  assert.equal(snapshot.messages.length, 1602);
  assert.equal(snapshot.title, 'History');
  const read = async (n) =>
    assert.equal((await f.bundle.chatImageSource(owner, id, 'native:' + n))?.text, history[n].text);
  calls.length = 0;
  for (const n of [0, 999, 1402, 1175, 1601]) await read(n);
  assert.equal(calls.length, 5);
  await f.bundle.chat.get(owner, id, 1);
  history.push({ id: '1602', role: 'assistant', text: '[More](more.md)' });
  calls.length = 0;
  await read(1601);
  assert.deepEqual(calls, [{ cursor: undefined, limit: 200 }]);
  await read(1402);
  assert.equal(calls.length, 3);
  // Churn through more than a full page index in a second window.
  const other = await bind('other');
  for (let i = 1; i <= 130; i++)
    await f.bundle.chat.get(owner, other, 1, {
      paged: true,
      source: 'native',
      nativeCursor: String(i),
    });
  calls.length = 0;
  await read(0);
  assert.deepEqual(calls, [{ cursor: '2', limit: 2 }]);
  // Discard all in-memory page hints. The last visible reply on the eighth
  // page has also moved past the eight-request recovery budget after append.
  await f.restart();
  calls.length = 0;
  await read(0);
  await read(2);
  assert.equal(calls.length, 2);
  calls.length = 0;
  await read(1175);
  assert.ok(calls.length <= 8);
  assert.equal(
    await f.bundle.chatImageSource({ ...owner, principalId: 'other' }, id, 'native:0'),
    null,
  );
});

test('OpenCode preview retries a stale page from the head within the lookup budget', async (t) => {
  const { WorkspaceError } = await import('../../packages/harness-adapter/dist/index.js');
  const session = {
    nativeSessionId: 'ext',
    nativeSessionVersion: 'ext',
    title: 'Imported',
    cwd: '/project',
  };
  const calls = [];
  let stale = false;
  const f = await fixture(t, {
    listProfiles: [{ kind: 'opencode', profileId: 'opencode', hostId: 'test' }],
    async readHistorySession(_context, _profile, _id, cursor) {
      calls.push(cursor);
      if (stale && cursor === 'old')
        throw new WorkspaceError('rejected', 'Invalid or stale OpenCode history cursor');
      if (!cursor) return { session, messages: [], nextCursor: stale ? 'fresh' : 'old' };
      return { session, messages: [{ id: 'a', role: 'assistant', text: '[Report](report.md)' }] };
    },
  });
  const { conversationId } = await f.bundle.conversations.bindConversation(owner, {
    ...session,
    profileId: 'opencode',
  });
  await f.bundle.chat.get(owner, conversationId, 1);
  stale = true;
  calls.length = 0;
  const source = await f.bundle.chatImageSource(owner, conversationId, 'native:a');
  assert.equal(source.root, session.cwd);
  assert.deepEqual(calls, ['old', undefined, 'fresh']);
  calls.length = 0;
  assert.equal(
    await f.bundle.chatImageSource(
      { ...owner, delegationRef: 'other' },
      conversationId,
      'native:a',
    ),
    null,
  );
  assert.equal(calls.length, 0);
});

for (const count of [1400, 1600]) {
  test(
    'OpenCode recovers the oldest of ' +
      count +
      ' replies after appends and bounds repeated invalidation',
    async (t) => {
      const { WorkspaceError } = await import('../../packages/harness-adapter/dist/index.js');
      const session = {
        nativeSessionId: 'ext',
        nativeSessionVersion: 'ext',
        title: 'Imported',
        cwd: '/project',
      };
      let total = count;
      let invalidateHead = false;
      let calls = 0;
      const f = await fixture(t, {
        listProfiles: [{ kind: 'opencode', profileId: 'opencode', hostId: 'test' }],
        async readHistorySession(_context, _profile, _id, cursor, limit) {
          calls++;
          const [revision, end] = cursor ? cursor.split(':').map(Number) : [total, total];
          if (revision !== total)
            throw new WorkspaceError('rejected', 'Invalid or stale OpenCode history cursor');
          const start = Math.max(0, end - limit);
          const page = {
            session,
            messages: Array.from({ length: end - start }, (_, i) => ({
              id: String(start + i),
              role: 'assistant',
              text: start + i === 0 ? '[Report](report.md)' : 'reply',
            })),
            ...(start && { nextCursor: revision + ':' + start }),
          };
          if (!cursor && invalidateHead) {
            total++;
            if (invalidateHead === 'once') invalidateHead = false;
          }
          return page;
        },
      });
      const { conversationId } = await f.bundle.conversations.bindConversation(owner, {
        ...session,
        profileId: 'opencode',
      });
      await f.bundle.chat.get(owner, conversationId, count);
      const read = () => f.bundle.chatImageSource(owner, conversationId, 'native:0');
      for (const race of [false, 'once']) {
        total++;
        invalidateHead = race;
        assert.equal((await read()).text, '[Report](report.md)');
        calls = 0;
        assert.equal((await read()).root, session.cwd);
        assert.equal(calls, 1);
      }
      total++;
      invalidateHead = true;
      calls = 0;
      assert.equal(await read(), null);
      assert.equal(calls, 5);
    },
  );
}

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
