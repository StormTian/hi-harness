import { createHarnessRuntime, runHarnessInference } from '@hi-harness/execution';
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createServer } from 'node:http';
import { mkdtemp, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { createRuntimeHost } from '../../apps/runtime-service/dist/harnesses.js';
import { createRuntimeConversationService } from '../../packages/conversations/dist/index.js';
import { openSqliteStorage } from '../../plugins/storage/sqlite/dist/index.js';
import { createArtifactToolService } from '../../packages/tools/dist/index.js';
import {
  artifactItems,
  previewArtifactFile,
} from '../../apps/runtime-service/dist/bootstrap/artifacts.js';
import { sendSyntheticResponse } from '../../packages/harness-adapter/tests/responses-fixture.mjs';

// Real CLI and host binding; the model endpoint is synthetic and uses no personal credentials.
test(
  'real Codex injects present_artifacts, binds the call to a product Run and reads its persisted preview',
  { skip: process.env.HH_NATIVE_CODEX !== '1', timeout: 60000 },
  async () => {
    const root = await mkdtemp(tmpdir() + '/hh-codex-artifacts-');
    const filename = root + '/report.md';
    await writeFile(filename, '# Codex artifact\n\nVerified content');
    const errors = [],
      received = [];
    const server = createServer(async (req, res) => {
      try {
        const chunks = [];
        for await (const chunk of req) chunks.push(chunk);
        if (req.url === '/v1/analytics/codex/turn-costs') {
          res.writeHead(200, { 'content-type': 'application/json' });
          res.end('{}');
          return;
        }
        if (req.url !== '/v1/responses') {
          errors.push('Unexpected native request path: ' + req.url);
          res.writeHead(404).end();
          return;
        }
        const body = JSON.parse(Buffer.concat(chunks).toString());
        received.push(body);
        assert.equal(body.tools.filter((tool) => tool.name === 'present_artifacts').length, 1);
        const outputs = body.input.filter((item) => item.type === 'function_call_output');
        const n = received.length;
        const item = outputs.length
          ? {
              type: 'message',
              id: 'msg_' + n,
              role: 'assistant',
              status: 'completed',
              content: [{ type: 'output_text', text: 'Codex report ready', annotations: [] }],
            }
          : {
              type: 'function_call',
              id: 'fc_' + n,
              call_id: 'artifact_call',
              name: 'present_artifacts',
              arguments: JSON.stringify({
                artifacts: [
                  {
                    ref: filename,
                    type: 'doc',
                    title: 'Codex report',
                    description: 'Verified content',
                  },
                ],
              }),
            };
        sendSyntheticResponse(res, item, 'response_' + n);
      } catch (error) {
        errors.push(error.message);
        res.writeHead(500);
        res.end('Synthetic model failed');
      }
    });
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    await writeFile(
      root + '/config.toml',
      `model="fixture"\nmodel_provider="fixture"\n[model_providers.fixture]\nname="Artifact fixture"\nbase_url="http://127.0.0.1:${server.address().port}/v1"\nwire_api="responses"\nrequires_openai_auth=false\nsupports_websockets=false\n`,
    );
    const context = {
      scope: { tenantId: 'test', accountId: 'test', agentId: 'test' },
      principalId: 'test',
      requestId: 'test',
      traceId: 'test',
    };
    const storage = await openSqliteStorage({ dataRoot: root + '/state' });
    let bundle;
    const artifacts = createArtifactToolService({
      present: (ctx, input, call) =>
        bundle.conversations.presentArtifacts(ctx, { artifacts: artifactItems(input) }, call),
    });
    const host = createRuntimeHost({
      bindRuntime: createHarnessRuntime,
      completeInference: runHarnessInference,
      storage,
      systemPrompt: 'Use present_artifacts to deliver the completed report.',
      profiles: [
        {
          profileId: 'codex',
          kind: 'codex',
          hostId: 'test',
          driver: {
            kind: 'codex',
            options: {
              cwd: root,
              env: { ...process.env, CODEX_HOME: root },
              model: 'fixture',
              modelProvider: 'fixture',
              timeoutMs: 30000,
            },
          },
        },
      ],
      tools: {
        list: (...args) => artifacts.list(...args),
        async invoke(ctx, call) {
          const origin = await host.resolveToolOrigin(ctx, call.runId);
          assert.ok(origin);
          return artifacts.invoke(ctx, { ...call, origin });
        },
      },
    });
    bundle = createRuntimeConversationService({
      storage,
      runtimes: host,
      runtimeProfileId: 'codex',
      previewArtifactFile,
    });
    try {
      const main = await bundle.chat.main(context, 'codex');
      await bundle.chat.append(context, {
        conversationId: main.conversationId,
        clientMessageId: 'query',
        text: 'Deliver the report',
      });
      let completed;
      for (let i = 0; i < 400; i++) {
        const snapshot = await bundle.chat.get(context, main.conversationId);
        if (snapshot.status === 'succeeded' || snapshot.status === 'failed') {
          completed = snapshot;
          break;
        }
        await new Promise((resolve) => setTimeout(resolve, 50));
      }
      assert.deepEqual(errors, []);
      assert.equal(completed?.status, 'succeeded', JSON.stringify(completed));
      assert.equal(completed.artifacts.length, 1);
      const artifact = completed.artifacts[0];
      assert.equal(artifact.runId, completed.runId);
      assert.equal(artifact.callId, 'artifact_call');
      assert.deepEqual(
        await bundle.conversations.previewArtifact(context, main.conversationId, artifact.id),
        { kind: 'markdown', content: '# Codex artifact\n\nVerified content' },
      );
      assert.ok(received.length >= 2);
      const outputs = received.at(-1).input.filter((item) => item.type === 'function_call_output');
      assert.ok(JSON.stringify(outputs).includes(artifact.id));
    } finally {
      await bundle.close();
      await host.close();
      await storage.close();
      await new Promise((resolve) => server.close(resolve));
      await rm(root, { recursive: true, force: true });
    }
  },
);
