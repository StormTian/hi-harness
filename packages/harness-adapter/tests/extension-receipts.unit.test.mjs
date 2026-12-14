import assert from 'node:assert/strict';
import { test } from 'node:test';
import { NativeExtensionHost } from '@hi-harness/harness-adapter';

const extension = (execute = async (input) => input) => ({
  id: 'test',
  version: '1',
  systemPrompt: 'SYSTEM_MARKER',
  tools: [
    {
      name: 'probe',
      description: 'probe',
      inputSchema: {
        type: 'object',
        properties: { value: { type: 'string' }, optional: { type: 'integer', minimum: 0 } },
        required: ['value'],
        additionalProperties: false,
      },
      execute,
    },
  ],
});
test('native extension host validates, deduplicates and releases session receipts', async () => {
  let calls = 0;
  const host = new NativeExtensionHost(extension(async () => ++calls));
  const context = { sessionId: 'ses', callId: 'call' };
  await assert.rejects(host.invoke('probe', { value: 1 }, context), /Invalid tool input/);
  host.releaseSession('ses');
  assert.deepEqual(
    await Promise.all([
      host.invoke('probe', { value: 'x' }, context),
      host.invoke('probe', { value: 'x' }, context),
    ]),
    [1, 1],
  );
  await assert.rejects(host.invoke('probe', { value: 'y' }, context), /collision/);
  assert.equal(calls, 1);
  host.dispose();
});

test('native extension disposal and release reject while tool execution is active', async () => {
  let finish;
  const host = new NativeExtensionHost(
    extension(
      async () =>
        new Promise((resolve) => {
          finish = resolve;
        }),
    ),
  );
  const running = host.invoke('probe', { value: 'x' }, { sessionId: 'ses', callId: 'call' });
  await new Promise((r) => setImmediate(r));
  assert.throws(() => host.releaseSession('ses'), /in use/);
  assert.throws(() => host.dispose(), /in use/);
  finish(null);
  await running;
  host.releaseSession('ses');
  host.dispose();
});
