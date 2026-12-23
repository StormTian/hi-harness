import test from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

test(
  'native macOS idle power optimizations keep RuntimeLog fd open, skip unchanged collector status writes, and relax idle sprite timer tolerance',
  { skip: process.platform !== 'darwin', timeout: 60_000 },
  async (t) => {
    const directory = await mkdtemp(join(tmpdir(), 'hh-idle-power-test-'));
    t.after(() => rm(directory, { recursive: true, force: true }));
    const binary = join(directory, 'idle-power-check');
    const exec = promisify(execFile);
    await exec(
      'xcrun',
      [
        'swiftc',
        'apps/desktop/native/DesktopLanguage.swift',
        'apps/desktop/native/DesktopStorage.swift',
        'apps/desktop/native/DesktopEdition.swift',
        'apps/desktop/native/RuntimeLog.swift',
        'apps/desktop/native/PetDefinition.swift',
        'apps/desktop/native/CompanionSprite.swift',
        'apps/desktop/native/DesktopCollector.swift',
        'apps/desktop/native/NotificationSubscriptions.swift',
        'tests/desktop/native-idle-power.swift',
        '-o',
        binary,
      ],
      { signal: t.signal },
    );
    const result = await exec(binary, [], { signal: t.signal });
    assert.match(result.stdout, /native idle power checks passed/);
  },
);
