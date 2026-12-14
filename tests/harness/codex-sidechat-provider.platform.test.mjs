import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { createHarnessRuntime } from '@hi-harness/execution';
import { createHarness } from '../../packages/harness-adapter/tests/driver-fixture.mjs';
import { sendSyntheticResponse } from '../../packages/harness-adapter/tests/responses-fixture.mjs';

test(
  'native Codex resumes a bound sidechat on the selected provider while preserving its history',
  { skip: process.env.HH_NATIVE_CODEX !== '1', timeout: 90000 },
  async (t) => {
    const root = await mkdtemp(join(tmpdir(), 'hh-sidechat-provider-'));
    const requests = [];
    const server = createServer(async (req, res) => {
      if (!req.url.endsWith('/responses')) return res.writeHead(200).end('{}');
      const chunks = [];
      for await (const chunk of req) chunks.push(chunk);
      requests.push({ path: req.url, body: JSON.parse(Buffer.concat(chunks).toString()) });
      sendSyntheticResponse(
        res,
        {
          type: 'message',
          id: 'message-' + requests.length,
          status: 'completed',
          role: 'assistant',
          content: [{ type: 'output_text', text: 'fixture reply', annotations: [] }],
        },
        'response-' + requests.length,
      );
    });
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    const provider = (id) =>
      `[model_providers.${id}]\nname="${id}"\nbase_url="http://127.0.0.1:${server.address().port}/${id}"\nwire_api="responses"\nrequires_openai_auth=false\nsupports_websockets=false\n`;
    await writeFile(
      join(root, 'config.toml'),
      `model="shared-model"\nmodel_provider="first"\n${provider('first')}${provider('second')}`,
    );
    const connect = () =>
      createHarness('codex', {
        cwd: root,
        env: { ...process.env, CODEX_HOME: root },
        commandArgs: ['--no-daemon'],
        preserveNativeSession: true,
      });
    let harness = connect();
    t.after(async () => {
      try {
        await harness.dispose();
      } finally {
        server.closeAllConnections();
        await new Promise((resolve) => server.close(resolve));
        await rm(root, { recursive: true, force: true });
      }
    });
    const source = await harness.createConversation();
    const marker = 'synthetic original message';
    assert.equal((await harness.run(source.id, marker)).status, 'completed');
    const original = await harness.readConversation(source.nativeId);
    await harness.dispose();
    harness = connect();
    await t.waitFor(async () => {
      assert.deepEqual((await harness.readConversation(source.nativeId)).model, {
        id: 'shared-model',
        provider: 'first',
      });
    });
    const scope = { tenantId: 'test', accountId: 'test', agentId: 'test' };
    const { adapter } = await createHarnessRuntime({
      harness,
      context: { scope },
      profile: { kind: 'codex' },
      nativeSession: true,
      extension: { tools: [] },
      product: {},
      activeToolNames: async () => [],
      bindSession() {},
    });
    const resume = (nativeSessionId, providerId, nativeHistoryRootId) =>
      adapter.createSession({
        sessionBindingId: 'sidechat',
        purpose: 'sidechat',
        context: {
          scope,
          owner: { kind: 'conversation', conversationId: 'sidechat' },
          runtime: { model: { id: 'shared-model', provider: providerId } },
        },
        tools: [],
        nativeSessionId,
        nativeSessionVersion: nativeSessionId,
        ...(nativeHistoryRootId ? { nativeHistoryRootId } : {}),
      });
    for (const historyRoot of [undefined, source.nativeId]) {
      const fork = await resume(source.nativeId, 'second', historyRoot);
      assert.notEqual(fork.nativeSessionId, source.nativeId);
      const count = requests.length;
      assert.equal(
        (await harness.run(fork.runtimeSessionId, 'synthetic next turn')).status,
        'completed',
      );
      assert.equal(requests.length, count + 1);
      assert.equal(requests.at(-1).path, '/second/responses');
      assert.ok(JSON.stringify(requests.at(-1).body.input).includes(marker));
      assert.deepEqual(
        (await harness.readConversation(source.nativeId)).messages,
        original.messages,
      );
      await adapter.closeSession(fork);
      const same = await resume(fork.nativeSessionId, 'second', historyRoot);
      assert.equal(same.nativeSessionId, fork.nativeSessionId);
      await adapter.closeSession(same);
    }
    assert.deepEqual(
      requests.map(({ path }) => path),
      ['/first/responses', '/second/responses', '/second/responses'],
    );
  },
);
