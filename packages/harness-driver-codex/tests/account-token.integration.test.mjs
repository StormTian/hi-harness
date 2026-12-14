import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { CodexDriver } from '@hi-harness/harness-driver-codex';

test('Codex reuses only the current access token and refreshes for the same account', async (t) => {
  const cwd = await mkdtemp(join(tmpdir(), 'hh-codex-external-auth-'));
  const script = join(cwd, 'codex.mjs');
  await writeFile(
    script,
    `
import { createInterface } from 'node:readline';
import assert from 'node:assert/strict';
let listId;
let refreshes = 0;
function send(frame) { console.log(JSON.stringify(frame)); }
for await (const frame of createInterface({ input: process.stdin })) {
  const request = JSON.parse(frame);
  const reply = (result) => send({ id: request.id, result });
  switch (request.method) {
    case 'initialize':
      assert.equal(request.params.capabilities.experimentalApi, true);
      reply({ userAgent: 'codex/0.171.0-private-user-agent-suffix' }); break;
    case 'account/login/start':
      assert.deepEqual(request.params, {
        type: 'chatgptAuthTokens', accessToken: 'first', chatgptAccountId: 'fixture',
      });
      reply({ type: 'chatgptAuthTokens' }); break;
    case 'model/list':
      listId = request.id;
      send({ id: 'refresh', method: 'account/chatgptAuthTokens/refresh', params: { reason: 'unauthorized' } });
      break;
    default:
      if (request.id !== 'refresh') break;
      if (refreshes++ === 0) {
        assert.deepEqual(request.result, { accessToken: 'second', chatgptAccountId: 'fixture' });
      } else {
        assert.equal(request.error.code, -32601);
      }
      send({ id: listId, result: { data: [] } });
  }
}
`,
  );
  let login = { accessToken: 'first', chatgptAccountId: 'fixture' };
  const startup = [];
  const driver = new CodexDriver({
    cwd,
    command: process.execPath,
    commandArgs: [script],
    readChatgptLogin: async () => login,
    onStartup: (event) => startup.push(event),
  });
  t.after(async () => {
    await driver.dispose();
    await rm(cwd, { recursive: true, force: true });
  });
  // Wait for the initialization request to consume the original login.
  assert.equal((await driver.describe()).availability, 'ready');
  assert.deepEqual(
    startup.slice(-7).map(({ phase }) => phase),
    [
      'initialize_reply',
      'initialized_sent',
      'login_read_started',
      'login_read_finished',
      'login_attach_started',
      'login_attach_finished',
      'driver_ready',
    ],
  );
  assert.equal(startup.at(-2).outcome, 'accepted');
  assert.equal(startup.at(-1).version, '0.171.0');
  assert.doesNotMatch(JSON.stringify(startup), /first|fixture|private-user-agent-suffix/);
  login = { accessToken: 'second', chatgptAccountId: 'fixture' };
  assert.deepEqual(await driver.listModels(), []);
  login = { accessToken: 'other-token', chatgptAccountId: 'different-account' };
  assert.deepEqual(await driver.listModels(), []);
});
