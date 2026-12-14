import assert from 'node:assert/strict';
import test from 'node:test';
import {
  cp,
  mkdir,
  mkdtemp,
  readFile,
  rm,
  stat,
  symlink,
  utimes,
  writeFile,
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { execFile, spawn } from 'node:child_process';
import { promisify } from 'node:util';
import { requestRuntimeStop } from '../support/runtime-process.mjs';
import { setTimeout as delay } from 'node:timers/promises';

const root = fileURLToPath(new URL('../../', import.meta.url));
const tsc = join(root, 'node_modules/typescript/bin/tsc');
const exec = promisify(execFile);

test(
  'runtime dev repairs stale dependency declarations on startup, then builds incrementally',
  {
    timeout: 45000,
  },
  async (t) => {
    const directory = await mkdtemp(join(tmpdir(), 'hh-runtime-dev-build-'));
    let child,
      exited,
      output = '';
    t.after(async () => {
      if (child && child.exitCode === null && child.signalCode === null) requestRuntimeStop(child);
      await exited;
      await rm(directory, { recursive: true, force: true });
    });
    async function write(path, text) {
      const file = join(directory, path);
      await mkdir(dirname(file), { recursive: true });
      await writeFile(file, text);
    }
    const json = (path, value) => write(path, JSON.stringify(value));
    await mkdir(join(directory, 'plugins'));
    await mkdir(join(directory, 'distributions'));
    await json('distribution.json', {
      directory: 'apps/runtime-service',
      package: '@hi-harness/runtime-service',
    });
    await mkdir(join(directory, 'scripts/dev'), { recursive: true });
    for (const name of [
      'runtime.mjs',
      'watch.mjs',
      'workspaces.mjs',
      'local-config.mjs',
      'distribution.mjs',
    ])
      await cp(join(root, 'scripts/dev', name), join(directory, 'scripts/dev', name));
    await write('scripts/build/copy-assets.mjs', 'console.log("fixture assets copied");');
    await write('scripts/build/harness-adapter.mjs', '');
    await write(
      'apps/runtime-service/scripts/build-plugins.mjs',
      `import assert from 'node:assert/strict';
import { resolve } from 'node:path';
assert.deepEqual(process.argv.slice(2), [resolve('apps/runtime-service/dist/harness-plugins'), '--entries-only']);`,
    );
    await json('apps/runtime-service/harness.build.json', { drivers: [] });
    await json('package.json', { private: true, type: 'module' });
    await json('hh.json', { version: 1, logLevel: 'info' });
    await write('.env', '');
    await json('tsconfig.base.json', {
      compilerOptions: {
        target: 'ES2022',
        module: 'NodeNext',
        strict: true,
        composite: true,
        declaration: true,
        noEmitOnError: true,
        lib: ['ES2022', 'DOM'],
        types: [],
      },
    });
    const project = {
      extends: '../../tsconfig.base.json',
      compilerOptions: { rootDir: 'src', outDir: 'dist', tsBuildInfoFile: 'dist/.tsbuildinfo' },
      include: ['src/**/*.ts'],
    };
    await json('packages/fixture/tsconfig.json', project);
    await json('packages/fixture/package.json', {
      name: '@hi-harness/build-fixture',
      type: 'module',
      exports: { '.': { types: './dist/index.d.ts', import: './dist/index.js' } },
    });
    await json('apps/runtime-service/tsconfig.json', {
      ...project,
      references: [{ path: '../../packages/fixture' }],
    });
    await json('apps/runtime-service/package.json', {
      name: '@hi-harness/runtime-service',
      type: 'module',
      exports: { './config-paths': './src/config-paths.js' },
      dependencies: { '@hi-harness/build-fixture': 'workspace:*' },
    });
    await mkdir(join(directory, 'apps/runtime-service/src'), { recursive: true });
    await cp(
      join(root, 'apps/runtime-service/src/config-paths.js'),
      join(directory, 'apps/runtime-service/src/config-paths.js'),
    );
    await mkdir(join(directory, 'node_modules/@hi-harness'), { recursive: true });
    await symlink(
      join(directory, 'apps/runtime-service'),
      join(directory, 'node_modules/@hi-harness/runtime-service'),
      process.platform === 'win32' ? 'junction' : 'dir',
    );
    await symlink(
      join(directory, 'packages/fixture'),
      join(directory, 'node_modules/@hi-harness/build-fixture'),
      process.platform === 'win32' ? 'junction' : 'dir',
    );
    await symlink(
      join(root, 'node_modules/typescript'),
      join(directory, 'node_modules/typescript'),
      process.platform === 'win32' ? 'junction' : 'dir',
    );
    const main = (name) =>
      `import { ${name} } from '@hi-harness/build-fixture';
declare const process: { once(event: string, listener: () => void): void };
console.log('fixture-ready:' + ${name});
const timer = setInterval(() => {}, 1000);
process.once('disconnect', () => clearInterval(timer));\n`;
    await write('packages/fixture/src/index.ts', 'export const legacy = "legacy";');
    await write('apps/runtime-service/src/runtime.ts', main('legacy'));
    const build = () =>
      exec(process.execPath, [tsc, '--build', 'apps/runtime-service', '--pretty', 'false'], {
        cwd: directory,
      });
    await build();

    // Reproduce a newer buildinfo / old dist alongside the current source API.
    await write('packages/fixture/src/index.ts', 'export const current = "current";');
    const older = new Date(Date.now() - 60000);
    await utimes(join(directory, 'packages/fixture/src/index.ts'), older, older);
    await delay(50);
    await write('apps/runtime-service/src/runtime.ts', main('current'));
    await assert.rejects(build(), (error) => {
      assert.match(error.stdout, /TS2305.*no exported member 'current'/);
      return true;
    });
    assert.doesNotMatch(
      await readFile(join(directory, 'packages/fixture/dist/index.d.ts'), 'utf8'),
      /current/,
    );

    const lifecycle = [];
    child = spawn(process.execPath, ['scripts/dev/runtime.mjs'], {
      cwd: directory,
      env: Object.fromEntries(
        Object.entries(process.env).filter(([key]) => !key.startsWith('HH_')),
      ),
      stdio: ['ignore', 'pipe', 'pipe', 'ipc'],
    });
    child.on('message', (message) => lifecycle.push(message));
    exited = new Promise((resolve, reject) => {
      child.once('exit', (code, signal) => resolve({ code, signal }));
      child.once('error', reject);
    });
    child.stdout.on('data', (data) => {
      output += data;
    });
    child.stderr.on('data', (data) => {
      output += data;
    });
    async function until(check) {
      const deadline = Date.now() + 10000;
      while (!(await check())) {
        assert.ok(Date.now() < deadline, output);
        await delay(20);
      }
    }
    await until(() => output.includes('fixture-ready:current'));
    const artifact = join(directory, 'packages/fixture/dist/index.js');
    const builtAt = (await stat(artifact)).mtimeMs;
    assert.match(
      await readFile(join(directory, 'packages/fixture/dist/index.d.ts'), 'utf8'),
      /current/,
    );

    // A config-only restart must reuse unchanged TS output, not force every cycle.
    await json('hh.json', { version: 1, logLevel: 'debug' });
    await until(() => output.split('fixture-ready:current').length === 3);
    assert.equal((await stat(artifact)).mtimeMs, builtAt);
    await write('packages/fixture/src/index.ts', 'export const current = "changed";');
    await until(() => output.includes('fixture-ready:changed'));
    assert.ok((await stat(artifact)).mtimeMs > builtAt);
    assert.equal(lifecycle.filter((message) => message.event === 'runtime.dev.exited').length, 0);
    await write(
      'apps/runtime-service/src/runtime.ts',
      'throw new Error("fixture startup failure");',
    );
    await until(() => lifecycle.some((message) => message.event === 'runtime.dev.exited'));
    assert.deepEqual(lifecycle.at(-1), { event: 'runtime.dev.exited', code: 1, signal: null });
    assert.equal(child.exitCode, null, 'The service-only watcher remains available for a fix');
    await write('apps/runtime-service/src/runtime.ts', main('current'));
    await until(() => output.split('fixture-ready:changed').length === 3);
    requestRuntimeStop(child);
    assert.deepEqual(await exited, { code: 0, signal: null });
  },
);
