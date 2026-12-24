import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { promisify } from 'node:util';
import test from 'node:test';
import { build } from 'esbuild';

const exec = promisify(execFile);
const chrome =
  process.env.CHROME_BIN ??
  (process.platform === 'darwin'
    ? '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome'
    : 'google-chrome');

test('desktop Tasks, Runtime, and Skills resolve product copy in the active app language', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'hh-locale-switch-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  await build({
    entryPoints: ['apps/desktop/dev/locale-switch-acceptance.jsx'],
    bundle: true,
    format: 'esm',
    outfile: join(dir, 'check.js'),
    jsx: 'automatic',
    loader: { '.svg': 'dataurl' },
    define: {
      'process.env.NODE_ENV': '"development"',
      __HH_DEFAULT_PET__: await readFile('apps/desktop/public/hh-default-pet/pet.json', 'utf8'),
    },
  });
  await writeFile(
    join(dir, 'index.html'),
    `<!doctype html><meta charset="utf-8">
<div id="root"></div><pre id="result"></pre><script>
localStorage.setItem('hh.desktop.language', 'zh-CN');
onerror = message => { document.querySelector('#result').textContent = message };
onunhandledrejection = e => { document.querySelector('#result').textContent = String(e.reason) };
</script><script type="module" src="check.js"></script>`,
  );
  for (const [screen, mode] of [
    ['tasks', 'empty'],
    ['tasks', 'data'],
    ['tasks', 'edit'],
    ['runs', 'completion'],
    ['tasks', 'toast'],
    ['tasks', 'confirmation'],
    ['runtime', 'error'],
    ['runtime', 'antigravity'],
    ['runtime', 'claude-code'],
    ['onboarding', 'claude-code'],
    ['chat', 'antigravity'],
    ['runtime', 'opencode-missing'],
    ['runtime', 'opencode-unsupported'],
    ['runtime', 'opencode-acp'],
    ['runtime', 'opencode-acp-login'],
    ['runtime', 'opencode-acp-retry'],
    ['runtime', 'opencode-http'],
    ['opencode-chat', 'selection'],
    ['runtime', 'acp'],
    ['runtime', 'acp-member'],
    ['runtime', 'acp-profiles'],
    ['runtime', 'acp-setup'],
    ['runtime', 'acp-setup-remote'],
    ['preview', 'main'],
    ['references', 'main'],
    ['references', 'history'],
    ['skills', 'skills'],
    ['skills', 'search'],
  ]) {
    await t.test(`${screen} (${mode})`, async (scenario) => {
      try {
        const { stdout } = await exec(
          chrome,
          [
            '--headless',
            '--disable-gpu',
            '--disable-background-networking',
            '--no-first-run',
            '--allow-file-access-from-files',
            '--user-data-dir=' + join(dir, 'profile-' + screen + '-' + mode),
            '--virtual-time-budget=12000',
            '--dump-dom',
            pathToFileURL(join(dir, 'index.html')).href + `?verify&screen=${screen}&case=${mode}`,
          ],
          { timeout: 60000 },
        );
        const result = stdout.match(/<pre id="result">([\s\S]*?)<\/pre>/)?.[1];
        assert.match(
          stdout.match(/<body[^>]*>/)?.[0] ?? '',
          /data-verification="passed"/,
          result || stdout.slice(-1500),
        );
      } catch (error) {
        if (error.code !== 'ENOENT') throw error;
        scenario.skip('Chrome is unavailable');
      }
    });
  }
});
