import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import { cp, mkdir, readFile, readdir, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { join } from 'node:path';
import test from 'node:test';
import { promisify } from 'node:util';
import { composePluginUi } from '@hi-harness/plugin-sdk/browser';
import {
  pluginInstallCommand,
  pluginPackageSpec,
  pluginUpdateCommand,
} from '@hi-harness/contracts';
import { runtime, token, other } from '../support/npm-runtime.mjs';
import {
  installPluginPackage,
  latestPluginVersion,
} from '../../apps/runtime-service/dist/install/harness-tools.js';
import { testDirectory } from '../support/test-directory.mjs';

const exec = promisify(execFile);
const fixture = new URL('../fixtures/clock/', import.meta.url);
const spec = '@example/clock';
const version = '1.2.3';
const installPath = '/v1/plugins/install';
const tool = {
  name: 'the_time',
  description: 'Read fixture time',
  inputSchema: { type: 'object' },
};
const metadata = (name) => ({
  name,
  version,
  type: 'module',
  scripts: { postinstall: 'node -e "process.exit(1)"' },
  hhPlugin: { kind: 'extension', entry: 'index.js' },
});
function extension(id, fail = false) {
  return `export default {
    manifest:{id:${JSON.stringify(id)},version:'1.0.0',contractVersion:1,kind:'extension',implementation:'implemented',capabilities:['tools:register','http:register']},
    async create(ctx) {
      ctx.http.register({method:'GET',path:'/status',async handle(){return {body:ctx.request.scope}}});
      ctx.tools.register(${JSON.stringify(tool)}, async call=>({value:call.input.value,agent:ctx.request.scope.agentId}));
      return {async start(){if(${fail}) throw Error("internal failure");},async stop(){}};
    }
  };`;
}

async function registry(t, releases = [version]) {
  const root = await testDirectory('hh-npm-registry-');
  await cp(fixture, join(root, 'package'), { recursive: true });
  const pkg = JSON.parse(await readFile(new URL('package.json', fixture), 'utf8'));
  const code = await readFile(new URL('index.js', fixture), 'utf8');
  // A failing postinstall proves that npm lifecycle scripts stay disabled.
  pkg.scripts = metadata(spec).scripts;
  const archives = new Map();
  for (const release of releases) {
    await writeFile(
      join(root, 'package/package.json'),
      JSON.stringify({ ...pkg, version: release }),
    );
    await writeFile(
      join(root, 'package/index.js'),
      code
        .replace(version, release)
        .replace('now: Date.now()', 'now: Date.now(),release:' + JSON.stringify(release)),
    );
    await exec('tar', ['-czf', 'clock.tgz', 'package'], { cwd: root });
    archives.set(release, await readFile(join(root, 'clock.tgz')));
  }
  const latest = releases.at(-1);
  const server = createServer((req, res) => {
    const path = decodeURIComponent(req.url);
    const versions = {};
    for (const [release, archive] of archives) {
      const file = release + '.tgz';
      if (path === '/' + file) return res.end(archive);
      versions[release] = {
        ...pkg,
        version: release,
        dist: {
          tarball: url + file,
          integrity: 'sha512-' + createHash('sha512').update(archive).digest('base64'),
        },
      };
    }
    res.setHeader('Content-Type', 'application/json');
    if (path === '/' + spec + '/latest') return res.end(JSON.stringify(versions[latest]));
    if (path !== '/' + spec) return res.writeHead(404).end('{}');
    res.end(JSON.stringify({ name: spec, 'dist-tags': { latest }, versions }));
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const url = 'http://127.0.0.1:' + server.address().port + '/';
  t.after(() => server.close());
  return url;
}

async function updateCli(url, ...args) {
  const { stdout } = await exec(
    process.execPath,
    ['packages/client-sdk/dist/cli.js', 'update', ...args],
    { env: { ...process.env, HH_URL: url, HH_API_TOKEN: token, HH_AGENT_ID: 'default' } },
  );
  return JSON.parse(stdout);
}

test('only explicit package commands with a registry name and optional exact version match', () => {
  for (const text of [
    'hh install ' + spec,
    '帮我安装插件 ' + spec,
    '请安装 npm 插件 ' + spec,
    'install plugin ' + spec,
  ])
    assert.equal(pluginInstallCommand(text), spec);
  for (const name of [
    '--global',
    '../clock',
    'file:clock',
    'git+ssh://example.com/a',
    'clock@latest',
    'x@npm:clock',
    'x;echo',
    'pkg --force',
    '@scope/../file',
    'https://example.test/plugin.tgz',
  ])
    assert.equal(pluginPackageSpec(name), undefined);
  for (const text of [
    'explain hh install foo',
    '> hh install foo',
    'hh install a\nhh install b',
    'do not install plugin foo',
  ])
    assert.equal(pluginInstallCommand(text), undefined);
});

test('a real npm install enables a plugin in an initialized Runtime, persists it and keeps the existing tool catalog usable', async (t) => {
  const url = await registry(t);
  const installs = [];
  const f = await runtime(t, async (name, target) => {
    installs.push(name);
    await installPluginPackage(name, target, url);
  });
  const chat = f.chat();
  const definitions = () =>
    f
      .gateway()
      .request('GET', '/v1/runtime-extension')
      .then((d) => d.tools.map((v) => v.name));
  const page = async (client = chat) =>
    (await client.pluginUi('desktop')).items.find((item) => item.pluginId === 'test-clock');
  const asset = (item, file, credential = token) =>
    fetch(
      f.url +
        '/v1/plugins/test-clock/assets/' +
        item.version +
        '/' +
        item.activationId +
        '/' +
        file,
      { headers: { authorization: 'Bearer ' + credential } },
    );
  assert.equal(await page(), undefined);
  const before = await definitions();
  assert.ok(before.includes('plugins_execute') && before.includes('plugins_discover'));
  assert.deepEqual((await f.invoke('plugins_discover', {})).output, []);
  const { stdout } = await exec(
    process.execPath,
    ['packages/client-sdk/dist/cli.js', 'install', spec + '@' + version],
    { env: { ...process.env, HH_URL: f.url, HH_API_TOKEN: token, HH_AGENT_ID: 'default' } },
  );
  assert.deepEqual(JSON.parse(stdout), {
    name: spec,
    version,
    pluginId: 'test-clock',
    state: 'enabled',
  });
  assert.deepEqual(await definitions(), before);
  assert.deepEqual((await f.invoke('plugins_discover', {})).output, [
    { pluginId: 'test-clock', ...tool },
  ]);
  const call = () =>
    f.invoke('plugins_execute', {
      pluginId: 'test-clock',
      name: tool.name,
      arguments: { value: 42 },
    });
  assert.deepEqual((await call()).output, { agent: 'default', value: 42 });
  const status = await chat.pluginRequest('test-clock', 'GET', '/status');
  assert.equal(status.accountId, 'owner');
  assert.equal(status.agentId, 'default');
  assert.ok(Number.isSafeInteger(status.now));
  const item = await page();
  assert.equal(item.definition.entry, 'index.js');
  for (const [locale, label] of [
    ['en', 'Test clock'],
    ['zh-CN', '测试时钟'],
  ]) {
    const pages = composePluginUi('app.navigation', 'page', [], [item], locale);
    assert.equal(pages.items[0].label, label);
  }
  for (const file of ['index.js', 'style.css']) {
    const response = await asset(item, file);
    assert.equal(response.status, 200);
    assert.equal(await response.text(), await readFile(new URL('ui/' + file, fixture), 'utf8'));
  }
  assert.equal((await asset(item, 'package.json')).status, 404);
  assert.equal((await asset(item, 'index.js', other)).status, 404);
  assert.equal(await page(f.chat(other)), undefined);
  assert.equal(
    (await chat.pluginCatalog()).find((item) => item.manifest.id === 'test-clock').installation
      .state,
    'loaded',
  );
  assert.ok(
    !(await f.chat(other).pluginCatalog()).some((item) => item.manifest.id === 'test-clock'),
  );
  const agent = await f.gateway().createAgent('Other');
  assert.ok(
    !(await f.chat(token, agent.agentId).plugins()).items.some(
      (item) => item.manifest.id === 'test-clock',
    ),
  );
  await chat.installPlugin(spec);
  await f.restart();
  assert.deepEqual((await call()).output, { agent: 'default', value: 42 });
  const restored = await page();
  assert.equal((await asset(restored, 'index.js')).status, 200);
  assert.equal((await asset(item, 'index.js')).status, 404);
  await chat.setPluginEnabled('test-clock', false);
  assert.equal(await page(), undefined);
  assert.equal((await asset(restored, 'index.js')).status, 404);
  assert.deepEqual((await f.invoke('plugins_discover', {})).output, []);
  await f.restart();
  assert.deepEqual((await f.invoke('plugins_discover', {})).output, []);
  await chat.installPlugin(spec);
  assert.deepEqual((await call()).output, { agent: 'default', value: 42 });
  assert.deepEqual(installs, [spec + '@' + version]);
  const reenabled = await page();
  assert.notEqual(reenabled.activationId, restored.activationId);
  const [directory] = await readdir(join(f.root, 'plugins/npm'));
  await writeFile(
    join(f.root, 'plugins/npm', directory, 'node_modules', spec, 'ui/style.css'),
    'tampered',
  );
  assert.equal((await asset(reenabled, 'style.css')).status, 503);
});

test('chat installation records the user command and receipt without dispatching a model, scopes authorization and rolls back failures', async (t) => {
  const calls = [];
  const f = await runtime(t, async (name, target) => {
    calls.push(name);
    const dir = join(target, 'node_modules', name);
    await mkdir(dir, { recursive: true });
    await writeFile(join(dir, 'package.json'), JSON.stringify(metadata(name)));
    await writeFile(
      join(dir, 'index.js'),
      extension(name === 'broken' ? 'broken' : 'test-clock', name === 'broken'),
    );
  });
  const chat = f.chat();
  await assert.rejects(f.chat(other).installPlugin('clock'), { status: 403 });
  await assert.rejects(chat.installPlugin('file:clock'), { status: 400 });
  await assert.rejects(f.gateway().request('POST', installPath, { spec: 'clock', path: 'file' }), {
    status: 400,
  });
  const { conversationId } = await chat.mainConversation();
  await assert.rejects(
    chat.installPluginFromChat(conversationId, 'Explain hh install clock', 'bad'),
    { status: 400 },
  );
  assert.deepEqual(calls, []);
  const submit = () => chat.installPluginFromChat(conversationId, '帮我安装插件 clock', 'first');
  const result = await submit();
  assert.equal(
    result.messages.find((m) => m.clientMessageId === 'first').text,
    '帮我安装插件 clock',
  );
  assert.match(result.messages.at(-1).text, /clock@1\.2\.3/);
  assert.equal(result.runs?.length ?? 0, 0);
  await submit();
  await Promise.all([chat.installPlugin('clock'), chat.installPlugin('clock')]);
  assert.deepEqual(calls, ['clock']);
  // A custom installer without its own version lookup must never query public npm.
  await assert.rejects(chat.updatePlugins({ checkOnly: true }), { status: 501 });
  await assert.rejects(chat.installPlugin('duplicate'), { status: 409 });
  await assert.rejects(chat.installPlugin('broken'), { status: 503 });
  assert.ok(!(await chat.pluginCatalog()).some((item) => item.manifest.id === 'broken'));
  assert.equal((await readdir(join(f.root, 'plugins/npm'))).length, 1);
  assert.equal((await chat.pluginRequest('test-clock', 'GET', '/status')).accountId, 'owner');
});

test('invalid clock assets or a replacement contribution fail before publishing the plugin', async (t) => {
  let corrupt = true;
  const f = await runtime(t, async (name, target) => {
    const dir = join(target, 'node_modules', name);
    await cp(fixture, dir, { recursive: true });
    if (corrupt) {
      await writeFile(join(dir, 'ui/index.js'), 'tampered');
    } else {
      const pkg = JSON.parse(await readFile(join(dir, 'package.json'), 'utf8'));
      Object.assign(pkg.hhPlugin.ui.contributions[0], { mode: 'replace', replaces: 'connections' });
      await writeFile(join(dir, 'package.json'), JSON.stringify(pkg));
    }
  });
  const chat = f.chat();
  await assert.rejects(chat.installPlugin(spec), { status: 400 });
  corrupt = false;
  await assert.rejects(chat.installPlugin(spec), { status: 400 });
  assert.deepEqual(await readdir(join(f.root, 'plugins/npm')), []);
  assert.ok(!(await chat.pluginUi('desktop')).items.some((i) => i.pluginId === 'test-clock'));
});

test('update only recognizes direct commands for installed names, with an optional check flag', () => {
  assert.deepEqual(pluginUpdateCommand('hh update'), {});
  assert.deepEqual(pluginUpdateCommand('hh update --check'), { checkOnly: true });
  assert.deepEqual(pluginUpdateCommand('hh update ' + spec + ' --check'), {
    name: spec,
    checkOnly: true,
  });
  assert.deepEqual(pluginUpdateCommand('hh update --check ' + spec), {
    name: spec,
    checkOnly: true,
  });
  for (const text of [
    'explain hh update',
    '> hh update',
    'hh update a b',
    'hh update --force',
    'hh update --check --check',
    'hh update clock@1.2.3',
    'hh update file:clock',
    'hh update https://example.test',
    'hh update\nhh update x',
  ]) {
    assert.equal(pluginUpdateCommand(text), undefined);
  }
});

test('CLI checks and hot-updates the clock from a real npm registry without reinstalling current versions', async (t) => {
  const latest = '1.10.0';
  const url = await registry(t, [version, latest]);
  const installs = [];
  const f = await runtime(
    t,
    async (name, target) => {
      installs.push(name);
      await installPluginPackage(name, target, url);
    },
    (name) => latestPluginVersion(name, url),
  );
  const chat = f.chat();
  const cli = (...args) => updateCli(f.url, ...args);
  const page = async () =>
    (await chat.pluginUi('desktop')).items.find((item) => item.pluginId === 'test-clock');
  const asset = async (item) =>
    fetch(
      f.url +
        '/v1/plugins/test-clock/assets/' +
        item.version +
        '/' +
        item.activationId +
        '/index.js',
      { headers: { authorization: 'Bearer ' + token } },
    );
  const status = async () => (await chat.pluginRequest('test-clock', 'GET', '/status')).release;
  assert.deepEqual(await chat.updatePlugins(), []);
  await chat.installPlugin(spec + '@' + version);
  const before = await page();
  const expected = {
    name: spec,
    pluginId: 'test-clock',
    currentVersion: version,
    latestVersion: latest,
  };
  assert.deepEqual(await cli('--check'), [{ ...expected, status: 'available' }]);
  assert.equal(await status(), version);
  assert.equal((await page()).activationId, before.activationId);
  assert.deepEqual(installs, [spec + '@' + version]);
  const { conversationId } = await chat.mainConversation();
  const preview = await chat.updatePluginsFromChat(
    conversationId,
    'hh update ' + spec + ' --check',
    'preview',
  );
  assert.match(preview.messages.at(-1).text, /1\.2\.3 → 1\.10\.0/);
  assert.equal(preview.runs?.length ?? 0, 0);
  assert.deepEqual(await cli(spec), [{ ...expected, status: 'updated' }]);
  assert.equal(await status(), latest);
  assert.equal((await asset(before)).status, 404);
  const after = await page();
  assert.equal(after.version, latest);
  assert.notEqual(after.activationId, before.activationId);
  assert.equal((await asset(after)).status, 200);
  assert.equal((await readdir(join(f.root, 'plugins/npm'))).length, 1);
  assert.deepEqual(await cli(), [{ ...expected, currentVersion: latest, status: 'current' }]);
  assert.deepEqual(installs, [spec + '@' + version, spec + '@' + latest]);
  await f.restart();
  assert.equal(await status(), latest);
  assert.equal((await page()).version, latest);
  assert.deepEqual(installs, [spec + '@' + version, spec + '@' + latest]);
});

test('updates respect scope, skip downgrades, preserve disabled configuration and isolate failures', async (t) => {
  const latest = new Map([
    ['broken', '2.0.0'],
    ['clock', '1.0.1'],
    ['offline', 'invalid'],
    ['renamed', '1.5.0'],
  ]);
  const installs = [],
    checks = [];
  const f = await runtime(
    t,
    async (request, target) => {
      installs.push(request);
      const { name, version: release = '1.0.0' } = pluginPackageSpec(request);
      const dir = join(target, 'node_modules', name);
      await mkdir(dir, { recursive: true });
      await writeFile(
        join(dir, 'package.json'),
        JSON.stringify({ ...metadata(name), version: release }),
      );
      const id = name === 'renamed' && release === '1.5.0' ? 'different' : name;
      const code = extension(id, name === 'broken' && release === '2.0.0')
        .replace("version:'1.0.0'", "version:'" + release + "'")
        .replace(
          'body:ctx.request.scope',
          'body:{config:ctx.config,release:' + JSON.stringify(release) + '}',
        );
      await writeFile(join(dir, 'index.js'), code);
    },
    async (name) => {
      checks.push(name);
      return latest.get(name);
    },
  );
  const chat = f.chat();
  for (const name of latest.keys()) await chat.installPlugin(name);
  await assert.rejects(f.chat(other).updatePlugins(), { status: 403 });
  const agent = await f.gateway().createAgent('Other');
  assert.deepEqual(await f.chat(token, agent.agentId).updatePlugins(), []);
  await assert.rejects(chat.updatePlugins({ name: 'unknown' }), { status: 404 });
  for (const input of [
    { name: 'clock@1.2.3' },
    { checkOnly: 'false' },
    { url: 'file:clock' },
    { name: '' },
    { name: null },
    { spec: 'clock' },
  ]) {
    await assert.rejects(f.gateway().request('POST', '/v1/plugins/update', input), { status: 400 });
  }
  const { conversationId } = await chat.mainConversation();
  await assert.rejects(chat.updatePluginsFromChat(conversationId, 'hh install clock', 'bad'), {
    status: 400,
  });
  assert.deepEqual(checks, []);
  await assert.rejects(updateCli(f.url, 'offline', '--check'), (error) => {
    assert.equal(error.code, 1);
    assert.deepEqual(JSON.parse(error.stdout), [
      {
        name: 'offline',
        pluginId: 'offline',
        currentVersion: '1.0.0',
        status: 'failed',
        error: 'check_failed',
      },
    ]);
    return true;
  });
  assert.deepEqual(checks, ['offline']);
  await chat.setPluginEnabled('clock', false);
  await chat.configurePlugin('clock', { format: 'utc' });
  const current = async (id) => chat.pluginRequest(id, 'GET', '/status');
  const results = await chat.updatePlugins();
  assert.deepEqual(
    results.map((item) => [item.name, item.status, item.error]),
    [
      ['broken', 'failed', 'update_failed'],
      ['clock', 'updated', undefined],
      ['offline', 'failed', 'check_failed'],
      ['renamed', 'failed', 'update_failed'],
    ],
  );
  assert.equal((await current('broken')).release, '1.0.0');
  assert.equal((await current('renamed')).release, '1.0.0');
  assert.equal((await readdir(join(f.root, 'plugins/npm'))).length, 4);
  await f.restart();
  assert.equal((await current('broken')).release, '1.0.0');
  const clock = (await chat.plugins()).items.find((v) => v.manifest.id === 'clock');
  assert.equal(clock.desiredEnabled, false);
  assert.deepEqual(clock.config, { format: 'utc' });
  await chat.setPluginEnabled('clock', true);
  assert.deepEqual(await current('clock'), { release: '1.0.1', config: { format: 'utc' } });
  latest.set('clock', '1.0.1-beta.1');
  const count = installs.length;
  assert.equal((await chat.updatePlugins({ name: 'clock' }))[0].status, 'current');
  assert.equal(installs.length, count);
  latest.set('clock', '1.0.2');
  const submit = () => chat.updatePluginsFromChat(conversationId, 'hh update clock', 'apply');
  const receipt = await submit();
  assert.match(receipt.messages.at(-1).text, /1\.0\.1 → 1\.0\.2/);
  await submit();
  assert.equal(installs.length, count + 1);
  assert.deepEqual(await current('clock'), { release: '1.0.2', config: { format: 'utc' } });
});
