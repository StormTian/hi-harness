import { mkdtemp, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { after } from 'node:test';
import { createPrivateTempDirectory } from '@hi-harness/fs';

let root;

// Test-level hooks must close SQLite and child processes before Windows can remove their files.
after(async () => {
  if (root) await rm(await root, { recursive: true, force: true });
});

export async function testDirectory(prefix) {
  root ??= createPrivateTempDirectory('hh-tests-');
  return mkdtemp(join(await root, prefix));
}
