import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

test('a signed-in user creates a Goal and sees it on their Goal board', async (t) => {
  const { startRuntimeService, readConfig } = await import(
    '../../apps/runtime-service/dist/index.js'
  );
  const dir = await mkdtemp(join(tmpdir(), 'hh-unconfigured-goals-'));
  const token = 'desktop-only-service-fixture-token';
  const service = await startRuntimeService(
    readConfig({
      HH_DATA_DIR: dir,
      HH_PORT: '0',
      HH_ACCOUNTS_JSON: JSON.stringify([{ tenantId: 'default', accountId: 'user', token }]),
    }),
  );
  t.after(async () => {
    await service.stop();
    await rm(dir, { recursive: true, force: true });
  });
  async function request(path, body, expectedStatus = 200) {
    const response = await fetch(service.url + path, {
      method: body ? 'POST' : 'GET',
      headers: { authorization: 'Bearer ' + token, 'content-type': 'application/json' },
      ...(body ? { body: JSON.stringify(body) } : {}),
    });
    const result = await response.json();
    assert.equal(response.status, expectedStatus, JSON.stringify(result));
    return result;
  }
  const goal = await request('/v1/goals', {
    title: 'Human goal',
    description: 'No model or agent tools',
  });
  const board = await request('/v1/goals');
  const saved = board.items.find((item) => item.goalId === goal.goalId);
  assert.equal(saved?.title, 'Human goal');
  assert.equal(saved.description, 'No model or agent tools');

  const path = '/v1/goals/' + goal.goalId;
  const form = {
    title: 'Revised goal',
    description: 'New scope',
    rules: ['First', 'Second'],
    expectedRevision: goal.revision,
  };
  for (const invalid of [
    { title: '  ' },
    { description: '' },
    { rules: ['First', ' '] },
    { rules: { append: ['invalid'] } },
    { state: 'achieved' },
    { goalId: 'other' },
    { homeConversationId: 'other' },
    { expectedRevision: 0 },
  ])
    await request(path + '/edit', { ...form, ...invalid }, 400);
  assert.equal((await request(path)).revision, goal.revision);
  const updated = await request(path + '/edit', form);
  assert.equal(updated.revision, goal.revision + 1);
  assert.equal(updated.title, form.title);
  assert.equal(updated.description, form.description);
  assert.deepEqual(updated.rules, form.rules);
  assert.deepEqual(updated.notificationUnconfirmed, []);
  await request(path + '/edit', { ...form, description: 'Stale change' }, 409);
  const noop = await request(path + '/edit', { ...form, expectedRevision: updated.revision });
  assert.equal(noop.revision, updated.revision);
  const cleared = await request(path + '/edit', {
    ...form,
    expectedRevision: updated.revision,
    rules: [],
  });
  assert.deepEqual(cleared.rules, []);
  assert.equal(cleared.revision, updated.revision + 1);
  const paused = await request(path + '/state', {
    state: 'paused',
    expectedRevision: cleared.revision,
  });
  const editedWhilePaused = await request(path + '/edit', {
    ...form,
    description: 'Review after resuming',
    rules: [],
    expectedRevision: paused.revision,
  });
  assert.equal(editedWhilePaused.state, 'paused');
  assert.equal(editedWhilePaused.description, 'Review after resuming');
  const ended = await request(path + '/state', {
    state: 'cancelled',
    expectedRevision: editedWhilePaused.revision,
  });
  await request(path + '/edit', { ...form, expectedRevision: ended.revision }, 409);
  assert.deepEqual((await request(path)).rules, []);
});
