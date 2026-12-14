import { execFile, spawn } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { existsSync } from 'node:fs';
import { mkdir, readFile, realpath } from 'node:fs/promises';
import { createServer as createLock } from 'node:net';
import { join, resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { promisify } from 'node:util';
import { fileURLToPath } from 'node:url';
import { createServer } from 'vite';
import {
  desktopConfigRoot,
  distribution,
  distributionRoot,
} from '../../../scripts/dev/distribution.mjs';
import { buildBundledChromeExtension } from '../../../scripts/build/browser-extension.mjs';

import {
  createRestartLoop,
  dependencyDirectories,
  handleShutdown,
  buildRuntime,
  runtimeSource,
  watchSources,
} from '../../../scripts/dev/watch.mjs';
import { waitForReady } from './windows-ready.mjs';

if (process.platform !== 'win32' || process.arch !== 'x64')
  throw new Error('Windows 11 x64 is required.');

const desktop = fileURLToPath(new URL('../', import.meta.url));
const root = resolve(desktop, '../..');
const project = join(desktop, 'native-windows/HH.Desktop.Windows');
const executable = join(
  project,
  'bin/Debug/net10.0-windows10.0.19041.0/win-x64/HH.Desktop.Windows.exe',
);

function start(command, args, piped = false) {
  const child = spawn(command, args, {
    cwd: root,
    stdio: [piped ? 'pipe' : 'ignore', 'inherit', 'inherit'],
  });
  const done = once(child, 'close').then(([code]) => code ?? 1);
  // 退出可能早于首次读取就绪文件；由调用方统一处理。
  void done.catch(() => {});
  return { child, done };
}
async function run(command, args) {
  const code = await start(command, args).done;
  if (code !== 0) throw new Error('Command failed (' + code + '): ' + command);
}

const entry = join(distributionRoot, 'dist/desktop.js');
const external = process.env.HH_DESKTOP_CONNECTION_FILE;
const scope = external
  ? await realpath(external)
  : resolve(root, process.env.HH_DATA_DIR || process.env.HH_CONFIG || '.');
const profile = createHash('sha256').update(scope).digest('hex');
const lock = createLock((socket) => socket.destroy());
let runtime, server, window, loop, unwatch;
const finished = Promise.withResolvers();
let stopping = false;
function finish(code = 0) {
  stopping = true;
  finished.resolve(code);
}
handleShutdown(async () => finish());
async function startRuntime(data, resources) {
  await run(process.execPath, [
    entry,
    'bundle',
    join(desktopConfigRoot, 'desktop-bundle.json'),
    resources,
  ]);
  await run(process.execPath, [
    join(root, 'apps/runtime-service/scripts/build-plugins.mjs'),
    join(resources, 'harness-plugins'),
    '--entries-only',
  ]);
  await buildBundledChromeExtension({
    root,
    distributionRoot,
    outputDirectory: join(resources, 'browser-extension'),
    async runStep(command, args) {
      await run(command, args);
      return true;
    },
  });
  const retryUntil = Date.now() + 12_000;
  while (!stopping) {
    const nonce = randomUUID();
    runtime = start(
      executable,
      [
        '--dev-worker',
        process.execPath,
        join(desktop, 'dev/windows-worker-gate.mjs'),
        entry,
        data,
        resources,
        nonce,
      ],
      true,
    );
    const worker = runtime;
    const ready = await Promise.race([worker.done, waitForReady(data, nonce, worker.child)]);
    if (typeof ready === 'object') {
      if (!stopping) await startDesktop();
      return {
        child: worker.child,
        exited: worker.done.then((code) => ({ code })),
        async stop() {
          await server?.close();
          server = undefined;
          worker.child.stdin.end();
        },
      };
    }
    if (ready !== 75 || Date.now() >= retryUntil) throw new Error('runtime_exited_' + ready);
    await delay(100);
  }
  throw new Error('development_session_closed');
}
async function startDesktop() {
  if (external) delete process.env.HH_DESKTOP_NATIVE_DEV;
  else process.env.HH_DESKTOP_NATIVE_DEV = 'windows';
  if (!server) {
    server = await createServer({ root: desktop });
    await server.listen();
  }
  if (!window && !stopping) {
    window = start(
      executable,
      [
        '--dev-server',
        profile,
        join(desktop, 'public', 'hh-default-pet'),
        ...(external ? [] : [process.execPath, entry]),
      ],
      true,
    );
    window.done.then(finish, () => finish(1));
  }
}
try {
  lock.listen('\\\\.\\pipe\\hh-windows-dev-' + profile);
  await once(lock, 'listening');
  const edition = join(distributionRoot, 'windows/WindowsEdition.cs');
  await run('dotnet', [
    'build',
    project,
    '-c',
    'Debug',
    ...(existsSync(edition) ? ['-p:HHWindowsEditionFile=' + edition] : []),
  ]);
  if (external) {
    process.env.HH_DESKTOP_CONNECTION_FILE = scope;
    if (!stopping) await startDesktop();
  } else {
    const prepared = await promisify(execFile)(executable, ['--prepare-workspace', profile], {
      encoding: 'utf8',
    });
    const data = prepared.stdout.trimEnd();
    const resources = join(data, 'resources');
    await mkdir(resources, { recursive: true });
    process.env.HH_DESKTOP_CONNECTION_FILE = join(data, 'data/desktop-connection.json');
    const { drivers } = JSON.parse(
      await readFile(join(distributionRoot, 'harness.build.json'), 'utf8'),
    );
    const packages = await dependencyDirectories(
      distribution.package,
      ...drivers.map((id) => '@hi-harness/harness-driver-' + id),
    );
    loop = createRestartLoop({
      build: () => buildRuntime(distribution.directory),
      async start() {
        try {
          return await startRuntime(data, resources);
        } catch (error) {
          if (!stopping) {
            console.error(error);
            finish(1);
          }
          throw error;
        }
      },
      onExit: ({ code }) => {
        // Codex, embedding, and storage restarts all request a new managed worker.
        if (code === 76 || code === 77 || code === 78 || code === 80) loop.request();
        else finish(code || 1);
      },
    });
    unwatch = watchSources(packages, () => loop.request(), runtimeSource);
    if (!stopping) loop.request();
  }
  process.exitCode = await finished.promise;
} finally {
  stopping = true;
  unwatch?.();
  window?.child.stdin.end();
  runtime?.child.stdin.end();
  try {
    await loop?.close();
    await server?.close();
    await Promise.all([window?.done, runtime?.done]);
  } finally {
    lock.close();
  }
}
