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

test('goal workspaces preserve focus, drafts, progress and confirmation details across widths', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'hh-goal-focus-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  await build({
    entryPoints: ['apps/desktop/dev/goal-focus-acceptance.jsx'],
    bundle: true,
    format: 'iife',
    outfile: join(dir, 'check.js'),
    jsx: 'automatic',
    loader: { '.svg': 'dataurl', '.md': 'text' },
    define: {
      'import.meta.hot': 'undefined',
      'import.meta.env.DEV': 'false',
      __HH_DEFAULT_PET__: await readFile('apps/desktop/public/hh-default-pet/pet.json', 'utf8'),
      'process.env.NODE_ENV': '"development"',
    },
  });
  const page = join(dir, 'index.html');
  await writeFile(
    page,
    '<!doctype html><meta charset="utf-8"><link rel="stylesheet" href="check.css"><div id="root"></div><script>onerror = message => { document.body.textContent = message }; onunhandledrejection = e => { document.body.textContent = String(e.reason) }</script><script src="check.js"></script>',
  );
  try {
    for (const width of [640, 900, 1335]) {
      const { stdout } = await exec(
        chrome,
        [
          '--headless',
          '--disable-gpu',
          '--window-size=' + width + ',949',
          '--disable-background-networking',
          '--no-first-run',
          '--allow-file-access-from-files',
          '--user-data-dir=' + join(dir, 'profile'),
          '--virtual-time-budget=12000',
          '--dump-dom',
          pathToFileURL(page).href,
        ],
        { timeout: 60000 },
      );
      assert.match(stdout, /data-verification="passed"/);
    }
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
    t.skip('Chrome is unavailable');
  }
});
