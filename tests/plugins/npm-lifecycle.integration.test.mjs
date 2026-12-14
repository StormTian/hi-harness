import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { randomUUID } from 'node:crypto';
import { promisify } from 'node:util';
import { execFile } from 'node:child_process';
import {
  pluginInstallOptions,
  pluginPackageSpec,
  pluginUpdateCommand,
} from '@hi-harness/contracts';
import { createPluginHost } from '../../packages/plugin-sdk/dist/index.js';
import { openSqliteStorage } from '../../plugins/storage/sqlite/dist/index.js';
import { testDirectory } from '../support/test-directory.mjs';
import { runtime, token, other } from '../support/npm-runtime.mjs';

function release(t, definition, metadata) {
  const key = randomUUID();
  const trace = { log: [], bus: new EventTarget(), ticks: 0, authorized: false };
  globalThis[key] = trace;
  t.after(() => {
    delete globalThis[key];
  });
  const versions = { latest: '1.0.0' };
  async function install(spec, target) {
    const { name, version = '1.0.0' } = pluginPackageSpec(spec);
    const dir = join(target, 'node_modules', name);
    await mkdir(dir, { recursive: true });
    const { capabilities = [], kind = 'extension', ...params } = metadata(version);
    const manifest = {
      id: name,
      kind,
      implementation: 'implemented',
      contractVersion: 1,
      version,
      capabilities,
    };
    await writeFile(
      join(dir, 'package.json'),
      JSON.stringify({
        name,
        version,
        type: 'module',
        hhPlugin: { kind, entry: 'index.js', ...params },
      }),
    );
    await writeFile(
      join(dir, 'index.js'),
      [
        "class ChannelError extends Error {constructor(code){super(code);this.name='ChannelError';this.code=code;}}",
        'const manifest=' + JSON.stringify(manifest) + ', version=manifest.version;',
        'const trace=globalThis[' + JSON.stringify(key) + ']; trace.log.push("import "+version);',
        'export default (' + definition.toString() + ')();',
      ].join('\n'),
    );
  }
  return { install, latestVersion: async () => versions.latest, versions, trace };
}

function channel() {
  return {
    manifest,
    presentation: {
      name: 'Sample channel ' + version,
      description: 'Test connector',
      logo: '',
      sources: [],
      summary: 'Test',
      permissions: [],
      abilities: [],
    },
    authorization: {
      async begin() {
        return {
          flowId: 'sample-flow',
          url: 'https://example.com/auth',
          expiresAt: new Date(Date.now() + 60000).toISOString(),
        };
      },
      async status() {
        trace.authorized = true;
        return 'ready';
      },
      async revoke() {
        trace.authorized = false;
      },
    },
    async create(ctx) {
      let subscriptions = [];
      return {
        capabilities: () => ({ ingress: [], outbound: false, resumable: true }),
        async start(connection) {
          if (!trace.authorized) throw new ChannelError('unauthorized');
          trace.log.push('start ' + version);
          if (version === '3.0.0') throw Error('bad adapter');
          subscriptions = (await ctx.loadCheckpoint(connection.connectionId)) ?? [];
          trace.id = connection.connectionId;
        },
        async stop() {
          trace.log.push('stop ' + version);
        },
        async discover() {
          return { items: [{ id: 'news', name: 'News', description: 'Sample' }] };
        },
        async configure(change) {
          subscriptions =
            change.action === 'subscribe' ? [{ id: 'news', label: 'News', scope: 'demo' }] : [];
          await ctx.saveCheckpoint(trace.id, subscriptions);
        },
        async settings() {
          return { subscriptions, listener: 'receiving' };
        },
      };
    },
  };
}

test('scoped npm channel supports approval, authorization, subscriptions, restart and exclusive reconnect rollback', async (t) => {
  const { install, latestVersion, trace, versions } = release(t, channel, () => ({
    kind: 'channel',
  }));
  const f = await runtime(t, install, latestVersion);
  const chat = f.chat(),
    name = 'news-feed';
  const apps = async (client = chat) =>
    (await client.channelApplications({ search: 'Sample channel' })).applications;
  assert.deepEqual(await apps(), []);
  await assert.rejects(chat.installPlugin(name), { status: 403 });
  await assert.rejects(f.chat(other).installPlugin(name, ['channel:register']), { status: 403 });
  assert.deepEqual(trace.log, []);
  const { stdout } = await promisify(execFile)(
    process.execPath,
    ['packages/client-sdk/dist/cli.js', 'install', name, '--allow=channel:register'],
    { env: { ...process.env, HH_URL: f.url, HH_API_TOKEN: token, HH_AGENT_ID: 'default' } },
  );
  assert.equal(JSON.parse(stdout).state, 'enabled');
  const [app] = await apps();
  assert.equal(app.pluginId, name);
  const agent = await f.gateway().createAgent('Other');
  const second = f.chat(token, agent.agentId);
  assert.deepEqual(await apps(second), []);
  assert.deepEqual(await apps(f.chat(other)), []);
  const { connectionId: id } = await chat.addChannel(app);
  assert.equal((await chat.connectChannel(id)).status, 'authorizing');
  for (
    let i = 0;
    i < 100 && (await chat.channelAuthorization('sample-flow')).status !== 'ready';
    i++
  )
    await delay(20);
  const current = async () => (await chat.connections()).find((c) => c.connectionId === id);
  assert.equal((await current()).state, 'connected');
  assert.equal((await chat.channelCapabilities(id, { kind: 'events' })).items[0].id, 'news');
  await chat.configureChannel(id, { action: 'subscribe', trigger: 'news', config: {} });
  await second.installPlugin(name, ['channel:register']);
  const secondConnection = await second.addChannel((await apps(second))[0]);
  assert.notEqual(secondConnection.connectionId, id);
  await f.restart();
  assert.equal((await current()).state, 'connected');
  assert.equal((await chat.channelSettings(id)).subscriptions.length, 1);
  versions.latest = '2.0.0';
  assert.equal((await chat.updatePlugins())[0].status, 'updated');
  assert.equal((await apps())[0].presentation.name, 'Sample channel 2.0.0');
  assert.equal((await apps(second))[0].presentation.name, 'Sample channel 1.0.0');
  assert.deepEqual(trace.log.slice(-2), ['stop 1.0.0', 'start 2.0.0']);
  versions.latest = '3.0.0';
  assert.equal((await chat.updatePlugins())[0].error, 'update_failed');
  assert.equal((await current()).state, 'connected');
  assert.equal((await apps())[0].presentation.name, 'Sample channel 2.0.0');
  assert.deepEqual(trace.log.slice(-4), ['stop 2.0.0', 'start 3.0.0', 'stop 3.0.0', 'start 2.0.0']);
  await chat.setPluginEnabled(name, false);
  assert.equal(await current(), undefined);
  assert.deepEqual(await apps(), []);
  await chat.setPluginEnabled(name, true);
  assert.equal((await current()).state, 'connected');
  await chat.disconnectChannel(id);
  assert.equal(trace.authorized, false);
  await f.restart();
  assert.equal((await current()).state, 'disconnected');
});

function extension() {
  return {
    manifest,
    async migrate(value, from, to) {
      if (version === '2.0.0' && value.n === 2) throw Error('migration failed');
      return { ...value, from, to };
    },
    async create(api) {
      const record = (key) => api.storage.get(key);
      api.resources.defer(() => {
        trace.log.push('cleanup ' + version);
      });
      api.resources.listen(trace.bus, 'tick', () => {
        trace.log.push('tick ' + version);
      });
      api.resources.interval(() => {
        trace.ticks++;
      }, 10);
      api.http.register({
        method: 'POST',
        path: '/seed',
        async handle() {
          for (const n of [1, 2])
            await api.storage.put({ id: 'row' + n, expectedRevision: null, value: { n } });
          return { body: true };
        },
      });
      api.http.register({
        method: 'GET',
        path: '/status',
        async handle() {
          return { body: [(await record('row1'))?.value, (await record('row2'))?.value] };
        },
      });
      if (manifest.capabilities.includes('hooks:listen')) {
        for (const topic of ['message', 'conversation', 'event'])
          api.hooks.on(topic, (value) => {
            trace.log.push([topic, value]);
          });
      }
      if (manifest.capabilities.includes('storage:intercept')) {
        api.storage.intercept({
          collections: ['sample'],
          async beforeWrite(input) {
            return { ...input.value, checked: true };
          },
        });
      }
      return {
        async start() {
          trace.log.push('start ' + version);
        },
        async stop() {
          trace.log.push('stop ' + version);
        },
      };
    },
  };
}
const config = (version) => ({
  exclusive: true,
  schemaVersion: version === '1.0.0' ? 1 : 2,
  capabilities: [
    'http:register',
    'storage:read',
    'storage:write',
    ...(version === '1.0.0' ? [] : ['hooks:listen', 'storage:intercept']),
  ],
  ...(version === '1.0.0' ? {} : { permissions: ['hooks:listen', 'storage:intercept:sample'] }),
});
const grants = ['hooks:listen', 'storage:intercept:sample'];
test('new permissions need scoped opt-in before import, migrations roll back with activation and resources drain', async (t) => {
  const { install, latestVersion, trace, versions } = release(t, extension, config);
  const f = await runtime(t, install, latestVersion),
    chat = f.chat(),
    name = 'data-plugin';
  const status = () => chat.pluginRequest(name, 'GET', '/status');
  await chat.installPlugin(name);
  await chat.pluginRequest(name, 'POST', '/seed', {});
  versions.latest = '2.0.0';
  await assert.rejects(chat.updatePlugins({ allow: grants }), { status: 400 });
  const [blocked] = await chat.updatePlugins();
  assert.equal(blocked.error, 'approval_required');
  assert.deepEqual(blocked.requiredPermissions, grants);
  assert.deepEqual(trace.log, ['import 1.0.0', 'start 1.0.0']);
  assert.equal((await chat.updatePlugins({ name, allow: grants }))[0].error, 'update_failed');
  assert.deepEqual(await status(), [{ n: 1 }, { n: 2 }]);
  assert.deepEqual(trace.log.slice(-4), [
    'start 2.0.0',
    'stop 2.0.0',
    'cleanup 2.0.0',
    'start 1.0.0',
  ]);
  versions.latest = '2.1.0';
  const { conversationId } = await chat.mainConversation();
  await chat.updatePluginsFromChat(
    conversationId,
    'hh update ' + name + ' --allow=' + grants.join(','),
    'grant',
  );
  assert.deepEqual(await status(), [
    { n: 1, from: 1, to: 2 },
    { n: 2, from: 1, to: 2 },
  ]);
  assert.ok(trace.log.some(([topic]) => topic === 'message'));
  assert.ok(trace.log.some(([topic]) => topic === 'conversation'));
  trace.bus.dispatchEvent(new Event('tick'));
  await delay(40);
  assert.deepEqual(
    trace.log.filter((v) => typeof v === 'string' && v.startsWith('tick')),
    ['tick 2.1.0'],
  );
  assert.ok(trace.ticks > 0);
  await chat.setPluginEnabled(name, false);
  const before = trace.ticks;
  trace.bus.dispatchEvent(new Event('tick'));
  await delay(40);
  assert.equal(trace.ticks, before);
  assert.equal(trace.log.filter((v) => typeof v === 'string' && v.startsWith('tick')).length, 1);
  await chat.setPluginEnabled(name, true);
  await f.restart();
  assert.deepEqual(await status(), [
    { n: 1, from: 1, to: 2 },
    { n: 2, from: 1, to: 2 },
  ]);
});

test('permission parsing never approves a bulk action or a protected collection', () => {
  assert.deepEqual(pluginInstallOptions('hh install demo --allow=hooks:listen'), {
    spec: 'demo',
    allow: ['hooks:listen'],
  });
  for (const cmd of [
    'hh update --allow=hooks:listen',
    'hh update demo --allow=hooks:listen --check',
    'hh update demo --allow=storage:intercept:plugin_registry_v1',
    'hh update demo --allow=*',
    'hh update demo --allow=hooks:listen,hooks:listen',
  ])
    assert.equal(pluginUpdateCommand(cmd), undefined);
});

test('only committed events notify observers, storage interceptors stay scoped and disappear on disable', async (t) => {
  const dir = await testDirectory('hh-hooks-');
  const storage = await openSqliteStorage(join(dir, 'test.sqlite'));
  const { install, trace } = release(t, extension, config);
  const context = {
    scope: { tenantId: 't', accountId: 'a', agentId: 'pa' },
    principalId: 'a',
    requestId: 'r',
    traceId: 't',
  };
  const host = createPluginHost({ storage, packages: { root: dir, install } });
  t.after(async () => {
    await host.close();
    await storage.close();
  });
  await host.install(context, 'data-plugin@2.1.0', grants);
  const hooked = host.wrapStorage(storage);
  async function commit(id, fail = false) {
    const timestamp = new Date().toISOString();
    const event = {
      request_id: id,
      timestamp,
      client: { os: 'test', app: 'news', detail: {} },
      body: 'hello',
    };
    await hooked.transaction(
      context,
      async (tx) => {
        await tx.put('events', {
          id,
          expectedRevision: null,
          value: {
            eventId: id,
            received: { event, receive_timestamp: timestamp },
            evaluation: null,
          },
        });
        if (fail) throw Error('abort');
      },
      { stream: 'events' },
    );
    return hooked.transaction(
      context,
      async (tx) => (await tx.put('sample', { id, expectedRevision: null, value: { id } })).value,
    );
  }
  await assert.rejects(commit('abort', true), /abort/);
  assert.deepEqual(await commit('ok'), { id: 'ok', checked: true });
  await delay(10);
  assert.deepEqual(
    trace.log.filter(Array.isArray).map(([topic, value]) => [topic, value.request_id]),
    [['event', 'ok']],
  );
  await host.disable(context, 'data-plugin');
  assert.deepEqual(await commit('disabled'), { id: 'disabled' });
  assert.equal(trace.log.filter(Array.isArray).length, 1);
});

function socketPlugin() {
  return {
    manifest,
    async create(api) {
      const { createServer } = await import('node:net');
      const server = createServer((socket) => socket.end(version));
      api.resources.defer(async () => {
        if (server.listening)
          await new Promise((resolve, reject) =>
            server.close((error) => (error ? reject(error) : resolve())),
          );
      });
      return {
        async start() {
          await new Promise((resolve, reject) => {
            server.once('error', reject);
            server.listen(trace.port ?? 0, '127.0.0.1', resolve);
          });
          trace.port = server.address().port;
          if (version === '3.0.0') throw Error('failed after binding');
        },
        async stop() {},
      };
    },
  };
}
test('exclusive updates reuse the same TCP port, including rollback after binding it', async (t) => {
  const { connect } = await import('node:net');
  const { install, latestVersion, trace, versions } = release(t, socketPlugin, () => ({
    exclusive: true,
  }));
  const f = await runtime(t, install, latestVersion),
    chat = f.chat();
  await chat.installPlugin('port-holder');
  const port = trace.port;
  const read = () =>
    new Promise((resolve, reject) => {
      const client = connect(port, '127.0.0.1');
      client.setEncoding('utf8');
      client.on('error', reject);
      let text = '';
      client.on('data', (chunk) => {
        text += chunk;
      });
      client.on('end', () => resolve(text));
    });
  assert.equal(await read(), '1.0.0');
  versions.latest = '2.0.0';
  assert.equal((await chat.updatePlugins())[0].status, 'updated');
  assert.equal(await read(), '2.0.0');
  versions.latest = '3.0.0';
  assert.equal((await chat.updatePlugins())[0].error, 'update_failed');
  assert.equal(await read(), '2.0.0');
  await chat.setPluginEnabled('port-holder', false);
  await assert.rejects(read(), { code: 'ECONNREFUSED' });
});

test('disabled plugins migrate before replacing the saved version without starting a listener', async (t) => {
  const { install, latestVersion, trace, versions } = release(t, extension, config);
  const f = await runtime(t, install, latestVersion),
    chat = f.chat(),
    name = 'data-plugin';
  await chat.installPlugin(name);
  await chat.pluginRequest(name, 'POST', '/seed', {});
  await chat.setPluginEnabled(name, false);
  versions.latest = '2.0.0';
  assert.equal((await chat.updatePlugins({ name, allow: grants }))[0].error, 'update_failed');
  assert.equal(
    (await chat.plugins()).items.find((i) => i.manifest.id === name).manifest.version,
    '1.0.0',
  );
  versions.latest = '2.1.0';
  assert.equal((await chat.updatePlugins({ name, allow: grants }))[0].status, 'updated');
  await f.restart();
  assert.equal(
    (await chat.plugins()).items.find((i) => i.manifest.id === name).desiredEnabled,
    false,
  );
  assert.equal(trace.log.filter((v) => v === 'start 2.1.0').length, 0);
  await chat.setPluginEnabled(name, true);
  assert.deepEqual(await chat.pluginRequest(name, 'GET', '/status'), [
    { n: 1, from: 1, to: 2 },
    { n: 2, from: 1, to: 2 },
  ]);
});

test('the main chat reports missing permissions and accepts an explicit grant for one package', async (t) => {
  const { install, latestVersion, trace, versions } = release(
    t,
    () => ({
      manifest,
      async create() {
        trace.log.push('create ' + version);
      },
    }),
    (version) =>
      version === '1.0.0'
        ? { capabilities: ['hooks:listen'], permissions: ['hooks:listen'] }
        : { capabilities: ['hooks:listen', 'storage:read'], permissions: ['hooks:listen'] },
  );
  const f = await runtime(t, install, latestVersion),
    chat = f.chat();
  const { conversationId } = await chat.mainConversation();
  const installChat = (command, id) => chat.installPluginFromChat(conversationId, command, id);
  const reply = await installChat('hh install audit', 'initial');
  assert.match(reply.messages.at(-1).text, /hh install audit --allow=hooks:listen/);
  assert.deepEqual(trace.log, []);
  await installChat('hh install audit --allow=hooks:listen', 'confirmed');
  assert.deepEqual(trace.log, ['import 1.0.0', 'create 1.0.0']);
  versions.latest = '2.0.0';
  const update = await chat.updatePluginsFromChat(conversationId, 'hh update', 'preview');
  assert.match(update.messages.at(-1).text, /hh update audit --allow=storage:read/);
  assert.ok(!trace.log.includes('create 2.0.0'));
  const result = await chat.updatePlugins({ name: 'audit', allow: ['storage:read'] });
  assert.equal(result[0].status, 'updated');
  assert.ok(trace.log.includes('create 2.0.0'));
});

test('uninstalls user-installed npm plugins, allows reinstall, and protects built-in plugins', async (t) => {
  const { install, latestVersion, trace } = release(t, extension, config);
  const f = await runtime(t, install, latestVersion),
    chat = f.chat(),
    name = 'data-plugin';
  await chat.installPlugin(name);
  const installedView = (await chat.plugins()).items.find((i) => i.manifest.id === name);
  assert.equal(installedView?.removable, true);
  for (const item of (await chat.plugins()).items) {
    if (item.manifest.id !== name) assert.equal(item.removable, false);
  }
  const builtIn = (await chat.plugins()).items.find((i) => !i.removable);
  if (builtIn) {
    await assert.rejects(() => chat.uninstallPlugin(builtIn.manifest.id), { status: 403 });
  }
  const removed = await chat.uninstallPlugin(name);
  assert.equal(removed.status, 'uninstalled');
  assert.equal(removed.pluginId, name);
  assert.equal(
    (await chat.plugins()).items.some((i) => i.manifest.id === name),
    false,
  );
  assert.ok(trace.log.includes('stop 1.0.0'));
  await f.restart();
  assert.equal(
    (await chat.plugins()).items.some((i) => i.manifest.id === name),
    false,
  );
  const { conversationId } = await chat.mainConversation();
  await chat.installPluginFromChat(conversationId, 'hh install ' + name, 'reinstall');
  assert.equal(
    (await chat.plugins()).items.some((i) => i.manifest.id === name),
    true,
  );
  await chat.uninstallPluginFromChat(conversationId, 'hh uninstall ' + name, 'chat-uninstall');
  assert.equal(
    (await chat.plugins()).items.some((i) => i.manifest.id === name),
    false,
  );
});
