import { spawnSync } from 'node:child_process';
import {
  cp,
  lstat,
  mkdir,
  mkdtemp,
  readFile,
  realpath,
  rename,
  rm,
  symlink,
  unlink,
  writeFile,
} from 'node:fs/promises';
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { build } from 'esbuild';
import { pathToFileURL } from 'node:url';
import { desktopConfigRoot, distributionRoot, distribution } from '../dev/distribution.mjs';
import { root, findWorkspaces, pnpmCommand } from '../dev/workspaces.mjs';
import { auditDistribution } from './audit-distribution.mjs';
import { buildBundledChromeExtension } from './browser-extension.mjs';
import { detachRuntimeFileLinks } from './runtime-file-links.mjs';

const output = resolve(process.argv[2] ?? join(root, '.runtime/products/runtime'));
const manifest = JSON.parse(await readFile(join(distributionRoot, 'package.json'), 'utf8'));
const base = join(root, '.runtime/runtime-build');
await mkdir(base, { recursive: true });
const stage = await mkdtemp(join(base, 'build-'));
const run = (program, args, env = process.env) => {
  if (program === 'pnpm') [program, args] = pnpmCommand(args);
  const result = spawnSync(program, args, { cwd: root, env, stdio: 'inherit' });
  if (result.status !== 0) throw result.error ?? new Error(program + ' failed: ' + result.status);
};
try {
  // Compile only the server and its distribution-selected code.
  run(process.execPath, ['scripts/build/harness-adapter.mjs', '--compile']);
  const projects = (await findWorkspaces()).filter(
    (w) =>
      Object.hasOwn(manifest.dependencies, w.manifest.name) && w.manifest.hhPlugin?.kind !== 'pet',
  );
  run('pnpm', ['exec', 'tsc', '-b', ...projects.map((w) => w.directory)]);
  run(process.execPath, ['scripts/build/runtime-assets.mjs']);
  const catalog = join(stage, 'plugin-catalog.json');
  run(process.execPath, ['scripts/build/plugin-catalog.mjs', '--runtime', catalog]);
  const adapter = join(stage, 'harness-adapter');
  run(process.execPath, ['scripts/build/harness-adapter.mjs', '--output', adapter]);
  const product = join(stage, 'runtime');
  const deployed = join(product, 'app');
  await mkdir(product);
  if (process.platform === 'win32') {
    // MSIX payloads cannot contain pnpm junctions. Keep the existing hoisted Windows layout.
    run('pnpm', [
      '--dir',
      adapter,
      '--config.node-linker=hoisted',
      '--config.package-import-method=copy',
      'install',
      '--prod',
      '--ignore-workspace',
      '--no-frozen-lockfile',
      '--ignore-scripts',
    ]);
    run('pnpm', [
      '--filter',
      distribution.package,
      '--config.inject-workspace-packages=true',
      '--config.node-linker=hoisted',
      '--config.package-import-method=copy',
      'deploy',
      '--prod',
      deployed,
    ]);
    const packagedAdapter = join(deployed, 'node_modules/@hi-harness/harness-adapter');
    await rm(packagedAdapter, { recursive: true });
    await rename(adapter, packagedAdapter);
    for (const directory of [packagedAdapter, deployed])
      for (const file of [
        'pnpm-lock.yaml',
        'node_modules/.pnpm/lock.yaml',
        'node_modules/.modules.yaml',
        'node_modules/.pnpm-workspace-state-v1.json',
      ])
        await rm(join(directory, file), { force: true });
    await cp(join(distributionRoot, 'package.json'), join(deployed, 'package.json'));
  } else {
    run(
      'pnpm',
      [
        '--filter',
        distribution.package,
        'deploy',
        '--prod',
        '--legacy',
        '--config.pnpmfile=scripts/build/deploy-adapter.cjs',
        '--config.package-import-method=copy',
        deployed,
      ],
      { ...process.env, HH_DEPLOY_ADAPTER_DIRECTORY: adapter },
    );
    // Legacy deploy can hard-link workspace files even with package-import-method=copy.
    await detachRuntimeFileLinks(deployed);
  }
  // pnpm has staged the files selected by this distribution, including prepared runtime assets.
  await mkdir(join(deployed, 'dist'), { recursive: true });
  await build({
    entryPoints: {
      runtime: join(distributionRoot, 'src/runtime.ts'),
      index: join(distributionRoot, 'src/index.ts'),
      cli: join(root, 'packages/client-sdk/src/cli.ts'),
    },
    bundle: true,
    platform: 'node',
    format: 'esm',
    packages: 'external',
    outdir: join(deployed, 'dist'),
  });
  const entryConfig = join(stage, 'runtime-entries.json');
  await writeFile(
    entryConfig,
    JSON.stringify({
      extends: join(distributionRoot, 'tsconfig.json'),
      compilerOptions: {
        composite: false,
        incremental: true,
        tsBuildInfoFile: join(stage, 'runtime-entries.tsbuildinfo'),
        emitDeclarationOnly: true,
        declarationMap: false,
        outDir: join(deployed, 'dist'),
      },
      include: [],
      files: ['index.ts', 'runtime.ts'].map((name) => join(distributionRoot, 'src', name)),
    }),
  );
  run('pnpm', ['exec', 'tsc', '-p', entryConfig]);
  const packagedCatalog = join(deployed, 'dist/plugin-catalog.json');
  await cp(catalog, packagedCatalog);
  const deployedReal = await realpath(deployed);
  const service = join(
    await realpath(join(deployed, 'node_modules/@hi-harness/runtime-service')),
    'dist',
  );
  const serviceRel = relative(deployedReal, service);
  if (
    !serviceRel ||
    serviceRel === '..' ||
    serviceRel.startsWith(`..${sep}`) ||
    isAbsolute(serviceRel)
  ) {
    throw new Error('Refusing to write bundled-plugin-catalog.txt outside staged runtime copy');
  }
  await writeFile(
    join(service, 'bundled-plugin-catalog.txt'),
    relative(service, packagedCatalog).replaceAll('\\', '/') + '\n',
  );
  await writeFile(join(deployed, 'dist/bundled-plugin-catalog.txt'), 'plugin-catalog.json\n');
  const releaseFile = resolve(process.argv[3] ?? join(desktopConfigRoot, 'desktop-release.json'));
  const releaseText = await readFile(releaseFile, 'utf8').catch((error) => {
    if (process.argv[3] || error.code !== 'ENOENT') throw error;
    return JSON.stringify({ version: manifest.version });
  });
  const release = JSON.parse(releaseText);
  await writeFile(join(product, 'release-config.json'), releaseText);
  const { installEditionPets } = await import('./desktop-assets.mjs');
  const additionalPackages = await installEditionPets(deployed);
  const toolsFile =
    process.platform === 'darwin'
      ? manifest.hhMacOSBuild
      : process.platform === 'win32'
        ? manifest.hhWindowsBuild?.tools
        : undefined;
  const tools = toolsFile
    ? await import(pathToFileURL(join(distributionRoot, toolsFile)).href)
    : undefined;
  const node = process.execPath;
  const binary = process.platform === 'win32' ? 'node.exe' : 'node';
  await mkdir(join(product, 'bin'));
  await cp(node, join(product, 'bin', binary));
  const license = join(dirname(node), ...(process.platform === 'win32' ? [] : ['..']), 'LICENSE');
  await cp(license, join(product, 'Node-LICENSE.txt'));
  const toolInfo = await tools?.bundleTools?.({ root, resources: product, node });
  await tools?.configureDeployment?.(deployed, release.version);
  await writeFile(
    join(product, 'build-info.json'),
    JSON.stringify(
      {
        version: release.version,
        architecture: process.arch,
        node: process.version,
        codex: null,
        ...toolInfo,
      },
      null,
      2,
    ) + '\n',
  );
  run(process.execPath, [
    'apps/runtime-service/scripts/build-plugins.mjs',
    join(product, 'harness-plugins'),
    '--entries-only',
  ]);
  await buildBundledChromeExtension({
    root,
    distributionRoot,
    outputDirectory: join(product, 'browser-extension'),
    runStep(program, args) {
      run(program, args);
      return true;
    },
  });
  const selfLink = join(deployed, 'node_modules/.pnpm/node_modules', distribution.package);
  if (process.platform !== 'win32' && (await lstat(selfLink)).isSymbolicLink()) {
    await unlink(selfLink);
    await symlink(relative(dirname(selfLink), deployed), selfLink);
  }
  if (process.platform === 'win32')
    await writeFile(
      join(product, 'hh-runtime.cmd'),
      '@echo off\r\n:run\r\n"%~dp0bin\\node.exe" "%~dp0app\\dist\\runtime.js" %*\r\nif "%errorlevel%"=="76" goto run\r\nif "%errorlevel%"=="77" goto run\r\nif "%errorlevel%"=="78" goto run\r\nif "%errorlevel%"=="80" goto run\r\nexit /b %errorlevel%\r\n',
    );
  else
    await writeFile(
      join(product, 'hh-runtime'),
      '#!/bin/sh\nexec "$(dirname "$0")/bin/node" "$(dirname "$0")/app/dist/runtime.js" "$@"\n',
      { mode: 0o755 },
    );
  if (process.platform === 'win32')
    await writeFile(
      join(product, 'hh.cmd'),
      '@echo off\r\n"%~dp0bin\\node.exe" "%~dp0app\\dist\\cli.js" %*\r\n',
    );
  else
    await writeFile(
      join(product, 'hh'),
      '#!/bin/sh\nexec "$(dirname "$0")/bin/node" "$(dirname "$0")/app/dist/cli.js" "$@"\n',
      { mode: 0o755 },
    );
  await writeFile(join(product, '.hh-runtime-product'), '1\n');
  await auditDistribution(deployed, { excludeOfflineEmbedding: true, additionalPackages });
  await mkdir(dirname(output), { recursive: true });
  const previous = await lstat(output).catch((error) => {
    if (error.code !== 'ENOENT') throw error;
  });
  if (
    previous &&
    (!previous.isDirectory() ||
      (await readFile(join(output, '.hh-runtime-product'), 'utf8').catch(() => null)) !== '1\n')
  )
    throw Error('Destination already exists and is not a Runtime build: ' + output);
  const publication = await mkdtemp(join(dirname(output), '.hh-runtime-'));
  const incoming = join(publication, 'incoming');
  const backup = join(publication, 'previous');
  try {
    try {
      await rename(product, incoming);
    } catch (error) {
      if (error.code !== 'EXDEV') throw error;
      await cp(product, incoming, { recursive: true, verbatimSymlinks: true });
    }
    if (previous) await rename(output, backup);
    try {
      await rename(incoming, output);
    } catch (error) {
      if (previous) await rename(backup, output);
      throw error;
    }
    await rm(backup, { recursive: true, force: true });
  } finally {
    if (
      !(await lstat(backup).catch((error) => {
        if (error.code !== 'ENOENT') throw error;
      }))
    )
      await rm(publication, { recursive: true, force: true });
  }
  console.info('Runtime product: ' + output);
} finally {
  await rm(stage, { recursive: true, force: true });
}
