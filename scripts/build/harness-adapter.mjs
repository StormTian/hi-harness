import { build } from 'esbuild';
import { cp, mkdir, readFile, readdir, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import { dirname, join, relative, resolve, sep } from 'node:path';
import { spawnSync } from 'node:child_process';
import { distributionRoot } from '../dev/distribution.mjs';
import { root, findWorkspaces } from '../dev/workspaces.mjs';

const args = process.argv.slice(2);
function argument(name) {
  const index = args.indexOf(name);
  if (index < 0) return undefined;
  if (!args[index + 1] || args[index + 1].startsWith('--'))
    throw new Error(`Missing ${name} value`);
  return args[index + 1];
}

const configFile = resolve(argument('--config') ?? join(distributionRoot, 'harness.build.json'));
const configuration = JSON.parse(await readFile(configFile, 'utf8'));
if (!Array.isArray(configuration.drivers) || !configuration.drivers.length)
  throw new Error('Select at least one Harness implementation');
const workspaces = new Map((await findWorkspaces()).map((item) => [item.manifest.name, item]));
const adapter = workspaces.get('@hi-harness/harness-adapter');
const source = join(root, adapter.directory);
const output = resolve(argument('--output') ?? source);
const isolated = output !== source;
const names = new Set();
const selected = configuration.drivers.map((kind) => {
  if (typeof kind !== 'string' || !/^[a-z][a-z0-9-]*$/.test(kind) || names.has(kind))
    throw new Error('Invalid or duplicate selected Harness');
  names.add(kind);
  const workspace = workspaces.get('@hi-harness/harness-driver-' + kind);
  if (!workspace) throw new Error(`Selected implementation is not a workspace package: ${kind}`);
  return { kind, workspace };
});
function entryPath(workspace, subpath) {
  const entry = workspace.manifest.exports?.[subpath]?.import;
  if (!entry) throw new Error(`Missing ${workspace.manifest.name} export ${subpath}`);
  return JSON.stringify(join(root, workspace.directory, entry));
}
// Workspace typechecks cover all local consumers. A packaged SDK ships just the chosen contracts.
const contracts = isolated
  ? selected
  : [...workspaces].flatMap(([name, workspace]) => {
      const driverPrefix = '@hi-harness/harness-driver-';
      return name.startsWith(driverPrefix)
        ? [{ kind: name.slice(driverPrefix.length), workspace }]
        : [];
    });
if (args.includes('--compile')) {
  const result = spawnSync(
    process.execPath,
    [
      join(root, 'node_modules/typescript/bin/tsc'),
      '--build',
      ...contracts.map((item) => item.workspace.directory),
      '--pretty',
      'false',
    ],
    { cwd: root, stdio: 'inherit' },
  );
  if (result.error) throw result.error;
  if (result.status !== 0) process.exit(result.status ?? 1);
}
if (isolated) {
  await mkdir(output, { recursive: true });
  const dist = join(output, 'dist');
  await rm(dist, { recursive: true, force: true });
  await mkdir(dist);
  // Copy current compiler outputs, excluding previously built variants and any stale modules.
  for (const file of await readdir(join(source, 'src'))) {
    if (!file.endsWith('.ts')) continue;
    for (const suffix of ['.js', '.d.ts', '.js.map', '.d.ts.map']) {
      const emitted = file.slice(0, -3) + suffix;
      if (
        suffix === '.d.ts.map' &&
        ['build-configuration.ts', 'native-plugin-configuration.ts'].includes(file)
      )
        continue;
      await cp(join(source, 'dist', emitted), join(dist, emitted));
    }
  }
  for (const file of [
    'README.md',
    'api.html',
    'driver-api.html',
    'extension-adapter/README.md',
    'control/README.md',
    'adapters/README.md',
    'observability/README.md',
  ]) {
    await mkdir(dirname(join(output, file)), { recursive: true });
    await cp(join(source, file), join(output, file));
  }
  await mkdir(join(output, 'examples'), { recursive: true });
  for (const file of await readdir(join(source, 'examples')))
    if (file.endsWith('.mjs'))
      await cp(join(source, 'examples', file), join(output, 'examples', file));
}
await mkdir(join(output, 'dist'), { recursive: true });
async function copyContract(sourceFile, targetFile) {
  const emitted = await readFile(sourceFile, 'utf8');
  await writeFile(targetFile, emitted.replace(/\n\/\/# sourceMappingURL=[^\n]*$/, '\n'));
}

async function writeContracts() {
  const directory = join(output, 'dist/harness');
  await mkdir(directory, { recursive: true });
  for (const { kind, workspace } of contracts) {
    const entry = workspace.manifest.exports['./contract'];
    const runtime = join(root, workspace.directory, entry.import);
    const target = join(directory, kind + '.js');
    await copyContract(
      join(root, workspace.directory, entry.types),
      join(directory, kind + '.d.ts'),
    );
    if (isolated) await copyContract(runtime, target);
    else {
      // Raw Driver workspace tests and the assembled SDK share the same module instance.
      await rm(target, { force: true });
      if (process.platform === 'win32') {
        const specifier = relative(directory, runtime).split(sep).join('/');
        await writeFile(target, `export * from ${JSON.stringify(specifier)};\n`);
      } else await symlink(runtime, target, 'file');
    }
  }
  for (const file of ['build-configuration', 'native-plugin-configuration'])
    await rm(join(output, 'dist', file + '.d.ts.map'), { force: true });
  const contractType = (kind) => `import('./harness/${kind}.js')`;
  await writeFile(
    join(output, 'dist/build-configuration.d.ts'),
    `export interface HarnessOptions {\n${contracts.map(({ kind }) => `  ${JSON.stringify(kind)}: ${contractType(kind)}.HarnessConfiguration;`).join('\n')}\n}\n`,
  );
  await writeFile(
    join(output, 'dist/native-plugin-configuration.d.ts'),
    ['Options', 'Results']
      .map(
        (name) =>
          `export type NativePlugin${name} = ${contracts.map(({ kind }) => `${contractType(kind)}.Plugin${name}`).join(' & ')};\n`,
      )
      .join(''),
  );
}
await writeContracts();
if (names.has('pi')) {
  await build({
    entryPoints: [join(root, 'packages/harness-driver-pi/src/pi-extension.ts')],
    outfile: join(output, 'dist/pi-extension.mjs'),
    format: 'esm',
    platform: 'node',
    target: 'node22',
    bundle: true,
    external: ['@earendil-works/pi-coding-agent'],
  });
}

const self = {
  name: 'adapter-self',
  setup(builder) {
    // Driver and host must share runtime values such as native error classes.
    builder.onResolve(
      { filter: /^@hi-harness\/harness-driver-[a-z0-9-]+\/contract$/ },
      ({ path }) => ({
        path: './harness/' + path.split('/')[1].slice('harness-driver-'.length) + '.js',
        external: true,
      }),
    );
    builder.onResolve({ filter: /^@hi-harness\/harness-adapter(?:\/.*)?$/ }, ({ path }) => ({
      path: './' + (path.slice('@hi-harness/harness-adapter/'.length) || 'index') + '.js',
      external: true,
    }));
  },
};
const imports = selected.map(
  ({ workspace }, index) => `import * as driver${index} from ${entryPath(workspace, './build')};`,
);
const sourceText = `${imports.join('\n')}
const drivers = {${selected.map(({ kind }, index) => `${JSON.stringify(kind)}: driver${index}`).join(', ')}};
function implementation(kind) {
  if (!Object.hasOwn(drivers, kind)) throw new Error('Harness not selected in this build: ' + kind);
  return drivers[kind];
}
export function createDriver(kind, options) { return implementation(kind).createDriver(options); }
export function modelProtocols(kind) { return implementation(kind).modelProtocols; }
export function sidechatForks(kind) { return implementation(kind).sidechatForks; }
`;
const pluginSource = `${selected.map((item, index) => `import { nativePlugins as plugins${index} } from ${entryPath(item.workspace, './native-plugins')};`).join('\n')}
const plugins = Object.assign({},${selected.map((_, index) => 'plugins' + index).join(',')});
export function createNativePlugin(kind, options) { if(!Object.hasOwn(plugins, kind)) throw new Error('Native plugin not selected in this build: '+kind); return plugins[kind](options); }
`;
async function bundle(contents, filename) {
  return build({
    stdin: { contents, resolveDir: root, sourcefile: 'harness-build-selection.js' },
    outfile: join(output, 'dist', filename),
    bundle: true,
    platform: 'node',
    target: 'node22',
    format: 'cjs',
    packages: 'external',
    plugins: [self],
    metafile: true,
  });
}
const results = await Promise.all([
  bundle(sourceText, 'selected-harnesses.cjs'),
  bundle(pluginSource, 'selected-plugins.cjs'),
]);
await writeFile(
  join(output, 'dist/harness-selection.json'),
  JSON.stringify({ drivers: selected.map(({ kind }) => kind) }, null, 2) + '\n',
);
if (!isolated) {
  // The workspace SDK resolves native libraries from the selected Drivers' pnpm installations.
  // Portable builds use the generated production manifest instead.
  const modules = join(output, 'dist/node_modules');
  await rm(modules, { recursive: true, force: true });
  for (const { workspace } of selected) {
    for (const dependency of Object.keys(workspace.manifest.dependencies ?? {})) {
      if (dependency === adapter.manifest.name || dependency in adapter.manifest.dependencies)
        continue;
      const target = join(modules, dependency);
      const installed = await realpath(join(root, workspace.directory, 'node_modules', dependency));
      await mkdir(dirname(target), { recursive: true });
      await symlink(installed, target, 'junction');
    }
  }
}
if (isolated) {
  const manifest = structuredClone(adapter.manifest);
  delete manifest.scripts;
  delete manifest.publishConfig;
  delete manifest.devDependencies;
  delete manifest.exports['./harness/*'];
  for (const { kind } of selected)
    manifest.exports['./harness/' + kind] = {
      types: './dist/harness/' + kind + '.d.ts',
      import: './dist/harness/' + kind + '.js',
    };
  const core = await build({
    entryPoints: Object.values(manifest.exports).map(({ import: entry }) => join(output, entry)),
    outdir: join(output, '.external-check'),
    write: false,
    bundle: true,
    platform: 'node',
    format: 'esm',
    packages: 'external',
    plugins: [self],
    metafile: true,
  });
  const external = new Set();
  for (const result of [...results, core])
    for (const outputFile of Object.values(result.metafile.outputs))
      for (const item of outputFile.imports) {
        if (!item.external || item.path.startsWith('.') || item.path.startsWith('node:')) continue;
        const name = item.path.startsWith('@')
          ? item.path.split('/').slice(0, 2).join('/')
          : item.path.split('/')[0];
        external.add(name);
      }
  const versions = Object.assign(
    {},
    adapter.manifest.dependencies,
    ...selected.map((item) => item.workspace.manifest.dependencies),
  );
  delete versions['@hi-harness/harness-adapter'];
  manifest.dependencies = Object.fromEntries(
    [...external].sort().map((name) => {
      if (!versions[name]) throw new Error('No selected dependency version: ' + name);
      return [name, versions[name]];
    }),
  );
  await writeFile(join(output, 'package.json'), JSON.stringify(manifest, null, 2) + '\n');
}
console.info(`Built Adapter (${selected.map(({ kind }) => kind).join(', ')}): ${output}`);
