import { fixtureCapabilities } from './driver-capabilities.mjs';
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { Harness } from '@hi-harness/harness-adapter';

function driver(overrides = {}) {
  let sequence = 0;
  return {
    name: 'synthetic',
    describeCapabilities: async () => fixtureCapabilities(),
    capabilities: { tools: true, systemPrompt: true, resume: true },
    create: async () => 'native-' + ++sequence,
    resume: async () => {},
    close: async () => {},
    dispose: async () => {},
    run: async () => ({ nativeId: 'run', status: 'completed', text: 'PRIVATE_RESULT' }),
    ...overrides,
  };
}
test('disabled/broken tracing and rejecting async diagnostics never change execution counts', async () => {
  for (const tracer of [
    false,
    {
      startSpan() {
        throw Error('PRIVATE_EXPORT_ERROR');
      },
    },
    {
      startSpan() {
        return {
          setAttribute() {
            throw Error('PRIVATE_END_ERROR');
          },
        };
      },
    },
  ]) {
    let calls = 0;
    const h = new Harness(
      driver({
        run: async () => {
          calls++;
          return { nativeId: 'once', status: 'completed', text: 'done' };
        },
      }),
      {
        tracer,
        observe: async () => {
          throw Error('PRIVATE_OBSERVER_ERROR');
        },
      },
    );
    const s = await h.createConversation();
    assert.equal((await h.run(s.id, 'once')).text, 'done');
    await h.dispose();
    assert.equal(calls, 1);
    await new Promise((r) => setImmediate(r));
  }
});
