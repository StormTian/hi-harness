import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import { once } from 'node:events';
import { createServer, request as httpRequest } from 'node:http';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { createInterface } from 'node:readline';
import { setTimeout as delay } from 'node:timers/promises';
import test from 'node:test';
import { pathToFileURL } from 'node:url';
import { storageInstancesCommandSchema } from '@hi-harness/contracts';
import { desktopAccounts } from '../dev/accounts.mjs';
import { waitForReady } from '../dev/windows-ready.mjs';

const gate = resolve('apps/desktop/dev/windows-worker-gate.mjs');
const installedServicePath = resolve('apps/desktop/native-windows/installed-service.mjs');
const clientEntryPath = resolve('apps/desktop/native-windows/client-entry.mjs');

function makeSnapshot(revision = 1, extra = {}) {
  return {
    configRevision: revision,
    primaryStorageId: 'standard-sqlite-v2-001',
    formats: [{ format: 'sqlite', formatVersion: 2, type: 'standard', displayName: 'SQLite v2' }],
    instances: [
      {
        id: 'standard-sqlite-v2-001',
        name: 'standard-sqlite-v2-001',
        type: 'standard',
        format: 'sqlite',
        formatVersion: 2,
        state: 'active',
        isPrimary: true,
        isRemote: false,
        actions: [],
        updatedAt: '2026-12-10T00:00:00.000Z',
      },
    ],
    ...extra,
  };
}

function pipeRequest({ socketPath, path, method = 'GET', key, headers = {}, body }) {
  return new Promise((resolvePromise, reject) => {
    const payload =
      body === undefined ? undefined : typeof body === 'string' ? body : JSON.stringify(body);
    const req = httpRequest(
      {
        socketPath,
        path,
        method,
        headers: {
          host: 'hh-desktop.invalid',
          'x-hh-host': key,
          ...(payload !== undefined ? { 'content-type': 'application/json' } : {}),
          ...headers,
        },
      },
      async (res) => {
        try {
          const chunks = [];
          for await (const chunk of res) chunks.push(chunk);
          const raw = Buffer.concat(chunks).toString('utf8');
          resolvePromise({
            status: res.statusCode,
            headers: res.headers,
            cookie: res.headers['set-cookie']?.[0]?.split(';')[0],
            raw,
            body: raw ? JSON.parse(raw) : null,
          });
        } catch (error) {
          reject(error);
        }
      },
    );
    req.on('error', reject);
    req.end(payload);
  });
}

test('waitForReady preserves storageControlToken, extends deadline on migration progress, and aborts on timeout', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'hh-win-ready-'));
  t.after(() => rm(dir, { recursive: true, force: true }));

  const token = randomBytes(32).toString('hex');
  const gateway = createServer((req, res) => {
    res.setHeader('content-type', 'application/json');
    if (req.url === '/v1/auth/session' && req.headers.authorization === 'Bearer gateway-secret') {
      res.end(JSON.stringify({ ok: true }));
      return;
    }
    res.writeHead(401).end('{}');
  });
  gateway.listen(0, '127.0.0.1');
  await once(gateway, 'listening');
  t.after(() => new Promise((done) => gateway.close(done)));

  // 1. Migration extends past startupTimeoutMs and clears progress on ready.
  const child1 = spawn(process.execPath, ['-e', 'process.stdin.resume()'], {
    stdio: ['pipe', 'ignore', 'ignore'],
  });
  t.after(() => child1.kill());
  const nonce1 = 'nonce-migration-ok';
  const progressEvents = [];
  await writeFile(
    join(dir, 'desktop-startup.json'),
    JSON.stringify({
      nonce: nonce1,
      hostPid: child1.pid,
      attemptId: 'attempt-1',
      startedAt: Date.now(),
      workerPid: child1.pid + 1,
      migration: { phase: 'copy', completed: 3, total: 10 },
      migrationPhaseStartedAt: Date.now(),
    }),
  );
  setTimeout(() => {
    void writeFile(
      join(dir, 'desktop-ready.json'),
      JSON.stringify({
        nonce: nonce1,
        hostPid: child1.pid,
        workerPid: child1.pid + 1,
        storageControlToken: token,
        config: { url: `http://127.0.0.1:${gateway.address().port}`, token: 'gateway-secret' },
      }),
    );
  }, 180);

  const ready = await waitForReady(dir, nonce1, child1, child1.pid, {
    startupTimeoutMs: 100,
    migrationTimeoutMs: 2_000,
    pollMs: 20,
    onMigrationProgress: (progress, elapsed) => progressEvents.push({ progress, elapsed }),
  });
  assert.equal(ready.storageControlToken, token);
  assert.equal(ready.config.url, `http://127.0.0.1:${gateway.address().port}`);
  assert.equal(progressEvents[0]?.progress?.phase, 'copy');
  assert.equal(progressEvents[0]?.progress?.completed, 3);
  assert.equal(progressEvents.at(-1)?.progress, null);
  child1.kill();

  // 2. Timeout sends abort_startup with attemptId and receives exit code 79.
  const child2 = spawn(
    process.execPath,
    [
      '-e',
      `const { createInterface } = require('node:readline');
       createInterface({ input: process.stdin }).on('line', (line) => {
         const msg = JSON.parse(line);
         if (msg.kind === 'abort_startup' && msg.attemptId === 'attempt-timeout') process.exit(79);
       });`,
    ],
    { stdio: ['pipe', 'ignore', 'ignore'] },
  );
  t.after(() => child2.kill());
  const nonce2 = 'nonce-timeout';
  await writeFile(
    join(dir, 'desktop-startup.json'),
    JSON.stringify({
      nonce: nonce2,
      hostPid: child2.pid,
      attemptId: 'attempt-timeout',
      startedAt: Date.now(),
    }),
  );
  const timedOutCode = await waitForReady(dir, nonce2, child2, child2.pid, {
    startupTimeoutMs: 80,
    migrationTimeoutMs: 200,
    pollMs: 20,
    abortGraceMs: 1_000,
  });
  assert.equal(timedOutCode, 79);
});

test('desktopAccounts /windows-host/storage-instances enforces loopback, no-origin, no-redirect, size limits, ownership, and identity_changed vs conflict', async (t) => {
  const token = randomBytes(32).toString('hex');
  const seenCommands = [];
  const seenOrigins = [];
  const scheduledRestarts = [];
  let redirectNext = false;
  let gatewayDelayMs = 0;
  let restartPending = false;
  let onGatewayCommand;

  const gateway = createServer(async (req, res) => {
    if (req.url === '/_hh/runtime/storage-instances') {
      seenOrigins.push(req.headers.origin);
      if (redirectNext) {
        redirectNext = false;
        res.writeHead(302, { location: 'http://127.0.0.1:9/' }).end();
        return;
      }
      res.setHeader('content-type', 'application/json');
      if (
        req.method !== 'POST' ||
        req.headers.origin !== undefined ||
        req.headers.authorization !== `Bearer ${token}`
      ) {
        res.writeHead(404).end(JSON.stringify({ error: 'not_found' }));
        return;
      }
      const chunks = [];
      for await (const chunk of req) chunks.push(chunk);
      const parsed = storageInstancesCommandSchema.safeParse(
        JSON.parse(Buffer.concat(chunks).toString('utf8')),
      );
      if (!parsed.success) {
        res.writeHead(400).end(JSON.stringify({ error: 'invalid_request' }));
        return;
      }
      const command = parsed.data;
      seenCommands.push(command);
      onGatewayCommand?.();
      if (gatewayDelayMs > 0) await delay(gatewayDelayMs);
      if (command.action === 'list') {
        res.end(JSON.stringify({ snapshot: makeSnapshot(3) }));
        return;
      }
      if (command.action === 'create') {
        res.end(
          JSON.stringify({
            snapshot: makeSnapshot(4),
            restartRequired: true,
            storageStartupOperationId: command.operationId,
          }),
        );
        return;
      }
      if (command.action === 'requestPrimary') {
        if (command.expectedRevision !== 3) {
          res.writeHead(409).end(JSON.stringify({ error: 'conflict' }));
          return;
        }
        res.end(
          JSON.stringify({
            snapshot: makeSnapshot(4, { pendingPrimaryStorageId: command.targetId }),
            ...(command.online
              ? {}
              : { restartRequired: true, storageStartupOperationId: command.operationId }),
          }),
        );
        return;
      }
      if (
        command.action === 'retire' ||
        command.action === 'updateSchedule' ||
        command.action === 'cleanup' ||
        command.action === 'dismissCleaned'
      ) {
        res.end(JSON.stringify({ snapshot: makeSnapshot(5) }));
        return;
      }
      res.writeHead(403).end(JSON.stringify({ error: 'forbidden' }));
      return;
    }
    res.setHeader('content-type', 'application/json');
    if (req.url === '/v1/auth/session' || req.url === '/v1/auth/session?verifyProvider=1') {
      if (
        req.headers.authorization === 'Bearer local-secret' ||
        req.headers.authorization?.startsWith('Bearer ')
      ) {
        res.end(JSON.stringify({ account: { accountId: 'acct-1' } }));
        return;
      }
      res.writeHead(401).end(JSON.stringify({ error: 'unauthenticated' }));
      return;
    }
    if (req.url === '/v1/auth/logout' && req.method === 'POST') {
      res.end('{}');
      return;
    }
    res.writeHead(404).end('{}');
  });
  gateway.listen(0, '127.0.0.1');
  await once(gateway, 'listening');
  t.after(() => new Promise((done) => gateway.close(done)));

  const startProxy = async (connection, options, installedHost = true) => {
    const accounts = desktopAccounts(connection, 'workspace', options);
    let base = '';
    const handle = accounts.handler(
      () => base,
      () => {},
      installedHost,
    );
    const server = createServer((req, res) => {
      void handle(req, res, () => res.writeHead(404).end(JSON.stringify({ error: 'not_found' })));
    });
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    t.after(() => new Promise((done) => server.close(done)));
    base = `http://127.0.0.1:${server.address().port}`;
    return base;
  };

  const gwUrl = `http://127.0.0.1:${gateway.address().port}`;
  const managedBase = await startProxy(
    { url: gwUrl, token: 'local-secret' },
    {
      requiresLogin: true,
      allowLocal: true,
      ownsManagementTarget: true,
      storageControl: {
        token,
        restartPending: () => restartPending,
        scheduleRestart: async (info) => {
          scheduledRestarts.push(info);
        },
      },
    },
  );

  // Establish local session cookie + identity revision.
  const localLogin = await fetch(`${managedBase}/hh-account/local`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: '{}',
  });
  assert.equal(localLogin.status, 200);
  const cookie = localLogin.headers.get('set-cookie').split(';')[0];
  const sessionRes = await fetch(`${managedBase}/hh-account/session?verifyProvider=0`, {
    headers: { cookie },
  });
  const { revision: idRevision } = await sessionRes.json();
  assert.match(idRevision, /^[a-f0-9]{64}$/);

  const callStorage = (command, extraHeaders = {}) =>
    fetch(`${managedBase}/windows-host/storage-instances`, {
      method: 'POST',
      headers: {
        cookie,
        'x-hh-identity': idRevision,
        'content-type': 'application/json',
        ...extraHeaders,
      },
      body: JSON.stringify(command),
    });

  // 1. Origin header rejected (403)
  assert.equal((await callStorage({ action: 'list' }, { origin: managedBase })).status, 403);

  // 2. Oversized > 64 KiB body rejected (413)
  const oversized = await callStorage({
    action: 'create',
    operationId: 'op-big',
    expectedRevision: 3,
    format: { format: 'sqlite', formatVersion: 2 },
    config: { padding: 'x'.repeat(66 * 1024) },
  });
  assert.equal(oversized.status, 413);
  assert.equal((await oversized.json()).error, 'too_large');

  // 3. Missing session -> 401
  const noCookie = await fetch(`${managedBase}/windows-host/storage-instances`, {
    method: 'POST',
    headers: { 'x-hh-identity': idRevision, 'content-type': 'application/json' },
    body: JSON.stringify({ action: 'list' }),
  });
  assert.equal(noCookie.status, 401);

  // 4. Stale/mismatched identity -> 409 identity_changed (distinct from conflict)
  const badId = await callStorage({ action: 'list' }, { 'x-hh-identity': '0'.repeat(64) });
  assert.equal(badId.status, 409);
  assert.equal((await badId.json()).error, 'identity_changed');

  // 5. Gateway CAS conflict -> 409 conflict (distinct from identity_changed)
  const casConflict = await callStorage({
    action: 'requestPrimary',
    operationId: 'op-stale',
    expectedRevision: 1,
    targetId: 'standard-sqlite-v2-002',
    online: true,
  });
  assert.equal(casConflict.status, 409);
  assert.equal((await casConflict.json()).error, 'conflict');

  // 6. Upstream redirect rejected (redirect: 'error' -> 503 runtime_unavailable)
  redirectNext = true;
  const redirected = await callStorage({ action: 'list' });
  assert.equal(redirected.status, 503);
  assert.equal((await redirected.json()).error, 'runtime_unavailable');

  // A pending restart must reject mutations before they reach the storage controller.
  restartPending = true;
  const beforePending = seenCommands.length;
  const blocked = await callStorage({
    action: 'cleanup',
    operationId: 'op-blocked',
    expectedRevision: 3,
    targetId: 'inst-2',
  });
  assert.equal(blocked.status, 409);
  assert.equal(seenCommands.length, beforePending);
  assert.equal((await callStorage({ action: 'list' })).status, 200);
  restartPending = false;

  // Concurrent mutations must not both reach the controller before restart is scheduled.
  gatewayDelayMs = 100;
  const entered = new Promise((resolve) => {
    onGatewayCommand = resolve;
  });
  const first = callStorage({
    action: 'cleanup',
    operationId: 'op-first',
    expectedRevision: 3,
    targetId: 'inst-2',
  });
  await entered;
  onGatewayCommand = undefined;
  const beforeConcurrent = seenCommands.length;
  const second = await callStorage({
    action: 'cleanup',
    operationId: 'op-second',
    expectedRevision: 3,
    targetId: 'inst-2',
  });
  assert.equal(second.status, 409);
  assert.equal(seenCommands.length, beforeConcurrent);
  assert.equal((await first).status, 200);
  gatewayDelayMs = 0;

  // 7. Full command suite: list, create (restartRequired), requestPrimary (online + offline), retire, updateSchedule, cleanup, dismissCleaned
  assert.equal((await callStorage({ action: 'list' })).status, 200);
  const created = await callStorage({
    action: 'create',
    operationId: 'op-create-1',
    expectedRevision: 3,
    format: { format: 'sqlite', formatVersion: 2 },
    config: {},
  });
  assert.equal(created.status, 200);
  assert.equal((await created.json()).restartRequired, true);
  assert.deepEqual(scheduledRestarts.at(-1), { action: 'create', operationId: 'op-create-1' });

  const onlineSwitch = await callStorage({
    action: 'requestPrimary',
    operationId: 'op-online-1',
    expectedRevision: 3,
    targetId: 'standard-sqlite-v2-002',
    online: true,
  });
  assert.equal(onlineSwitch.status, 200);
  assert.equal(scheduledRestarts.length, 1);

  const offlineSwitch = await callStorage({
    action: 'requestPrimary',
    operationId: 'op-offline-1',
    expectedRevision: 3,
    targetId: 'standard-sqlite-v2-002',
    online: false,
  });
  assert.equal(offlineSwitch.status, 200);
  assert.deepEqual(scheduledRestarts.at(-1), {
    action: 'requestPrimary',
    operationId: 'op-offline-1',
  });

  for (const cmd of [
    { action: 'retire', operationId: 'op-retire-1', expectedRevision: 3, targetId: 'inst-2' },
    {
      action: 'updateSchedule',
      operationId: 'op-sched-1',
      expectedRevision: 3,
      targetId: 'inst-2',
      delayHours: 0,
      retainHours: 24,
    },
    { action: 'cleanup', operationId: 'op-clean-1', expectedRevision: 3, targetId: 'inst-2' },
    {
      action: 'dismissCleaned',
      operationId: 'op-dismiss-1',
      expectedRevision: 3,
      targetId: 'inst-2',
    },
  ]) {
    const res = await callStorage(cmd);
    assert.equal(res.status, 200, cmd.action);
  }
  assert.ok(
    seenOrigins.every((origin) => origin === undefined),
    'must never forward Origin',
  );

  // 8. A committed mutation still schedules its restart after identity changes.
  gatewayDelayMs = 80;
  const restartsBefore = scheduledRestarts.length;
  const inflight = callStorage({
    action: 'create',
    operationId: 'op-inflight',
    expectedRevision: 3,
    format: { format: 'sqlite', formatVersion: 2 },
    config: {},
  });
  await delay(20);
  const logout = await fetch(`${managedBase}/hh-account/logout`, {
    method: 'POST',
    headers: { cookie, 'x-hh-identity': idRevision, 'content-type': 'application/json' },
    body: '{}',
  });
  assert.equal(logout.status, 200);
  const inflightRes = await inflight;
  gatewayDelayMs = 0;
  assert.equal(inflightRes.status, 409);
  assert.equal((await inflightRes.json()).error, 'identity_changed');
  assert.equal(scheduledRestarts.length, restartsBefore + 1);
  assert.deepEqual(scheduledRestarts.at(-1), { action: 'create', operationId: 'op-inflight' });

  // 9. Portable / unmanaged mode & non-127.0.0.1 loopback rejected with storage_not_managed (404)
  const unmanagedBase = await startProxy(
    { url: gwUrl, token: 'local-secret' },
    { requiresLogin: false, ownsManagementTarget: false },
  );
  const unmanagedRes = await fetch(`${unmanagedBase}/windows-host/storage-instances`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ action: 'list' }),
  });
  assert.equal(unmanagedRes.status, 404);
  assert.equal((await unmanagedRes.json()).error, 'storage_not_managed');

  const nonLoopbackBase = await startProxy(
    { url: `http://localhost:${gateway.address().port}`, token: 'local-secret' },
    {
      requiresLogin: false,
      ownsManagementTarget: true,
      storageControl: { token, scheduleRestart: async () => {} },
    },
  );
  const nonLoopbackRes = await fetch(`${nonLoopbackBase}/windows-host/storage-instances`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ action: 'list' }),
  });
  assert.equal(nonLoopbackRes.status, 404);
  assert.equal((await nonLoopbackRes.json()).error, 'storage_not_managed');
});

test(
  'installed Windows service handles storage control over private pipe, exit codes 78/79/80, operationId continuity, migration progress, and single bounded recovery',
  { timeout: 25_000 },
  async (t) => {
    const dir = await mkdtemp(
      join(process.platform === 'win32' ? tmpdir() : '/tmp', 'hh-win-stor-'),
    );
    const resources = join(dir, 'resources');
    const dist = join(resources, 'app', 'dist');
    const stateFile = join(dir, 'runs.json');
    await mkdir(dist, { recursive: true });

    // Mock desktop.js supervisor/worker:
    // Run 1: handles list/create/requestPrimary; on apply_storage_primary(op-create-1) exits 78
    // Run 2: verifies HH_STORAGE_STARTUP_OPERATION_ID === 'op-create-1', emits migration progress, becomes ready;
    //        on apply_storage_primary(op-timeout-1) exits 78
    // Run 3: verifies HH_STORAGE_STARTUP_OPERATION_ID === 'op-timeout-1', publishes desktop-startup.json, hangs until abort_startup -> exits 79
    // Run 4 (bounded recovery): verifies NO HH_STORAGE_STARTUP_OPERATION_ID, becomes ready -> emits storage-recovered;
    //        on apply_storage_primary(relaunchDesktop: true) exits 80
    // Run 5 (desktop restart): verifies NO HH_STORAGE_STARTUP_OPERATION_ID, becomes ready -> emits storage-desktop-restart
    await writeFile(
      join(dist, 'desktop.js'),
      `
      const { createServer } = require('node:http');
      const { randomBytes } = require('node:crypto');
      const { readFileSync, writeFileSync } = require('node:fs');
      const { join } = require('node:path');
      const { createInterface } = require('node:readline');
      const [, , , data, , nonce] = process.argv;
      const stateFile = ${JSON.stringify(stateFile)};
      let runs = [];
      try { runs = JSON.parse(readFileSync(stateFile, 'utf8')); } catch {}
      const runIndex = runs.length + 1;
      const receivedOperationId = process.env.HH_STORAGE_STARTUP_OPERATION_ID ?? null;
      const storageToken = randomBytes(32).toString('hex');
      runs.push({ runIndex, receivedOperationId, storageToken, commands: [] });
      writeFileSync(stateFile, JSON.stringify(runs, null, 2));

      const recordCommand = (cmd) => {
        const current = JSON.parse(readFileSync(stateFile, 'utf8'));
        current[current.length - 1].commands.push(cmd);
        writeFileSync(stateFile, JSON.stringify(current, null, 2));
      };

      const commands = createInterface({ input: process.stdin });
      if (runIndex === 3) {
        writeFileSync(join(data, 'desktop-startup.json'), JSON.stringify({
          nonce, hostPid: process.pid, attemptId: 'attempt-run-3', startedAt: Date.now(),
          storageStartupOperationId: receivedOperationId,
        }));
        commands.on('line', (line) => {
          const msg = JSON.parse(line);
          recordCommand(msg);
          if (msg.kind === 'abort_startup' && msg.attemptId === 'attempt-run-3') process.exit(79);
        });
        commands.once('close', () => process.exit(0));
        return;
      }

      const server = createServer(async (req, res) => {
        res.setHeader('content-type', 'application/json');
        if (req.url === '/_hh/runtime/storage-instances') {
          if (req.headers.origin !== undefined || req.headers.authorization !== 'Bearer ' + storageToken) {
            res.writeHead(404).end(JSON.stringify({ error: 'not_found' }));
            return;
          }
          const chunks = [];
          for await (const c of req) chunks.push(c);
          const cmd = JSON.parse(Buffer.concat(chunks).toString('utf8'));
          if (cmd.action === 'list') {
            res.end(JSON.stringify({ snapshot: { configRevision: runIndex, primaryStorageId: 'p1', formats: [], instances: [] } }));
            return;
          }
          if (cmd.action === 'create') {
            res.end(JSON.stringify({
              snapshot: { configRevision: runIndex + 1, primaryStorageId: 'p1', formats: [], instances: [] },
              restartRequired: true,
              storageStartupOperationId: cmd.operationId,
            }));
            return;
          }
          if (cmd.action === 'retryCreate') {
            res.end(JSON.stringify({
              snapshot: { configRevision: runIndex + 1, primaryStorageId: 'p1', formats: [], instances: [] },
              restartRequired: true,
              storageStartupOperationId: cmd.operationId,
            }));
            return;
          }
          if (cmd.action === 'requestPrimary' && cmd.targetId === 'desktop-relaunch') {
            res.end(JSON.stringify({
              snapshot: { configRevision: runIndex + 1, primaryStorageId: 'p1', formats: [], instances: [] },
              restartRequired: true,
            }));
            return;
          }
          res.writeHead(409).end(JSON.stringify({ error: 'conflict' }));
          return;
        }
        if (req.headers.authorization !== 'Bearer persistent') {
          res.writeHead(401).end('{}');
          return;
        }
        res.end(JSON.stringify({ account: { accountId: 'local' } }));
      });

      const publishReady = () => {
        writeFileSync(join(data, 'desktop-ready.json'), JSON.stringify({
          nonce,
          hostPid: process.pid,
          workerPid: process.pid,
          storageControlToken: storageToken,
          config: { url: 'http://127.0.0.1:' + server.address().port, token: 'persistent' },
        }));
      };

      server.listen(0, '127.0.0.1', () => {
        if (runIndex === 2) {
          writeFileSync(join(data, 'desktop-startup.json'), JSON.stringify({
            nonce, hostPid: process.pid, attemptId: 'attempt-run-2', startedAt: Date.now(),
            workerPid: process.pid,
            storageStartupOperationId: receivedOperationId,
            migration: { phase: 'copy', completed: 4, total: 8 },
            migrationPhaseStartedAt: Date.now(),
          }));
          setTimeout(publishReady, 120);
        } else {
          publishReady();
        }
      });

      commands.on('line', (line) => {
        const msg = JSON.parse(line);
        recordCommand(msg);
        if (msg.kind === 'apply_storage_primary') {
          server.close(() => process.exit(msg.relaunchDesktop ? 80 : 78));
        }
      });
      commands.once('close', () => server.close(() => process.exit(0)));
      `,
    );

    const runner = join(dir, 'run-service.mjs');
    await writeFile(
      runner,
      `import { runInstalledService } from ${JSON.stringify(pathToFileURL(installedServicePath).href)};
      const [data, resources, pipe, edition] = process.argv.slice(2);
      await runInstalledService(data, resources, pipe, edition, {
        startupTimeoutMs: 220,
        migrationTimeoutMs: 3_000,
        pollMs: 20,
        abortGraceMs: 1_500,
        busyRetryMs: 2_000,
      });`,
    );

    const pipeName = 'hh-' + randomBytes(16).toString('hex');
    const key = randomBytes(32).toString('hex');
    const child = spawn(
      process.execPath,
      ['--import', pathToFileURL(gate).href, runner, dir, resources, pipeName, 'public'],
      {
        cwd: dir,
        env: { ...process.env, HH_WINDOWS_PIPE_KEY: key },
        stdio: ['pipe', 'pipe', 'inherit'],
      },
    );
    const closed = once(child, 'close');
    t.after(async () => {
      if (child.exitCode === null && child.signalCode === null) child.kill();
      await closed;
      await rm(dir, { recursive: true, force: true });
    });

    const stdoutLines = [];
    const lineIter = createInterface({ input: child.stdout })[Symbol.asyncIterator]();
    const nextLine = async () => {
      const { value, done } = await lineIter.next();
      assert.equal(done, false, 'stdout closed unexpectedly');
      stdoutLines.push(value);
      return value;
    };

    child.stdin.write(Buffer.from([1]));
    const first = await nextLine();
    assert.match(first, /^ready [a-f0-9]{64}$/);
    const serviceId = first.slice(6);
    const socketPath =
      process.platform === 'win32'
        ? '\\\\.\\pipe\\' + pipeName
        : join(dir, '\\\\.\\pipe\\' + pipeName);

    // Log in locally and get identity revision.
    const login = await pipeRequest({
      socketPath,
      path: '/hh-account/local',
      method: 'POST',
      key,
      body: {},
    });
    assert.equal(login.status, 200);
    const cookie = login.cookie;
    const session = await pipeRequest({
      socketPath,
      path: '/hh-account/session?verifyProvider=0',
      key,
      headers: { cookie },
    });
    const identity = session.body.revision;

    // 1. list succeeds and never leaks storageControlToken.
    const listed = await pipeRequest({
      socketPath,
      path: '/windows-host/storage-instances',
      method: 'POST',
      key,
      headers: { cookie, 'x-hh-identity': identity },
      body: { action: 'list' },
    });
    assert.equal(listed.status, 200);
    assert.equal(listed.body.snapshot.configRevision, 1);

    // 2. create triggers apply_storage_primary(op-create-1) -> exit 78 -> migration progress -> storage-ready
    const created = await pipeRequest({
      socketPath,
      path: '/windows-host/storage-instances',
      method: 'POST',
      key,
      headers: { cookie, 'x-hh-identity': identity },
      body: {
        action: 'create',
        operationId: 'op-create-1',
        expectedRevision: 1,
        format: { format: 'sqlite', formatVersion: 2 },
        config: {},
      },
    });
    assert.equal(created.status, 200);
    assert.equal(created.body.restartRequired, true);

    const progress1 = await nextLine();
    assert.match(progress1, /^storage-progress \{"phase":"copy","completed":4,"total":8/);
    let ready2 = await nextLine();
    while (ready2.startsWith('storage-progress ')) ready2 = await nextLine();
    assert.equal(ready2, 'storage-ready ' + serviceId);

    // 3. retryCreate triggers exit 78 -> Run 3 times out -> abort_startup -> exit 79 -> bounded recovery Run 4 -> storage-recovered
    const retried = await pipeRequest({
      socketPath,
      path: '/windows-host/storage-instances',
      method: 'POST',
      key,
      headers: { cookie, 'x-hh-identity': identity },
      body: {
        action: 'retryCreate',
        operationId: 'op-timeout-1',
        expectedRevision: 2,
        targetId: 'inst-2',
      },
    });
    assert.equal(retried.status, 200);
    const recoveredLine = await nextLine();
    assert.equal(recoveredLine, 'storage-recovered ' + serviceId);

    // 4. requestPrimary without operationId triggers relaunchDesktop -> exit 80 -> storage-desktop-restart
    const desktopRestart = await pipeRequest({
      socketPath,
      path: '/windows-host/storage-instances',
      method: 'POST',
      key,
      headers: { cookie, 'x-hh-identity': identity },
      body: {
        action: 'requestPrimary',
        operationId: 'op-relaunch-1',
        expectedRevision: 4,
        targetId: 'desktop-relaunch',
        online: false,
      },
    });
    assert.equal(desktopRestart.status, 200);
    assert.equal(await nextLine(), 'storage-desktop-restart ' + serviceId);

    // Verify list works again on Run 5!
    const listed5 = await pipeRequest({
      socketPath,
      path: '/windows-host/storage-instances',
      method: 'POST',
      key,
      headers: { cookie, 'x-hh-identity': identity },
      body: { action: 'list' },
    });
    assert.equal(listed5.status, 200);
    assert.equal(listed5.body.snapshot.configRevision, 5);

    child.stdin.end();
    assert.deepEqual(await closed, [0, null]);

    const { readFile } = await import('node:fs/promises');
    const runs = JSON.parse(await readFile(stateFile, 'utf8'));
    assert.equal(runs.length, 5);
    assert.equal(runs[0].receivedOperationId, null);
    assert.equal(runs[1].receivedOperationId, 'op-create-1');
    assert.equal(runs[2].receivedOperationId, 'op-timeout-1');
    assert.equal(runs[3].receivedOperationId, null, 'bounded recovery must clear operationId');
    assert.equal(runs[4].receivedOperationId, null, 'exit 80 restart must clear operationId');
    assert.deepEqual(runs[2].commands, [{ kind: 'abort_startup', attemptId: 'attempt-run-3' }]);
    assert.deepEqual(runs[3].commands, [{ kind: 'apply_storage_primary', relaunchDesktop: true }]);

    // Verify NO storageControlToken ever leaked onto stdout.
    const allStdout = stdoutLines.join('\n');
    for (const run of runs) {
      assert.equal(allStdout.includes(run.storageToken), false);
    }
  },
);

test(
  'installed Windows service stops after one bounded recovery failure (never loops on repeated exit 79)',
  { timeout: 15_000 },
  async (t) => {
    const dir = await mkdtemp(
      join(process.platform === 'win32' ? tmpdir() : '/tmp', 'hh-win-rec-fail-'),
    );
    const resources = join(dir, 'resources');
    const dist = join(resources, 'app', 'dist');
    const countFile = join(dir, 'count.txt');
    await mkdir(dist, { recursive: true });

    await writeFile(
      join(dist, 'desktop.js'),
      `
      const { createServer } = require('node:http');
      const { randomBytes } = require('node:crypto');
      const { readFileSync, writeFileSync } = require('node:fs');
      const { join } = require('node:path');
      const { createInterface } = require('node:readline');
      const [, , , data, , nonce] = process.argv;
      const countFile = ${JSON.stringify(countFile)};
      let count = 0;
      try { count = Number(readFileSync(countFile, 'utf8')); } catch {}
      count += 1;
      writeFileSync(countFile, String(count));
      if (count >= 2) process.exit(79);
      const token = randomBytes(32).toString('hex');
      const server = createServer((req, res) => {
        res.setHeader('content-type', 'application/json');
        if (req.url === '/_hh/runtime/storage-instances') {
          res.end(JSON.stringify({ snapshot: { configRevision: 1, primaryStorageId: 'p1', formats: [], instances: [] }, restartRequired: true, storageStartupOperationId: 'op-fail' }));
          return;
        }
        res.end(JSON.stringify({ account: { accountId: 'local' } }));
      });
      server.listen(0, '127.0.0.1', () => {
        writeFileSync(join(data, 'desktop-ready.json'), JSON.stringify({
          nonce, hostPid: process.pid, workerPid: process.pid, storageControlToken: token,
          config: { url: 'http://127.0.0.1:' + server.address().port, token: 'persistent' },
        }));
      });
      createInterface({ input: process.stdin }).on('line', (line) => {
        if (JSON.parse(line).kind === 'apply_storage_primary') server.close(() => process.exit(78));
      });
      `,
    );

    const runner = join(dir, 'run-service.mjs');
    await writeFile(
      runner,
      `import { runInstalledService } from ${JSON.stringify(pathToFileURL(installedServicePath).href)};
      await runInstalledService(...process.argv.slice(2));`,
    );
    const pipeName = 'hh-' + randomBytes(16).toString('hex');
    const key = randomBytes(32).toString('hex');
    const child = spawn(
      process.execPath,
      ['--import', pathToFileURL(gate).href, runner, dir, resources, pipeName, 'public'],
      {
        cwd: dir,
        env: { ...process.env, HH_WINDOWS_PIPE_KEY: key },
        stdio: ['pipe', 'pipe', 'pipe'],
      },
    );
    const closed = once(child, 'close');
    t.after(async () => {
      if (child.exitCode === null && child.signalCode === null) child.kill();
      await closed;
      await rm(dir, { recursive: true, force: true });
    });

    const lines = createInterface({ input: child.stdout })[Symbol.asyncIterator]();
    child.stdin.write(Buffer.from([1]));
    const first = (await lines.next()).value;
    assert.match(first, /^ready [a-f0-9]{64}$/);
    const socketPath =
      process.platform === 'win32'
        ? '\\\\.\\pipe\\' + pipeName
        : join(dir, '\\\\.\\pipe\\' + pipeName);
    const login = await pipeRequest({
      socketPath,
      path: '/hh-account/local',
      method: 'POST',
      key,
      body: {},
    });
    const session = await pipeRequest({
      socketPath,
      path: '/hh-account/session?verifyProvider=0',
      key,
      headers: { cookie: login.cookie },
    });
    const res = await pipeRequest({
      socketPath,
      path: '/windows-host/storage-instances',
      method: 'POST',
      key,
      headers: { cookie: login.cookie, 'x-hh-identity': session.body.revision },
      body: {
        action: 'create',
        operationId: 'op-fail',
        expectedRevision: 1,
        format: { format: 'sqlite', formatVersion: 2 },
        config: {},
      },
    });
    assert.equal(res.status, 200);
    const [exitCode] = await closed;
    assert.notEqual(exitCode, 0);
    const { readFile } = await import('node:fs/promises');
    // 1 initial + 1 storage restart (exit 79) + 1 bounded recovery (exit 79) = exactly 3 runs!
    assert.equal(Number(await readFile(countFile, 'utf8')), 3);
  },
);

test(
  'portable Windows client bridge rejects /windows-host/storage-instances as storage_not_managed',
  { timeout: 15_000 },
  async (t) => {
    const dir = await mkdtemp(
      join(process.platform === 'win32' ? tmpdir() : '/tmp', 'hh-win-portable-stor-'),
    );
    t.after(() => rm(dir, { recursive: true, force: true }));
    const token = randomBytes(32).toString('hex');
    const server = createServer((req, res) => {
      res.setHeader('content-type', 'application/json');
      res.end(JSON.stringify({ account: { accountId: 'remote' } }));
    });
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    t.after(() => new Promise((done) => server.close(done)));

    const bytes = JSON.stringify({ url: `http://127.0.0.1:${server.address().port}`, token });
    const file = join(dir, 'connection.json');
    await writeFile(file, bytes);
    const pipeName = 'hh-' + randomBytes(16).toString('hex');
    const key = randomBytes(32).toString('hex');
    const child = spawn(
      process.execPath,
      [clientEntryPath, dir, pipeName, file, createHash('sha256').update(bytes).digest('hex')],
      {
        cwd: dir,
        env: { ...process.env, HH_WINDOWS_PIPE_KEY: key },
        stdio: ['pipe', 'pipe', 'pipe'],
      },
    );
    t.after(() => child.kill());
    const exit = once(child, 'exit');
    const [line] = await once(createInterface({ input: child.stdout }), 'line');
    assert.match(line, /^ready [a-f0-9]{64}$/);
    const socketPath =
      process.platform === 'win32'
        ? '\\\\.\\pipe\\' + pipeName
        : join(dir, '\\\\.\\pipe\\' + pipeName);
    const res = await pipeRequest({
      socketPath,
      path: '/windows-host/storage-instances',
      method: 'POST',
      key,
      body: { action: 'list' },
    });
    assert.equal(res.status, 404);
    assert.equal(res.body.error, 'storage_not_managed');
    child.stdin.end();
    assert.equal((await exit)[0], 0);
  },
);
