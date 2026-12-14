import assert from 'node:assert/strict';
import { chmod, mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';
import test from 'node:test';
import { isPrivateTempDirectoryError } from '@hi-harness/fs';
import {
  createHarnessInstallations,
  probeHarness,
  probeHarnessVersion,
} from '../dist/install/harness-tools.js';

test('harness CLI probes propagate temp directory failures instead of reporting missing CLI', async (t) => {
  const scratch = await mkdtemp(join(tmpdir(), 'hh-probe-temp-test-'));
  const missingTemp = join(scratch, 'deleted-tmpdir');
  const previous = {
    TMPDIR: process.env.TMPDIR,
    TEMP: process.env.TEMP,
    TMP: process.env.TMP,
  };
  t.after(async () => {
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    await rm(scratch, { recursive: true, force: true });
  });

  process.env.TMPDIR = missingTemp;
  process.env.TEMP = missingTemp;
  process.env.TMP = missingTemp;

  const entry = { command: process.execPath, args: [] };
  const isTempError = (error) =>
    isPrivateTempDirectoryError(error) && error.code === 'temp_dir_unavailable';

  await assert.rejects(() => probeHarnessVersion(entry), isTempError);
  await assert.rejects(() => probeHarness('codex', entry), isTempError);
  await assert.rejects(() => probeHarness('pi', entry), isTempError);
  await assert.rejects(() => probeHarness('opencode', entry), isTempError);
});

test('codexStatus and discover propagate temp directory failures without unhandled rejections', async (t) => {
  const scratch = await mkdtemp(join(tmpdir(), 'hh-codex-status-temp-test-'));
  const dataDir = join(scratch, 'data');
  const resourcesDir = join(scratch, 'resources');
  const binDirA = join(scratch, 'bin-a');
  const binDirB = join(scratch, 'bin-b');
  const missingTemp = join(scratch, 'deleted-tmpdir');
  const exeName = process.platform === 'win32' ? 'codex.cmd' : 'codex';
  const previous = {
    TMPDIR: process.env.TMPDIR,
    TEMP: process.env.TEMP,
    TMP: process.env.TMP,
    PATH: process.env.PATH,
  };
  const unhandled = [];
  const onUnhandled = (reason) => {
    unhandled.push(reason);
  };
  process.on('unhandledRejection', onUnhandled);
  t.after(async () => {
    process.off('unhandledRejection', onUnhandled);
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    await rm(scratch, { recursive: true, force: true });
  });

  await Promise.all([
    mkdir(dataDir, { recursive: true }),
    mkdir(resourcesDir, { recursive: true }),
    mkdir(binDirA, { recursive: true }),
    mkdir(binDirB, { recursive: true }),
  ]);
  for (const dir of [binDirA, binDirB]) {
    const scriptPath = join(dir, exeName);
    await writeFile(
      scriptPath,
      process.platform === 'win32'
        ? '@echo codex-cli 0.1.0\r\n'
        : '#!/bin/sh\necho "codex-cli 0.1.0"\n',
      'utf8',
    );
    if (process.platform !== 'win32') await chmod(scriptPath, 0o755);
  }

  process.env.PATH = `${binDirA}${delimiter}${binDirB}`;
  process.env.TMPDIR = missingTemp;
  process.env.TEMP = missingTemp;
  process.env.TMP = missingTemp;

  let fetchAborted = false;
  t.mock.method(globalThis, 'fetch', (_input, init = {}) => {
    return new Promise((_resolve, reject) => {
      const onAbort = () => {
        fetchAborted = true;
        reject(init.signal?.reason ?? new DOMException('Aborted', 'AbortError'));
      };
      if (init.signal?.aborted) onAbort();
      else init.signal?.addEventListener('abort', onAbort, { once: true });
    });
  });

  const installations = createHarnessInstallations(dataDir, resourcesDir);
  const isTempError = (error) =>
    isPrivateTempDirectoryError(error) && error.code === 'temp_dir_unavailable';

  await assert.rejects(() => installations.codexStatus(false), isTempError);
  assert.equal(
    fetchAborted,
    true,
    'expected concurrent release fetch to abort before codexStatus rejects',
  );
  await assert.rejects(() => installations.discover('codex'), isTempError);
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(unhandled.length, 0);
});
