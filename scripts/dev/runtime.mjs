import { existsSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import {
  buildRuntime,
  createRestartLoop,
  dependencyDirectories,
  devSettings,
  handleShutdown,
  runCommand,
  runtimeSource,
  startProcess,
  watchFiles,
  watchSources,
} from './watch.mjs';
import {
  desktopConfigRoot,
  distribution,
  distributionFile,
  distributionRoot,
} from './distribution.mjs';
import { root } from './workspaces.mjs';
import { prepareLocalConfig } from './local-config.mjs';

await prepareLocalConfig();

const log = (message) => console.info(`[runtime:dev] ${message}`);
const tsc = join(root, 'node_modules/typescript/bin/tsc');
let initialBuild = true;
let energyPidFile;
let closeConfigWatch = () => {};
let closeSourceWatch = () => {};
const selection = join(root, distribution.directory, 'harness.build.json');
const buildPlugins = join(root, 'apps/runtime-service/scripts/build-plugins.mjs');
const resources = join(distributionRoot, 'dist');
const pluginPackages = join(distributionRoot, 'plugin-packages.json');
const fixedFiles = [
  buildPlugins,
  selection,
  join(root, 'scripts/build/harness-adapter.mjs'),
  join(desktopConfigRoot, 'desktop-release.json'),
  join(root, 'tsconfig.base.json'),
  join(root, 'scripts/build/copy-assets.mjs'),
  join(root, 'scripts/build/plugin-catalog.mjs'),
  pluginPackages,
  distributionFile,
];
async function watchedPackages() {
  const { drivers } = JSON.parse(await readFile(selection, 'utf8'));
  return dependencyDirectories(
    distribution.package,
    ...drivers.map((kind) => '@hi-harness/harness-driver-' + kind),
  );
}
const loop = createRestartLoop({
  log,
  onExit: (result) => {
    if (process.connected) process.send?.({ event: 'runtime.dev.exited', ...result });
  },
  async build() {
    // Re-read .env/hh.json on every cycle, including changes to referenced paths.
    // Keep the previous watch set if the configuration is temporarily invalid.
    const settings = await devSettings();
    energyPidFile = settings.runtimeStateFile + '.energy-pid';
    closeConfigWatch();
    closeConfigWatch = watchFiles([...fixedFiles, ...settings.files], () => loop.request());
    closeSourceWatch();
    closeSourceWatch = watchSources(await watchedPackages(), () => loop.request(), runtimeSource);
    log(
      initialBuild
        ? '首次启动，重新编译 Runtime Service 及依赖…'
        : '增量编译 Runtime Service 及依赖…',
    );
    // Discard stale declarations once, before preparing the generated Adapter contract.
    if (
      initialBuild &&
      !(await runCommand(process.execPath, [tsc, '--build', '--clean', distribution.directory]))
    )
      return false;
    if (!(await buildRuntime(distribution.directory))) return false;
    if (
      !(await runCommand(process.execPath, [
        buildPlugins,
        join(resources, 'harness-plugins'),
        '--entries-only',
      ]))
    )
      return false;
    if (existsSync(pluginPackages)) {
      const { buildBundledChromeExtension } = await import('../build/browser-extension.mjs');
      const built = await buildBundledChromeExtension({
        root,
        distributionRoot,
        outputDirectory: join(resources, 'browser-extension'),
        runStep: runCommand,
        skipIfPresent: !initialBuild,
      });
      if (!built) return false;
    }
    initialBuild = false;
    return true;
  },
  start() {
    if (process.connected) process.send?.({ event: 'runtime.dev.starting' });
    log('启动 Runtime Service；修改源码、Prompt 或配置后自动重启。');
    return startProcess(
      process.execPath,
      ['--enable-source-maps', join(distribution.directory, 'dist/runtime.js')],
      {
        env: {
          ...process.env,
          HH_DEV_HARNESS_RESOURCES: resources,
          HH_ENERGY_DESKTOP_PID_FILE: energyPidFile,
        },
        ...(process.platform === 'win32'
          ? { stdio: ['inherit', 'inherit', 'inherit', 'ipc'] }
          : {}),
      },
    );
  },
});
// Install baseline watches even if the first configuration is malformed.
closeConfigWatch = watchFiles(
  [
    ...fixedFiles,
    resolve(process.env.HH_CONFIG ?? join(root, 'hh.json')),
    resolve(process.env.HH_ENV_FILE ?? join(root, '.env')),
  ],
  () => loop.request(),
);
closeSourceWatch = watchSources(await watchedPackages(), () => loop.request(), runtimeSource);
handleShutdown(async () => {
  closeConfigWatch();
  closeSourceWatch();
  await loop.close();
  closeConfigWatch();
  closeSourceWatch();
});
loop.request();
