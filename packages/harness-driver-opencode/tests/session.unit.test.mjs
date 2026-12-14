import assert from 'node:assert/strict';
import test from 'node:test';
import { Harness } from '@hi-harness/harness-adapter';
import { OpenCodeDriver } from '@hi-harness/harness-driver-opencode';

const snapshot = { fingerprint: 'original', systemPrompt: '', cwd: '/work', tools: [] };
const options = { baseUrl: 'http://opencode.invalid', directory: '/default' };

test('closing and restoring a session with its original binding never deletes native history', async (t) => {
  const calls = [];
  let metadata;
  t.mock.method(globalThis, 'fetch', async (url, init) => {
    calls.push([init.method, url.pathname, url.searchParams.get('directory')]);
    if (init.method === 'POST') metadata = JSON.parse(init.body).metadata;
    return Response.json({ id: 'ses-1', metadata });
  });
  const driver = new OpenCodeDriver(options);
  const id = await driver.create(snapshot);
  await driver.close(id);
  await driver.dispose();
  const next = new OpenCodeDriver(options);
  await next.resume(id, snapshot);
  await next.dispose();
  assert.deepEqual(calls, [
    ['POST', '/session', '/work'],
    ['GET', '/session/ses-1', '/work'],
  ]);
});

test('an altered native configuration fails before binding tools', async (t) => {
  const request = t.mock.method(globalThis, 'fetch', async () =>
    Response.json({ id: 'ses-1', metadata: { hhHarnessConfig: 'changed' } }),
  );
  const driver = new OpenCodeDriver(options);
  await assert.rejects(driver.resume('ses-1', snapshot), /configuration mismatch/);
  assert.equal(request.mock.callCount(), 1);
  await driver.dispose();
});

test('older OpenCode sidechats can change model while retaining their original configuration', async (t) => {
  let record;
  t.mock.method(globalThis, 'fetch', async (url, init) => {
    if (url.pathname === '/global/health') return Response.json({ healthy: true, version: '1.x' });
    if (init.method === 'POST') {
      const { metadata, model } = JSON.parse(init.body);
      record = {
        id: 'ses-legacy',
        metadata: { hhHarnessConfig: metadata.hhHarnessConfig, label: 'original' },
        model,
      };
    } else if (init.method === 'PATCH') {
      record.metadata = JSON.parse(init.body).metadata;
    }
    return Response.json(record);
  });
  const harness = new Harness(
    new OpenCodeDriver({
      ...options,
      model: { providerID: 'fixture', modelID: 'default' },
    }),
  );
  t.after(() => harness.dispose());
  const changed = { id: 'second', provider: 'fixture' };
  for (const initial of [undefined, { id: 'first' }, { id: 'first', provider: 'fixture' }]) {
    const original = { purpose: 'sidechat', cwd: '/work', model: initial };
    const session = await harness.createConversation(original);
    await harness.closeSession(session.id);
    await assert.rejects(
      harness.continueConversation(session.nativeId, {
        ...original,
        cwd: '/other',
        model: changed,
      }),
      /configuration mismatch/,
    );
    const resumed = await harness.continueConversation(session.nativeId, {
      ...original,
      model: changed,
    });
    assert.equal(resumed.nativeId, session.nativeId);
    await harness.closeSession(resumed.id);
    assert.equal(record.metadata.label, 'original');
    // OpenCode reports the most recent message's model when the next process reads this session.
    record.model = { id: changed.id, providerID: changed.provider };
    const restored = await harness.continueConversation(session.nativeId, {
      ...original,
      model: changed,
    });
    await harness.closeSession(restored.id);
  }
});
