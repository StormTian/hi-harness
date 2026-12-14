import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { once } from 'node:events';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import test from 'node:test';
import { build } from 'esbuild';

const exec = promisify(execFile);
const chrome =
  process.env.CHROME_BIN ??
  (process.platform === 'darwin'
    ? '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome'
    : 'google-chrome');

test('DingTalk can reauthorize a saved account before its recorded expiry and reconnect', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'hh-dingtalk-authorization-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const { outputFiles } = await build({
    entryPoints: ['apps/desktop/dev/dingtalk-authorization-acceptance.jsx'],
    bundle: true,
    format: 'esm',
    outfile: 'check.js',
    write: false,
    jsx: 'automatic',
    define: {
      'process.env.NODE_ENV': '"development"',
      __HH_DEFAULT_PET__: await readFile('apps/desktop/public/hh-default-pet/pet.json', 'utf8'),
    },
  });
  const modules = new Map([
    ['/check.js', outputFiles.find((file) => file.path.endsWith('check.js')).contents],
  ]);
  for (const asset of ['index.js', 'accounts.js'])
    modules.set(
      '/hh-plugins/fixture/dingtalk-settings/0.0.1/fixture/' + asset,
      await readFile('plugins/channels/dingtalk/ui/' + asset),
    );
  const server = createServer((request, response) => {
    if (request.url === '/') {
      response.setHeader('Content-Type', 'text/html; charset=utf-8');
      response.end(`<!doctype html><meta charset="utf-8"><div id="root"></div><pre id="failure"></pre>
<script>
onerror = message => { document.querySelector('#failure').textContent = message };
onunhandledrejection = event => { document.querySelector('#failure').textContent = String(event.reason) };
</script><script type="module" src="/check.js"></script>`);
    } else if (modules.has(request.url)) {
      response.setHeader('Content-Type', 'text/javascript; charset=utf-8');
      response.end(modules.get(request.url));
    } else {
      response.writeHead(404).end();
    }
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => new Promise((resolve) => server.close(resolve)));
  try {
    const { stdout } = await exec(
      chrome,
      [
        '--headless',
        '--disable-gpu',
        '--disable-background-networking',
        '--no-first-run',
        '--user-data-dir=' + join(dir, 'profile'),
        '--virtual-time-budget=20000',
        '--dump-dom',
        `http://127.0.0.1:${server.address().port}/`,
      ],
      { timeout: 60000 },
    );
    assert.ok(
      stdout.includes('data-verification="passed"'),
      stdout.match(/<pre id="failure">(.*?)<\/pre>/s)?.[1] || stdout,
    );
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
    t.skip('Chrome is unavailable');
  }
});
