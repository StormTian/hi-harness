import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createServer } from 'node:http';
import { mkdtemp, mkdir, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { sendSyntheticResponse } from './responses-fixture.mjs';
const { Harness, createHarness } = await import(
  process.env.HH_ADAPTER_MODULE ?? './driver-fixture.mjs'
);

// Real Codex app-server and Pi SDK, with an isolated local synthetic model.
// Model requests are captured to verify context; this is not a model-quality test.
test(
  'native conversation APIs preserve source history through continue, fork and explicit Codex to Pi transfer',
  { skip: process.env.HH_NATIVE_CODEX !== '1', timeout: 90000 },
  async (t) => {
    const root = await mkdtemp(join(tmpdir(), 'hh-conversation-domain-'));
    const codexHome = join(root, 'codex');
    const cwd = join(root, 'workspace');
    await mkdir(codexHome);
    await mkdir(cwd);
    const marker = 'CONTEXT_' + randomUUID();
    const codexRequests = [];
    const piRequests = [];
    const server = createServer(async (req, res) => {
      try {
        let payload = '';
        for await (const chunk of req) payload += chunk;
        const body = JSON.parse(payload);
        if (req.url.endsWith('/chat/completions')) {
          piRequests.push(body);
          const frame = {
            id: 'pi-' + piRequests.length,
            object: 'chat.completion.chunk',
            created: 1,
            model: 'domain-model',
          };
          res.writeHead(200, { 'content-type': 'text/event-stream' });
          for (const choice of [
            {
              index: 0,
              delta: { role: 'assistant', content: 'Transferred context received.' },
              finish_reason: null,
            },
            { index: 0, delta: {}, finish_reason: 'stop' },
          ])
            res.write('data: ' + JSON.stringify({ ...frame, choices: [choice] }) + '\n\n');
          res.end('data: [DONE]\n\n');
          return;
        }
        if (!req.url.endsWith('/responses')) {
          res.writeHead(200, { 'content-type': 'application/json' });
          res.end('{}');
          return;
        }
        codexRequests.push(body);
        const sequence = codexRequests.length;
        sendSyntheticResponse(
          res,
          {
            type: 'message',
            id: 'reply-' + sequence,
            status: 'completed',
            role: 'assistant',
            content: [
              { type: 'output_text', text: `Native reply ${sequence}: ${marker}`, annotations: [] },
            ],
          },
          'response-' + sequence,
        );
      } catch (error) {
        res.writeHead(500);
        res.end(JSON.stringify({ error: { message: String(error) } }));
      }
    });
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    const baseUrl = `http://127.0.0.1:${server.address().port}/v1`;
    await writeFile(
      join(codexHome, 'config.toml'),
      `model="domain-model"\nmodel_provider="fixture"\n[model_providers.fixture]\nname="synthetic"\nbase_url="${baseUrl}"\nwire_api="responses"\nrequires_openai_auth=false\nsupports_websockets=false\n`,
    );
    const source = createHarness('codex', {
      cwd,
      commandArgs: ['--no-daemon'],
      env: { ...process.env, CODEX_HOME: codexHome },
      model: 'domain-model',
      modelProvider: 'fixture',
      preserveNativeSession: true,
    });
    const targetOptions = {
      cwd,
      sessionDir: join(root, 'pi-sessions'),
      customModels: [
        { provider: 'hh-transfer', id: 'domain-model', protocol: 'chat-completions', baseUrl },
      ],
    };
    let target = createHarness('pi', targetOptions);
    assert.ok(source instanceof Harness);
    assert.ok(target instanceof Harness);
    t.after(async () => {
      try {
        await Promise.all([source.dispose(), target.dispose()]);
      } finally {
        server.closeAllConnections();
        await new Promise((resolve) => server.close(resolve));
        await rm(root, { recursive: true, force: true });
      }
    });

    const first = await source.createConversation();
    assert.equal(
      (await source.run(first.id, `Remember this release context: ${marker}`)).status,
      'completed',
    );
    const history = await source.searchHistory();
    assert.ok(history.items.some((item) => item.nativeSessionId === first.nativeId));
    const original = await source.readConversation(first.nativeId);
    assert.ok(original.messages.some((message) => message.text.includes(marker)));
    assert.equal(codexRequests.length, 1, 'search and read never start a model run');

    await source.closeSession(first.id);
    const continued = await source.continueConversation(first.nativeId, {
      expectedNativeSessionVersion: original.session.nativeSessionVersion,
    });
    assert.equal(continued.nativeId, first.nativeId);
    assert.equal(codexRequests.length, 1, 'continue prepares the native session without running');
    assert.equal(
      (await source.run(continued.id, 'Continue the same release discussion.')).status,
      'completed',
    );
    assert.ok(
      JSON.stringify(codexRequests[1].input).includes(marker),
      'native resume retains original context',
    );
    const beforeFork = await source.readConversation(first.nativeId);

    source.mount({
      id: 'fork-configuration-probe',
      version: '1',
      tools: [
        {
          name: 'unused_probe',
          description: 'A tool that native fork cannot add to the source configuration',
          inputSchema: { type: 'object', properties: {}, additionalProperties: false },
          execute: async () => assert.fail('The fork must not gain this SDK tool'),
        },
      ],
    });
    const unavailable = await source.describeActions({ nativeSessionId: first.nativeId });
    assert.equal(unavailable.actions.forkConversation.available, false);
    assert.equal(unavailable.actions.forkConversation.reasons[0].kind, 'semantic');
    assert.equal(unavailable.actions.forkConversation.reasons[0].capability, 'session.fork');
    await assert.rejects(
      source.forkConversation(first.nativeId),
      (error) => error.action === 'forkConversation' && error.reasons[0].kind === 'semantic',
    );
    assert.equal(codexRequests.length, 2, 'unavailable fork never starts a native run');
    const permitted = await source.describeActions({
      nativeSessionId: first.nativeId,
      options: { toolNames: [] },
    });
    assert.equal(permitted.actions.forkConversation.available, true);
    const forked = await source.forkConversation(first.nativeId, { toolNames: [] });
    assert.notEqual(forked.nativeId, first.nativeId);
    assert.equal(codexRequests.length, 2, 'fork creates a native branch without running');
    assert.deepEqual((await source.readConversation(first.nativeId)).messages, beforeFork.messages);
    assert.equal(
      (await source.run(forked.id, 'Explore an independent branch.')).status,
      'completed',
    );
    assert.ok(
      JSON.stringify(codexRequests[2].input).includes(marker),
      'native fork retains source context',
    );
    assert.deepEqual(
      (await source.readConversation(first.nativeId)).messages,
      beforeFork.messages,
      'executing the fork leaves source history unchanged',
    );

    const transferred = await source.transferConversation(target, first.nativeId, {
      model: { provider: 'hh-transfer', id: 'domain-model' },
    });
    assert.equal(transferred.source.harness, 'codex');
    assert.equal(transferred.source.nativeSessionId, first.nativeId);
    assert.notEqual(transferred.session.nativeId, first.nativeId);
    assert.equal(transferred.copied.messages, beforeFork.messages.length);
    assert.ok(transferred.copied.pages >= 1);
    assert.ok(transferred.losses.length > 0, 'text transfer explicitly reports information loss');
    assert.equal(codexRequests.length, 3);
    assert.equal(piRequests.length, 0, 'transfer prepares the target without dispatching a run');
    assert.deepEqual((await source.readConversation(first.nativeId)).messages, beforeFork.messages);
    assert.equal(
      (await target.run(transferred.session.id, 'Continue using the transferred release context.'))
        .status,
      'completed',
    );
    assert.equal(piRequests.length, 1);
    assert.ok(
      JSON.stringify(piRequests[0].messages).includes(marker),
      'real Pi received source transcript',
    );
    const lastTurnId = original.messages.at(-1).nativeRunId;
    assert.ok(lastTurnId);
    const branch = await source.forkConversation(first.nativeId, { lastTurnId, toolNames: [] });
    assert.notEqual(branch.nativeId, first.nativeId);
    assert.equal(codexRequests.length, 3);
    await source.closeSession(branch.id);
    const reopened = await source.continueConversation(branch.nativeId, { toolNames: [] });
    assert.equal((await source.run(reopened.id, 'Try another approach.')).status, 'completed');
    const input = JSON.stringify(codexRequests[3].input);
    assert.ok(input.includes(marker));
    assert.ok(!input.includes('Continue the same release discussion.'));
    assert.ok(!input.includes('Native reply 2'));
    assert.deepEqual((await source.readConversation(first.nativeId)).messages, beforeFork.messages);

    const targetHistory = await target.readConversation(transferred.session.nativeId);
    assert.ok(
      targetHistory.messages.some((message) => message.text === 'Transferred context received.'),
    );
    assert.ok(
      (await target.searchHistory()).items.some(
        (item) => item.nativeSessionId === transferred.session.nativeId,
      ),
    );
    assert.equal(piRequests.length, 1, 'target search and read also produce zero additional runs');
    const targetReceipt = target.getSession(transferred.session.id);
    await target.closeSession(targetReceipt.id);
    await target.dispose();
    target = createHarness('pi', targetOptions);
    const restored = await target.resumeSession(targetReceipt, transferred.resumeOptions);
    assert.equal(restored.nativeId, transferred.session.nativeId);
    assert.equal(piRequests.length, 1, 'cross-instance restore does not dispatch a run');
    assert.equal(
      (await target.run(restored.id, 'Continue after restarting the target adapter.')).status,
      'completed',
    );
    assert.equal(piRequests.length, 2);
    assert.ok(
      JSON.stringify(piRequests[1].messages).includes(marker),
      'persisted transfer receipt restores the source context in a fresh Pi adapter',
    );
    assert.deepEqual((await source.readConversation(first.nativeId)).messages, beforeFork.messages);
  },
);

test(
  'native Codex provider change plans read-only and forks with inherited dynamic tools',
  { skip: process.env.HH_NATIVE_CODEX !== '1', timeout: 90000 },
  async (t) => {
    const root = await mkdtemp(join(tmpdir(), 'hh-fork-inherited-tools-'));
    const cwd = join(root, 'workspace');
    await mkdir(cwd);
    const requests = [];
    const receipts = [];
    const server = createServer(async (req, res) => {
      let payload = '';
      for await (const chunk of req) payload += chunk;
      if (!req.url.endsWith('/responses')) {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end('{}');
        return;
      }
      const body = JSON.parse(payload);
      requests.push(body);
      const n = requests.length;
      try {
        assert.ok(
          body.tools.some((tool) => tool.name === 'probe'),
          'native model sees the inherited source tool',
        );
        if (n % 2 === 0)
          assert.ok(
            JSON.stringify(body.input.at(-1)).includes(receipts.at(-1)),
            'native tool result reaches the model',
          );
        sendSyntheticResponse(
          res,
          n % 2
            ? {
                type: 'function_call',
                id: 'fc-' + n,
                call_id: 'call-' + n,
                name: 'probe',
                arguments: '{}',
                status: 'completed',
              }
            : {
                type: 'message',
                id: 'msg-' + n,
                status: 'completed',
                role: 'assistant',
                content: [{ type: 'output_text', text: receipts.at(-1), annotations: [] }],
              },
          'response-' + n,
        );
      } catch (error) {
        res.writeHead(500);
        res.end(JSON.stringify({ error: { message: String(error) } }));
      }
    });
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    const provider = (name) =>
      `[model_providers.${name}]\nname="synthetic"\nbase_url="http://127.0.0.1:${server.address().port}/v1"\nwire_api="responses"\nrequires_openai_auth=false\nsupports_websockets=false\n`;
    await writeFile(
      join(root, 'config.toml'),
      `model="fixture"\nmodel_provider="fixture"\n${provider('fixture')}${provider('alternative')}`,
    );
    const driverOptions = {
      cwd,
      commandArgs: ['--no-daemon'],
      env: { ...process.env, CODEX_HOME: root },
      model: 'fixture',
      modelProvider: 'fixture',
      preserveNativeSession: true,
    };
    let sdk = createHarness('codex', driverOptions);
    assert.ok(sdk instanceof Harness);
    t.after(async () => {
      try {
        await sdk.dispose();
      } finally {
        server.closeAllConnections();
        await new Promise((resolve) => server.close(resolve));
        await rm(root, { recursive: true, force: true });
      }
    });
    const extension = {
      id: 'inherited-tool',
      version: '1',
      tools: [
        {
          name: 'probe',
          description: 'Return a random marker',
          inputSchema: { type: 'object', properties: {}, additionalProperties: false },
          execute: async () => {
            const marker = randomUUID();
            receipts.push(marker);
            return { marker };
          },
        },
      ],
    };
    sdk.mount(extension);
    const source = await sdk.createConversation();
    assert.equal((await sdk.run(source.id, 'Call probe.')).status, 'completed');
    assert.equal(receipts.length, 1);
    const original = await sdk.readConversation(source.nativeId);
    await sdk.dispose();
    sdk = createHarness('codex', driverOptions);
    sdk.mount(extension);
    const plan = await sdk.planContinuation(source.nativeId, {
      model: { id: 'fixture', provider: 'alternative' },
    });
    assert.equal(plan.action, 'fork');
    assert.equal(plan.nativeSessionId, source.nativeId);
    assert.equal(requests.length, 2, 'provider planning performs no model execution');
    const fork = await sdk.forkConversation(plan.nativeSessionId, { model: plan.model });
    assert.notEqual(fork.nativeId, source.nativeId);
    assert.equal(requests.length, 2, 'explicit fork does not execute');
    const result = await sdk.run(fork.id, 'Call probe again in the independent fork.');
    assert.equal(result.status, 'completed');
    assert.equal(receipts.length, 2);
    assert.equal(result.text, receipts[1]);
    assert.equal(requests.length, 4);
    assert.deepEqual((await sdk.readConversation(source.nativeId)).messages, original.messages);
  },
);
