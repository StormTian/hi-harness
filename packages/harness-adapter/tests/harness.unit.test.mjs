import { fixtureCapabilities } from './driver-capabilities.mjs';
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { Harness } from '@hi-harness/harness-adapter';

function setup(overrides = {}, observe) {
  const calls = [];
  const driver = {
    name: 'test',
    describeCapabilities: async () => fixtureCapabilities(),
    capabilities: { tools: true, systemPrompt: true, resume: true },
    async create(snapshot) {
      calls.push(['create', snapshot]);
      return 'native-1';
    },
    async resume(id, snapshot) {
      calls.push(['resume', id, snapshot]);
    },
    async close(id) {
      calls.push(['close', id]);
    },
    async run(id, input, invoke) {
      return {
        nativeId: 'run-1',
        status: 'completed',
        text: JSON.stringify(await invoke('probe', { value: input }, 'call-1')),
      };
    },
    async dispose() {
      calls.push(['dispose']);
    },
    ...overrides,
  };
  return { h: new Harness(driver, observe), driver, calls };
}
const extension = (execute = async (input) => input) => ({
  id: 'probe',
  version: '1',
  systemPrompt: 'Call probe.',
  tools: [
    {
      name: 'probe',
      description: 'Test',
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

test('a guarded fork waits for preparation and durable intent before dispatch', async (t) => {
  const events = [];
  const { h, driver } = setup({
    describeCapabilities: async () =>
      fixtureCapabilities({
        'session.fork': {
          status: 'supported',
          semantics: { independentConversation: true, forkThroughTurn: true },
        },
      }),
    fork: async () => 'ordinary',
  });
  t.after(() => h.dispose());
  const persist = async () => {
    await Promise.resolve();
    events.push('persist');
  };
  assert.equal((await h.forkConversation('source')).nativeId, 'ordinary');
  await assert.rejects(h.forkConversation(undefined, {}, persist), /Missing native fork source/);
  await assert.rejects(h.forkConversation('source', {}, persist), /preparation unavailable/);
  driver.prepareFork = async (id, snapshot, turn) => {
    if (id !== 'source') throw new Error('unknown source');
    events.push('prepare');
    return async () => {
      events.push('dispatch');
      return turn ?? 'whole';
    };
  };
  await assert.rejects(h.forkConversation('unknown', {}, persist), /unknown source/);
  assert.deepEqual(events, []);
  await assert.rejects(
    h.forkConversation('source', {}, async () => {
      throw new Error('storage unavailable');
    }),
    /storage unavailable/,
  );
  assert.deepEqual(events, ['prepare']);
  const fork = await h.forkConversation('source', { lastTurnId: 'turn-2' }, persist);
  assert.equal(fork.nativeId, 'turn-2');
  assert.deepEqual(events, ['prepare', 'prepare', 'persist', 'dispatch']);
});

test('session environments are validated, copied, and checked when resuming', async (t) => {
  const unsupported = setup();
  t.after(() => unsupported.h.dispose());
  await assert.rejects(
    unsupported.h.createConversation({ env: { CONTEXT: 'one' } }),
    /unsupported/,
  );
  assert.equal(unsupported.calls.length, 0);
  const { h, calls } = setup({
    capabilities: { tools: true, systemPrompt: true, resume: true, sessionEnvironment: true },
  });
  t.after(() => h.dispose());
  for (const env of [{ 'INVALID=NAME': 'x' }, { VALUE: 'nul\0value' }, { VALUE: 1 }])
    await assert.rejects(h.createConversation({ env }));
  assert.equal(calls.length, 0);
  const env = { CONTEXT: 'one' };
  const session = await h.createConversation({ env });
  env.CONTEXT = 'changed';
  assert.deepEqual(calls[0][1].env, { CONTEXT: 'one' });
  await h.closeSession(session.id);
  await assert.rejects(h.resumeSession(session, { env }), /configuration mismatch/);
  await h.resumeSession(session, { env: { CONTEXT: 'one' } });
});

test('reconciliation reads only the pending run; unknown and mismatched receipts keep the lock', async () => {
  let sent = 0;
  let status = 'unknown';
  const { h, driver } = setup({
    async run() {
      sent++;
      return { nativeId: 'run-pending', status: 'unknown', text: '' };
    },
    describeCapabilities: async () =>
      fixtureCapabilities({ 'turn.reconcile': { status: 'supported' } }),
    async reconcile(session, run) {
      assert.equal(session, 'native-1');
      assert.equal(run, 'run-pending');
      return { nativeId: run, status, text: status === 'completed' ? 'recovered' : '' };
    },
  });
  const session = await h.createConversation();
  await h.run(session.id, 'once');
  assert.equal(h.getSession(session.id).pendingRunId, 'run-pending');
  assert.equal((await h.reconcileRun(session.id)).status, 'unknown');
  await assert.rejects(h.run(session.id, 'again'), /reconciliation/);
  const original = driver.reconcile;
  driver.reconcile = async () => ({ nativeId: 'another', status: 'completed', text: 'wrong' });
  await assert.rejects(h.reconcileRun(session.id), /identity mismatch/);
  assert.equal(h.getSession(session.id).outcomeUnknown, true);
  driver.reconcile = original;
  status = 'completed';
  assert.equal((await h.reconcileRun(session.id)).text, 'recovered');
  assert.equal(h.getSession(session.id).outcomeUnknown, false);
  assert.equal(h.getSession(session.id).pendingRunId, undefined);
  assert.equal(sent, 1);
  await h.closeSession(session.id);
  await h.dispose();
});

test('unknown receipt restores in query-only state without replaying hooks or input', async () => {
  const { h } = setup({
    async run() {
      return { nativeId: 'pending', status: 'unknown', text: '' };
    },
  });
  const s = await h.createConversation();
  await h.run(s.id, 'once');
  const receipt = h.getSession(s.id);
  await h.dispose();
  const restored = setup({
    describeCapabilities: async () =>
      fixtureCapabilities({ 'turn.reconcile': { status: 'supported' } }),
    async reconcile(_, run) {
      return { nativeId: run, status: 'cancelled', text: '' };
    },
  }).h;
  await restored.resumeSession(receipt);
  await assert.rejects(restored.run(s.id, 'do not replay'), /reconciliation/);
  assert.equal((await restored.reconcileRun(s.id)).status, 'cancelled');
  await restored.closeSession(s.id);
  await restored.dispose();
});

test('mount, snapshot, tool callback and SDK hooks complete one ordered operation', async () => {
  const events = [];
  const { h, calls } = setup();
  const ext = extension();
  ext.hooks = Object.fromEntries(
    ['session.before', 'session.after', 'run.before', 'tool.before', 'tool.after', 'run.after'].map(
      (name) => [
        name,
        async (e) => {
          assert.equal(e.origin, 'control');
          events.push(e.name);
        },
      ],
    ),
  );
  h.mount(ext);
  const session = await h.createConversation();
  assert.equal(session.nativeId, 'native-1');
  assert.equal(calls[0][1].systemPrompt, 'Call probe.');
  assert.equal((await h.run(session.id, 'hello')).text, '{"value":"hello"}');
  assert.deepEqual(events, [
    'session.before',
    'session.after',
    'run.before',
    'tool.before',
    'tool.after',
    'run.after',
  ]);
  assert.throws(() => h.unmount('probe'), /in use/);
  await h.closeSession(session.id);
  await h.closeSession(session.id);
  h.unmount('probe');
  await h.dispose();
  assert.equal(calls.filter((c) => c[0] === 'close').length, 1);
});
test('unsupported contributions and schema errors leave no partial mount', async () => {
  for (const capability of ['tools', 'systemPrompt']) {
    const { h } = setup({
      capabilities: { tools: true, systemPrompt: true, resume: true, [capability]: false },
    });
    assert.throws(() => h.mount(extension()), /unsupported/);
    h.mount({ id: 'probe', version: '1' });
  }
  const { h } = setup();
  const invalid = extension();
  invalid.tools[0].inputSchema = { type: 'object', invalidKeyword: true };
  assert.throws(() => h.mount(invalid));
  h.mount(extension());
});
test('invalid arguments and pre-tool rejection never execute business code', async () => {
  let count = 0;
  const { h } = setup({
    async run(id, input, invoke) {
      await invoke('probe', { value: 5 }, 'call-1');
      return { nativeId: 'run', status: 'completed', text: '' };
    },
  });
  h.mount(
    extension(async () => {
      count++;
      return null;
    }),
  );
  const s = await h.createConversation();
  await assert.rejects(h.run(s.id, ''), /Invalid tool input/);
  assert.equal(count, 0);
  const second = setup();
  const ext = extension(async () => {
    count++;
    return null;
  });
  ext.hooks = {
    'tool.before': async () => {
      throw Error('Denied');
    },
  };
  second.h.mount(ext);
  const s2 = await second.h.createConversation();
  await assert.rejects(second.h.run(s2.id, 'a'), /Denied/);
  assert.equal(count, 0);
});
test('duplicate native tool calls reuse same result; identity collisions fail', async () => {
  let count = 0;
  const { h } = setup({
    async run(id, input, invoke) {
      const values = await Promise.all([
        invoke('probe', { value: 'x' }, 'one'),
        invoke('probe', { value: 'x' }, 'one'),
      ]);
      assert.deepEqual(values, [1, 1]);
      await assert.rejects(invoke('probe', { value: 'y' }, 'one'), /collision/);
      return { nativeId: 'run', status: 'completed', text: '' };
    },
  });
  h.mount(extension(async () => ++count));
  const s = await h.createConversation();
  await h.run(s.id, '');
  assert.equal(count, 1);
});
test('mutating original extension cannot change session snapshot', async () => {
  const { h, calls } = setup();
  const ext = extension();
  h.mount(ext);
  ext.tools[0].inputSchema.required.push('evil');
  ext.systemPrompt = 'changed';
  const s = await h.createConversation();
  assert.equal(calls[0][1].systemPrompt, 'Call probe.');
  await h.run(s.id, 'ok');
});
test('configuration change rejects receipt before native resume', async () => {
  const first = setup();
  first.h.mount(extension());
  const receipt = await first.h.createConversation();
  const second = setup();
  second.h.mount({ ...extension(), version: '2' });
  await assert.rejects(second.h.resumeSession(receipt), /configuration mismatch/);
  assert.equal(second.calls.length, 0);
  const third = setup();
  third.h.mount(extension());
  const resumed = await third.h.resumeSession(receipt);
  assert.equal(resumed.nativeId, receipt.nativeId);
});
test('observer and after hooks cannot turn completed runs into failure', async () => {
  const { h } = setup({}, () => {
    throw Error('Exporter down');
  });
  const ext = extension();
  ext.hooks = {
    'run.after': async () => {
      throw Error('after error');
    },
  };
  h.mount(ext);
  const s = await h.createConversation();
  assert.equal((await h.run(s.id, 'a')).status, 'completed');
});
test('concurrent run, close, unmount and dispose reject while a run is active', async () => {
  let finish;
  const { h } = setup({
    async run() {
      return await new Promise((resolve) => {
        finish = () => resolve({ nativeId: 'run', status: 'completed', text: '' });
      });
    },
  });
  h.mount(extension());
  const s = await h.createConversation();
  const running = h.run(s.id, '');
  await new Promise((resolve) => setImmediate(resolve));
  await assert.rejects(h.run(s.id, ''), /busy/);
  await assert.rejects(h.closeSession(s.id), /busy/);
  await assert.rejects(h.dispose(), /busy/);
  assert.throws(() => h.unmount('probe'), /in use/);
  finish();
  await running;
});
test('pending native creation reserves extension resources and rejects disposal', async () => {
  let finish;
  const { h } = setup({
    async create() {
      return await new Promise((resolve) => {
        finish = resolve;
      });
    },
  });
  h.mount(extension());
  const pending = h.createConversation();
  await new Promise((resolve) => setImmediate(resolve));
  assert.throws(() => h.unmount('probe'), /pending/);
  await assert.rejects(h.dispose(), /pending/);
  finish('native-1');
  await pending;
});
test('aborted signal rejects before dispatch; disposal is idempotent', async () => {
  const { h, calls } = setup();
  const s = await h.createConversation();
  await assert.rejects(h.run(s.id, '', { signal: AbortSignal.abort() }));
  await h.dispose();
  await h.dispose();
  assert.equal(calls.filter((c) => c[0] === 'dispose').length, 1);
  assert.throws(() => h.listSessions(), /disposed/);
});

test('unknown native execution blocks redispatch, close and blind resume', async () => {
  let calls = 0;
  const { h } = setup({
    async run() {
      calls++;
      return { nativeId: 'native_run', status: 'unknown', text: '' };
    },
  });
  const s = await h.createConversation();
  await h.run(s.id, 'x');
  assert.equal(h.getSession(s.id).outcomeUnknown, true);
  await assert.rejects(h.run(s.id, 'retry'), /reconciliation/);
  await assert.rejects(h.closeSession(s.id), /reconciliation/);
  await assert.rejects(h.resumeSession(s), /reconciliation/);
  assert.equal(calls, 1);
  await h.dispose();
});

test('disposing cannot abandon host tool execution after an unknown native result', async () => {
  let finish, invoke;
  const { h } = setup({
    async run(id, input, call) {
      invoke = call('probe', { value: 'x' }, 'native_call');
      return { nativeId: 'run', status: 'unknown', text: '' };
    },
  });
  h.mount(
    extension(
      async () =>
        new Promise((resolve) => {
          finish = resolve;
        }),
    ),
  );
  const s = await h.createConversation();
  await h.run(s.id, 'x');
  await assert.rejects(h.dispose(), /busy/);
  finish(null);
  await invoke;
  await h.dispose();
});

test('each session freezes its own instructions, mounted tool subset and native cwd', async () => {
  const snapshots = [];
  const { h } = setup({
    capabilities: { tools: true, systemPrompt: true, resume: true, sessionCwd: true },
    async create(snapshot) {
      snapshots.push(snapshot);
      return 'native-' + snapshots.length;
    },
    async run(_id, name, invoke) {
      try {
        return {
          nativeId: 'run',
          status: 'completed',
          text: JSON.stringify(await invoke(name, {}, 'call')),
        };
      } catch (error) {
        return { nativeId: 'run', status: 'failed', text: error.message };
      }
    },
  });
  h.mount({
    id: 'tools',
    version: '1',
    systemPrompt: 'common',
    tools: ['main', 'goal'].map((name) => ({
      name,
      description: name,
      inputSchema: { type: 'object', properties: {}, additionalProperties: false },
      execute: async () => name,
    })),
  });
  const mainOptions = { systemPrompt: 'main only', toolNames: ['main'], cwd: '/tmp/main' };
  const main = await h.createConversation(mainOptions);
  mainOptions.toolNames.push('goal');
  const goal = await h.createConversation({
    systemPrompt: 'goal only',
    toolNames: ['goal'],
    cwd: '/tmp/goal',
  });
  assert.equal(snapshots[0].systemPrompt, 'common\n\nmain only');
  assert.equal(snapshots[1].systemPrompt, 'common\n\ngoal only');
  assert.deepEqual(
    snapshots.map((s) => s.tools.map((t) => t.name)),
    [['main'], ['goal']],
  );
  assert.deepEqual(
    snapshots.map((s) => s.cwd),
    ['/tmp/main', '/tmp/goal'],
  );
  assert.equal((await h.run(main.id, 'main')).text, '"main"');
  assert.equal((await h.run(goal.id, 'goal')).text, '"goal"');
  const rejected = await h.run(main.id, 'goal');
  assert.equal(rejected.status, 'failed');
  assert.match(rejected.text, /Tool not mounted/);
  const empty = await h.createConversation({ toolNames: [] });
  assert.deepEqual(snapshots[2].tools, []);
  await assert.rejects(h.createConversation({ toolNames: ['unregistered'] }), /not mounted/);
  await h.closeSession(main.id);
  await assert.rejects(
    h.resumeSession(main, { systemPrompt: 'changed', toolNames: ['main'], cwd: '/tmp/main' }),
    /configuration mismatch/,
  );
  await h.resumeSession(main, { systemPrompt: 'main only', toolNames: ['main'], cwd: '/tmp/main' });
  for (const session of [main, goal, empty]) await h.closeSession(session.id);
  await h.dispose();
});

test('an unsupported or relative cwd is rejected before native session creation', async () => {
  const { h, calls } = setup();
  await assert.rejects(h.createConversation({ cwd: '/tmp/native' }), /cwd unsupported/);
  await assert.rejects(h.createConversation({ cwd: 'relative' }), /not absolute/);
  assert.equal(calls.length, 0);
  await h.dispose();
});

for (const mode of ['omitted', 'live', 'expired']) {
  test(`optional driver execute check: ${mode}, after Policy/hooks with normal dedup intact`, async () => {
    const events = [];
    let active = true;
    const guard = () => {
      events.push('guard');
      if (!active) throw Error('Call expired');
    };
    const { h } = setup({
      async run(id, input, invoke) {
        const call = () =>
          mode === 'omitted'
            ? invoke('probe', { value: input }, 'call')
            : invoke('probe', { value: input }, 'call', guard);
        const first = call();
        const duplicate = call();
        if (mode === 'expired') {
          for (const result of await Promise.allSettled([first, duplicate])) {
            assert.equal(result.status, 'rejected');
            assert.equal(result.reason.code, 'tool_not_executed');
            assert.match(result.reason.message, /Call expired/);
          }
        } else assert.deepEqual(await Promise.all([first, duplicate]), [7, 7]);
        return { nativeId: 'run', status: 'completed', text: '' };
      },
    });
    const ext = extension(async () => {
      events.push('execute');
      return 7;
    });
    ext.hooks = {
      'tool.before': async () => {
        await Promise.resolve();
        events.push('before');
        active = mode === 'live';
      },
      'tool.after': async () => {
        events.push('after');
      },
    };
    h.mount(ext);
    const s = await h.createConversation();
    await h.run(s.id, 'probe', {
      authorizeTool: async () => {
        events.push('policy');
        return 'allow';
      },
    });
    assert.deepEqual(
      events,
      mode === 'expired'
        ? ['policy', 'before', 'guard']
        : ['policy', 'before', ...(mode === 'live' ? ['guard'] : []), 'execute', 'after'],
    );
    await h.closeSession(s.id);
    await h.dispose();
  });
}

test('driver execute check does not reclassify errors thrown after a side effect', async () => {
  let effects = 0;
  const businessError = Error('outcome unavailable');
  const { h } = setup({
    async run(id, input, invoke) {
      await assert.rejects(
        invoke('probe', { value: input }, 'call', () => {}),
        (error) => {
          assert.equal(error, businessError);
          assert.equal(error.code, undefined);
          return true;
        },
      );
      return { nativeId: 'run', status: 'unknown', text: '' };
    },
  });
  h.mount(
    extension(async () => {
      effects++;
      throw businessError;
    }),
  );
  const s = await h.createConversation();
  assert.equal((await h.run(s.id, 'probe')).status, 'unknown');
  assert.equal(effects, 1);
  await h.dispose();
});

test('session roles reach drivers, separate fingerprints, and reject unsupported roles', async () => {
  const { h, calls } = setup();
  const goal = await h.createConversation({ purpose: 'goal' });
  const side = await h.createConversation({ purpose: 'sidechat' });
  assert.equal(calls[0][1].purpose, 'goal');
  assert.equal(calls[1][1].purpose, 'sidechat');
  assert.notEqual(goal.config, side.config);
  await assert.rejects(h.createConversation({ purpose: 'invalid' }), /Invalid session purpose/);
  await h.dispose();
});

test('readReference enforces capability gate and observation on driver.readHistoryReference', async (t) => {
  const spans = [];
  const tracer = {
    startSpan(name) {
      const attrs = {};
      return {
        setAttribute(k, v) {
          attrs[k] = v;
        },
        setStatus() {},
        end() {
          spans.push({ name, outcome: attrs['hh.outcome'] });
        },
      };
    },
  };
  let driverCalls = 0;
  const blocked = setup(
    {
      describeCapabilities: async () =>
        fixtureCapabilities({ 'history.search': { status: 'unavailable', reason: 'not ready' } }),
      async readHistoryReference() {
        driverCalls += 1;
        return { id: 's1', title: 'S1', messages: [] };
      },
    },
    { tracer },
  );
  t.after(() => blocked.h.dispose());
  await assert.rejects(blocked.h.readReference('s1'), { name: 'ActionUnavailableError' });
  assert.equal(driverCalls, 0);
  assert.deepEqual(spans, [{ name: 'harness.api.history.readReference', outcome: 'failed' }]);

  spans.length = 0;
  const allowed = setup(
    {
      describeCapabilities: async () =>
        fixtureCapabilities({ 'history.search': { status: 'supported' } }),
      async readHistoryReference(nativeId) {
        driverCalls += 1;
        return {
          id: nativeId,
          title: 'S1',
          messages: [{ id: 'm1', role: 'user', text: 'Hello' }],
        };
      },
    },
    { tracer },
  );
  t.after(() => allowed.h.dispose());
  const ref = await allowed.h.readReference('s1');
  assert.equal(driverCalls, 1);
  assert.equal(ref.content, '用户：\nHello');
  assert.deepEqual(spans, [{ name: 'harness.api.history.readReference', outcome: 'completed' }]);
});

test('transfer and reference keep older pages first even when a turn spans pages', async (t) => {
  const messages = [
    { id: 'a', role: 'user', text: 'Use red' },
    { id: 'b', role: 'assistant', text: 'Red selected' },
    { id: 'c', role: 'user', text: 'Change to blue' },
    { id: 'd', role: 'assistant', text: 'Blue selected' },
  ];
  const source = setup({
    describeCapabilities: async () =>
      fixtureCapabilities({
        'history.read': { status: 'supported' },
        'history.search': { status: 'supported' },
      }),
    async readHistorySession(nativeSessionId, cursor) {
      const session = { nativeSessionId, nativeSessionVersion: 'v1', title: 'Decision' };
      if (!cursor) return { session, messages: messages.slice(3), nextCursor: 'previous' };
      if (cursor === 'previous')
        return { session, messages: messages.slice(1, 3), nextCursor: 'first' };
      assert.equal(cursor, 'first');
      return { session, messages: messages.slice(0, 1) };
    },
  });
  const target = setup();
  t.after(async () => {
    await source.h.dispose();
    await target.h.dispose();
  });
  const transfer = await source.h.transferConversation(target.h, 'thread', {
    expectedNativeSessionVersion: 'v1',
  });
  assert.deepEqual(transfer.copied, { pages: 3, messages: 4 });
  const prompt = target.calls[0][1].systemPrompt;
  assert.deepEqual(
    JSON.parse(prompt.split('\n').at(-1)).messages,
    messages.map(({ role, text }) => ({ role, text })),
  );
  assert.deepEqual((await source.h.readReference('thread')).messages, messages);
});
