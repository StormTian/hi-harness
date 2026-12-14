import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  createOpenClawBridgePlugin,
  createOpenClawPlugin,
} from '@hi-harness/harness-driver-openclaw';
const extension = (execute = async (input) => input) => ({
  id: 'probe',
  version: '1',
  systemPrompt: 'CLAW_SYSTEM',
  tools: [
    {
      name: 'probe',
      description: 'probe',
      inputSchema: {
        type: 'object',
        properties: { value: { type: 'string' } },
        required: ['value'],
        additionalProperties: false,
      },
      execute,
    },
  ],
});
function registry() {
  const tools = new Map(),
    hooks = new Map(),
    services = [];
  return {
    tools,
    hooks,
    services,
    api: {
      registerTool(fn, { name }) {
        tools.set(name, fn);
      },
      on(name, fn) {
        hooks.set(name, fn);
      },
      registerService(service) {
        services.push(service);
      },
    },
  };
}
test('OpenClaw permits only the appended event dispatcher in the managed catalog', () => {
  const native = { extension: extension() };
  const [{ name, description, inputSchema }] = native.extension.tools;
  const probe = { name, description, inputSchema };
  const dispatch = { ...probe, name: 'events_submit_routes' };
  const plugin = (tools) => createOpenClawBridgePlugin({ connection: {}, tools, native });
  assert.doesNotThrow(() => plugin([probe, dispatch]));
  const read = { ...probe, name: 'events_read_material' };
  assert.doesNotThrow(() => plugin([probe, dispatch, read]));
  assert.throws(
    () => plugin([probe, dispatch, read, { ...probe, name: 'extra' }]),
    /catalogs differ/,
  );
  for (const tools of [
    [probe, { ...probe, name: 'unexpected' }],
    [dispatch],
    [{ ...probe, description: 'changed' }, dispatch],
  ]) {
    assert.throws(() => plugin(tools), /catalogs differ/);
  }
});

test('OpenClaw native entry registers tools, preserves IDs and routes content', async () => {
  let context;
  const r = registry();
  createOpenClawPlugin({
    extension: extension(async (input, c) => {
      context = c;
      return input;
    }),
  })(r.api);
  const tool = r.tools.get('probe')({ sessionId: 'native_uuid', sessionKey: 'agent:main:test' });
  assert.deepEqual(tool.parameters.required, ['value']);
  assert.deepEqual(await tool.execute('native_call', { value: 'ok' }), {
    content: [{ type: 'text', text: '{"value":"ok"}' }],
  });
  assert.deepEqual(context, { sessionId: 'native_uuid', callId: 'native_call' });
  r.hooks.get('gateway_stop')({}, {});
  await assert.rejects(tool.execute('later', { value: 'ok' }), /disposed/);
});
test('OpenClaw native entry explicitly separates append and base section replacement', async () => {
  for (const [mode, expected] of [
    ['append', { appendSystemContext: 'CLAW_SYSTEM' }],
    ['replace', { systemPrompt: 'CLAW_SYSTEM' }],
  ]) {
    const r = registry();
    createOpenClawPlugin({ extension: extension(), options: { systemPromptMode: mode } })(r.api);
    assert.deepEqual(await r.hooks.get('before_prompt_build')({}, { sessionId: 'uuid' }), expected);
  }
});
test('OpenClaw rejects blocking hooks without native enforcement before registering', () => {
  for (const name of ['session.before', 'run.before'])
    assert.throws(
      () =>
        createOpenClawPlugin({ extension: { ...extension(), hooks: { [name]: async () => {} } } }),
      /does not provide blocking/,
    );
});
test('OpenClaw validates and gates tool business execution through shared hooks', async () => {
  let count = 0;
  const r = registry();
  const ext = extension(async () => ++count);
  ext.hooks = {
    'tool.before': async () => {
      throw Error('Denied');
    },
  };
  createOpenClawPlugin({ extension: ext })(r.api);
  const tool = r.tools.get('probe')({ sessionKey: 'native_key' });
  await assert.rejects(tool.execute('call', { value: 'ok' }), /Denied/);
  assert.equal(count, 0);
  await assert.rejects(tool.execute('bad', { value: 1 }), /Invalid tool input/);
  assert.equal(count, 0);
});
test('OpenClaw observed session and run hooks use native association', async () => {
  const events = [];
  const ext = extension();
  ext.hooks = {
    'session.after': async (e) => events.push(e),
    'run.after': async (e) => events.push(e),
  };
  const r = registry();
  createOpenClawPlugin({ extension: ext })(r.api);
  await r.hooks.get('session_start')({ sessionId: 'uuid' }, {});
  await r.hooks.get('agent_end')({}, { sessionId: 'uuid' });
  assert.ok(events.every((e) => e.origin === 'native-plugin'));
  assert.deepEqual(
    events.map((e) => [e.name, e.sessionId]),
    [
      ['session.after', 'uuid'],
      ['run.after', 'uuid'],
    ],
  );
  r.hooks.get('session_end')({ sessionId: 'uuid' }, {});
  r.hooks.get('gateway_stop')({}, {});
});
