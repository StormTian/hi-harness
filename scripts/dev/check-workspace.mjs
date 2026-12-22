import assert from 'node:assert/strict';
import { access, glob, readFile } from 'node:fs/promises';
import path from 'node:path';
import ts from 'typescript';
import {
  checkAuthorDependencies,
  checkAuthorImport,
} from '../../packages/plugin-sdk/src/author-boundary.ts';
import { findWorkspaces, root, sourceFiles } from './workspaces.mjs';

const workspaces = await findWorkspaces();
const byName = new Map(workspaces.map((workspace) => [workspace.manifest.name, workspace]));
assert.equal(byName.size, workspaces.length, 'Duplicate package names');
const solution = JSON.parse(await readFile(path.join(root, 'tsconfig.json'), 'utf8'));
assert.deepEqual(
  solution.references.map(({ path: value }) => path.resolve(root, value)).sort(),
  workspaces
    .filter(({ manifest }) => !['pet', 'theme'].includes(manifest.hhPlugin?.kind))
    .flatMap(({ directory, manifest }) =>
      manifest.hhPlugin?.ui?.bundleDesktop
        ? [path.resolve(root, directory), path.resolve(root, directory, 'tsconfig.browser.json')]
        : [path.resolve(root, directory)],
    )
    .sort(),
  'Root TypeScript references must cover every workspace',
);

const sdkPackage = JSON.parse(
  await readFile(path.join(root, 'packages/plugin-sdk/npm/package.json'), 'utf8'),
);
checkAuthorDependencies(sdkPackage);
assert.deepEqual(
  Object.keys(sdkPackage.exports).sort(),
  ['.', './browser'],
  'Unexpected public plugin SDK entry',
);
const example = JSON.parse(
  await readFile(path.join(root, 'tests/fixtures/clock/package.json'), 'utf8'),
);
checkAuthorDependencies(example);

// Bundled integrations already use these private adapters. Do not silently extend that
// exception to new plugins or to packages meant for npm.
const bundledAdapters = {
  'channels/composio': ['fs'],
  'channels/dingtalk': ['fs'],
  'channels/feishu': ['fs', 'credentials'],
  'channels/feishu-project': ['fs', 'credentials', 'mcp-client'],
  'channels/mcp': ['fs', 'credentials', 'mcp-client'],
  'decisions/jev': ['jev-client'],
  'decisions/llm': ['prompts', 'model-usage'],
  'decisions/openai': ['openai-decisions-client'],
  'extensions/hi-harness-chrome': [
    'client-sdk',
    'events',
    'fs',
    'prompts',
    'storage',
    'credentials',
  ],
  'models/openai-asr': ['fs'],
  'models/openai-images': ['fs'],
  'models/openai-tts': ['fs'],
  'storage/sqlite': ['fs', 'sqlite-store-shared', 'storage'],
};
const graph = new Map();
for (const { directory, manifest } of workspaces) {
  const label = manifest.name;
  const authorPackage = Boolean(manifest.hhPlugin?.entry);
  if (authorPackage) checkAuthorDependencies(manifest, ['@hi-harness/plugin-sdk']);
  else if (directory.startsWith('plugins/')) {
    const allowed = [
      'plugin-sdk',
      'contracts',
      ...(bundledAdapters[directory.slice('plugins/'.length)] ?? []),
    ];
    checkAuthorDependencies(
      manifest,
      allowed.map((name) => '@hi-harness/' + name),
    );
  }
  const isHarnessSdk = directory === 'packages/harness-adapter';
  assert.ok(label.startsWith('@hi-harness/'), `${directory}: expected @hi-harness scope`);
  if (isHarnessSdk)
    assert.equal(label, '@hi-harness/harness-adapter', 'Unexpected Harness SDK package name');
  assert.equal(manifest.private, true, `${label}: internal packages must be private`);
  assert.equal(manifest.type, 'module', `${label}: expected ESM`);
  assert.ok(manifest.exports?.['.'], `${label}: missing public entry`);
  const dependencies = { ...manifest.dependencies, ...manifest.devDependencies };
  const internal = Object.keys(dependencies).filter((name) => byName.has(name));
  if (isHarnessSdk) {
    assert.equal(internal.length, 0, 'Harness SDK must not depend on other workspace packages');
    assert.ok(
      Object.keys(dependencies).every((name) => !name.startsWith('@hi-harness/')),
      'Harness SDK must not depend on hi harness packages',
    );
  }
  if (label.startsWith('@hi-harness/harness-driver-'))
    assert.deepEqual(
      internal,
      ['@hi-harness/harness-adapter'],
      `${label}: Driver must depend only on the SDK within hi harness`,
    );
  assert.ok(
    Object.keys({
      ...dependencies,
      ...manifest.optionalDependencies,
      ...manifest.peerDependencies,
    }).every((name) => !name.startsWith('@hi-harness/harness-driver-')),
    `${label}: Driver implementations are selected when building the Adapter`,
  );
  for (const name of internal) {
    if (
      byName.get(name).directory.startsWith('plugins/') &&
      !directory.startsWith('distributions/')
    )
      assert.fail(`${label}: concrete plugin dependency ${name} belongs in a distribution`);
  }
  graph.set(label, internal);
  for (const name of internal) {
    assert.equal(dependencies[name], 'workspace:*', `${label}: use workspace:* for ${name}`);
  }
  if (label === '@hi-harness/contracts')
    assert.equal(internal.length, 0, 'contracts must be independent');
  if (['pet', 'theme'].includes(manifest.hhPlugin?.kind)) {
    const kind = manifest.hhPlugin.kind;
    assert.ok(
      directory.startsWith('plugins/' + kind + 's/'),
      `${label}: incorrect asset plugin directory`,
    );
    assert.equal(internal.length, 0, `${label}: declarative plugins have no runtime dependencies`);
    assert.equal(
      Object.keys(dependencies).length,
      0,
      `${label}: declarative plugins cannot execute code`,
    );
    assert.equal(manifest.exports['./manifest'], './' + kind + '.json');
    assert.equal(manifest.exports['.'], './' + kind + '.json');
    await access(path.join(root, directory, kind + '.json'));
    continue;
  }
  const config = JSON.parse(await readFile(path.join(root, directory, 'tsconfig.json'), 'utf8'));
  assert.deepEqual(
    (config.references ?? []).map(({ path: value }) => path.resolve(root, directory, value)).sort(),
    internal
      .filter((name) => !['pet', 'theme'].includes(byName.get(name).manifest.hhPlugin?.kind))
      .map((name) => path.resolve(root, byName.get(name).directory))
      .sort(),
    `${label}: dependencies and TypeScript references disagree`,
  );
  for (const [subpath, entry] of Object.entries(manifest.exports)) {
    assert.ok(entry.types && entry.import, `${label}: exports require types and import`);
    assert.match(entry.types, /^\.\/dist\/.+\.d\.ts$/);
    if (label === '@hi-harness/runtime-service' && entry.import === './src/config-paths.js') {
      // This pure JS entry must work before dist exists; TS checks it and emits its types.
      assert.equal(entry.types, './dist/config-paths.d.ts');
      await access(path.join(root, directory, entry.import));
      continue;
    }
    assert.match(entry.import, /^\.\/dist\/.+\.js$/);
    if (isHarnessSdk && subpath === './harness/*') continue;
    await access(
      path.join(root, directory, entry.import.replace('/dist/', '/src/').replace(/\.js$/, '.ts')),
    );
  }

  for (const filename of await sourceFiles(path.join(root, directory, 'src'))) {
    const source = ts.createSourceFile(
      filename,
      await readFile(filename, 'utf8'),
      ts.ScriptTarget.Latest,
      true,
    );
    const specifiers = [];
    function visit(node) {
      if (
        (ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) &&
        node.moduleSpecifier &&
        ts.isStringLiteral(node.moduleSpecifier)
      ) {
        specifiers.push(node.moduleSpecifier.text);
      }
      if (
        ts.isImportTypeNode(node) &&
        ts.isLiteralTypeNode(node.argument) &&
        ts.isStringLiteral(node.argument.literal)
      ) {
        specifiers.push(node.argument.literal.text);
      }
      if (
        ts.isCallExpression(node) &&
        (node.expression.kind === ts.SyntaxKind.ImportKeyword ||
          (ts.isIdentifier(node.expression) && node.expression.text === 'require'))
      ) {
        const argument = node.arguments[0];
        const dynamicPluginBoundary =
          filename === path.resolve(root, 'packages/plugin-sdk/src/loader.ts') ||
          filename === path.resolve(root, 'apps/desktop/src/renderer/pages/plugins/plugin-ui.tsx');
        if (dynamicPluginBoundary && argument && !ts.isStringLiteral(argument)) return;
        // The desktop installs a checksum-verified runtime and hands Memory its local file URL.
        if (
          filename === path.resolve(root, 'packages/memory/src/embedding.ts') &&
          node.expression.kind === ts.SyntaxKind.ImportKeyword &&
          ['transport.localRuntime.href', 'module.href'].includes(argument?.getText(source))
        )
          return;
        assert.ok(
          argument && ts.isStringLiteral(argument),
          `${filename}: computed module imports need explicit boundary review`,
        );
        specifiers.push(argument.text);
      }
      ts.forEachChild(node, visit);
    }
    visit(source);
    for (const specifier of specifiers) {
      if (authorPackage) checkAuthorImport(specifier);
      if (/^(node:)?fs(?:\/promises)?$/.test(specifier)) {
        // SDK fingerprints and native Driver metadata/output stay independent of product file APIs.
        const harnessFile = [
          'packages/harness-adapter/src/session-bindings.ts',
          'packages/harness-adapter/src/file-history.ts',
          // Private CLI lifetime directories and native session paths belong to the standalone Driver.
          'packages/harness-driver-antigravity/src/adapters/antigravity-settings.ts',
          'packages/harness-driver-pi/src/adapters/pi-rpc.ts',
          'packages/harness-driver-pi/src/adapters/pi.ts',
          'packages/harness-driver-pi/src/pi-extension.ts',
          'packages/harness-driver-pi/src/adapters/pi-tool-output.ts',
          'packages/harness-driver-codex/src/adapters/codex.ts',
          'packages/harness-driver-codex/src/adapters/codex-desktop-projects.ts',
          'packages/harness-driver-dsh/src/history-summaries.ts',
          'packages/harness-driver-dsh/src/history-transcript.ts',
        ].some((file) => filename === path.resolve(root, file));
        assert.ok(
          label === '@hi-harness/fs' || harnessFile,
          `${filename}: product file I/O belongs in @hi-harness/fs`,
        );
      }
      if (specifier.startsWith('.')) {
        const target = path.resolve(path.dirname(filename), specifier);
        // Browser drafts import versioned assets owned by the same Prompt package.
        const localPromptTemplate =
          label === '@hi-harness/prompts' &&
          specifier.endsWith('.md?raw') &&
          target.startsWith(path.resolve(root, directory, 'templates') + path.sep);
        assert.ok(
          localPromptTemplate || target.startsWith(path.resolve(root, directory, 'src') + path.sep),
          `${filename}: relative import crosses package boundary`,
        );
        continue;
      }
      if (specifier.startsWith('node:')) continue;
      const parts = specifier.split('/');
      const dependency = specifier.startsWith('@') ? parts.slice(0, 2).join('/') : parts[0];
      assert.ok(
        dependency === label || dependencies[dependency],
        `${filename}: undeclared dependency ${dependency}`,
      );
      const target = byName.get(dependency);
      if (!target) continue;
      const subpath = specifier === dependency ? '.' : `.${specifier.slice(dependency.length)}`;
      assert.ok(
        target.manifest.exports?.[subpath] ||
          (dependency === '@hi-harness/harness-adapter' &&
            subpath.startsWith('./harness/') &&
            target.manifest.exports?.['./harness/*'] &&
            byName.has('@hi-harness/harness-driver-' + subpath.slice('./harness/'.length))),
        `${filename}: private package import ${specifier}`,
      );
      if (!directory.startsWith('apps/') && !directory.startsWith('distributions/')) {
        assert.ok(
          !target.directory.startsWith('apps/'),
          `${label}: packages/plugins cannot depend on an app`,
        );
      }
      if (!directory.startsWith('distributions/')) {
        assert.ok(
          !target.directory.startsWith('plugins/'),
          `${label}: host must receive plugins through composition`,
        );
      }
    }
  }
}

// The root eval CLI composes public packages as dev dependencies. Its dynamic
// loaders resolve local, hash-checked modules. Check literal imports here.
const evalRoot = path.join(root, 'evals');
const { devDependencies } = JSON.parse(await readFile(path.join(root, 'package.json'), 'utf8'));
for await (const file of glob(
  ['run.mjs', '{core,adapters,environments,graders,trajectories}/**/*.mjs'],
  { cwd: evalRoot, exclude: ['**/node_modules/**'] },
)) {
  const full = path.join(evalRoot, file);
  const { importedFiles } = ts.preProcessFile(await readFile(full, 'utf8'), true, true);
  for (const { fileName: ref } of importedFiles) {
    if (ref.startsWith('node:')) continue;
    if (ref.startsWith('.')) {
      assert.ok(
        path.resolve(path.dirname(full), ref).startsWith(evalRoot + path.sep),
        `${full}: relative import crosses eval boundary`,
      );
      continue;
    }
    const name = ref.split('/').slice(0, 2).join('/');
    const subpath = ref === name ? '.' : '.' + ref.slice(name.length);
    assert.ok(
      devDependencies[name] === 'workspace:*' && byName.get(name)?.manifest.exports?.[subpath],
      `${full}: undeclared or private eval import ${ref}`,
    );
  }
}

const visited = new Set();
function visitPackage(name, parents = []) {
  assert.ok(!parents.includes(name), `Dependency cycle: ${[...parents, name].join(' -> ')}`);
  if (visited.has(name)) return;
  for (const dependency of graph.get(name)) visitPackage(dependency, [...parents, name]);
  visited.add(name);
}
for (const name of graph.keys()) visitPackage(name);
console.info(`Workspace boundaries verified: ${workspaces.length} packages`);
