import assert from 'node:assert/strict';
import { test } from 'node:test';
import { ExtensionBridge } from '@hi-harness/harness-adapter';
const tool = {
  name: 'probe',
  description: 'probe',
  inputSchema: {
    type: 'object',
    properties: { value: { type: 'string' } },
    required: ['value'],
    additionalProperties: false,
  },
};
const snapshot = (fingerprint = 'one', tools = [tool]) => ({
  fingerprint,
  systemPrompt: 'SYSTEM_' + fingerprint,
  tools,
});
async function request(bridge, path, body, token = bridge.connection().token) {
  return fetch(bridge.connection().url + path, {
    method: body === undefined ? 'GET' : 'POST',
    headers: { authorization: 'Bearer ' + token, 'content-type': 'application/json' },
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
  });
}
async function withBridge(fn) {
  const bridge = await ExtensionBridge.listen([tool]);
  try {
    await fn(bridge);
  } finally {
    for (const id of ['one', 'two']) {
      bridge.deactivate(id);
      bridge.release(id);
    }
    await bridge.dispose();
  }
}
test('bridge rejects unauthorized requests without returning definitions', async () =>
  withBridge(async (bridge) => {
    const response = await request(bridge, '/catalog', undefined, 'wrong');
    assert.equal(response.status, 401);
    assert.equal(await response.text(), '');
    assert.deepEqual(await request(bridge, '/catalog').then((r) => r.json()), [tool]);
    assert.equal(await request(bridge, '/sessions/missing').then((r) => r.json()), null);
  }));
test('bridge verifies active tool, native call identity and duplicate request receipts', async () =>
  withBridge(async (bridge) => {
    let calls = 0;
    bridge.bind('one', snapshot());
    bridge.bind('two', snapshot('two', []));
    assert.equal(
      (
        await request(bridge, '/sessions/one/tools/probe', {
          input: { value: 'a' },
          callId: 'call',
        })
      ).status,
      409,
    );
    bridge.activate('one', async (name, input, id) => {
      assert.equal(name, 'probe');
      assert.equal(id, 'native_call');
      calls++;
      return input;
    });
    const invoke = () =>
      request(bridge, '/sessions/one/tools/probe', {
        input: { value: 'a' },
        callId: 'native_call',
      }).then((r) => r.json());
    assert.deepEqual(await Promise.all([invoke(), invoke()]), [{ value: 'a' }, { value: 'a' }]);
    assert.equal(calls, 1);
    assert.equal(
      (
        await request(bridge, '/sessions/one/tools/probe', {
          input: { value: 'b' },
          callId: 'native_call',
        })
      ).status,
      409,
    );
    assert.equal(
      (
        await request(bridge, '/sessions/two/tools/probe', {
          input: { value: 'a' },
          callId: 'other',
        })
      ).status,
      409,
    );
    bridge.deactivate('one');
    assert.deepEqual(await invoke(), { value: 'a' });
    assert.equal(calls, 1);
  }));
