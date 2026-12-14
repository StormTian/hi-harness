import assert from 'node:assert/strict';
import test from 'node:test';
import { createServer } from 'node:http';
import { setTimeout as delay } from 'node:timers/promises';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { loadInstalledPlugins } from '@hi-harness/plugin-sdk';
import { readConfig, startRuntimeService } from '../../apps/runtime-service/dist/index.js';
import { runtimeMemoryConfiguration } from '../../apps/runtime-service/dist/launch/memory-configuration.js';
import {
  createChatClient,
  createGatewayClient,
  createMemoryClient,
} from '../../packages/client-sdk/dist/index.js';
import { piInstallations } from '../fixtures/pi-cli.mjs';

const repoRoot = resolve(fileURLToPath(new URL('../..', import.meta.url)));
const sqliteStoragePluginEntry = join(repoRoot, 'plugins/storage/sqlite/dist/index.js');
const localAgentPluginEntry = join(repoRoot, 'plugins/agent-definitions/local/dist/index.js');

async function testStoragePlugin(dataRoot) {
  const catalogPath = join(dataRoot, 'plugin-catalog.json');
  await writeFile(
    catalogPath,
    JSON.stringify({
      version: 1,
      plugins: [
        {
          manifest: {
            id: 'local',
            kind: 'agent-definition',
            version: '0.1.0',
            contractVersion: 1,
            implementation: 'implemented',
          },
          module: localAgentPluginEntry,
          export: 'localAgentDefinePlugin',
        },
        {
          manifest: {
            id: 'storage-sqlite',
            kind: 'storage',
            version: '0.1.0',
            contractVersion: 1,
            implementation: 'implemented',
            name: 'SQLite Storage',
            description: 'SQLite storage for runtime integration tests.',
          },
          module: sqliteStoragePluginEntry,
          export: 'sqliteStoragePlugin',
        },
      ],
    }),
  );
  return loadInstalledPlugins(catalogPath, (specifier) => import.meta.resolve(specifier));
}

test('a saved note is recalled with its original evidence after restart and disappears after deletion', async (t) => {
  const dataRoot = await mkdtemp(join(tmpdir(), 'hh-memory-http-'));
  const token = 'memory-test-account-token-'.repeat(2);
  const config = readConfig(
    { HH_API_TOKEN: token },
    {
      version: 1,
      gateway: { host: '127.0.0.1', port: 0 },
      storage: { dataRoot },
      memory: { enabled: true, graph: { enabled: false } },
    },
  );
  let service;
  t.after(async () => {
    await service?.stop();
    await rm(dataRoot, { recursive: true, force: true });
  });
  async function openMemory() {
    service = await startRuntimeService(config, {
      installedPlugins: await testStoragePlugin(dataRoot),
    });
    const gateway = createGatewayClient({ baseUrl: service.url, token });
    return createMemoryClient({
      request: (path, method = 'GET', body) => gateway.request(method, path, body),
    });
  }
  const source = '# 本地检索\n\n李明负责向量检索。';
  let memory = await openMemory();
  const saved = await memory.upsert({
    memoryId: 'sample',
    operationId: 'write-one',
    expectedRevision: null,
    content: source,
    format: 'markdown',
    source: { kind: 'document', id: 'handover-note' },
  });
  await service.stop();
  memory = await openMemory();
  const search = { query: '李明', mode: 'keyword' };
  const [match] = (await memory.recall(search)).items;
  assert.equal(match.memoryId, 'sample');
  assert.match(match.content, /李明负责向量检索/);
  assert.equal(match.content, source.slice(match.sourceSpan.start, match.sourceSpan.end));
  await memory.remove({
    memoryId: 'sample',
    expectedRevision: saved.revision,
    operationId: 'delete-one',
  });
  assert.deepEqual((await memory.recall(search)).items, []);
});

test('main chat, sidechat and Goals inject the same account-scoped local memory', async (t) => {
  const dataRoot = await mkdtemp(join(tmpdir(), 'hh-chat-memory-'));
  const modelRequests = [];
  const provider = createServer(async (request, response) => {
    const { messages, model } = JSON.parse(
      Buffer.concat(await Array.fromAsync(request)).toString(),
    );
    modelRequests.push(messages);
    const chunk = {
      id: 'recall-fixture',
      object: 'chat.completion.chunk',
      created: 1,
      model,
    };
    response.writeHead(200, { 'content-type': 'text/event-stream' });
    response.write(
      'data: ' +
        JSON.stringify({
          ...chunk,
          choices: [
            { index: 0, delta: { role: 'assistant', content: 'Done.' }, finish_reason: null },
          ],
        }) +
        '\n\n',
    );
    response.end(
      'data: ' +
        JSON.stringify({
          ...chunk,
          choices: [{ index: 0, delta: {}, finish_reason: 'stop' }],
        }) +
        '\n\ndata: [DONE]\n\n',
    );
  });
  await new Promise((resolve) => provider.listen(0, '127.0.0.1', resolve));
  let service;
  t.after(async () => {
    await service?.stop();
    provider.closeAllConnections();
    await new Promise((resolve) => provider.close(resolve));
    await rm(dataRoot, { recursive: true, force: true });
  });
  const runtimeConfigPath = join(dataRoot, 'runtime.json');
  await writeFile(
    runtimeConfigPath,
    JSON.stringify({ profiles: [{ kind: 'pi', profileId: 'pi', cwd: dataRoot }] }),
  );
  const token = 'chat-memory-test-account-token';
  service = await startRuntimeService(
    readConfig(
      {},
      {
        version: 1,
        logLevel: 'silent',
        gateway: { port: 0 },
        storage: { dataRoot },
        accounts: [{ tenantId: 'test', accountId: 'owner', token }],
        runtimeConfigPath,
        memory: { enabled: true, graph: { enabled: false } },
        models: {
          providers: {
            local: {
              protocol: 'chat-completions',
              model: 'recall-fixture',
              baseUrl: `http://127.0.0.1:${provider.address().port}/v1`,
              apiKey: 'fixture',
            },
          },
        },
      },
    ),
    {
      harnessInstallations: piInstallations,
      installedPlugins: await testStoragePlugin(dataRoot),
      memoryReranker: {
        profile: 'recall-test',
        async assess(_context, { candidates }) {
          return candidates.map(({ id }) => ({ id, relevant: true }));
        },
        async select(_context, { candidates }) {
          return candidates.map(({ id }) => id);
        },
        async close() {},
      },
    },
  );
  const gateway = createGatewayClient({ baseUrl: service.url, token });
  const transport = {
    request: (path, method = 'GET', body) => gateway.request(method, path, body),
  };
  const chat = createChatClient(transport);
  const memory = createMemoryClient(transport);
  const goal = await chat.followGoal({
    title: 'Release readiness',
    description: 'Track the release checklist.',
  });
  const accountNote = 'Cedarviolet checklist uses R17.';
  await memory.upsert({
    memoryId: 'account-note',
    content: accountNote,
    operationId: 'account-note',
    expectedRevision: null,
    format: 'markdown',
    source: { kind: 'document', id: 'account-note' },
  });
  const main = await chat.main('pi');
  const sidechat = await chat.createHistoryDraft('pi', 'memory-sidechat');
  // A named sidechat sends only the conversation turn to the fixture model.
  await chat.manageSidechats({
    action: 'rename',
    conversationId: sidechat.conversationId,
    name: 'Memory recall',
  });
  const goalChat = await chat.goalConversation(goal.goalId, 'pi');
  const otherGoal = await chat.followGoal({
    title: 'Separate release',
    description: 'Track another release.',
  });
  const otherGoalChat = await chat.goalConversation(otherGoal.goalId, 'pi');
  for (const [purpose, conversation] of [
    ['main', main],
    ['sidechat', sidechat],
    ['goal', goalChat],
    ['other-goal', otherGoalChat],
  ]) {
    await chat.selectRuntime(conversation.conversationId, {
      profileId: 'pi',
      model: { provider: 'hh-local', id: 'recall-fixture' },
      permission: 'ask',
    });
    const question = `What is the Cedarviolet checklist in this ${purpose}?`;
    await chat.send(conversation.conversationId, question, `recall-${purpose}`);
    const prompt = await t.waitFor(
      async () => {
        const userInput = modelRequests
          .flatMap((messages) => messages.filter(({ role }) => role === 'user'))
          .map(({ content }) =>
            Array.isArray(content) ? content.map(({ text }) => text).join('\n') : content,
          )
          .find((content) => content.includes(question));
        if (!userInput) {
          const { status, turns } = await chat.get(conversation.conversationId);
          assert.fail(
            `Model did not receive the ${purpose} turn: ${status} ${JSON.stringify(turns)}`,
          );
        }
        return userInput;
      },
      { timeout: 6000 },
    );
    assert.ok(prompt.includes('<memory source="recall">'), purpose);
    assert.ok(prompt.includes(accountNote), purpose);
    await t.waitFor(async () =>
      assert.equal((await chat.get(conversation.conversationId)).status, 'succeeded'),
    );
  }
});

test(
  'a running Runtime switches embedding modes and rebuilds the vector index',
  { timeout: 15_000 },
  async (t) => {
    const directory = await mkdtemp(join(tmpdir(), 'hh-embedding-switch-'));
    const requestStarted = Promise.withResolvers();
    const releaseRequest = Promise.withResolvers();
    const providers = createServer(async (request, response) => {
      const chunks = [];
      for await (const chunk of request) chunks.push(chunk);
      const { model, input } = JSON.parse(Buffer.concat(chunks));
      if (input.some((text) => text.includes('hold this recall'))) {
        requestStarted.resolve();
        await releaseRequest.promise;
      }
      const vector = model === 'first-model' ? [1, 0] : [0, 0, 1];
      response.setHeader('content-type', 'application/json');
      response.end(
        JSON.stringify({
          data: input.map((_, index) => ({ embedding: vector, index })),
        }),
      );
    });
    await new Promise((resolve) => providers.listen(0, '127.0.0.1', resolve));
    let service;
    let settings;
    t.after(async () => {
      releaseRequest.resolve();
      await settings?.close();
      await service?.stop();
      providers.closeAllConnections();
      await new Promise((resolve) => providers.close(resolve));
      await rm(directory, { recursive: true, force: true });
    });

    const endpoint = 'http://127.0.0.1:' + providers.address().port + '/embeddings';
    const token = 'embedding-switch-test-account-token';
    const model = {
      provider: 'openai-compatible',
      model: 'first-model',
      endpoint,
      dimensions: 2,
      maxInputTokens: 512,
    };
    settings = await runtimeMemoryConfiguration(
      {
        enabled: true,
        embedding: model,
        graph: { enabled: false },
      },
      directory,
    );
    service = await startRuntimeService(
      readConfig(
        { HH_API_TOKEN: token },
        {
          version: 1,
          gateway: { host: '127.0.0.1', port: 0 },
          storage: { dataRoot: directory },
          memory: settings.memory,
        },
      ),
      {
        installedPlugins: await testStoragePlugin(directory),
        embeddingTransport: settings.transport,
        embeddingSettings: settings.settings,
        registerEmbeddingActivation: settings.setActivationHandler,
      },
    );
    const gateway = createGatewayClient({ baseUrl: service.url, token });
    const memory = createMemoryClient({
      request: (path, method = 'GET', body) => gateway.request(method, path, body),
    });
    async function waitForIndex() {
      for (let attempt = 0; attempt < 100; attempt++) {
        const status = await memory.status();
        if (status.embedding.state === 'ready') return status.embedding;
        assert.notEqual(status.embedding.state, 'failed');
        await delay(40);
      }
      assert.fail('vector index did not become ready');
    }
    await memory.upsert({
      memoryId: 'switch-note',
      operationId: 'write-before-switch',
      expectedRevision: null,
      content: 'The Cedarviolet checklist is R17.',
      format: 'markdown',
      source: { kind: 'document', id: 'switch-note' },
    });
    const before = await waitForIndex();
    const pending = memory.recall({ query: 'hold this recall', mode: 'vector' });
    await Promise.race([
      requestStarted.promise,
      pending.then(() => assert.fail('recall completed before the test provider received it')),
    ]);
    const keyword = await memory.setEmbeddingSettings({ mode: 'keyword' });
    assert.equal(keyword.active, 'keyword');
    assert.equal(keyword.restartRequired, false);
    assert.equal((await memory.status()).embedding.state, 'disabled');
    assert.equal(
      (await memory.recall({ query: 'Cedarviolet', mode: 'keyword' })).items[0].memoryId,
      'switch-note',
    );
    releaseRequest.resolve();
    assert.equal((await pending).items[0].memoryId, 'switch-note');

    const next = await memory.setEmbeddingSettings({
      mode: 'custom',
      consent: true,
      model: 'second-model',
      endpoint,
      dimensions: 3,
    });
    assert.equal(next.active, 'custom');
    assert.equal(next.activeModel, 'second-model');
    assert.equal(next.restartRequired, false);
    const after = await waitForIndex();
    assert.equal(after.dimensions, 3);
    assert.notEqual(after.indexVersion, before.indexVersion);
    const recalled = await memory.recall({ query: 'Checklist', mode: 'vector' });
    assert.equal(recalled.items[0].memoryId, 'switch-note');
  },
);
