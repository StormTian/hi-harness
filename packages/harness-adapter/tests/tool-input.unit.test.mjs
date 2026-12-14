import assert from 'node:assert/strict';
import { test } from 'node:test';
import { NativeExtensionHost } from '@hi-harness/harness-adapter';
import { toolFailureText } from '@hi-harness/harness-adapter';
const schema = {
  type: 'object',
  properties: {
    limit: { type: 'integer', minimum: 1, maximum: 20 },
    password: { type: 'number', maximum: 5 },
  },
  required: ['limit'],
  additionalProperties: false,
};
const extension = (execute) => ({
  id: 'input-probe',
  version: '1',
  tools: [{ name: 'probe', description: 'probe', inputSchema: schema, execute }],
});

test('schema errors expose repairable constraints, never string arguments, unknown keys or numeric credentials', async () => {
  let calls = 0;
  const host = new NativeExtensionHost(extension(async () => ++calls));
  const invoke = (input, callId) => host.invoke('probe', input, { sessionId: 'session', callId });
  await assert.rejects(invoke({ limit: 30 }, 'oversize'), /limit must be <= 20 \(received 30\)/);
  await assert.rejects(invoke({ limit: 1.5 }, 'integer'), /limit must have type integer/);
  await assert.rejects(invoke({}, 'missing'), /missing required field limit/);
  let caseNumber = 0;
  for (const [input, secret] of [
    [{ limit: 'SYNTHETIC_SECRET' }, 'SYNTHETIC_SECRET'],
    [{ limit: 2, SYNTHETIC_SECRET: true }, 'SYNTHETIC_SECRET'],
    [{ limit: 2, password: 123456789 }, '123456789'],
  ]) {
    try {
      await invoke(input, `invalid-${caseNumber++}`);
      assert.fail('must reject');
    } catch (error) {
      const text = toolFailureText(error);
      assert.match(text, /Invalid tool input/);
      assert.ok(!text.includes(secret));
    }
  }
  assert.equal(calls, 0);
  assert.equal(await invoke({ limit: 20 }, 'valid'), 1);
  assert.equal(toolFailureText(new Error('SYNTHETIC_PRIVATE_FAILURE')), 'Tool rejected or failed');
  await host.dispose();
});

test('numeric values behind dynamic schema keys stay opaque', async () => {
  for (const inputSchema of [
    { type: 'object', additionalProperties: { type: 'number', maximum: 5 } },
    { type: 'object', patternProperties: { '^.*$': { type: 'number', maximum: 5 } } },
  ]) {
    const host = new NativeExtensionHost({
      id: 'dynamic',
      version: '1',
      tools: [{ name: 'probe', description: 'probe', inputSchema, execute: async () => null }],
    });
    for (const key of ['password', 'arbitrary-caller-key']) {
      await assert.rejects(
        host.invoke('probe', { [key]: 987654321 }, { sessionId: 's', callId: key }),
        (error) => {
          const text = toolFailureText(error);
          assert.match(text, /must be <= 5/);
          assert.ok(!text.includes('987654321'));
          assert.ok(!text.includes(key));
          return true;
        },
      );
    }
    await host.dispose();
  }
});
