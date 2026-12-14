import { releasePolicy } from './release-policy.mjs';
import assert from 'node:assert/strict';
import { readFile, readdir, realpath } from 'node:fs/promises';
import { join, relative, resolve, sep } from 'node:path';
import { pathToFileURL } from 'node:url';
import { findWorkspaces } from '../dev/workspaces.mjs';

/** Inspect the deployed files, including source maps, rather than trusting package declarations. */
export async function auditDistribution(
  directory,
  { excludeOfflineEmbedding = false, additionalPackages = [] } = {},
) {
  const root = await realpath(directory);
  const manifest = JSON.parse(await readFile(join(root, 'package.json'), 'utf8'));
  const workspaces = new Map((await findWorkspaces()).map((item) => [item.manifest.name, item]));
  const policy =
    manifest.name === '@hi-harness/distribution-public' ? await releasePolicy() : undefined;
  const allowed = new Set();
  function visit(name) {
    if (allowed.has(name)) return;
    const item = workspaces.get(name);
    assert.ok(item, 'Unknown workspace in distribution: ' + name);
    if (manifest.name === '@hi-harness/distribution-public')
      assert.ok(!item.manifest.hhPrivate, 'Private package in public closure: ' + name);
    allowed.add(name);
    for (const dependency of Object.keys(item.manifest.dependencies ?? {}))
      if (dependency.startsWith('@hi-harness/')) visit(dependency);
  }
  visit(manifest.name);
  for (const name of additionalPackages) visit(name);
  const found = new Set();
  let files = 0;
  async function inspect(path) {
    for (const entry of await readdir(path, { withFileTypes: true })) {
      const file = join(path, entry.name);
      if (excludeOfflineEmbedding)
        assert.doesNotMatch(
          relative(root, file).split(sep).join('/'),
          /(?:^|\/)(?:@huggingface(?:\+transformers@|\/transformers$)|transformers\.node|onnxruntime[-_.])|\.onnx$/i,
          'Offline embedding asset in default deployment: ' + relative(root, file),
        );
      if (entry.isSymbolicLink()) {
        const target = await realpath(file);
        assert.ok(
          target === root || target.startsWith(root + sep),
          'Escaping deployment link: ' + relative(root, file),
        );
        continue;
      }
      if (entry.isDirectory()) {
        await inspect(file);
        continue;
      }
      files++;
      if (entry.name === 'package.json') {
        const pkg = JSON.parse(await readFile(file, 'utf8'));
        if (typeof pkg.name === 'string')
          assert.doesNotMatch(
            pkg.name,
            /^@(?:earendil-works|mariozechner)\/pi-/,
            'Embedded Pi package: ' + pkg.name,
          );
        if (pkg.name === '@hi-harness/harness-adapter') {
          const selected = await readFile(join(path, 'dist/selected-harnesses.cjs'), 'utf8');
          if (selected.includes('pi-extension.mjs'))
            await realpath(join(path, 'dist/pi-extension.mjs'));
        }
        if (excludeOfflineEmbedding)
          assert.notEqual(
            pkg.name,
            '@huggingface/transformers',
            'Offline embedding package in default deployment',
          );
        if (pkg.name?.startsWith('@hi-harness/')) {
          assert.ok(allowed.has(pkg.name), 'Unexpected workspace in deployment: ' + pkg.name);
          found.add(pkg.name);
        }
      }
      if (policy && /\.(?:js|json|map|html|css)$/.test(entry.name)) {
        policy.auditText(await readFile(file, 'utf8'), relative(root, file));
      }
    }
  }
  await inspect(root);
  assert.deepEqual(
    [...found].sort(),
    [...allowed].sort(),
    'Incomplete production workspace closure',
  );
  return { distribution: manifest.name, packages: found.size, files };
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href)
  console.info(await auditDistribution(process.argv[2]));
