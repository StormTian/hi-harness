import assert from 'node:assert/strict';
import { test } from 'node:test';
import { readFile, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { dirname, join, resolve } from 'node:path';
import { inspect } from 'node:util';
import { readConfig, startRuntimeService } from '../apps/runtime-service/dist/index.js';
import {
  createChatClient,
  createGatewayClient,
  createMemoryClient,
} from '../packages/client-sdk/dist/index.js';
import { compileConversationContext } from '../packages/context/dist/index.js';
import { createDebugExecution, debugContext } from '../packages/conversations/dist/debug.js';
import { localAgentDefinePlugin } from '../plugins/agent-definitions/local/dist/index.js';
import { piInstallations } from './fixtures/pi-cli.mjs';
import { testDirectory } from './support/test-directory.mjs';

async function writeStorageOnlyCatalog(catalogPath) {
  const installedPath = process.env.HH_PLUGIN_CATALOG;
  const installed = JSON.parse(await readFile(installedPath, 'utf8')).plugins;
  const storageSqlite = installed.find((entry) => entry.manifest.id === 'storage-sqlite');
  await writeFile(
    catalogPath,
    JSON.stringify({
      version: 1,
      plugins: [
        { ...storageSqlite, module: resolve(dirname(installedPath), storageSqlite.module) },
      ],
    }),
  );
}

const query = 'RX42';
const keyword = { memoryId: 'exact-match', content: 'RX42 is assigned to Rita.' };
const vector = { memoryId: 'semantic-match', content: 'Marina confirmed the account handoff.' };

test('main chat assesses local lexical and semantic evidence together before injection', async (t) => {
  const endpoint = 'http://embedding.fixture.invalid/v1/embeddings';
  const fetch = globalThis.fetch;
  t.mock.method(globalThis, 'fetch', (url, options) => {
    if (url !== endpoint) return fetch(url, options);
    const { input } = JSON.parse(options.body);
    return Promise.resolve(
      Response.json({
        data: input.map((text, index) => ({
          index,
          embedding: text === keyword.content ? [-1, 0] : [1, 0],
        })),
      }),
    );
  });

  for (const embeddingEnabled of [true, false]) {
    await t.test(
      embeddingEnabled ? 'keyword and vector channels' : 'keyword without embeddings',
      async (t) => {
        const dataRoot = await testDirectory('hh-main-memory-recall-');
        const token = 'memory-test-account-token-'.repeat(2);
        const pluginCatalog = join(dataRoot, 'plugins.json');
        await writeStorageOnlyCatalog(pluginCatalog);
        const config = readConfig(
          { HH_API_TOKEN: token },
          {
            version: 1,
            logLevel: 'silent',
            pluginCatalog,
            gateway: { host: '127.0.0.1', port: 0 },
            storage: { dataRoot },
            agent: { config: { workspaceRoot: join(dataRoot, 'agents') } },
            memory: {
              enabled: true,
              graph: { enabled: false },
              ...(embeddingEnabled
                ? {
                    embedding: {
                      provider: 'openai-compatible',
                      endpoint,
                      model: 'fixture',
                      dimensions: 2,
                      maxInputTokens: 256,
                    },
                  }
                : {}),
            },
          },
        );
        const assessments = [];
        const service = await startRuntimeService(config, {
          context: debugContext,
          agentDefineProviders: [localAgentDefinePlugin],
          createExecution: ({ storage }) => createDebugExecution(storage, 0),
          memoryReranker: {
            profile: 'fixture',
            async close() {},
            async assess(_context, { query, candidates }) {
              assessments.push({
                query,
                paths: candidates
                  .flatMap(({ snippets }) => snippets.map(({ memoryId }) => memoryId))
                  .sort(),
              });
              return candidates.map(({ id }) => ({ id, confidence: 0.95 }));
            },
          },
        });
        t.after(() => service.stop());
        const client = createGatewayClient({ baseUrl: service.url, token });
        const memory = createMemoryClient({
          request: (path, method = 'GET', body) => client.request(method, path, body),
        });
        for (const { memoryId, content } of [keyword, vector]) {
          await memory.upsert({
            memoryId,
            operationId: memoryId,
            expectedRevision: null,
            content,
            format: 'text',
            source: { kind: 'document', id: memoryId },
          });
        }
        const recallIds = async (mode) =>
          (await memory.recall({ query, mode })).items.map(({ memoryId }) => memoryId);
        assert.deepEqual(await recallIds('keyword'), [keyword.memoryId]);
        if (embeddingEnabled) {
          await t.waitFor(async () =>
            assert.deepEqual(await recallIds('vector'), [vector.memoryId]),
          );
        }

        await memory.upsert({
          memoryId: 'original-vector',
          operationId: 'original-vector',
          expectedRevision: null,
          content: 'Verbatim timeline entry.',
          format: 'text',
          source: { kind: 'original', id: 'timeline' },
          buildGraph: false,
        });
        if (embeddingEnabled) {
          await t.waitFor(async () =>
            assert.ok((await recallIds('vector')).includes('original-vector')),
          );
        }
        assessments.length = 0;
        const chat = await client.main();
        await client.send(chat.conversationId, query, 'ask-for-memory');
        const snapshot = await t.waitFor(async () => {
          const snapshot = await client.snapshot();
          assert.equal(snapshot.turns[0]?.state, 'succeeded');
          return snapshot;
        });
        const selected = embeddingEnabled ? [keyword, vector] : [keyword];
        assert.deepEqual(assessments, [
          { query, paths: selected.map(({ memoryId }) => `local/${memoryId}`).sort() },
        ]);
        const reply = snapshot.messages.find(({ role }) => role === 'assistant').text;
        for (const { content } of selected) assert.ok(reply.includes(content), content);
        if (!embeddingEnabled) assert.ok(!reply.includes(vector.content));
      },
    );
  }
});

test('main chat reserves automatic recall for durable memory and can search and read originals on demand', async (t) => {
  const dataRoot = await testDirectory('hh-main-recent-recall-');
  const runtimeConfigPath = join(dataRoot, 'runtime.json');
  const pluginCatalog = join(dataRoot, 'plugins.json');
  await writeFile(
    runtimeConfigPath,
    JSON.stringify({ profiles: [{ kind: 'pi', profileId: 'pi', cwd: dataRoot }] }),
  );
  await writeStorageOnlyCatalog(pluginCatalog);

  const inputs = [];
  const toolsSeen = [];
  const evidence = [];
  const provider = createServer(async (req, res) => {
    if (req.url !== '/v1/chat/completions') return res.writeHead(404).end();
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const { model, messages, tools } = JSON.parse(Buffer.concat(chunks));
    const latest = messages.at(-1);
    const reply = latest?.role === 'user';
    if (reply) {
      const { content } = latest;
      inputs.push(
        Array.isArray(content) ? content.map((part) => part.text ?? '').join('\n') : content,
      );
    }
    const history = reply && inputs.length === 3;
    const search = latest.tool_call_id === 'history-search';
    const read = latest.tool_call_id === 'original-search';
    const done = latest.tool_call_id === 'original-read';
    if (history) toolsSeen.push(...tools.map((t) => t.function.name));
    if (search || read || done) evidence.push(JSON.stringify(latest.content));
    const path = read ? evidence[1].match(/local\/raw-\d+/)?.[0] : undefined;
    const tool = history
      ? ['history-search', 'conversations_history', { query: 'noon deployment' }]
      : search
        ? ['original-search', 'memory_search_originals', { query }]
        : read
          ? ['original-read', 'memory_get', { path }]
          : reply || done
            ? [
                'reply-' + inputs.length,
                'request_output',
                {
                  reason: 'direct_reply',
                  content: { type: 'text', text: 'Acknowledged.' },
                },
              ]
            : undefined;
    const delta = tool
      ? {
          tool_calls: [
            {
              index: 0,
              id: tool[0],
              type: 'function',
              function: { name: tool[1], arguments: JSON.stringify(tool[2]) },
            },
          ],
        }
      : { content: 'Acknowledged.' };
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    for (const [value, reason] of [
      [{ role: 'assistant' }, null],
      [delta, null],
      [{}, tool ? 'tool_calls' : 'stop'],
    ]) {
      res.write(
        `data: ${JSON.stringify({
          id: 'recent-main-fixture',
          object: 'chat.completion.chunk',
          created: 1,
          model,
          choices: [{ index: 0, delta: value, finish_reason: reason }],
        })}\n\n`,
      );
    }
    res.end('data: [DONE]\n\n');
  });
  await new Promise((resolve) => provider.listen(0, '127.0.0.1', resolve));
  let service;
  t.after(async () => {
    try {
      await service?.stop();
    } catch (error) {
      t.diagnostic(inspect(error, { depth: 5 }));
      throw error;
    } finally {
      provider.closeAllConnections();
      await new Promise((resolve, reject) =>
        provider.close((error) => (error ? reject(error) : resolve())),
      );
    }
  });

  const token = 'recent-memory-test-account-token-'.repeat(2);
  const assessments = [];
  let compileInput;
  service = await startRuntimeService(
    readConfig(
      { HH_API_TOKEN: token },
      {
        version: 1,
        logLevel: 'silent',
        pluginCatalog,
        runtimeConfigPath,
        gateway: { host: '127.0.0.1', port: 0 },
        storage: { dataRoot },
        agent: { config: { workspaceRoot: join(dataRoot, 'agents') } },
        memory: { enabled: true, graph: { enabled: false } },
        models: {
          providers: {
            local: {
              protocol: 'chat-completions',
              model: 'recent-fixture',
              baseUrl: `http://127.0.0.1:${provider.address().port}/v1`,
              apiKey: 'fixture',
            },
          },
        },
      },
    ),
    {
      agentDefineProviders: [localAgentDefinePlugin],
      harnessInstallations: piInstallations,
      context: {
        supportsIncrementalHistory: true,
        compile(context, input) {
          if (input.trigger.text === query) compileInput = input;
          return compileConversationContext(context, input);
        },
      },
      memoryReranker: {
        profile: 'recent-fixture',
        async close() {},
        async assess(_context, { query: text, candidates }) {
          if (text === query) {
            assessments.push(
              candidates.flatMap(({ snippets }) => snippets.map(({ content }) => content)),
            );
          }
          return candidates.map(({ id }) => ({ id, relevant: text === query }));
        },
      },
    },
  );
  const gateway = createGatewayClient({ baseUrl: service.url, token });
  const transport = {
    request: (path, method = 'GET', body) => gateway.request(method, path, body),
  };
  const chat = createChatClient(transport);
  const memory = createMemoryClient(transport);
  const { conversationId } = await chat.main('pi');
  await chat.selectRuntime(conversationId, {
    profileId: 'pi',
    model: { provider: 'hh-local', id: 'recent-fixture' },
    permission: 'ask',
  });

  async function send(text, key) {
    const { turn, message } = await gateway.send(conversationId, text, key);
    await t.waitFor(
      async () => {
        const { turns } = await gateway.snapshot();
        assert.equal(turns.find(({ turnId }) => turnId === turn.turnId)?.state, 'succeeded');
      },
      { timeout: 10_000 },
    );
    return message;
  }
  const recent = await send('RX42 was moved to the noon deployment today.', 'recent-original');
  await send('The Canary timeline is a separate topic.', 'intervening-message');
  await memory.upsert({
    memoryId: keyword.memoryId,
    operationId: keyword.memoryId,
    expectedRevision: null,
    content: keyword.content,
    format: 'text',
    source: { kind: 'document', id: keyword.memoryId },
  });
  for (let n = 0; n < 18; n++) {
    const memoryId = 'raw-' + n;
    await memory.upsert({
      memoryId,
      operationId: memoryId,
      expectedRevision: null,
      content: 'RX42 RX42 original-only ' + n,
      format: 'text',
      source: { kind: 'original', id: memoryId },
      buildGraph: false,
    });
  }
  await send(query, 'ask-for-recent-and-long');

  assert.equal(compileInput?.continuationOnly, true);
  assert.ok(!compileInput.messages.some(({ messageId }) => messageId === recent.messageId));
  assert.deepEqual(assessments, [[keyword.content]]);
  assert.equal(inputs.length, 3);
  assert.ok(inputs[2].includes('local/' + keyword.memoryId));
  assert.ok(!inputs[2].includes(recent.text));
  assert.ok(!inputs[2].includes('original-only'));
  assert.ok(toolsSeen.includes('memory_search_originals'), toolsSeen.join(','));
  assert.equal(evidence.length, 3);
  assert.ok(evidence[0].includes(recent.text), evidence[0].slice(0, 500));
  for (const output of evidence.slice(1)) {
    assert.match(output, /original-only/);
    assert.ok(!output.includes(keyword.content));
  }
  const chatSnapshot = await chat.get(conversationId);
  const assistantReplies = chatSnapshot.messages.filter(({ role }) => role === 'assistant');
  assert.equal(assistantReplies.length, 3);
  assert.equal(assistantReplies[0].recalledMemories, undefined);
  assert.equal(assistantReplies[1].recalledMemories, undefined);
  assert.deepEqual(assistantReplies[2].recalledMemories, [
    {
      source: 'local',
      path: `local/${keyword.memoryId}`,
      excerpt: keyword.content,
    },
  ]);
  // A persisted turn can finish before the native session releases its work.
  await t.waitFor(async () => assert.equal(await service.tryPauseForRestart(), true), {
    timeout: 10_000,
  });
});
