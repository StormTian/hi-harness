import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createCodexPlugin } from '@hi-harness/harness-driver-codex';
test('Codex native hooks append developer context only for new context sources', async () => {
  const events = [];
  const plugin = createCodexPlugin({
    extension: {
      id: 'probe',
      version: '1',
      systemPrompt: 'SYSTEM_PROBE',
      hooks: Object.fromEntries(
        ['session.after', 'run.before', 'run.after'].map((name) => [
          name,
          async (event) => events.push(event),
        ]),
      ),
    },
  });
  assert.deepEqual(
    await plugin.handleHook({
      hook_event_name: 'SessionStart',
      session_id: 'native',
      source: 'startup',
    }),
    {
      hookSpecificOutput: { hookEventName: 'SessionStart', additionalContext: 'SYSTEM_PROBE' },
    },
  );
  for (const source of ['resume', 'fork'])
    assert.deepEqual(
      await plugin.handleHook({ hook_event_name: 'SessionStart', session_id: 'native', source }),
      {},
    );
  await plugin.handleHook({ hook_event_name: 'UserPromptSubmit', session_id: 'native' });
  await plugin.handleHook({ hook_event_name: 'Stop', session_id: 'native' });
  assert.deepEqual(
    events.map((e) => e.name),
    ['session.after', 'session.after', 'session.after', 'run.before', 'run.after'],
  );
  assert.ok(events.every((e) => e.sessionId === 'native' && e.origin === 'native-plugin'));
  await assert.rejects(
    plugin.handleHook({
      hook_event_name: 'SessionStart',
      session_id: 'native',
      source: 'unrecognized',
    }),
    /source/,
  );
  await assert.rejects(plugin.handleHook({ hook_event_name: 'Stop', session_id: '' }), /identity/);
  await plugin.dispose();
  await plugin.dispose();
  await assert.rejects(
    plugin.handleHook({ hook_event_name: 'Stop', session_id: 'native' }),
    /disposed/,
  );
});

test('Codex rejects unsupported before-session and preserves native before/after error semantics', async () => {
  assert.throws(
    () =>
      createCodexPlugin({
        extension: { id: 'probe', version: '1', hooks: { 'session.before': async () => {} } },
      }),
    /cannot veto/,
  );
  const diagnostics = [];
  const plugin = createCodexPlugin({
    extension: {
      id: 'probe',
      version: '1',
      hooks: {
        'run.before': async () => {
          throw new Error('before rejected');
        },
        'run.after': async () => {
          throw new Error('synthetic-private-detail');
        },
      },
    },
    observation: (event) => diagnostics.push(event),
  });
  await assert.rejects(
    plugin.handleHook({ hook_event_name: 'UserPromptSubmit', session_id: 'native' }),
    /before rejected/,
  );
  assert.deepEqual(await plugin.handleHook({ hook_event_name: 'Stop', session_id: 'native' }), {});
  assert.equal(diagnostics[0].operation, 'hook.run.after');
  assert.ok(!JSON.stringify(diagnostics).includes('synthetic-private-detail'));
  await plugin.dispose();
});

test('Codex plugin refuses disposal while an owned hook is running', async () => {
  let release, entered;
  const started = new Promise((resolve) => {
    entered = resolve;
  });
  const pending = new Promise((resolve) => {
    release = resolve;
  });
  const plugin = createCodexPlugin({
    extension: {
      id: 'probe',
      version: '1',
      hooks: {
        'run.before': async () => {
          entered();
          await pending;
        },
      },
    },
  });
  const work = plugin.handleHook({ hook_event_name: 'UserPromptSubmit', session_id: 'native' });
  await started;
  await assert.rejects(plugin.dispose(), /in use/);
  release();
  await work;
  await plugin.dispose();
});
