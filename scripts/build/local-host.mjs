import { cp, mkdir, readFile, realpath, symlink } from 'node:fs/promises';
import { dirname, join, relative } from 'node:path';
import { build } from 'esbuild';
import { distributionRoot } from '../dev/distribution.mjs';
import { root } from '../dev/workspaces.mjs';

/** Add the local launcher to an already deployed Runtime. */
export async function installLocalHost(product) {
  const source = join(root, 'distributions/local-host');
  const manifest = JSON.parse(await readFile(join(source, 'package.json'), 'utf8'));
  const modules = join(product, 'node_modules');
  const host = join(modules, manifest.name);
  await mkdir(host, { recursive: true });
  await cp(join(source, 'dist'), join(host, 'dist'), { recursive: true });
  await cp(join(source, 'package.json'), join(host, 'package.json'));
  const runtime = await realpath(join(modules, '@hi-harness/runtime-service'));
  // Both processes use the production libraries already selected for this Runtime.
  if (dirname(dirname(runtime)) !== modules)
    await symlink(relative(host, dirname(dirname(runtime))), join(host, 'node_modules'));
  await build({
    entryPoints: [join(distributionRoot, 'src/desktop.ts')],
    bundle: true,
    splitting: true,
    format: 'esm',
    platform: 'node',
    packages: 'external',
    outdir: join(product, 'dist'),
  });
  const { packages } = JSON.parse(
    await readFile(join(distributionRoot, 'plugin-packages.json'), 'utf8'),
  );
  return [
    manifest.name,
    ...packages.filter((item) => item.kind === 'pet').map((item) => item.module),
  ];
}
