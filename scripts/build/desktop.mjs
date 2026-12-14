import { spawnSync } from 'node:child_process';
import { basename, dirname, join, resolve } from 'node:path';
import { lstat, mkdir, mkdtemp, rename, rm } from 'node:fs/promises';
import { root, pnpmCommand } from '../dev/workspaces.mjs';

const windows = process.platform === 'win32';
const destination = resolve(
  process.argv[2] ??
    join(root, '.runtime/products', windows ? 'windows-desktop' : 'hi harness Desktop.app'),
);
const identity = process.argv[3] ?? '-';
if (!windows && (process.platform !== 'darwin' || !destination.endsWith('.app')))
  throw Error('Desktop requires macOS and an .app destination');
const run = (program, args) => {
  if (program === 'pnpm') [program, args] = pnpmCommand(args);
  const result = spawnSync(program, args, { cwd: root, stdio: 'inherit' });
  if (result.status !== 0) throw result.error ?? new Error(program + ' failed: ' + result.status);
};
await mkdir(dirname(destination), { recursive: true });
const current = await lstat(destination).catch((error) => {
  if (error.code !== 'ENOENT') throw error;
});
if (current && windows) {
  if (
    !current.isDirectory() ||
    !(await lstat(join(destination, '.hh-desktop-product')).catch(() => null))?.isFile()
  )
    throw new Error('Destination already exists and is not a Desktop build: ' + destination);
} else if (current) {
  const { distribution } = await import('../dev/distribution.mjs');
  const { macOSAppIdentity } = await import('./macos-distribution.mjs');
  const clientId = macOSAppIdentity(distribution.package, false).bundleIdentifier + '.client';
  const id = spawnSync(
    '/usr/bin/plutil',
    ['-extract', 'CFBundleIdentifier', 'raw', join(destination, 'Contents/Info.plist')],
    { encoding: 'utf8' },
  );
  if (!current.isDirectory() || id.status !== 0 || id.stdout.trim() !== clientId)
    throw Error('Destination already exists and is not a standalone Desktop build: ' + destination);
}
const stage = await mkdtemp(join(dirname(destination), '.hh-desktop-'));
const app = join(stage, basename(destination));
const backup = join(stage, 'previous');
try {
  run('pnpm', ['exec', 'tsc', '-b', 'apps/desktop']);
  run(process.execPath, ['scripts/build/desktop-assets.mjs']);
  const web = join(stage, 'web');
  run('pnpm', ['--filter', '@hi-harness/desktop', 'build:web', '--outDir', web]);
  if (windows) {
    const { buildWindowsDesktop } = await import('./windows-desktop.mjs');
    await buildWindowsDesktop(app, web);
  } else {
    run(process.execPath, [
      'scripts/build/macos-collector.mjs',
      app,
      identity,
      identity === '-' ? '--development' : '--release',
      process.argv[4] === '--with-local-host' ? '--combined' : '--client',
      web,
    ]);
  }
  if (current) await rename(destination, backup);
  try {
    await rename(app, destination);
  } catch (error) {
    if (current) await rename(backup, destination);
    throw error;
  }
  await rm(backup, { recursive: true, force: true });
  console.info('Desktop product: ' + destination);
} finally {
  // Keep any backup if restoration failed.
  if (
    !(await lstat(backup).catch((error) => {
      if (error.code !== 'ENOENT') throw error;
    }))
  )
    await rm(stage, { recursive: true, force: true });
}
