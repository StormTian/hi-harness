import { injectModelFault, verifyNativeFailures } from './responses-fixture.mjs';
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createServer } from 'node:http';
import { spawn } from 'node:child_process';
import { mkdtemp, mkdir, writeFile, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { randomUUID } from 'node:crypto';
const { OpenCodeDriver, Harness, ExtensionBridge } = await import(
  process.env.HH_ADAPTER_MODULE ?? './driver-fixture.mjs'
);

for (const mode of ['standalone', 'bridge'])
  test(
    `native OpenCode plugin (${mode}): load, system section, tool callback and lifecycle hooks`,
    { skip: process.env.HH_NATIVE_OPENCODE !== '1', timeout: 180000 },
    async () => {
      const directory = await mkdtemp(tmpdir() + '/hh-opencode-plugin-'),
        nonce = randomUUID();
      const declaration = {
        name: 'probe',
        description: 'Return a synthetic nonce',
        inputSchema: {
          type: 'object',
          properties: { value: { type: 'string' } },
          required: ['value'],
          additionalProperties: false,
        },
      };
      const bridge = mode === 'bridge' ? await ExtensionBridge.listen([declaration]) : undefined;
      const record = (event) =>
        import('node:fs/promises').then((fs) =>
          fs.appendFile(directory + '/hooks.ndjson', JSON.stringify(event) + '\n'),
        );
      const extension = {
        id: 'probe',
        version: '1',
        systemPrompt: 'PLUGIN_SYSTEM_823',
        tools: [
          {
            ...declaration,
            execute: async (input, context) => {
              await record({ event: 'execute', ...context });
              return { nonce };
            },
          },
        ],
        hooks: Object.fromEntries(
          [
            'session.before',
            'session.after',
            'run.before',
            'run.after',
            'tool.before',
            'tool.after',
          ].map((name) => [name, async (e) => record({ event: name, sessionId: e.sessionId })]),
        ),
      };
      const requests = [];
      let sequence = 0;
      const fault = {};
      const provider = createServer(async (req, res) => {
        try {
          const chunks = [];
          for await (const c of req) chunks.push(c);
          const body = JSON.parse(Buffer.concat(chunks).toString());
          if (await injectModelFault(res, fault)) return;
          requests.push(body);
          const probe = body.tools?.find((t) => t.function?.name === 'probe');
          const output = body.messages?.findLast((m) => m.role === 'tool');
          if (probe) {
            assert.ok(
              body.messages.some(
                (m) =>
                  m.role === 'system' && JSON.stringify(m.content).includes('PLUGIN_SYSTEM_823'),
              ),
            );
            if (output) assert.ok(output.content.includes(nonce));
            else
              assert.ok(
                !JSON.stringify(body).includes(nonce),
                'nonce absent before host tool execution',
              );
          }
          const n = ++sequence;
          assert.ok(n < 12, 'bounded native model loop');
          const call = probe && !output;
          const message = call
            ? {
                role: 'assistant',
                content: null,
                tool_calls: [
                  {
                    index: 0,
                    id: 'native_probe_' + n,
                    type: 'function',
                    function: { name: 'probe', arguments: '{"value":"synthetic"}' },
                  },
                ],
              }
            : { role: 'assistant', content: probe ? nonce : 'Synthetic title' };
          const base = {
            id: 'completion_' + n,
            object: 'chat.completion.chunk',
            created: 1,
            model: 'fixture',
          };
          res.writeHead(200, { 'content-type': 'text/event-stream' });
          res.write(
            'data: ' +
              JSON.stringify({
                ...base,
                choices: [{ index: 0, delta: message, finish_reason: null }],
              }) +
              '\n\n',
          );
          res.write(
            'data: ' +
              JSON.stringify({
                ...base,
                choices: [{ index: 0, delta: {}, finish_reason: call ? 'tool_calls' : 'stop' }],
                usage: { prompt_tokens: 100, completion_tokens: 20, total_tokens: 120 },
              }) +
              '\n\n',
          );
          res.end('data: [DONE]\n\n');
        } catch (error) {
          res.writeHead(500);
          res.end(JSON.stringify({ error: { message: String(error) } }));
        }
      });
      await new Promise((r) => provider.listen(0, '127.0.0.1', r));
      const baseURL = 'http://127.0.0.1:' + provider.address().port + '/v1';
      await mkdir(directory + '/.opencode/plugins', { recursive: true });
      const moduleURL =
        process.env.HH_ADAPTER_MODULE ?? new URL('./driver-fixture.mjs', import.meta.url).href;
      await writeFile(
        directory + '/.opencode/plugins/probe.js',
        bridge
          ? `import{createOpenCodeBridgePlugin}from ${JSON.stringify(moduleURL)};export default createOpenCodeBridgePlugin({ connection: JSON.parse(process.env.HH_BRIDGE_CONNECTION) });`
          : `import {createOpenCodePlugin} from ${JSON.stringify(moduleURL)};\nimport {appendFile} from 'node:fs/promises';\nconst record=e=>appendFile(${JSON.stringify(directory + '/hooks.ndjson')},JSON.stringify(e)+'\\n');\nexport default createOpenCodePlugin({ extension: {id:'probe',version:'1',systemPrompt:'PLUGIN_SYSTEM_823',tools:[{name:'probe',description:'Return a synthetic nonce',inputSchema:{type:'object',properties:{value:{type:'string'}},required:['value'],additionalProperties:false},execute:async(input,context)=>{await record({event:'execute',...context});return {nonce:${JSON.stringify(nonce)}}}}],hooks:Object.fromEntries(['session.after','run.before','run.after','tool.before','tool.after'].map(name=>[name,async e=>record({event:name,sessionId:e.sessionId})]))} });\n`,
      );
      const config = {
        model: 'fixture/fixture',
        small_model: 'fixture/fixture',
        provider: {
          fixture: {
            npm: '@ai-sdk/openai-compatible',
            name: 'Synthetic',
            options: { baseURL, apiKey: 'synthetic' },
            models: {
              fixture: { name: 'fixture', limit: { context: 32768, output: 1024 } },
              alternate: { name: 'alternate', limit: { context: 32768, output: 1024 } },
            },
          },
        },
        permission: { '*': 'deny', probe: 'allow' },
        tools: { '*': false, probe: true },
      };
      const child = spawn(
        'opencode',
        ['serve', '--print-logs', '--hostname', '127.0.0.1', '--port', '0'],
        {
          cwd: directory,
          detached: process.platform !== 'win32',
          env: {
            ...process.env,
            XDG_CONFIG_HOME: directory + '/config',
            XDG_DATA_HOME: directory + '/data',
            XDG_CACHE_HOME: directory + '/cache',
            XDG_STATE_HOME: directory + '/state',
            OPENCODE_DISABLE_MODELS_FETCH: 'true',
            OPENCODE_DISABLE_DEFAULT_PLUGINS: 'true',
            OPENCODE_CONFIG_CONTENT: JSON.stringify(config),
            OPENCODE_SERVER_PASSWORD: 'synthetic-plugin-test',
            ...(bridge ? { HH_BRIDGE_CONNECTION: JSON.stringify(bridge.connection()) } : {}),
            // The fixture plugin imports the built workspace directly.
            npm_config_offline: 'true',
          },
          stdio: ['ignore', 'pipe', 'pipe'],
        },
      );
      let h;
      let driver;
      let output = '';
      try {
        const baseUrl = await new Promise((resolve, reject) => {
          const timer = setTimeout(() => reject(Error('Startup timeout')), 30000);
          child.on('error', (e) => {
            clearTimeout(timer);
            reject(e);
          });
          child.once('exit', () => {
            clearTimeout(timer);
            reject(Error('Native server exited'));
          });
          const read = (c) => {
            output = (output + c).slice(-8192);
            const match = output.match(/http:\/\/127\.0\.0\.1:\d+/);
            if (match) {
              clearTimeout(timer);
              resolve(match[0]);
            }
          };
          child.stdout.on('data', read);
          child.stderr.on('data', read);
        });
        const headers = {
          authorization:
            'Basic ' + Buffer.from('opencode:synthetic-plugin-test').toString('base64'),
        };
        h = new Harness(
          (driver = new OpenCodeDriver({
            baseUrl,
            directory,
            headers,
            model: { providerID: 'fixture', modelID: 'fixture' },
            timeoutMs: 90000,
            ...(bridge ? { bridge } : {}),
          })),
        );
        if (bridge) h.mount(extension);
        const options = bridge
          ? { purpose: 'sidechat', model: { id: 'fixture', provider: 'fixture' } }
          : {};
        const session = await h.createConversation(options);
        const result = await h.run(session.id, 'Call probe and return its nonce.');
        assert.equal(result.status, 'completed');
        assert.equal(result.text, nonce);
        assert.deepEqual(await driver.reconcile(session.nativeId, result.nativeId), result);
        let log = '';
        const deadline = Date.now() + 3000;
        while (Date.now() < deadline) {
          log = await readFile(directory + '/hooks.ndjson', 'utf8');
          if (log.includes('session.after') && log.includes('run.after')) break;
          await new Promise((r) => setTimeout(r, 25));
        }
        const rows = log.trim().split('\n').map(JSON.parse);
        const executed = rows.filter((r) => r.event === 'execute');
        assert.equal(executed.length, 1);
        assert.match(executed[0].callId, /^native_probe_/);
        assert.equal(executed[0].sessionId, bridge ? session.id : session.nativeId);
        for (const name of [
          'session.after',
          'run.before',
          'run.after',
          'tool.before',
          'tool.after',
        ])
          assert.ok(
            rows.some((r) => r.event === name),
            'observed ' + name,
          );
        if (bridge)
          for (const name of [
            'session.before',
            'session.after',
            'run.before',
            'run.after',
            'tool.before',
            'tool.after',
          ])
            assert.ok(
              rows.some((r) => r.event === name),
              'controlled hook ' + name,
            );
        assert.ok(requests.some((b) => b.tools?.some((t) => t.function?.name === 'probe')));
        await h.closeSession(session.id);
        if (bridge) {
          await h.dispose();
          h = new Harness(
            new OpenCodeDriver({
              baseUrl,
              directory,
              headers,
              model: { providerID: 'fixture', modelID: 'fixture' },
              bridge,
              timeoutMs: 90000,
            }),
          );
          h.mount(extension);
          await h.resumeSession(session, options);
          const recalled = await h.run(session.id, 'Recall the previous nonce.');
          assert.equal(recalled.status, 'completed');
          assert.equal(recalled.text, nonce);
          await h.closeSession(session.id);

          const nextOptions = { ...options, model: { id: 'alternate', provider: 'fixture' } };
          await assert.rejects(
            h.continueConversation(session.nativeId, { ...nextOptions, toolNames: [] }),
            /configuration mismatch/,
          );
          const switched = await h.continueConversation(session.nativeId, nextOptions);
          const next = await h.run(switched.id, 'Recall the previous nonce with the new model.');
          assert.equal(switched.nativeId, session.nativeId);
          assert.equal(next.status, 'completed');
          assert.equal(next.text, nonce);
          assert.ok(
            requests.some(
              (body) => body.model === 'alternate' && JSON.stringify(body.messages).includes(nonce),
            ),
          );
          await verifyNativeFailures(h, switched.id, fault);
          await h.closeSession(switched.id);
        }
      } catch (error) {
        throw new Error(output, { cause: error });
      } finally {
        await h?.dispose();
        try {
          if (process.platform === 'win32') child.kill();
          else process.kill(-child.pid, 'SIGTERM');
        } catch (e) {
          if (e.code !== 'ESRCH') throw e;
        }
        await new Promise((r) => setTimeout(r, 250));
        try {
          if (process.platform !== 'win32') process.kill(-child.pid, 'SIGKILL');
        } catch (e) {
          if (e.code !== 'ESRCH') throw e;
        }
        await bridge?.dispose();
        provider.closeAllConnections();
        await new Promise((r) => provider.close(r));
        await rm(directory, { recursive: true, force: true });
      }
    },
  );
