import assert from 'node:assert/strict';
import childProcess from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { EventEmitter } from 'node:events';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PassThrough } from 'node:stream';
import test from 'node:test';
import { setTimeout } from 'node:timers/promises';
import { desktopDingTalkAccounts, dwsSession } from '../dist/desktop-accounts.js';

test(
  'cancelling DingTalk reauthorization preserves the saved account without returning a login success',
  { timeout: 5000 },
  async (t) => {
    const directory = await mkdtemp(join(tmpdir(), 'hh-dingtalk-cancel-'));
    const accounts = desktopDingTalkAccounts(directory);
    t.after(async () => {
      await accounts.close();
      await rm(directory, { recursive: true, force: true });
    });
    const context = { scope: { tenantId: 'local', accountId: 'tester', agentId: 'default' } };
    const { env } = dwsSession(directory, context.scope);
    const cli = join(directory, 'bin', process.platform === 'win32' ? 'dws.exe' : 'dws');
    await mkdir(join(directory, 'bin'));
    await mkdir(env.DWS_CONFIG_DIR, { recursive: true });
    await writeFile(cli, '', { mode: 0o700 });

    const profile = { corpId: 'org', userId: 'user', status: 'active' };
    const login = Promise.withResolvers();
    const spawn = t.mock.method(childProcess, 'spawn', (command, args) => {
      assert.equal(command, cli);
      const child = new EventEmitter();
      child.stdout = new PassThrough();
      if (args[0] === 'auth') {
        assert.deepEqual(args, ['auth', 'login', '--profile=org:user', '--format', 'json']);
        login.resolve(child);
      } else {
        const output =
          args[0] === 'version' ? { version: '1.0.68' } : { success: true, profiles: [profile] };
        queueMicrotask(() => {
          child.stdout.end(JSON.stringify(output));
          child.emit('close', 0);
        });
      }
      return child;
    });
    syncBuiltinESMExports();
    t.after(() => {
      spawn.mock.restore();
      syncBuiltinESMExports();
    });

    const request = async (body) => (await accounts.handle({ context, body })).body;
    const attemptId = randomUUID();
    const pending = await request({ action: 'refresh', profile: 'org:user', attemptId });
    assert.equal(pending.pending, attemptId);
    const child = await login.promise;
    try {
      assert.deepEqual(await request({ action: 'cancel', attemptId }), { ok: true });
    } finally {
      child.emit('close', null);
    }
    let result;
    for (let count = 0; count < 50; count++) {
      result = await request({ action: 'poll', attemptId });
      if (!result.pending) break;
      await setTimeout(10);
    }
    assert.equal(result.cancelled, true);
    const status = await request({ action: 'status' });
    assert.equal(status.authenticated, true);
    assert.equal(status.accounts[0].id, 'org:user');
  },
);
