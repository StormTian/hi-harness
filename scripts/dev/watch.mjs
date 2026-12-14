import { spawn } from 'node:child_process';
import { watch, watchFile, unwatchFile } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { dirname, join, resolve, sep } from 'node:path';
import { parseEnv } from 'node:util';
import { findWorkspaces, root } from './workspaces.mjs';
import { distributionRoot } from './distribution.mjs';
import {
  resolveServicePaths,
  resolveIngestionDataRoot,
} from '@hi-harness/runtime-service/config-paths';

export function startProcess(command, args, options = {}) {
  const child = spawn(command, args, { cwd: root, stdio: 'inherit', ...options });
  const exited = new Promise((resolve, reject) => {
    child.once('error', reject);
    child.once('exit', (code, signal) => resolve({ code, signal }));
  });
  void exited.catch(() => {});
  if (process.platform === 'win32' && child.channel) {
    return {
      child,
      exited,
      stop: () => {
        if (child.connected) child.disconnect();
      },
    };
  }
  return { child, exited };
}

export async function runCommand(command, args, options) {
  return (await startProcess(command, args, options).exited).code === 0;
}

export async function stopProcess(process, log = console.info) {
  if (!process) return;
  if (process.stop) {
    await process.stop();
  } else if (process.child.exitCode === null && process.child.signalCode === null) {
    process.child.kill('SIGTERM');
  }
  const reminder = setTimeout(() => log('仍在等待旧进程退出；不会强杀或启动第二个实例。'), 10_000);
  try {
    await process.exited;
  } finally {
    clearTimeout(reminder);
  }
}

// Serialize builds and shutdowns. Never start an intermediate build, overlap two
// services, or restart on compiler errors. Shutdown waits for the current build.
export function createRestartLoop({
  build,
  start,
  onExit = () => {},
  log = console.info,
  debounceMs = 200,
}) {
  let revision = 0;
  let closed = false;
  let timer;
  let work;
  let current;
  let closing;
  async function rebuild() {
    while (!closed) {
      const building = revision;
      let success = false;
      try {
        success = await build();
      } catch {
        log('构建失败；修正后保存文件可重试。');
      }
      if (closed) return;
      if (building !== revision) continue;
      if (!success) {
        log('构建未通过，保留当前进程，等待下一次修改。');
        return;
      }
      const previous = current;
      // An intentional restart must not be reported as an unexpected service exit.
      current = undefined;
      await stopProcess(previous, log);
      if (closed) return;
      if (building !== revision) continue;
      current = await start();
      const started = current;
      void started.exited.then(
        ({ code, signal }) => {
          if (!closed && current === started) {
            current = undefined;
            log(`进程已退出（${signal ?? code}），等待修改后重新启动。`);
            onExit({ code, signal });
          }
        },
        () => {
          if (!closed && current === started) {
            current = undefined;
            log('进程启动失败，等待修改后重试。');
            onExit({ code: 1, signal: null });
          }
        },
      );
      if (building === revision) return;
    }
  }
  return {
    request() {
      if (closed) return;
      revision++;
      clearTimeout(timer);
      timer = setTimeout(() => {
        if (work) return;
        work = rebuild()
          .catch(() => log('开发启动失败；检查配置及端口后保存文件重试。'))
          .finally(() => {
            work = undefined;
          });
      }, debounceMs);
    },
    close() {
      closing ??= (async () => {
        closed = true;
        clearTimeout(timer);
        await work;
        await stopProcess(current, log);
      })();
      return closing;
    },
  };
}

export async function buildRuntime(directory) {
  if (!(await runCommand(process.execPath, ['scripts/build/harness-adapter.mjs', '--compile'])))
    return false;
  if (
    !(await runCommand(process.execPath, [
      join(root, 'node_modules/typescript/bin/tsc'),
      '--build',
      directory,
    ]))
  )
    return false;
  return runCommand(process.execPath, ['scripts/build/copy-assets.mjs']);
}

const edition = JSON.parse(await readFile(join(distributionRoot, 'package.json'), 'utf8'));
const presentationFiles = new Set(
  [edition.hhDesktopPresentation, edition.hhDesktopMessages]
    .filter(Boolean)
    .map((file) => resolve(distributionRoot, file)),
);
const rendererDirectories = [join(root, 'apps/desktop'), distributionRoot].map(
  (directory) => join(directory, 'src', 'renderer') + sep,
);
export const runtimeSource = (file) =>
  !presentationFiles.has(file) &&
  !rendererDirectories.some((directory) => file.startsWith(directory)) &&
  /\/(?:src\/.*\.(?:ts|tsx|js|json)|(?:templates|ui)\/.*|(?:package|tsconfig)\.json)$/.test(
    file.split(sep).join('/'),
  );

export function watchSources(directories, changed, accept = () => true) {
  const watchers = directories.map((directory) =>
    watch(directory, { recursive: true }, (_, name) => {
      if (
        !name ||
        name
          .split(/[\\/]/)
          .some((part) => part === 'node_modules' || part === 'dist' || part.startsWith('.'))
      )
        return;
      const filename = join(directory, name);
      if (accept(filename)) changed(filename);
    }),
  );
  return () => watchers.forEach((watcher) => watcher.close());
}

// Poll explicit files so editors' atomic rename saves and initially missing
// hh.json/.env are observed, without watching runtime databases or credentials.
export function watchFiles(files, changed) {
  const entries = [...new Set(files)].map((file) => {
    const listener = (current, previous) => {
      if (
        current.mtimeMs !== previous.mtimeMs ||
        current.size !== previous.size ||
        current.nlink !== previous.nlink
      )
        changed(file);
    };
    watchFile(file, { interval: 500 }, listener);
    return [file, listener];
  });
  return () => entries.forEach(([file, listener]) => unwatchFile(file, listener));
}

export async function dependencyDirectories(...entries) {
  const workspaces = await findWorkspaces();
  const byName = new Map(workspaces.map((item) => [item.manifest.name, item]));
  const seen = new Set();
  function visit(name) {
    if (seen.has(name) || !byName.has(name)) return;
    seen.add(name);
    const manifest = byName.get(name).manifest;
    Object.keys({ ...manifest.dependencies, ...manifest.devDependencies }).forEach(visit);
  }
  entries.forEach(visit);
  return [...seen].map((name) => join(root, byName.get(name).directory));
}

async function optionalText(file) {
  try {
    return await readFile(file, 'utf8');
  } catch (error) {
    if (error.code === 'ENOENT') return '';
    throw error;
  }
}

// Only locate development watch/connection files. The service remains the
// authority for validating and loading product configuration.
export async function devSettings(env = process.env, directory = root) {
  const envFile = resolve(directory, env.HH_ENV_FILE ?? '.env');
  const dotenv = parseEnv(await optionalText(envFile));
  const setting = (name) => env[name] ?? dotenv[name];
  const configFile = resolve(directory, setting('HH_CONFIG') ?? 'hh.json');
  const config = JSON.parse((await optionalText(configFile)) || '{}');
  const base = dirname(configFile);
  const paths = resolveServicePaths(
    config,
    {
      ...env,
      HH_DATA_DIR: setting('HH_DATA_DIR'),
      HH_RUNTIME_CONFIG: setting('HH_RUNTIME_CONFIG'),
      HH_INGESTION_CONFIG: setting('HH_INGESTION_CONFIG'),
    },
    base,
    directory,
  );
  const ingestionFile = paths.ingestionConfigPath;
  const ingestion = ingestionFile ? JSON.parse((await optionalText(ingestionFile)) || '{}') : {};
  const dataRoot = ingestionFile
    ? resolveIngestionDataRoot(
        ingestion.dataDirectory,
        dirname(ingestionFile),
        paths.dataRootExplicit ? paths.dataRoot : undefined,
        paths.dataRoot,
      )
    : paths.dataRoot;
  const referenced = [
    paths.runtimeConfigPath,
    ingestionFile,
    config.pluginCatalog ? resolve(base, config.pluginCatalog) : undefined,
  ].filter(Boolean);
  return {
    configDirectory: base,
    files: [envFile, configFile, ...referenced],
    ingestionFile,
    runtimeFile: paths.runtimeConfigPath,
    runtimeStateFile: join(dataRoot, 'runtime-state.json'),
    gateway: {
      host: setting('HH_HOST') ?? config.gateway?.host ?? '127.0.0.1',
      port: Number(setting('HH_PORT') ?? config.gateway?.port ?? 4317),
    },
    connectionFile: resolve(
      directory,
      env.HH_DESKTOP_CONNECTION_FILE ?? join(dataRoot, 'desktop-connection.json'),
    ),
  };
}

export function handleShutdown(close) {
  let closing = false;
  const stop = () => {
    if (closing) return;
    closing = true;
    void close().catch(() => {
      process.exitCode = 1;
    });
  };
  // A package runner can forward the terminal signal a second time. Keep the
  // handlers installed while cleanup runs, otherwise that second signal kills
  // the coordinator before it can close its children (including the macOS app).
  process.on('SIGINT', stop);
  process.on('SIGTERM', stop);
  if (process.platform === 'win32' && process.send) {
    if (!process.connected) stop();
    else {
      process.once('disconnect', stop);
      process.channel?.unref();
    }
  }
}
