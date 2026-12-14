import assert from 'node:assert/strict';
import { test } from 'node:test';
import { NativeExtensionHost } from '@hi-harness/harness-adapter';

const extension = (version = '1', execute = async () => 'synthetic') => ({
  id: 'guarded',
  version,
  systemPrompt: 'PRIVATE_SYSTEM',
  tools: [
    {
      name: 'probe',
      description: 'Read a synthetic value',
      inputSchema: { type: 'object', properties: {}, additionalProperties: false },
      execute,
    },
  ],
});
test('an asynchronous binding port is rejected before execution, without leaking a rejection', async () => {
  let executed = 0;
  const host = new NativeExtensionHost(
    extension('1', async () => ++executed),
    undefined,
    {
      harness: 'test',
      store: {
        claim: async () => {
          throw Error('synthetic binding failure');
        },
      },
    },
  );
  await assert.rejects(
    host.invoke('probe', {}, { sessionId: 'native', callId: 'call' }),
    /must be synchronous/,
  );
  assert.equal(executed, 0);
  await new Promise((resolve) => setImmediate(resolve));
  host.dispose();
});
