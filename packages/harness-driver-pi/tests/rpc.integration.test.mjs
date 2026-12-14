import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import { PiDriver } from '@hi-harness/harness-driver-pi';

const peer = fileURLToPath(new URL('./fixtures/pi-rpc.mjs', import.meta.url));
const model = {
  provider: 'hh-test',
  id: 'test',
  protocol: 'responses',
  baseUrl: 'http://localhost:1/v1',
};
async function fixture(t, mode) {
  const cwd = await mkdtemp(join(tmpdir(), 'pi-rpc-test-'));
  t.after(() => rm(cwd, { recursive: true, force: true }));
  const driver = new PiDriver({
    cwd,
    command: process.execPath,
    commandArgs: [peer, mode, cwd],
    customModels: [model],
    timeoutMs: 1500,
  });
  t.after(() => driver.dispose());
  const snapshot = { tools: [], model, systemPrompt: 'test', fingerprint: 'test' };
  const commands = async () => (await readFile(join(cwd, 'commands'), 'utf8')).trim().split('\n');
  const clean = async () => {
    // Cleanup belongs to the Driver even if the CLI failed unexpectedly and nobody sent close.
    const { directory, pid } = JSON.parse(await readFile(join(cwd, 'child'), 'utf8'));
    const deadline = Date.now() + 3000;
    while (
      await stat(directory).then(
        () => true,
        (e) => {
          if (e.code !== 'ENOENT') throw e;
          return false;
        },
      )
    ) {
      assert.ok(Date.now() < deadline, 'Pi temporary directory was not released');
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
    assert.throws(() => process.kill(pid, 0), { code: 'ESRCH' });
  };
  return { driver, create: () => driver.create(snapshot), commands, clean };
}

test('Pi discovery requires the real extension handshake and releases its probe', async (t) => {
  const bad = await fixture(t, 'no-extension');
  assert.equal((await bad.driver.describe()).availability, 'unavailable');
  await bad.clean();
  const ready = await fixture(t, 'finish');
  const infos = await Promise.all([ready.driver.describe(), ready.driver.describe()]);
  assert.ok(infos.every((i) => i.availability === 'ready' && i.version === '1.5.2'));
  assert.deepEqual(await ready.commands(), ['get_state', 'set_auto_retry', 'set_model']);
  await ready.clean();
});

for (const mode of [
  'exit-before-ack',
  'exit-after-ack',
  'prompt-timeout',
  'silent-turn',
  'ignore-term',
  'late-event',
  'bad-event',
]) {
  test('Pi leaves a dispatched run uncertain on ' + mode, async (t) => {
    const { driver, create, commands, clean } = await fixture(t, mode);
    const id = await create();
    const result = await driver.run(id, 'once', async () => assert.fail('no tools'));
    assert.equal(result.status, 'unknown');
    assert.equal(
      result.failureReason,
      ['prompt-timeout', 'silent-turn', 'late-event', 'ignore-term'].includes(mode)
        ? 'runtime_timeout'
        : 'runtime_connection_lost',
    );
    assert.equal((await driver.describe()).availability, 'unavailable');
    await clean();
    await driver.close(id);
    assert.equal((await commands()).filter((t) => t === 'prompt').length, 1);
  });
}

test('Pi explicit setup rejection prevents prompt submission', async (t) => {
  const { driver, create, commands } = await fixture(t, 'reject-model');
  const id = await create();
  const result = await driver.run(id, 'never sent', async () => {});
  assert.deepEqual([result.status, result.failureReason], ['failed', 'runtime_rejected']);
  assert.ok(!(await commands()).includes('prompt'));
});

test('Pi preserves native completion if abort races the terminal event', async (t) => {
  const { driver, create, commands } = await fixture(t, 'finish-during-abort');
  const id = await create();
  const controller = new AbortController();
  const result = await driver.run(id, 'once', async () => {}, controller.signal, {
    admitted() {},
    emit() {},
    started() {
      controller.abort();
    },
  });
  assert.equal(result.status, 'completed');
  assert.equal(result.text, 'done');
  assert.equal((await commands()).filter((c) => c === 'abort').length, 1);
});

for (const mode of ['late-steer', 'steer-consumed'])
  test('Pi reports the disposition of ' + mode, async (t) => {
    const { driver, create, commands } = await fixture(t, mode);
    const id = await create();
    let receipt;
    const result = await driver.run(id, 'one turn', async () => {}, undefined, {
      admitted() {},
      emit() {},
      started(runId) {
        receipt = driver.steer(id, runId, 'more');
      },
    });
    assert.equal(result.status, 'completed');
    assert.deepEqual(
      await receipt,
      mode === 'late-steer'
        ? { status: 'not_supported', disposition: 'next-turn' }
        : { status: 'accepted' },
    );
    assert.equal(
      (await commands()).filter((c) => c === 'clear_queue').length,
      mode === 'late-steer' ? 1 : 0,
    );
  });

for (const mode of ['reject-steer-state', 'reject-steer-clear']) {
  test('Pi quarantines acknowledged steering if ' + mode, async (t) => {
    const { driver, create, commands, clean } = await fixture(t, mode);
    const id = await create();
    let receipt;
    const result = await driver.run(id, 'one turn', async () => {}, undefined, {
      admitted() {},
      emit() {},
      started(runId) {
        receipt = driver.steer(id, runId, 'more');
      },
    });
    assert.equal(result.status, 'completed');
    assert.deepEqual(await receipt, { status: 'unknown' });
    assert.equal((await commands()).filter((c) => c === 'steer').length, 1);
    await clean();
  });
}

test('Pi gives an interactive approval its own wait and resumes the native timeout afterward', async (t) => {
  const { driver, create } = await fixture(t, 'long-approval');
  const id = await create();
  const result = await driver.run(id, 'one turn', async () => {}, undefined, {
    admitted() {},
    started() {},
    emit() {},
    async approve() {
      await new Promise((resolve) => setTimeout(resolve, 1650));
      return 'deny';
    },
  });
  assert.equal(result.status, 'completed');
});
