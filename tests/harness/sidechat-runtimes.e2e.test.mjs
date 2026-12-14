import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';

// `ws` is a driver dependency, not a root one; resolve it from the OpenClaw driver package.
const driverRequire = createRequire(
  new URL('../../packages/harness-driver-openclaw/package.json', import.meta.url),
);
const { WebSocketServer } = driverRequire('ws');
import { eventDispatchTools } from '../../packages/contracts/dist/index.js';
import { readConfig, startRuntimeService } from '../../apps/runtime-service/dist/index.js';
import { createChatClient } from '../../packages/client-sdk/dist/index.js';

const mockAcp = fileURLToPath(
  new URL('../../packages/harness-driver-antigravity/tests/fixtures/mock-acp.mjs', import.meta.url),
);
const mockClaude = fileURLToPath(
  new URL(
    '../../packages/harness-driver-claude-code/tests/fixtures/mock-claude.mjs',
    import.meta.url,
  ),
);

async function startMockOpenCodeServer(t) {
  let toolIds = [];
  let seq = 0;
  const sessions = new Map();
  const requests = [];
  const server = createServer(async (req, res) => {
    const url = new URL(req.url, 'http://127.0.0.1');
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const raw = Buffer.concat(chunks).toString('utf8');
    const body = raw ? JSON.parse(raw) : undefined;
    const reply = (value, status = 200) => {
      res.writeHead(status, { 'content-type': 'application/json' });
      res.end(JSON.stringify(value));
    };

    if (req.method === 'GET' && url.pathname === '/global/health') {
      return reply({ healthy: true, version: '1.19.4' });
    }
    if (req.method === 'GET' && url.pathname === '/provider') {
      return reply({
        all: [
          {
            id: 'mock-provider',
            models: {
              'mock-model': { id: 'mock-model', name: 'Mock Model' },
              'mock-alt': { id: 'mock-alt', name: 'Mock Alt' },
            },
          },
        ],
        connected: ['mock-provider'],
        default: { 'mock-provider': 'mock-model' },
      });
    }
    if (req.method === 'GET' && url.pathname === '/experimental/tool/ids') {
      return reply(toolIds);
    }
    if (req.method === 'GET' && url.pathname === '/session/status') {
      return reply({});
    }
    if (req.method === 'POST' && url.pathname === '/session') {
      const id = 'oc_ses_' + ++seq;
      const session = { id, metadata: body?.metadata ?? {}, turns: [] };
      sessions.set(id, session);
      return reply(session);
    }
    if (req.method === 'GET' && url.pathname.startsWith('/session/')) {
      const id = decodeURIComponent(url.pathname.slice('/session/'.length));
      const session = sessions.get(id);
      if (!session) return reply({ error: 'not_found' }, 404);
      return reply(session);
    }
    if (req.method === 'POST' && /^\/session\/[^/]+\/message$/.test(url.pathname)) {
      const id = decodeURIComponent(url.pathname.split('/')[2]);
      const session = sessions.get(id);
      if (!session) return reply({ error: 'not_found' }, 404);
      requests.push({ id, body });
      const turn = session.turns.length + 1;
      const text = `oc_session=${id} turn=${turn} model=${body.model?.providerID}/${body.model?.modelID} tools_all_false=${Object.values(body.tools ?? {}).every((v) => v === false)}`;
      session.turns.push({ user: body, text });
      return reply({
        info: {
          id: 'oc_msg_' + turn,
          sessionID: id,
          parentID: body.messageID,
          role: 'assistant',
          finish: 'stop',
        },
        parts: [{ type: 'text', text }],
      });
    }
    return reply({ error: 'unhandled', path: url.pathname }, 404);
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => {
    server.closeAllConnections();
    return new Promise((resolve) => server.close(resolve));
  });
  return {
    baseUrl: 'http://127.0.0.1:' + server.address().port,
    setToolIds(ids) {
      toolIds = ids;
    },
    requests,
  };
}

async function startService(t, root, profiles) {
  const runtimeConfigPath = join(root, 'profiles.json');
  await writeFile(runtimeConfigPath, JSON.stringify({ profiles }));
  const token = 'sidechat-runtimes-e2e-token-for-gateway';
  const config = readConfig(
    {},
    {
      version: 1,
      logLevel: 'silent',
      gateway: { port: 0 },
      runtimeConfigPath,
      storage: { dataRoot: root },
      agent: { config: { workspaceRoot: join(root, 'agents') } },
      accounts: [{ tenantId: 'test', accountId: 'owner', token, manageHarnesses: true }],
    },
  );
  const start = () => startRuntimeService(config);
  let service = await start();
  t.after(async () => {
    await service.stop();
    await rm(root, { recursive: true, force: true });
  });
  const request = async (path, method = 'GET', body) => {
    const response = await fetch(service.url + path, {
      method,
      headers: { authorization: 'Bearer ' + token, 'content-type': 'application/json' },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    const value = await response.json();
    if (response.status !== 200)
      throw Object.assign(new Error(JSON.stringify(value)), { status: response.status, value });
    return value;
  };
  return {
    client: createChatClient({ request }),
    get service() {
      return service;
    },
    async restart() {
      await service.stop();
      service = await start();
    },
  };
}

test('Runtime Service supports creating and continuing multi-turn sidechats on Antigravity, Claude Code, and OpenCode 1.x while keeping native history gated', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'hh-sidechat-runtimes-e2e-'));
  const openCode = await startMockOpenCodeServer(t);
  const profiles = [
    {
      profileId: 'antigravity',
      kind: 'antigravity',
      cwd: root,
      command: process.execPath,
      commandArgs: [mockAcp, 'acp'],
    },
    {
      profileId: 'claude-code',
      kind: 'claude-code',
      cwd: root,
      command: process.execPath,
      commandArgs: [mockClaude],
    },
    {
      profileId: 'opencode',
      kind: 'opencode',
      scope: { tenantId: 'test', accountId: 'owner', agentId: 'default' },
      baseUrl: openCode.baseUrl,
      directory: root,
    },
  ];
  const env = await startService(t, root, profiles);
  const connPath = await env.service.localRuntimes.connection({
    tenantId: 'test',
    accountId: 'owner',
    agentId: 'default',
  });
  const conn = JSON.parse(await readFile(connPath, 'utf8'));
  const baseTools = (conn.registeredTools ?? conn.definition.tools).map((item) => item.name);
  openCode.setToolIds([...baseTools, ...eventDispatchTools.map((item) => item.name)]);

  const { client } = env;

  assert.deepEqual(
    (await client.historySources()).map((item) => item.profileId),
    ['antigravity', 'claude-code', 'opencode'],
  );
  assert.deepEqual(
    (await client.sidechats()).sources.map((item) => item.profileId),
    ['antigravity', 'claude-code', 'opencode'],
  );

  for (const profileId of ['antigravity', 'claude-code', 'opencode']) {
    await assert.rejects(client.historySessions(profileId), (error) => {
      assert.equal(error.status, 400);
      assert.equal(error.value?.error, 'invalid_request');
      return true;
    });
    await assert.rejects(
      client.resumeHistorySession(profileId, { nativeSessionId: 'external-1' }),
      (error) => {
        assert.equal(error.status, 400);
        assert.equal(error.value?.error, 'invalid_request');
        return true;
      },
    );
  }

  // Antigravity starts in approval mode and keeps an explicit permission across model changes and restart.
  const agyDraft = await client.createHistoryDraft('antigravity', 'agy-sidechat-1');
  assert.equal(agyDraft.purpose, 'history');
  assert.equal(agyDraft.kind, 'antigravity');
  assert.equal(agyDraft.permission, 'ask');
  const agySelected = await client.selectRuntime(agyDraft.conversationId, {
    profileId: 'antigravity',
  });
  assert.equal(agySelected.model?.id, 'gemini-4-neon-high');

  const agyPrompt1 = 'Antigravity sidechat first turn for temporary title check';
  await client.send(agyDraft.conversationId, agyPrompt1, 'agy-t1');
  let agyNativeId = '';
  await t.waitFor(
    async () => {
      const snap = await client.get(agyDraft.conversationId);
      assert.equal(snap.status, 'succeeded');
      const reply = snap.messages.find((m) => m.role === 'assistant');
      assert.ok(reply, snap.status);
      assert.match(reply.text, /model=gemini-4-neon-high/);
      assert.match(reply.text, /mode=default/);
      assert.equal(snap.title, agyPrompt1.slice(0, 40));
      assert.ok(snap.nativeSessionId);
      agyNativeId = snap.nativeSessionId;
    },
    { timeout: 12_000, interval: 60 },
  );

  await client.selectRuntime(agyDraft.conversationId, {
    profileId: 'antigravity',
    model: { id: 'claude-opus-5-5-high' },
    permission: 'full',
  });
  await client.send(agyDraft.conversationId, 'Antigravity second turn', 'agy-t2');
  await t.waitFor(
    async () => {
      const snap = await client.get(agyDraft.conversationId);
      const replies = snap.messages.filter((m) => m.role === 'assistant');
      assert.equal(replies.length, 2);
      assert.match(replies[1].text, /model=claude-opus-5-5-high/);
      assert.match(replies[1].text, /mode=auto/);
      assert.equal(snap.nativeSessionId, agyNativeId);
      assert.equal(snap.title, agyPrompt1.slice(0, 40));
    },
    { timeout: 12_000, interval: 60 },
  );

  // 2. Claude Code sidechat: default model, native permission then live permission switch to full, multi-turn.
  const ccDraft = await client.createHistoryDraft('claude-code', 'cc-sidechat-1');
  assert.equal(ccDraft.permission, undefined);
  const ccSelected = await client.selectRuntime(ccDraft.conversationId, {
    profileId: 'claude-code',
  });
  assert.equal(ccSelected.model?.id, 'default');

  const ccPrompt1 = 'Claude Code sidechat first turn';
  await client.send(ccDraft.conversationId, ccPrompt1, 'cc-t1');
  let ccNativeId = '';
  await t.waitFor(
    async () => {
      const snap = await client.get(ccDraft.conversationId);
      assert.equal(snap.status, 'succeeded');
      const reply = snap.messages.find((m) => m.role === 'assistant');
      assert.ok(reply);
      assert.match(reply.text, /model=default/);
      assert.match(reply.text, /perm=default/);
      assert.equal(snap.title, ccPrompt1);
      assert.ok(snap.nativeSessionId);
      ccNativeId = snap.nativeSessionId;
    },
    { timeout: 12_000, interval: 60 },
  );

  const ccPermUpdated = await client.selectRuntime(ccDraft.conversationId, {
    profileId: 'claude-code',
    permission: 'full',
  });
  assert.equal(ccPermUpdated.permission, 'full');
  await client.send(ccDraft.conversationId, 'Claude Code second turn', 'cc-t2');
  await t.waitFor(
    async () => {
      const snap = await client.get(ccDraft.conversationId);
      const replies = snap.messages.filter((m) => m.role === 'assistant');
      assert.equal(replies.length, 2);
      assert.match(replies[1].text, /perm=bypassPermissions/);
      assert.match(replies[1].text, new RegExp(`resumed=${ccNativeId}`));
      assert.equal(snap.nativeSessionId, ccNativeId);
    },
    { timeout: 12_000, interval: 60 },
  );

  // 3. OpenCode 1.x HTTP sidechat: default model, no permission, host tools disabled, multi-turn.
  const ocDraft = await client.createHistoryDraft('opencode', 'oc-sidechat-1');
  assert.equal(ocDraft.permission, undefined);
  const ocSelected = await client.selectRuntime(ocDraft.conversationId, {
    profileId: 'opencode',
  });
  assert.deepEqual(ocSelected.model, { id: 'mock-model', provider: 'mock-provider' });

  const ocPrompt1 = 'OpenCode sidechat first turn';
  await client.send(ocDraft.conversationId, ocPrompt1, 'oc-t1');
  let ocNativeId = '';
  await t.waitFor(
    async () => {
      const snap = await client.get(ocDraft.conversationId);
      assert.equal(snap.status, 'succeeded');
      const reply = snap.messages.find((m) => m.role === 'assistant');
      assert.ok(reply);
      assert.match(reply.text, /turn=1/);
      assert.match(reply.text, /model=mock-provider\/mock-model/);
      assert.match(reply.text, /tools_all_false=true/);
      assert.equal(snap.title, ocPrompt1);
      assert.ok(snap.nativeSessionId);
      ocNativeId = snap.nativeSessionId;
    },
    { timeout: 12_000, interval: 60 },
  );

  const nextModel = { provider: 'mock-provider', id: 'mock-alt' };
  const switched = await client.selectRuntime(ocDraft.conversationId, {
    profileId: 'opencode',
    model: nextModel,
  });
  assert.deepEqual(switched.model, nextModel);
  await client.send(ocDraft.conversationId, 'OpenCode second turn', 'oc-t2');
  await t.waitFor(
    async () => {
      const snap = await client.get(ocDraft.conversationId);
      const replies = snap.messages.filter((m) => m.role === 'assistant');
      assert.equal(replies.length, 2);
      assert.match(replies[1].text, /turn=2 model=mock-provider\/mock-alt/);
      assert.equal(snap.nativeSessionId, ocNativeId);
    },
    { timeout: 12_000, interval: 60 },
  );

  // Sidechat listing includes all three created sidechats with their fallback titles.
  const listed = await client.sidechats();
  assert.equal(listed.sessions.length, 3);
  assert.deepEqual(listed.sessions.map((s) => s.profileId).sort(), [
    'antigravity',
    'claude-code',
    'opencode',
  ]);

  // 4. Restart Runtime Service and verify all three sidechats resume and continue cleanly.
  await env.restart();

  await client.send(agyDraft.conversationId, 'Antigravity third turn after restart', 'agy-t3');
  await t.waitFor(
    async () => {
      const snap = await client.get(agyDraft.conversationId);
      const replies = snap.messages.filter((m) => m.role === 'assistant');
      assert.equal(replies.length, 3);
      assert.match(replies[2].text, /model=claude-opus-5-5-high/);
      assert.match(replies[2].text, /mode=auto/);
      assert.equal(snap.nativeSessionId, agyNativeId);
    },
    { timeout: 12_000, interval: 60 },
  );

  await client.send(ccDraft.conversationId, 'Claude Code third turn after restart', 'cc-t3');
  await t.waitFor(
    async () => {
      const snap = await client.get(ccDraft.conversationId);
      const replies = snap.messages.filter((m) => m.role === 'assistant');
      assert.equal(replies.length, 3);
      assert.match(replies[2].text, new RegExp(`resumed=${ccNativeId}`));
      assert.equal(snap.nativeSessionId, ccNativeId);
    },
    { timeout: 12_000, interval: 60 },
  );

  await client.send(ocDraft.conversationId, 'OpenCode third turn after restart', 'oc-t3');
  await t.waitFor(
    async () => {
      const snap = await client.get(ocDraft.conversationId);
      const replies = snap.messages.filter((m) => m.role === 'assistant');
      assert.equal(replies.length, 3);
      assert.match(replies[2].text, /turn=3 model=mock-provider\/mock-alt/);
      assert.equal(snap.nativeSessionId, ocNativeId);
    },
    { timeout: 12_000, interval: 60 },
  );
});

// A mock OpenClaw Gateway that runs a full side chat turn. It rejects any RPC the driver was not
// expected to call, so an untested protocol path fails loudly instead of silently succeeding.
async function startMockOpenClawGateway(
  t,
  {
    scopes = ['operator.read', 'operator.write'],
    methods = ['sessions.create', 'sessions.list', 'chat.send', 'chat.abort'],
  } = {},
) {
  const server = new WebSocketServer({ port: 0, host: '127.0.0.1' });
  await new Promise((resolve) => server.once('listening', resolve));
  const sessions = new Map();
  let seq = 0;
  let turns = 0;
  server.on('connection', (socket) => {
    const send = (value) => socket.send(JSON.stringify(value));
    const ok = (id, payload) => send({ type: 'res', id, ok: true, payload });
    const fail = (id, message) =>
      send({ type: 'res', id, ok: false, error: { code: 'INVALID_REQUEST', message } });
    send({
      type: 'event',
      event: 'connect.challenge',
      payload: { nonce: 'mock_nonce', ts: Date.now() },
    });
    socket.on('message', (bytes) => {
      const request = JSON.parse(bytes.toString());
      const { id, method, params } = request;
      if (method === 'connect') {
        ok(id, {
          type: 'hello-ok',
          protocol: 3,
          server: { version: '2026.10.9', connId: 'mock' },
          features: { methods, events: ['chat', 'agent'] },
          auth: { scopes },
          snapshot: {},
          policy: { maxPayload: 524288, maxBufferedBytes: 524288, tickIntervalMs: 30000 },
        });
      } else if (method === 'sessions.create') {
        const sessionId = 'oc-native-' + ++seq;
        sessions.set(sessionId, { key: params.key, label: params.label });
        ok(id, { key: params.key, sessionId });
      } else if (method === 'sessions.resolve') {
        const session = sessions.get(params.sessionId);
        if (!session) return fail(id, 'unknown session ' + params.sessionId);
        ok(id, { key: session.key });
      } else if (method === 'sessions.list') {
        const rows = [...sessions.entries()]
          .filter(([, session]) => session.key === params.search)
          .map(([sessionId, session]) => ({ key: session.key, sessionId, label: session.label }));
        ok(id, { sessions: rows });
      } else if (method === 'sessions.patch') {
        ok(id, {});
      } else if (method === 'chat.send') {
        const runId = params.idempotencyKey;
        ok(id, { runId });
        send({
          type: 'event',
          event: 'chat',
          payload: {
            runId,
            sessionKey: params.sessionKey,
            state: 'final',
            message: { content: `openclaw turn=${++turns} sessionKey=${params.sessionKey}` },
          },
        });
      } else {
        fail(id, 'unexpected method ' + method);
      }
    });
  });
  t.after(() => {
    for (const client of server.clients) client.terminate();
    return new Promise((resolve) => server.close(resolve));
  });
  return { url: 'ws://127.0.0.1:' + server.address().port };
}

async function startOpenClawService(t, gateway) {
  const root = await mkdtemp(join(tmpdir(), 'hh-sidechat-openclaw-e2e-'));
  const tokenFile = join(root, 'openclaw-token');
  await writeFile(tokenFile, 'mock-openclaw-token');
  const profiles = [
    {
      profileId: 'openclaw',
      kind: 'openclaw',
      scope: { tenantId: 'test', accountId: 'owner', agentId: 'default' },
      nativeAgentId: 'main',
      url: gateway.url,
      tokenFile,
    },
  ];
  return startService(t, root, profiles);
}

test('Runtime Service offers OpenClaw side chats and reports the capabilities the picker gates on, keeping native history gated', async (t) => {
  const gateway = await startMockOpenClawGateway(t);
  const env = await startOpenClawService(t, gateway);
  const { client } = env;

  // Issue #312: OpenClaw is now a side chat source, while native history browsing stays gated.
  assert.deepEqual(
    (await client.historySources()).map((item) => item.profileId),
    ['openclaw'],
  );
  assert.deepEqual(
    (await client.sidechats()).sources.map((item) => item.profileId),
    ['openclaw'],
  );
  await assert.rejects(client.historySessions('openclaw'), (error) => {
    assert.equal(error.status, 400);
    assert.equal(error.value?.error, 'invalid_request');
    return true;
  });

  // The capability signal the desktop picker gates on: create, continue and turn start available.
  const [profile] = await client.profiles('openclaw');
  assert.equal(profile.availability, 'ready');
  assert.equal(profile.capabilities.actions.createConversation.available, true);
  assert.equal(profile.capabilities.actions.continueConversation.available, true);
  assert.equal(profile.capabilities.supportsTurnStart, true);

  // Draft creation no longer rejects OpenClaw with "Runtime does not support native sidechats".
  const draft = await client.createHistoryDraft('openclaw', 'oc-sidechat-1');
  assert.equal(draft.purpose, 'history');
  assert.equal(draft.kind, 'openclaw');
});

test('a read-only OpenClaw gateway is connected but cannot create or start side chats', async (t) => {
  const gateway = await startMockOpenClawGateway(t, { scopes: ['operator.read'] });
  const env = await startOpenClawService(t, gateway);
  const { client } = env;

  const [profile] = await client.profiles('openclaw');
  assert.equal(profile.availability, 'ready');
  // operator.write is missing, so the desktop picker must not offer this ready runtime.
  assert.equal(profile.capabilities.actions.createConversation.available, false);
  assert.equal(profile.capabilities.supportsTurnStart, false);
});
