import assert from 'node:assert/strict';
import test from 'node:test';
import { createRuntimeHost } from '../../packages/runtime/dist/index.js';

const context = {
  scope: { tenantId: 'tenant', accountId: 'account', agentId: 'pa' },
  principalId: 'alice',
  requestId: 'decouple-test',
  traceId: 'decouple-test',
};

function stubProfile(overrides) {
  let creates = 0;
  const modelsReceived = [];
  const profile = {
    hostId: 'local',
    create: async ({ model }) => {
      creates++;
      modelsReceived.push(model);
      return {
        harness: {
          mount() {},
          async dispose() {},
          async searchHistory() {
            return { items: [] };
          },
          async readConversation(nativeId) {
            return {
              session: { nativeSessionId: nativeId, nativeSessionVersion: 'v1', title: 'native' },
              messages: [],
            };
          },
          async isHistoryWriteLocked() {
            return false;
          },
        },
        close: async () => {},
      };
    },
    ...overrides,
  };
  return {
    profile,
    get creates() {
      return creates;
    },
    modelsReceived,
  };
}

function createHost(profiles, extra = {}) {
  return createRuntimeHost(
    {
      systemPrompt: '',
      tools: {
        list: async () => [],
        invoke: async () => ({ callId: 'c', isError: false, output: {} }),
      },
      bindRuntime: async ({ profile }) => ({
        adapter: {
          capabilities: async () => ({
            kind: profile.kind,
            availability: 'ready',
            actions: {},
          }),
          createSession: async () => ({
            runtimeSessionId: 'rt-1',
            nativeSessionId: 'native-1',
            kind: profile.kind,
            state: 'ready',
          }),
          send: async () => {
            throw new Error('unused');
          },
          async *observe() {},
          steer: async () => {},
          interrupt: async () => {},
          respondApproval: async () => {},
          reconcile: async () => ({ state: 'succeeded', attemptId: 'a1' }),
          closeSession: async () => {},
        },
        idle: () => true,
        resolveToolOrigin: () => null,
        close: async () => {},
      }),
      ...extra,
    },
    profiles,
  );
}

test('createRuntimeHost separates sidechatSources from native historySources and gates native history reads', async (t) => {
  const antigravity = stubProfile({
    profileId: 'antigravity',
    kind: 'antigravity',
    sidechat: true,
    nativeHistory: false,
  });
  const claudeCode = stubProfile({
    profileId: 'claude-code',
    kind: 'claude-code',
    sidechat: true,
  });
  const codex = stubProfile({
    profileId: 'codex',
    kind: 'codex',
    sidechat: true,
    nativeHistory: true,
  });
  const legacy = stubProfile({
    profileId: 'legacy-pi',
    kind: 'pi',
    historySidechat: true,
  });
  const overridden = stubProfile({
    profileId: 'override-opencode',
    kind: 'opencode',
    sidechat: true,
    nativeHistory: false,
    historySidechat: true,
  });
  const openclaw = stubProfile({
    profileId: 'openclaw',
    kind: 'openclaw',
  });

  const host = createHost([
    antigravity.profile,
    claudeCode.profile,
    codex.profile,
    legacy.profile,
    overridden.profile,
    openclaw.profile,
  ]);
  t.after(() => host.close());

  assert.deepEqual(host.sidechatSources(context), [
    { profileId: 'antigravity', kind: 'antigravity' },
    { profileId: 'claude-code', kind: 'claude-code' },
    { profileId: 'codex', kind: 'codex' },
    { profileId: 'legacy-pi', kind: 'pi' },
    { profileId: 'override-opencode', kind: 'opencode' },
  ]);
  assert.deepEqual(host.historySources(context), [
    { profileId: 'codex', kind: 'codex' },
    { profileId: 'legacy-pi', kind: 'pi' },
  ]);

  for (const id of ['antigravity', 'claude-code', 'override-opencode', 'openclaw']) {
    await assert.rejects(host.listHistorySessions(context, id, {}), /unsupported_history_source/);
    await assert.rejects(
      host.readHistorySession(context, id, 'native-1'),
      /unsupported_history_source/,
    );
    assert.equal(await host.isHistoryWriteLocked(context, id, 'native-1'), undefined);
  }
  assert.equal(antigravity.creates, 0);
  assert.equal(claudeCode.creates, 0);
  assert.equal(overridden.creates, 0);
  assert.equal(openclaw.creates, 0);

  const codexPage = await host.listHistorySessions(context, 'codex', {});
  assert.deepEqual(codexPage.items, []);
  const legacyRead = await host.readHistorySession(context, 'legacy-pi', 'native-1');
  assert.equal(legacyRead.session.nativeSessionId, 'native-1');
  assert.equal(await host.isHistoryWriteLocked(context, 'codex', 'native-1'), false);
});

test('sidechat forks require an explicit capability and keep the confirmed ID after cleanup errors', async (t) => {
  const events = [];
  const session = { profileId: 'test', kind: 'pi', nativeSessionId: 'source' };
  const profile = {
    hostId: 'local',
    profileId: session.profileId,
    kind: session.kind,
    sidechat: true,
    sidechatForks: { whole: true, throughTurn: false },
    async create() {
      events.push('connect');
      return {
        harness: {
          describeActions: async () => ({}),
          async forkConversation(id, options, beforeDispatch) {
            assert.equal(id, session.nativeSessionId);
            assert.equal(options.lastTurnId, undefined);
            await beforeDispatch();
            return { id: 'branch', nativeId: 'native-branch' };
          },
          async closeSession(id) {
            events.push('close ' + id);
            throw new Error('session cleanup failed');
          },
        },
        async close() {
          events.push('disconnect');
          throw new Error('connection cleanup failed');
        },
      };
    },
  };
  const host = createHost([profile]);
  t.after(() => host.close());
  const persist = async () => events.push('persist');
  assert.deepEqual(
    host.sidechatForkCapabilities(context, session.profileId),
    profile.sidechatForks,
  );
  await assert.rejects(host.forkSidechat(context, session, 'turn', persist), /cannot fork/);
  assert.deepEqual(events, []);
  assert.equal(await host.forkSidechat(context, session, undefined, persist), 'native-branch');
  assert.deepEqual(events, ['connect', 'persist', 'close branch', 'disconnect']);
});

test('sidechat connections without nativeSessionScope isolate resolved custom models from the default sidechat connection', async (t) => {
  const opencode = stubProfile({
    profileId: 'opencode',
    kind: 'opencode',
    sidechat: true,
    modelProtocols: ['chat-completions'],
  });
  const host = createHost([opencode.profile], {
    modelRegistry: {
      list: async () => [],
      resolve: async (_ctx, _target, selection) => ({
        model: {
          id: selection.id,
          provider: 'hh-' + selection.configurationId,
          protocol: 'chat-completions',
          baseUrl: 'http://127.0.0.1:9999',
        },
        release: () => {},
      }),
    },
  });
  t.after(() => host.close());

  const plainProfile = { profileId: 'opencode', kind: 'opencode', hostId: 'local' };
  const plainAdapter = await host.acquire(context, plainProfile, {
    conversationId: 'side-1',
    nativeSession: true,
  });
  const customAdapter = await host.acquire(context, plainProfile, {
    conversationId: 'side-1',
    nativeSession: true,
    model: { id: 'custom-m', configurationId: 'cfg-1' },
  });

  assert.notEqual(plainAdapter, customAdapter);
  assert.equal(opencode.creates, 2);
  assert.equal(opencode.modelsReceived[0], undefined);
  assert.equal(opencode.modelsReceived[1]?.provider, 'hh-cfg-1');
  assert.equal(opencode.modelsReceived[1]?.id, 'custom-m');

  const session = await customAdapter.createSession({
    sessionBindingId: 'side-1',
    purpose: 'sidechat',
    context: {
      scope: context.scope,
      owner: { kind: 'conversation', conversationId: 'side-1' },
      contextId: 'c1',
      checkpointVersion: 0,
      promptRef: { id: 'p', version: '1.0.0' },
      instruction: '',
      sourceRefs: [],
      inputVersions: {},
      tokenBudget: 0,
    },
    tools: [],
  });
  await customAdapter.closeSession(session);
  await host.acquire(context, plainProfile, {
    conversationId: 'side-1',
    nativeSession: true,
    model: { id: 'custom-m', configurationId: 'cfg-1' },
  });
  assert.equal(opencode.creates, 3);
});

test('OpenClaw side chats are eligible without native history browsing', async (t) => {
  const openclaw = stubProfile({
    profileId: 'openclaw',
    kind: 'openclaw',
    sidechat: true,
    nativeHistory: false,
  });
  const codex = stubProfile({
    profileId: 'codex',
    kind: 'codex',
    sidechat: true,
    nativeHistory: true,
  });
  const host = createHost([openclaw.profile, codex.profile]);
  t.after(() => host.close());

  assert.deepEqual(host.sidechatSources(context), [
    { profileId: 'openclaw', kind: 'openclaw' },
    { profileId: 'codex', kind: 'codex' },
  ]);
  assert.deepEqual(host.historySources(context), [{ profileId: 'codex', kind: 'codex' }]);

  // OpenClaw exposes no native history queries; side chat eligibility must not enable them.
  await assert.rejects(
    host.listHistorySessions(context, 'openclaw', {}),
    /unsupported_history_source/,
  );
  await assert.rejects(
    host.readHistorySession(context, 'openclaw', 'native-1'),
    /unsupported_history_source/,
  );
  assert.equal(openclaw.creates, 0);
});
