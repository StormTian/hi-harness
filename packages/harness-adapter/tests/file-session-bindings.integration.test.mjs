import { assertPrivatePermissions } from '../../../tests/support/private-permissions.mjs';
import { testDirectory } from '../../../tests/support/test-directory.mjs';
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { readFile, readdir } from 'node:fs/promises';
import { spawn } from 'node:child_process';
import { FileSessionBindings, NativeExtensionHost } from '@hi-harness/harness-adapter';

const extension = (version = '1', execute = async () => 'synthetic') => ({
  id: 'guarded',
  version,
  systemPrompt: 'PRIVATE_SYSTEM',
  tools: [
    {
      name: 'probe',
      description: 'Read a synthetic value',
      inputSchema: { type: 'object', properties: {}, additionalProperties: false },
      execute,
    },
  ],
});
function temporary() {
  return testDirectory('hh-binding-');
}
test('file bindings are private metadata and survive host restart without exposing native identity or instructions', async (t) => {
  const directory = await temporary(t);
  const host = new NativeExtensionHost(extension(), undefined, {
    harness: 'test',
    store: new FileSessionBindings(directory),
  });
  assert.throws(() => host.bindSession('PRIVATE_SESSION', false), /unavailable/);
  host.bindSession('PRIVATE_SESSION');
  host.dispose();
  const files = await readdir(directory);
  assert.equal(files.length, 1);
  assert.match(files[0], /^[a-f0-9]{64}\.json$/);
  const body = await readFile(directory + '/' + files[0], 'utf8');
  assert.doesNotMatch(body, /PRIVATE_|guarded|synthetic/);
  await assertPrivatePermissions(directory + '/' + files[0], 0o600);
  const same = new NativeExtensionHost(extension(), undefined, {
    harness: 'test',
    store: new FileSessionBindings(directory),
  });
  same.bindSession('PRIVATE_SESSION', false);
  same.dispose();
  const changed = new NativeExtensionHost(extension('2'), undefined, {
    harness: 'test',
    store: new FileSessionBindings(directory),
  });
  assert.throws(() => changed.bindSession('PRIVATE_SESSION'), /configuration mismatch/);
  changed.bindSession('new-session');
  changed.dispose();
});
test('simultaneous processes publish one complete binding and cannot overwrite another version', async (t) => {
  const directory = await temporary(t);
  const moduleURL = import.meta.resolve('@hi-harness/harness-adapter');
  const binding = {
    harness: 'test',
    extensionId: 'test',
    sessionId: 'test',
    fingerprint: 'a'.repeat(64),
  };
  async function claim(fingerprint) {
    const child = spawn(
      process.execPath,
      [
        '--input-type=module',
        '-e',
        `import {FileSessionBindings} from ${JSON.stringify(moduleURL)};try{new FileSessionBindings(${JSON.stringify(directory)}).claim(${JSON.stringify({ ...binding, fingerprint })},true)}catch{process.exitCode=2}`,
      ],
      { stdio: 'ignore' },
    );
    return new Promise((resolve, reject) => {
      child.once('error', reject);
      child.once('exit', resolve);
    });
  }
  assert.deepEqual(
    await Promise.all([claim(binding.fingerprint), claim(binding.fingerprint)]),
    [0, 0],
  );
  assert.equal(await claim('b'.repeat(64)), 2);
  assert.equal((await readdir(directory)).length, 1, 'no unfinished published or temporary files');
});
