import assert from 'node:assert/strict';
import { createServer } from 'node:net';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { loadInstalledPlugins } from '@hi-harness/plugin-sdk';
import { startRuntimeService } from '../dist/index.js';
import { createManagedHarnesses } from '../dist/launch/managed-harnesses.js';

const repoRoot = resolve(fileURLToPath(new URL('../../..', import.meta.url)));
const sqliteEntry = join(repoRoot, 'plugins/storage/sqlite/dist/index.js');
const localAgentEntry = join(repoRoot, 'plugins/agent-definitions/local/dist/index.js');

async function createCatalog(rootDir) {
  const catalogPath = join(rootDir, 'plugin-catalog.json');
  await writeFile(
    catalogPath,
    JSON.stringify({
      version: 1,
      plugins: [
        {
          manifest: {
            id: 'storage-sqlite',
            kind: 'storage',
            version: '0.1.0',
            contractVersion: 1,
            implementation: 'implemented',
            name: 'SQLite Storage',
            description: 'SQLite storage',
          },
          module: sqliteEntry,
          export: 'sqliteStoragePlugin',
        },
        {
          manifest: {
            id: 'local',
            kind: 'agent-definition',
            version: '0.1.0',
            contractVersion: 1,
            implementation: 'implemented',
          },
          module: localAgentEntry,
          export: 'localAgentDefinePlugin',
        },
      ],
    }),
  );
  return loadInstalledPlugins(catalogPath, (specifier) => import.meta.resolve(specifier));
}

function makeConfig(rootDir, dataRoot, overrides = {}) {
  return {
    eventMaxAgeSeconds: 300,
    gateway: { host: '127.0.0.1', port: 0, allowedOrigins: [] },
    accounts: [
      { tenantId: 'default', accountId: 'local-user', token: 'test-account-token-1234567890' },
    ],
    logLevel: 'silent',
    databasePath: join(dataRoot, 'db', 'pa.sqlite'),
    databasePathExplicit: false,
    storage: { dataRoot },
    debugExecution: false,
    agent: {
      provider: 'local',
      config: { workspaceRoot: join(dataRoot, 'agents') },
      baseDirectory: rootDir,
    },
    plugins: {},
    models: { providers: {} },
    ...overrides,
  };
}

async function until(predicate, msg = 'condition timeout') {
  const deadline = Date.now() + 5_000;
  while (!(await predicate())) {
    assert.ok(Date.now() < deadline, msg);
    await delay(10);
  }
}

test('deferBackgroundStartup registers local runtimes synchronously, starts them asynchronously, and aborts cleanly on stop()', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'hh-deferred-local-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const dataRoot = join(root, 'data');
  const runtimeConfigPath = join(root, 'native-profiles.json');
  await writeFile(runtimeConfigPath, '{"profiles":[]}\n');
  const installed = await createCatalog(root);

  const events = [];
  const bgStarted = Promise.withResolvers();
  let capturedSignal;
  const service = await startRuntimeService(
    makeConfig(root, dataRoot, {
      runtimeConfigPath,
      accounts: [
        { tenantId: 'default', accountId: 'alice', token: 'test-account-token-1234567890' },
      ],
    }),
    {
      installedPlugins: installed,
      deferBackgroundStartup: true,
      async registerLocalRuntimes(control) {
        events.push('register');
        control.register({
          profileId: 'local-opencode',
          kind: 'opencode',
          hostId: 'local',
          scope: { tenantId: 'default', accountId: 'alice', agentId: 'default' },
          isStarting: () => true,
          waitUntilReady: () => new Promise(() => {}),
          driver: { kind: 'opencode', options: { baseUrl: 'http://127.0.0.1:1', directory: root } },
        });
      },
      async startLocalRuntimes(_control, signal) {
        events.push('start');
        capturedSignal = signal;
        bgStarted.resolve();
        await new Promise((resolve) => signal?.addEventListener('abort', resolve, { once: true }));
        events.push('aborted');
      },
    },
  );
  t.after(() => service.stop());

  // Registration completed synchronously before startRuntimeService returned; runtime-state is ready.
  assert.deepEqual(events.slice(0, 1), ['register']);
  assert.equal(
    JSON.parse(await readFile(join(dataRoot, 'runtime-state.json'), 'utf8')).url,
    service.url,
  );
  const profilesRes = await fetch(`${service.url}/v1/runtime-profiles?view=selection`, {
    headers: { Authorization: 'Bearer test-account-token-1234567890' },
  });
  assert.equal(profilesRes.status, 200);
  const profilesBody = await profilesRes.json();
  const profileItems = Array.isArray(profilesBody)
    ? profilesBody
    : (profilesBody.items ?? profilesBody.profiles ?? []);
  assert.ok(profileItems.some((p) => p.profileId === 'local-opencode'));

  await bgStarted.promise;
  assert.ok(capturedSignal instanceof AbortSignal);
  assert.equal(capturedSignal.aborted, false);

  await service.stop();
  assert.equal(capturedSignal.aborted, true);
  assert.deepEqual(events, ['register', 'start', 'aborted']);
});

test('deferBackgroundStartup runs channel restore concurrently in background, aborts slow channel on stop(), and serializes with disconnect()', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'hh-deferred-channel-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const dataRoot = join(root, 'data');
  const baseInstalled = await createCatalog(root);

  const fastConnected = Promise.withResolvers();
  const slowStarted = Promise.withResolvers();
  let slowStopped = false;

  const makeChannelFactory = (id, onStart) => ({
    id,
    pluginId: id,
    configurationOptional: true,
    async configure() {
      const manifest = {
        id,
        kind: 'channel',
        version: '0.1.0',
        contractVersion: 1,
        implementation: 'implemented',
        name: id,
        description: id,
      };
      const registration = {
        connectionId: id,
        enabledByDefault: true,
        plugin: {
          manifest,
          presentation: { name: id },
          async create({ signal }) {
            return {
              capabilities: () => ({ ingress: [], outbound: false, resumable: true }),
              async start() {
                return onStart(signal);
              },
              async stop() {},
            };
          },
        },
      };
      return {
        manifest,
        registration,
        async applications() {
          return { categories: [], applications: [] };
        },
        bind() {
          return registration;
        },
        async close() {},
      };
    },
  });

  const installed = {
    ...baseInstalled,
    channels: () => [
      makeChannelFactory('fast-channel', async () => {
        fastConnected.resolve();
        return { identity: { id: 'fast', label: 'Fast' } };
      }),
      makeChannelFactory('slow-channel', async (signal) => {
        slowStarted.resolve();
        await new Promise((resolve) => signal.addEventListener('abort', resolve, { once: true }));
        slowStopped = true;
        signal.throwIfAborted();
      }),
    ],
  };

  const service = await startRuntimeService(makeConfig(root, dataRoot), {
    installedPlugins: installed,
    deferBackgroundStartup: true,
  });
  t.after(() => service.stop());

  // Startup returned immediately; both channels start concurrently in background.
  await Promise.all([fastConnected.promise, slowStarted.promise]);
  const headers = { Authorization: 'Bearer test-account-token-1234567890' };
  const disconnectRes = await fetch(`${service.url}/v1/connections/fast-channel/disconnect`, {
    method: 'POST',
    headers,
  });
  assert.equal(disconnectRes.status, 200);
  await until(async () => {
    const res = await fetch(`${service.url}/v1/connections`, { headers });
    const body = await res.json();
    const list = Array.isArray(body) ? body : (body.items ?? body.channels ?? []);
    return list.some((c) => c.connectionId === 'fast-channel' && c.state === 'disconnected');
  });

  await service.stop();
  assert.equal(slowStopped, true);
});

async function allocateFreePort() {
  const socket = createServer();
  await new Promise((resolveListen, rejectListen) => {
    socket.once('error', rejectListen);
    socket.listen(0, '127.0.0.1', () => resolveListen());
  });
  const { port } = socket.address();
  await new Promise((resolveClose, rejectClose) =>
    socket.close((error) => (error ? rejectClose(error) : resolveClose())),
  );
  return port;
}

test('createManagedHarnesses registerSaved gates waitUntilReady until startSaved becomes healthy or beginClose aborts', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'hh-managed-harnesses-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const port = await allocateFreePort();
  const scope = { tenantId: 'default', accountId: 'alice', agentId: 'default' };
  const connFile = join(root, 'native-connection.json');
  await writeFile(connFile, JSON.stringify({ definition: { tools: [] }, registeredTools: [] }));
  await writeFile(
    join(root, 'desktop-harnesses.json'),
    JSON.stringify([{ kind: 'opencode', scope, port }]),
  );
  const fakeServer = join(root, 'fake-opencode.mjs');
  await writeFile(
    fakeServer,
    [
      "import { createServer } from 'node:http';",
      "const port = Number(process.argv[process.argv.indexOf('--port') + 1]);",
      'const server = createServer((req, res) => {',
      "  res.writeHead(200, { 'content-type': 'application/json' });",
      '  res.end(JSON.stringify({ healthy: true }));',
      '});',
      "server.listen(port, '127.0.0.1');",
    ].join('\n'),
  );

  // 1) Happy path: registerSaved -> waitUntilReady blocks -> startSaved resolves readiness.
  const registered = [];
  const control = {
    register: (profile) => registered.push(profile),
    connection: async () => connFile,
  };
  const harnesses = createManagedHarnesses(root, root, {
    discover: async () => ({ command: process.execPath, args: [fakeServer] }),
  });
  t.after(() => harnesses.close());

  await harnesses.registerSaved(control);
  assert.equal(registered.length, 1);
  assert.equal(registered[0].sidechat, true);
  assert.equal(registered[0].nativeHistory, undefined);
  assert.equal(registered[0].isStarting(), true);
  let readyResolved = false;
  const readyPromise = registered[0].waitUntilReady().then(() => {
    readyResolved = true;
  });
  await delay(50);
  assert.equal(readyResolved, false);

  await harnesses.startSaved();
  await readyPromise;
  assert.equal(readyResolved, true);
  assert.equal(registered[0].isStarting(), false);
  harnesses.close();

  // 2) Abort path: beginClose rejects pending waitUntilReady with harness_start_aborted.
  const abortedRegistered = [];
  const abortedHarnesses = createManagedHarnesses(root, root, {
    discover: async () => ({ command: process.execPath, args: [fakeServer] }),
  });
  t.after(() => abortedHarnesses.close());

  await abortedHarnesses.registerSaved({
    register: (profile) => abortedRegistered.push(profile),
    connection: async () => connFile,
  });
  assert.equal(abortedRegistered[0].isStarting(), true);
  const waitAbort = abortedRegistered[0].waitUntilReady();
  abortedHarnesses.beginClose();
  await assert.rejects(waitAbort, /harness_start_aborted/);
  assert.equal(abortedRegistered[0].isStarting(), false);
});

test('createManagedHarnesses registers a managed OpenClaw profile as a side chat source', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'hh-managed-openclaw-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const port = await allocateFreePort();
  const scope = { tenantId: 'default', accountId: 'alice', agentId: 'default' };
  const connFile = join(root, 'native-connection.json');
  await writeFile(connFile, JSON.stringify({ definition: { tools: [] }, registeredTools: [] }));
  await writeFile(
    join(root, 'desktop-harnesses.json'),
    JSON.stringify([{ kind: 'openclaw', scope, port }]),
  );
  // The managed OpenClaw launch copies this plugin resource and rewrites its tool contracts.
  await mkdir(join(root, 'harness-plugins', 'openclaw'), { recursive: true });
  await writeFile(
    join(root, 'harness-plugins', 'openclaw', 'openclaw.plugin.json'),
    JSON.stringify({ contracts: { tools: [] } }),
  );

  // registerSaved only prepares and registers the profile; nothing is spawned here.
  const registered = [];
  const harnesses = createManagedHarnesses(root, root, {
    discover: async () => ({ command: process.execPath, args: [join(root, 'unused.mjs')] }),
  });
  t.after(() => harnesses.close());

  await harnesses.registerSaved({
    register: (profile) => registered.push(profile),
    connection: async () => connFile,
  });
  assert.equal(registered.length, 1);
  assert.equal(registered[0].kind, 'openclaw');
  // Managed OpenClaw must be side chat eligible like managed OpenCode, with history still gated.
  assert.equal(registered[0].sidechat, true);
  assert.equal(registered[0].nativeHistory, undefined);
});
