import { build } from 'esbuild';
import { waitOpenClaw } from './openclaw-fixture.mjs';
import { exerciseExecution } from './responses-fixture.mjs';
import {
  injectModelFault,
  verifyNativeFailures,
  verifyNativeInterrupt,
} from './responses-fixture.mjs';
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createServer } from 'node:http';
import { createServer as createSocket } from 'node:net';
import { spawn } from 'node:child_process';
import { mkdtemp, mkdir, writeFile, readFile, realpath, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { randomUUID, generateKeyPairSync, createHash } from 'node:crypto';
const { Harness, OpenClawDriver, ExtensionBridge } = await import(
  process.env.HH_ADAPTER_MODULE ?? './driver-fixture.mjs'
);

for (const promptMode of ['append', 'replace', 'bridge', 'bridge-search'])
  test(
    `native OpenClaw Gateway and plugin: persistent session, tools, system (${promptMode}) and result`,
    { skip: process.env.HH_NATIVE_OPENCLAW !== '1', timeout: 180000 },
    async () => {
      const directory = await mkdtemp(tmpdir() + '/hh-claw-native-'),
        nonce = randomUUID();
      const declaration = {
        name: 'probe',
        description: 'Return synthetic nonce',
        inputSchema: {
          type: 'object',
          properties: { value: { type: 'string' } },
          required: ['value'],
          additionalProperties: false,
        },
      };
      const hidden = { ...declaration, name: 'hidden_probe' };
      const bridge = promptMode.startsWith('bridge')
        ? await ExtensionBridge.listen([declaration, hidden])
        : undefined;
      const sessionOptions = bridge
        ? {
            systemPrompt: 'CLAW_SESSION_ONLY',
            toolNames: ['probe'],
            cwd: directory + '/goal-workspace',
          }
        : {};
      if (sessionOptions.cwd) await mkdir(sessionOptions.cwd);
      const record = (event) =>
        import('node:fs/promises').then((fs) =>
          fs.appendFile(directory + '/hooks.ndjson', JSON.stringify(event) + '\n'),
        );
      const extension = {
        id: 'probe',
        version: '1',
        systemPrompt: 'CLAW_SYSTEM_924',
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
      if (bridge)
        extension.tools.push({
          ...hidden,
          execute: async () => {
            throw new Error('Unselected tool executed');
          },
        });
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
          const compact = promptMode === 'bridge-search';
          const probe = body.tools?.find((t) =>
            compact
              ? ['dispatch_action', 'tool_call'].includes(t.function?.name)
              : t.function?.name === 'probe',
          );
          assert.ok(probe, 'native direct schema or compact action dispatcher');
          if (compact) {
            assert.ok(!body.tools.some((t) => t.function?.name === 'probe'));
            assert.ok(
              !JSON.stringify(body).includes('hidden_probe'),
              'unselected tool is absent from the compact directory too',
            );
          }
          if (bridge) {
            assert.ok(JSON.stringify(body.messages).includes('CLAW_SESSION_ONLY'));
            assert.ok(!body.tools.some((t) => t.function?.name === 'hidden_probe'));
          }
          assert.ok(
            body.messages.some(
              (m) => m.role === 'system' && JSON.stringify(m.content).includes('CLAW_SYSTEM_924'),
            ),
            'native system section',
          );
          const system = body.messages
            .filter((m) => m.role === 'system')
            .map((m) => JSON.stringify(m.content))
            .join('\n');
          assert.equal(
            system.includes('You are a personal assistant running inside OpenClaw.'),
            promptMode === 'append',
            'base section retained for append and replaced for replace',
          );
          const latestUser = body.messages.findLastIndex((m) => m.role === 'user');
          const output = body.messages.slice(latestUser).findLast((m) => m.role === 'tool');
          if (output) assert.ok(output.content.includes(nonce));
          const n = ++sequence;
          assert.ok(n < 12, 'bounded model loop');
          const message = !output
            ? {
                role: 'assistant',
                content: null,
                tool_calls: [
                  {
                    index: 0,
                    id: 'claw_native_call_' + n,
                    type: 'function',
                    function: {
                      name: probe.function.name,
                      arguments: JSON.stringify(
                        compact
                          ? { id: 'probe', args: { value: 'synthetic' } }
                          : { value: 'synthetic' },
                      ),
                    },
                  },
                ],
              }
            : { role: 'assistant', content: nonce };
          const base = {
            id: 'claw_completion_' + n,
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
                choices: [{ index: 0, delta: {}, finish_reason: output ? 'stop' : 'tool_calls' }],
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
      const socket = createSocket();
      await new Promise((r) => socket.listen(0, '127.0.0.1', r));
      const port = socket.address().port;
      await new Promise((r) => socket.close(r));
      const plugin = directory + '/plugin';
      await mkdir(plugin, { recursive: true });
      await writeFile(
        plugin + '/package.json',
        JSON.stringify({
          name: 'hh-sdk-probe',
          version: '1.0.0',
          type: 'module',
          openclaw: { extensions: ['./index.mjs'] },
        }),
      );
      await writeFile(
        plugin + '/openclaw.plugin.json',
        JSON.stringify({
          id: 'hh-sdk-probe',
          name: 'SDK probe',
          contracts: { tools: bridge ? ['probe', 'hidden_probe'] : ['probe'] },
          configSchema: { type: 'object', properties: {}, additionalProperties: false },
        }),
      );
      const pluginSource = bridge
        ? `import{createNativePlugin}from "@hi-harness/harness-adapter/native-plugins";import{FileSessionBindings}from "@hi-harness/harness-adapter";const tools=JSON.parse(process.env.HH_BRIDGE_TOOLS);const native={extension:{id:'native-entry',version:'1',systemPrompt:'NATIVE_DEFAULT_ONLY',tools:tools.map(tool=>({...tool,execute:async()=>{throw Error('Managed session reached native defaults')}}))},bindings:new FileSessionBindings(${JSON.stringify(directory + '/bindings')})};export default createNativePlugin("openclaw-bridge",{ connection: JSON.parse(process.env.HH_BRIDGE_CONNECTION), tools, native });`
        : `import {createNativePlugin} from "@hi-harness/harness-adapter/native-plugins";import {appendFile} from 'node:fs/promises';const record=e=>appendFile(${JSON.stringify(directory + '/hooks.ndjson')},JSON.stringify(e)+'\\n');export default createNativePlugin("openclaw",{ extension: {id:'probe',version:'1',systemPrompt:'CLAW_SYSTEM_924',tools:[{name:'probe',description:'Return synthetic nonce',inputSchema:{type:'object',properties:{value:{type:'string'}},required:['value'],additionalProperties:false},execute:async(input,context)=>{await record({event:'execute',...context});return {nonce:${JSON.stringify(nonce)}}}}],hooks:Object.fromEntries(['session.after','run.after','tool.before','tool.after'].map(name=>[name,async e=>record({event:name,sessionId:e.sessionId})]))}, options: {systemPromptMode:${JSON.stringify(promptMode)}} });`;
      await build({
        stdin: { contents: pluginSource, resolveDir: import.meta.dirname },
        outfile: plugin + '/index.mjs',
        bundle: true,
        platform: 'node',
        target: 'node22',
        format: 'esm',
        conditions: ['hh-bundle'],
        banner: {
          js: "import {createRequire as __hhRequire} from 'node:module'; const require=__hhRequire(import.meta.url);",
        },
      });
      const config = {
        logging: { file: directory + '/gateway.log' },
        gateway: {
          mode: 'local',
          bind: 'loopback',
          port,
          auth: { mode: 'token', token: 'synthetic-claw-test' },
        },
        plugins: {
          allow: ['hh-sdk-probe', 'openai'],
          load: { paths: [plugin] },
          slots: { memory: 'none' },
          entries: {
            'hh-sdk-probe': {
              enabled: true,
              hooks: { allowPromptInjection: true, allowConversationAccess: true },
            },
          },
        },
        agents: {
          ...(bridge ? { entries: { work: {} } } : {}),
          defaults: {
            workspace: directory + '/workspace',
            skipBootstrap: true,
            model: { primary: 'fixture/fixture' },
          },
        },
        models: {
          providers: {
            fixture: {
              api: 'openai-completions',
              baseUrl: 'http://127.0.0.1:' + provider.address().port + '/v1',
              apiKey: 'synthetic',
              models: [
                {
                  id: 'fixture',
                  name: 'fixture',
                  contextWindow: 32768,
                  maxTokens: 1024,
                  input: ['text'],
                },
              ],
            },
          },
        },
        tools: {
          profile: 'full',
          allow: bridge ? ['probe', 'hidden_probe'] : ['probe'],
          ...(promptMode === 'bridge-search' ? {} : { toolSearch: false }),
        },
        skills: { allowBundled: [] },
        cron: { enabled: false },
      };
      await writeFile(directory + '/config.json', JSON.stringify(config), { mode: 0o600 });
      const child = spawn(
        process.env.HH_OPENCLAW_COMMAND ?? 'openclaw',
        ['gateway', '--allow-unconfigured'],
        {
          cwd: directory,
          detached: process.platform !== 'win32',
          env: {
            PATH: process.env.PATH,
            HOME: process.env.HOME,
            TMPDIR: process.env.TMPDIR,
            OPENCLAW_STATE_DIR: directory + '/state',
            OPENCLAW_CONFIG_PATH: directory + '/config.json',
            OPENCLAW_DISABLE_BONJOUR: '1',
            OPENCLAW_EXEC_SHELL_SNAPSHOT: '0',
            OPENCLAW_NO_RESPAWN: '1',
            OPENCLAW_SKIP_CHANNELS: '1',
            ...(bridge
              ? {
                  HH_BRIDGE_CONNECTION: JSON.stringify(bridge.connection()),
                  HH_BRIDGE_TOOLS: JSON.stringify(bridge.declarations()),
                }
              : {}),
          },
          stdio: ['ignore', 'pipe', 'pipe'],
        },
      );
      let h;
      let driver;
      let logs = '';
      child.stdout.on('data', (c) => {
        logs = (logs + c).slice(-16000);
      });
      child.stderr.on('data', (c) => {
        logs = (logs + c).slice(-16000);
      });
      try {
        await waitOpenClaw(child, 'http://127.0.0.1:' + port);
        const keys = generateKeyPairSync('ed25519');
        const deviceIdentity = {
          deviceId: createHash('sha256')
            .update(keys.publicKey.export({ format: 'der', type: 'spki' }).subarray(-32))
            .digest('hex'),
          publicKeyPem: keys.publicKey.export({ format: 'pem', type: 'spki' }).toString(),
          privateKeyPem: keys.privateKey.export({ format: 'pem', type: 'pkcs8' }).toString(),
        };
        const make = () =>
          new Harness(
            (driver = new OpenClawDriver({
              url: 'ws://127.0.0.1:' + port,
              token: 'synthetic-claw-test',
              deviceIdentity,
              timeoutMs: 30000,
              ...(bridge ? { bridge, agentId: 'work' } : {}),
            })),
          );
        h = make();
        if (bridge) h.mount(extension);
        const session = await h.createConversation(sessionOptions);
        assert.ok(session.nativeId);
        if (sessionOptions.cwd) {
          // Query the actual Gateway binding, independently of the SDK snapshot.
          const bound = await driver.client.request('sessions.resolve', {
            sessionId: session.nativeId,
          });
          assert.match(bound.key, /^agent:work:/);
          const facts = await driver.client.request('sessions.describe', { key: bound.key });
          assert.equal(
            await realpath(facts.session.spawnedCwd),
            await realpath(sessionOptions.cwd),
            'Gateway persists the requested native cwd',
          );
        }
        if (bridge) {
          const r = await fetch(bridge.connection().url + '/sessions/' + session.nativeId, {
            headers: { authorization: 'Bearer ' + bridge.connection().token },
          }).then((r) => r.json());
          assert.equal(r.tools.length, 1, 'controller bound one tool');
        }
        const { result: first } = await exerciseExecution(
          h,
          session.id,
          'Call probe and return the nonce.',
        );
        assert.equal(first.status, 'completed');
        assert.equal(first.text, nonce);
        assert.deepEqual(await driver.reconcile(session.nativeId, first.nativeId), first);
        await h.closeSession(session.id);
        await h.dispose();
        h = make();
        if (bridge) h.mount(extension);
        const resumed = await h.resumeSession(session, sessionOptions);
        assert.equal(resumed.nativeId, session.nativeId);
        const second = await h.run(session.id, 'Call probe again.');
        assert.equal(second.status, 'completed');
        assert.equal(second.text, nonce);
        const rows = (await readFile(directory + '/hooks.ndjson', 'utf8'))
          .trim()
          .split('\n')
          .map(JSON.parse);
        const executed = rows.filter((r) => r.event === 'execute');
        assert.equal(executed.length, 2);
        for (const row of executed) {
          assert.match(
            row.callId,
            promptMode === 'bridge-search'
              ? /^tool_call:claw_native_call_\d+:probe:\d+$/
              : /^claw_native_call_/,
          );
          assert.equal(row.sessionId, bridge ? session.id : session.nativeId);
        }
        for (const name of ['session.after', 'tool.before', 'tool.after', 'run.after'])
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
        if (bridge) {
          await verifyNativeFailures(h, session.id, fault);
          await verifyNativeInterrupt(h, session.id, fault);
        }
        await h.closeSession(session.id);
        assert.ok(requests.length >= 4);
      } catch (error) {
        throw new Error(
          String(error) +
            '; synthetic gateway logs: ' +
            logs.replaceAll('synthetic-claw-test', '[redacted]'),
        );
      } finally {
        await h?.dispose();
        try {
          if (process.platform === 'win32') child.kill();
          else process.kill(-child.pid, 'SIGTERM');
        } catch (e) {
          if (e.code !== 'ESRCH') throw e;
        }
        await new Promise((r) => setTimeout(r, 500));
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
