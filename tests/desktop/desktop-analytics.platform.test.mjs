import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { cp, mkdir, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, relative } from 'node:path';
import { pathToFileURL } from 'node:url';
import { promisify } from 'node:util';
import test from 'node:test';
import { pnpmCommand, root } from '../../scripts/dev/workspaces.mjs';
import { distribution } from '../../scripts/dev/distribution.mjs';

const chrome =
  process.env.CHROME_BIN ??
  (process.platform === 'darwin'
    ? '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome'
    : 'google-chrome');

// Run the production entry and the installed SDK. Replace the native service and capture XHR locally.
function exerciseDesktop(publicBuild) {
  const requests = [];
  const errors = [];
  window.addEventListener('error', (e) => errors.push(e.message));
  window.addEventListener('unhandledrejection', (e) => errors.push(String(e.reason)));
  XMLHttpRequest.prototype.open = function (method, url) {
    this.destination = { method, url };
  };
  XMLHttpRequest.prototype.setRequestHeader = () => {};
  XMLHttpRequest.prototype.send = function (body) {
    requests.push({ ...this.destination, ...JSON.parse(new URLSearchParams(body).get('data')) });
  };
  const chat = {
    conversationId: 'private-conversation',
    profileId: 'pi',
    kind: 'pi',
    purpose: 'main',
    model: { id: 'private-model' },
    messages: [],
    events: [],
    runs: [],
    status: 'succeeded',
    canSend: true,
  };
  let sent = 0;
  async function postMessage({ method, path }) {
    if (method === 'reportMonitoring') errors.push(arguments[0].message);
    if (method === 'account')
      return {
        revision: 'private-revision',
        session: {
          account: {
            tenantId: 'private-tenant',
            accountId: 'private-account',
            displayName: 'private-name',
          },
          agent: { agentId: 'private-agent', name: 'private-bot' },
        },
      };
    if (method !== 'chatRequest') throw new Error('unavailable');
    if (path === '/v1/goals-tasks/version') return { goalsVersion: '1', tasksVersion: '1' };
    if (path === '/v1/chat/conversations/main') return { ...chat, runtimeProfileId: 'pi' };
    if (path.startsWith('/v1/chat/conversations/private-conversation')) {
      if (path.endsWith('/messages')) sent++;
      return chat;
    }
    if (path.startsWith('/v1/runtime-profiles?'))
      return [{ profileId: 'pi', kind: 'pi', availability: 'ready' }];
    if (path.endsWith('/models')) return [];
    if (path.startsWith('/v1/goals?') || path.startsWith('/v1/plugins/ui?')) return { items: [] };
    throw new Error('unavailable');
  }
  window.webkit = { messageHandlers: { hh: { postMessage } } };
  const wait = () => new Promise((resolve) => setTimeout(resolve, 25));
  async function until(check) {
    for (let i = 0; i < 100; i++) {
      if (check()) return;
      await wait();
    }
    throw new Error('Waiting for ' + check + ' ' + document.body.innerText.slice(0, 260));
  }
  async function check() {
    await until(() => document.querySelector('.reference-composer[contenteditable=true]'));
    const input = document.querySelector('.reference-composer');
    const enter = () =>
      input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
    enter();
    input.focus();
    input.textContent = 'private-query';
    input.dispatchEvent(new InputEvent('input', { bubbles: true }));
    await wait();
    enter();
    await until(() => sent === 1);
    if (!publicBuild) {
      await wait();
      return {
        sent,
        requests,
        errors,
        events: window.events,
        launch: localStorage.getItem('hh.analytics.launch'),
      };
    }
    for (const page of ['goals', 'about', 'chat']) {
      location.hash = page;
      await until(() => requests.at(-1)?.properties.page_name === page);
    }
    document.dispatchEvent(new Event('visibilitychange'));
    await wait();
    return { sent, requests };
  }
  check().then(
    (value) => (document.querySelector('#result').textContent = JSON.stringify(value)),
    (error) =>
      (document.querySelector('#result').textContent = JSON.stringify({
        error: String(error),
        errors,
        requests,
      })),
  );
}

async function desktopFixture(dir, web, publicBuild) {
  const page = join(web, 'index.html');
  const html = await readFile(page, 'utf8');
  await writeFile(
    join(web, 'fixture.js'),
    '(' + exerciseDesktop.toString() + ')(' + publicBuild + ');',
  );
  return async (launch) => {
    await writeFile(
      page,
      html
        .replace(
          '<head>',
          '<head><meta http-equiv="Content-Security-Policy" content="connect-src \'none\'"><meta name="hh-launch-id" content="' +
            launch +
            '"><script src="./fixture.js"></script>',
        )
        .replace('<body>', '<body><pre id="result"></pre>'),
    );
    const { stdout } = await promisify(execFile)(
      chrome,
      [
        '--headless',
        '--disable-gpu',
        '--disable-background-networking',
        '--no-first-run',
        '--allow-file-access-from-files',
        '--user-data-dir=' + join(dir, 'profile'),
        '--virtual-time-budget=10000',
        '--dump-dom',
        pathToFileURL(page).href + '?utm_source=private-source',
      ],
      { timeout: 60000, maxBuffer: 4 * 1024 * 1024 },
    );
    const result = JSON.parse(stdout.match(/<pre id="result">([\s\S]*?)<\/pre>/)?.[1] || '{}');
    assert.equal(result.sent, 1, JSON.stringify(result));
    return result;
  };
}

test(
  'public desktop reports anonymous opens, actual screen transitions and manual queries',
  {
    skip: distribution.package !== '@hi-harness/distribution-public',
  },
  async (t) => {
    const dir = await mkdtemp(join(tmpdir(), 'hh-analytics-'));
    t.after(() => rm(dir, { recursive: true, force: true }));
    const web = join(dir, 'web');
    await cp('apps/desktop/dist/web', web, { recursive: true });
    const launchApp = await desktopFixture(dir, web, true);
    const run = async (launch) => {
      const result = await launchApp(launch);
      const token = 'cbca1c235156ad65cb571dd9e78d7c42';
      const { requests } = result;
      assert.doesNotMatch(
        JSON.stringify(requests),
        /private-|\$current_url|\$referrer|\$user_id|result_count/,
      );
      for (const { method, url, properties } of requests) {
        const target = new URL(url);
        assert.equal(target.origin + target.pathname, 'https://api-eu.mixpanel.com/track/');
        assert.equal(method, 'POST');
        assert.equal(target.searchParams.get('ip'), '0');
        assert.equal(properties.token, token);
        assert.equal(properties.app_platform, 'desktop');
        assert.ok(properties.$device_id);
        assert.equal(properties.distinct_id, requests[0].properties.distinct_id);
      }
      return requests;
    };
    try {
      const first = await run('launch-a');
      assert.deepEqual(
        first.map(({ event, properties: p }) => [event, p.page_name, p.query_type]),
        [
          ['app_opened', undefined, undefined],
          ['screen_viewed', 'chat', undefined],
          ['query_sent', 'chat', 'message'],
          ['screen_viewed', 'goals', undefined],
          ['screen_viewed', 'about', undefined],
          ['screen_viewed', 'chat', undefined],
        ],
      );
      for (const { event, properties } of first) {
        if (event === 'query_sent') continue;
        assert.equal(properties.session_id, 'launch-a');
        assert.equal(properties.device_type, 'desktop');
      }
      const reloaded = await run('launch-a');
      assert.equal(reloaded.filter(({ event }) => event === 'app_opened').length, 0);
      const relaunched = await run('launch-b');
      assert.equal(relaunched[0].event, 'app_opened');
      assert.equal(relaunched[0].properties.session_id, 'launch-b');
      assert.equal(relaunched[0].properties.distinct_id, first[0].properties.distinct_id);
    } catch (error) {
      if (error.code !== 'ENOENT') throw error;
      t.skip('Chrome is unavailable');
    }
  },
);

test('a distribution can replace or omit desktop analytics without the public SDK', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'hh-analytics-edition-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const file = join(dir, 'distribution.json');
  await writeFile(
    file,
    JSON.stringify({
      package: '@hi-harness/distribution-fixture',
      directory: relative(root, dir),
      desktopConfigDirectory: 'distributions/public/config',
    }),
  );
  await mkdir(join(dir, 'src'));
  await writeFile(
    join(dir, 'src/analytics.ts'),
    `
    export async function createDesktopAnalytics(context) {
      const events = window.events = [context];
      return {
        onAppOpened() { events.push('open'); },
        async onScreenViewed(page) { events.push(page); throw new Error('fixture failure'); },
        onQuerySent(query) { events.push(query); },
      };
    }
  `,
  );
  for (const enabled of [false, true]) {
    const web = join(dir, enabled ? 'local' : 'disabled');
    const hhDesktopAnalytics = enabled ? { entry: './src/analytics.ts' } : undefined;
    await writeFile(join(dir, 'package.json'), JSON.stringify({ hhDesktopAnalytics }));
    const [command, args] = pnpmCommand([
      '--filter',
      '@hi-harness/desktop',
      'build:web',
      '--outDir',
      web,
    ]);
    await promisify(execFile)(command, args, {
      env: { ...process.env, HH_DISTRIBUTION_FILE: file },
    });
    const assets = join(web, 'assets');
    for (const name of await readdir(assets)) {
      if (!name.endsWith('.js')) continue;
      const source = await readFile(join(assets, name), 'utf8');
      assert.equal(
        /mixpanel-core|mixpanel-browser|mixpanel\.com|cbca1c235156ad65cb571dd9e78d7c42|app_opened|screen_viewed|query_sent/i.test(
          source,
        ),
        false,
        name,
      );
    }
    const run = await desktopFixture(dir, web, false);
    let result;
    try {
      result = await run('local-launch');
    } catch (error) {
      if (error.code !== 'ENOENT') throw error;
      return t.skip('Chrome is unavailable');
    }
    assert.deepEqual(result.requests, []);
    assert.deepEqual(result.errors, []);
    assert.equal(result.launch, enabled ? 'local-launch' : null);
    assert.deepEqual(
      result.events,
      enabled
        ? [
            { platform: 'desktop', sessionId: 'local-launch' },
            'open',
            'chat',
            { page: 'chat', type: 'message' },
          ]
        : undefined,
    );
  }
});
