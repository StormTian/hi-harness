import { build } from 'esbuild';
import { hhColors, hhMetrics } from '@hi-harness/design-tokens';
import { cp, lstat, mkdir, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { join, resolve } from 'node:path';
const root = fileURLToPath(new URL('.', import.meta.url));
const customOut = process.argv[2];
const out = customOut ? resolve(customOut) : join(root, 'dist');
const marker = join(out, '.hh-browser-extension-build');
if (customOut) {
  const previous = await lstat(out).catch((error) => {
    if (error.code !== 'ENOENT') throw error;
  });
  if (previous) {
    if (
      !previous.isDirectory() ||
      ((await readdir(out)).length && (await readFile(marker, 'utf8').catch(() => null)) !== '1\n')
    )
      throw Error('Destination is not a browser extension build: ' + out);
    await rm(out, { recursive: true, force: true });
  }
}
await mkdir(out, { recursive: true });
if (customOut) await writeFile(marker, '1\n');
// The panel, its embedded editor and the page's shadow root use the same desktop surfaces.
const palette = (suffix) =>
  ['app', 'ink', 'ink-selected', 'bubble', 'user']
    .map((key) => `--${key}: ${hhColors[key + suffix]};`)
    .join('\n');
const scope = ':root, :host > section';
const theme = `${scope} {
  ${palette('')}
  --composer-shadow: ${hhMetrics['hh-composer-shadow']};
  --message-radius: ${hhMetrics['hh-message-radius']};
  --message-corner: ${hhMetrics['hh-message-corner-radius']};
  --message-pad: ${hhMetrics['hh-message-padding-y']} ${hhMetrics['hh-message-padding-x']};
}
@media (prefers-color-scheme: dark) { ${scope} { ${palette('-dark')} } }
${await readFile(join(root, 'surfaces.css'), 'utf8')}`;
await writeFile(join(out, 'surfaces.css'), theme);
for (const obsolete of ['options.js', 'options.html'])
  await rm(join(out, obsolete), { force: true });
for (const file of [
  'manifest.json',
  '_locales',
  'panel.html',
  'editor.html',
  'commands.css',
  'editor.css',
  'ui.css',
])
  await cp(join(root, file), join(out, file), { recursive: true });
await mkdir(join(out, 'icons'), { recursive: true });
await cp(join(root, '../desktop/public/hh-app-icon.png'), join(out, 'icons/hi.png'));
const translations = {};
for (const [locale, key] of [
  ['en', 'en'],
  ['zh_CN', 'zh-CN'],
]) {
  const messages = JSON.parse(
    await readFile(join(root, '_locales', locale, 'messages.json'), 'utf8'),
  );
  translations[key] = Object.fromEntries(Object.entries(messages).map(([k, v]) => [k, v.message]));
}
await build({
  absWorkingDir: root,
  entryPoints: [
    'src/worker.js',
    'src/panel.js',
    'src/editor.js',
    'src/content.js',
    'src/selection-capture.js',
    'src/viewport.js',
    'src/extract.js',
  ],
  outdir: out,
  bundle: true,
  loader: { '.css': 'text' },
  target: 'chrome120',
  platform: 'browser',
  format: 'iife',
  legalComments: 'eof',
  define: { __HI_MESSAGES__: JSON.stringify(translations), __HI_SURFACES__: JSON.stringify(theme) },
});
