import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, writeFile, readFile, access } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import test from 'node:test';
import { createRuntimeHost } from '../../apps/runtime-service/dist/harnesses.js';
import { runHarnessInference } from '@hi-harness/execution';
import { createRuntimeModelSettings } from '../../packages/runtime/dist/index.js';
import { openSqliteStorage } from '../../plugins/storage/sqlite/dist/index.js';
import { piCli } from '../fixtures/pi-cli.mjs';

const context = {
  scope: { tenantId: 'tenant', accountId: 'account', agentId: 'assistant' },
  principalId: 'owner',
  requestId: 'title',
  traceId: 'title',
};
test('stock Pi titles use the opening profile credential and expose no native tools or history', async (t) => {
  const cwd = await mkdtemp(join(tmpdir(), 'hh-pi-title-'));
  const requests = [];
  const storage = await openSqliteStorage({ dataRoot: cwd });
  const settings = createRuntimeModelSettings({
    storage,
    providers: [
      {
        id: 'account-source',
        name: 'Fixture',
        runtimes: { pi: ['chat-completions'] },
        models: async () => [{ id: 'small', name: 'Small', source: 'custom' }],
        forward: async (owner, input) => {
          requests.push({ owner, input });
          const frame = (delta, finish_reason) =>
            'data: ' +
            JSON.stringify({
              id: 'output',
              object: 'chat.completion.chunk',
              created: 1,
              model: 'small',
              choices: [{ index: 0, delta, finish_reason }],
            }) +
            '\n\n';
          return new Response(
            frame({ role: 'assistant', content: 'Build latency' }, null) +
              frame({}, 'stop') +
              'data: [DONE]\n\n',
            { headers: { 'content-type': 'text/event-stream' } },
          );
        },
      },
    ],
  });
  const target = { kind: 'pi', protocols: ['chat-completions'] };
  const [selection] = await settings.registry.list(context, target);
  const active = await settings.registry.resolve(context, target, selection, 'opening-chat');
  active.beginRun('first-turn', 'side');
  const titleModels = [];
  let cancelDuringSetup;
  const host = createRuntimeHost({
    profiles: [
      {
        profileId: 'side',
        hostId: 'host',
        kind: 'pi',
        principalId: 'owner',
        sidechat: true,
        nativeHistory: true,
        driver: { kind: 'pi', options: { ...piCli, cwd } },
      },
    ],
    systemPrompt: 'Interactive instructions must stay private',
    tools: { list: () => assert.fail('tools loaded') },
    bindRuntime: () => assert.fail('interactive connection opened'),
    completeInference: runHarnessInference,
    modelRegistry: {
      resolve: async (...args) => {
        const binding = await settings.registry.resolve(...args);
        titleModels.push(binding.model);
        cancelDuringSetup?.abort();
        return binding;
      },
    },
  });
  t.after(async () => {
    await host.close();
    await settings.close();
    await storage.close();
    await rm(cwd, { recursive: true, force: true });
  });
  const input = {
    model: selection,
    conversationId: 'opening-chat',
    prompt: 'Summarize build latency',
    signal: AbortSignal.timeout(20000),
  };
  await assert.rejects(
    host.completeSidechatTitle({ ...context, principalId: 'other' }, 'side', input),
    { code: 'forbidden' },
  );
  assert.equal(await host.completeSidechatTitle(context, 'side', input), 'Build latency');
  assert.equal(requests.length, 1);
  assert.equal(requests[0].owner.principalId, 'owner');
  assert.equal(requests[0].input.conversationId, 'opening-chat');
  assert.equal(requests[0].input.namespace, 'side');
  assert.notEqual(requests[0].input.runId, 'first-turn');
  assert.deepEqual(requests[0].input.body.tools ?? [], []);
  assert.match(JSON.stringify(requests[0].input.body.messages), /Summarize build latency/);
  const call = async (model) => {
    const response = await fetch(model.baseUrl + '/chat/completions', {
      method: 'POST',
      headers: { authorization: 'Bearer ' + model.apiKey, 'content-type': 'application/json' },
      body: '{}',
    });
    await response.text();
    return response.status;
  };
  assert.equal(await call(titleModels[0]), 401);
  cancelDuringSetup = new AbortController();
  await assert.rejects(
    host.completeSidechatTitle(context, 'side', { ...input, signal: cancelDuringSetup.signal }),
    { name: 'AbortError' },
  );
  assert.equal(titleModels.length, 2);
  assert.equal(await call(titleModels[1]), 401);
  assert.equal(await call(active.model), 200);
  assert.equal(requests.at(-1).input.runId, 'first-turn');
});

test('Codex titles use the native sidechat home and an ephemeral read-only thread for default and selected models', async (t) => {
  const cwd = await mkdtemp(join(tmpdir(), 'hh-codex-title-'));
  const script = join(cwd, 'codex.mjs'),
    trace = join(cwd, 'thread.json');
  const historyHome = join(cwd, 'native-home');
  await mkdir(historyHome);
  await writeFile(
    script,
    `
import {createInterface} from 'node:readline';
import {writeFileSync} from 'node:fs';
const send=value=>process.stdout.write(JSON.stringify(value)+'\\n');
createInterface({input:process.stdin}).on('line',line=>{
  const {method,id,params}=JSON.parse(line);
  const reply=result=>send({id,result});
  if(method==='initialize')return reply({userAgent:'codex_cli_rs/0.166.0'});
  if(method==='config/read') return reply({config:{mcp_servers:{'issue-tracker':{command:'fixture'}}}});
  if(method==='thread/start') {
    writeFileSync(process.env.TITLE_TRACE,JSON.stringify({params,home:process.env.CODEX_HOME,args:process.argv.slice(2),savedCredential:Object.entries(process.env).some(([k,v])=>k.startsWith('HH_CUSTOM_MODEL_')&&v==='synthetic-saved-key')}));
    return reply({thread:{id:'thread'}});
  }
  if(method==='turn/start') {
    reply({turn:{id:'turn'}});
    send({method:'turn/started',params:{threadId:'thread',turn:{id:'turn'}}});
    if (!JSON.stringify(params.input).includes('Empty fixture')) send({method:'item/completed',params:{threadId:'thread',turnId:'turn',item:{id:'final',type:'agentMessage',text:'Fixture title'}}});
    send({method:'turn/completed',params:{threadId:'thread',turn:{id:'turn',status:'completed'}}});
  } else if(id!==undefined)reply({});
});
`,
  );
  const host = createRuntimeHost({
    profiles: [
      {
        profileId: 'side',
        kind: 'codex',
        hostId: 'local',
        driver: {
          kind: 'codex',
          historyHome,
          options: {
            cwd,
            command: process.execPath,
            commandArgs: [script],
            model: 'main-only',
            env: { ...process.env, CODEX_HOME: join(cwd, 'managed'), TITLE_TRACE: trace },
          },
        },
      },
    ],
    modelRegistry: {
      resolve: async (_context, target, model) => {
        assert.equal(target.kind, 'codex');
        assert.equal(model.configurationId, 'saved');
        return {
          model: {
            id: 'selected-saved',
            provider: 'hh-saved-provider',
            protocol: 'responses',
            baseUrl: 'http://127.0.0.1:1',
            apiKey: 'synthetic-saved-key',
          },
        };
      },
    },
    systemPrompt: '',
    bindRuntime: () => assert.fail('interactive connection opened'),
    tools: { list: () => assert.fail('tools loaded') },
    completeInference: runHarnessInference,
  });
  t.after(async () => {
    await host.close();
    await rm(cwd, { recursive: true, force: true });
  });
  for (const model of [
    undefined,
    { id: 'side-native', provider: 'vendor' },
    { id: 'selected-saved', configurationId: 'saved', provider: 'hh-saved-provider' },
  ]) {
    assert.equal(
      await host.completeSidechatTitle(context, 'side', {
        conversationId: 'chat',
        model,
        prompt: 'A title',
        signal: AbortSignal.timeout(10000),
      }),
      'Fixture title',
    );
    const { params, home, args, savedCredential } = JSON.parse(await readFile(trace, 'utf8'));
    assert.equal(home, historyHome);
    assert.equal(params.model, model?.id);
    assert.equal(params.modelProvider, model?.provider);
    assert.equal(params.ephemeral, true);
    assert.equal(params.sandbox, 'read-only');
    assert.equal(params.approvalPolicy, 'never');
    assert.deepEqual(params.dynamicTools, []);
    assert.deepEqual(params.config.mcp_servers, { 'issue-tracker': { enabled: false } });
    assert.equal(savedCredential, !!model?.configurationId);
    assert.ok(args.includes('features.shell_tool=false'));
    await assert.rejects(access(params.cwd), { code: 'ENOENT' });
  }
  await assert.rejects(
    host.completeSidechatTitle(context, 'side', {
      conversationId: 'chat',
      prompt: 'Empty fixture',
      signal: AbortSignal.timeout(10000),
    }),
    { code: 'unavailable' },
  );
  const failed = JSON.parse(await readFile(trace, 'utf8'));
  await assert.rejects(access(failed.params.cwd), { code: 'ENOENT' });
});
