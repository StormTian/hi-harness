import { build } from 'esbuild';
import { cp, lstat, readdir, realpath, readFile, rm, writeFile, mkdir } from 'node:fs/promises';
import { dirname, join, basename, resolve, relative } from 'node:path';

const requireBanner =
  "import { createRequire as hhCreateRequire } from 'node:module'; const require = hhCreateRequire(import.meta.url);";

export async function writeDependencyNotices(modules, destination) {
  const files = await readdir(modules, { recursive: true, withFileTypes: true });
  const paths = files
    .filter(
      (file) => file.isFile() && /^(?:licen[sc]e|copying|notice)(?:[.-].*)?$/i.test(file.name),
    )
    .map((file) => join(file.parentPath, file.name))
    .sort();
  const notices = new Set();
  for (const path of paths) notices.add((await readFile(path, 'utf8')).trim());
  await writeFile(destination, [...notices].join('\n\n') + '\n');
}

export async function compactPluginAssets(dist, plugin) {
  const source = resolve(dist, plugin.assets);
  const folder = plugin.manifest.kind === 'theme' ? 'themes' : 'pets';
  plugin.assets = './' + folder + '/' + plugin.manifest.id;
  for (const file of plugin.files) {
    const target = resolve(dist, plugin.assets, file.path);
    await mkdir(dirname(target), { recursive: true });
    await cp(join(source, file.path), target);
  }
}

export async function compactRuntime(resources, stage) {
  const app = join(resources, 'app');
  const dist = await realpath(join(app, 'dist'));
  const modules = join(app, 'node_modules');
  const installed = process.platform === 'win32' ? modules : join(modules, '.pnpm/node_modules');
  const output = join(stage, 'compact-runtime');
  const entries = {};
  const catalogPath = join(dist, 'plugin-catalog.json');
  const catalog = JSON.parse(await readFile(catalogPath, 'utf8'));
  for (const name of await readdir(dist)) {
    if (name.endsWith('.js')) entries[basename(name, '.js')] = join(dist, name);
  }
  for (const plugin of catalog.plugins) {
    if (plugin.module) {
      const source = resolve(dist, plugin.module);
      const name = 'plugin-' + relative(modules, source).replace(/[^a-z0-9-]/gi, '_');
      entries[name] = source;
      if (plugin.manifest.id === 'hi-harness-chrome')
        entries['native-host'] = join(dirname(source), 'native-host.js');
      plugin.module = './' + name + '.js';
      if (plugin.assets) {
        const sourceAssets = resolve(dirname(source), plugin.assets);
        plugin.assets = './assets/' + name;
        await cp(sourceAssets, resolve(dist, plugin.assets), { recursive: true });
      }
    }
    if (plugin.files && plugin.assets) await compactPluginAssets(dist, plugin);
  }
  const hh = join(installed, '@hi-harness');
  const adapter = join(hh, 'harness-adapter/dist');
  async function include(source, target, entry = false) {
    try {
      await lstat(source);
    } catch (error) {
      if (error.code === 'ENOENT') return;
      throw error;
    }
    if (entry) entries[target] = source;
    else await cp(source, target, { recursive: true });
  }
  await include(join(hh, 'channel-composio/catalog.json.gz'), join(app, 'catalog.json.gz'));
  await include(join(installed, 'rregex/lib/rregex.wasm'), join(dist, 'rregex.wasm'));
  for (const channel of ['channel-dingtalk', 'channel-feishu', 'channel-feishu-project']) {
    await include(
      join(hh, channel, 'dist/collection-worker.js'),
      channel + '-collection-worker',
      true,
    );
  }
  for (const entry of ['mail-worker', 'calendar-worker', 'work-item-worker'])
    await include(join(hh, 'channel-dingtalk/dist/' + entry + '.js'), entry, true);
  await include(join(hh, 'memory/dist/tokenizer-only.mjs'), join(dist, 'tokenizer-only.mjs'));
  await include(join(hh, 'prompts/dist/templates'), join(dist, 'templates'));
  await include(join(hh, 'skills/builtin'), join(app, 'builtin'));
  await include(join(hh, 'storage/dist/sqlite/history-worker.js'), 'history-worker', true);
  await include(join(hh, 'runtime-service/dist/install/npm-progress.js'), 'npm-progress', true);
  await include(
    join(hh, 'sqlite-store-shared/dist/readers/history-worker.js'),
    'sqlite-store-shared-history-worker',
    true,
  );
  if (!entries['sqlite-store-shared-history-worker']) {
    await include(
      join(modules, '@hi-harness/sqlite-store-shared/dist/readers/history-worker.js'),
      'sqlite-store-shared-history-worker',
      true,
    );
  }
  await include(
    join(modules, '@hi-harness/local-runtime-host/dist/monitoring-worker.js'),
    'monitoring-worker',
    true,
  );
  await include(join(adapter, 'pi-extension.mjs'), join(dist, 'pi-extension.mjs'));
  for (const name of [
    'embedding-model.json',
    'embedding-runtime.json',
    'embedding-windows.json',
    'embedding-model-notice.txt',
  ])
    await cp(join(hh, 'runtime-service/dist/launch', name), join(dist, name));

  for (const name of ['selected-harnesses', 'selected-plugins']) {
    await build({
      entryPoints: [join(adapter, name + '.cjs')],
      outfile: join(output, name + '.cjs'),
      platform: 'node',
      format: 'cjs',
      bundle: true,
      target: 'node22',
      plugins: [
        {
          name: 'openclaw-websocket',
          setup(builder) {
            builder.onLoad(
              { filter: /[\\/]@openclaw[\\/]gateway-client[\\/]dist[\\/]index\.mjs$/ },
              async ({ path }) => {
                const source = await readFile(path, 'utf8');
                const dynamic =
                  /const wsPackageRoot = path\.dirname\(require\.resolve\("ws\/package\.json"\)\);[\s\S]*?require\(path\.join\(wsPackageRoot, "lib\/stream\.js"\)\);/;
                return {
                  contents: source.replace(dynamic, 'import WebSocket from "ws";'),
                  loader: 'js',
                };
              },
            );
          },
        },
      ],
      define: { 'import.meta.url': 'hhModuleUrl' },
      banner: { js: "const hhModuleUrl = require('node:url').pathToFileURL(__filename).href;" },
    });
  }
  await cp(join(installed, 'reflect-metadata/Reflect.js'), join(output, 'reflect.cjs'));
  await cp(join(adapter, 'harness-selection.json'), join(output, 'harness-selection.json'));
  await build({
    entryPoints: entries,
    outdir: output,
    bundle: true,
    platform: 'node',
    format: 'esm',
    splitting: true,
    target: 'node22',
    banner: { js: "import './reflect.cjs';\n" + requireBanner },
    plugins: [
      {
        name: 'desktop-log-pipes',
        setup(builder) {
          const guard = join(import.meta.dirname, 'desktop-log-pipes.mjs');
          builder.onLoad({ filter: /[\\/](?:desktop|runtime)\.js$/ }, async ({ path }) => {
            if (dirname(path) !== dist) return;
            const source = await readFile(path, 'utf8');
            return { contents: `import ${JSON.stringify(guard)};\n${source}`, resolveDir: dist };
          });
        },
      },
      {
        name: 'channel-worker-paths',
        setup(builder) {
          builder.onLoad(
            { filter: /[\\/]@hi-harness[\\/]channel-[^\\/]+[\\/]dist[\\/].*\.js$/ },
            async ({ path }) => {
              const channel = path.match(/[\\/]@hi-harness[\\/](channel-[^\\/]+)[\\/]dist[\\/]/)[1];
              const source = await readFile(path, 'utf8');
              return {
                contents: source.replaceAll(
                  './collection-worker.js',
                  './' + channel + '-collection-worker.js',
                ),
                loader: 'js',
              };
            },
          );
        },
      },
      {
        name: 'sqlite-store-shared-worker-paths',
        setup(builder) {
          if (!entries['sqlite-store-shared-history-worker']) return;
          builder.onLoad(
            {
              filter:
                /[\\/]@hi-harness[\\/]sqlite-store-shared[\\/]dist[\\/]readers[\\/]history-read\.js$/,
            },
            async ({ path }) => {
              const source = await readFile(path, 'utf8');
              return {
                contents: source.replaceAll(
                  './history-worker.js',
                  './sqlite-store-shared-history-worker.js',
                ),
                loader: 'js',
              };
            },
          );
        },
      },
    ],
    external: [
      'class-transformer',
      'class-validator',
      '@nestjs/microservices',
      '@nestjs/microservices/*',
      '@nestjs/platform-socket.io',
      '@huggingface/transformers',
      'onnxruntime-node',
    ],
  });
  await cp(output, dist, { recursive: true });
  await writeFile(catalogPath, JSON.stringify(catalog));
  if (process.platform === 'win32')
    await writeDependencyNotices(modules, join(app, 'THIRD-PARTY-NOTICES.txt'));
  await rm(modules, { recursive: true });
}
