import assert from 'node:assert/strict';
import test from 'node:test';
import { macOSAppIdentity } from './macos-distribution.mjs';

test('public and employee installations keep distinct applications, preferences and data roots', () => {
  for (const [edition, sit, appName, bundleIdentifier, dataDirectoryName, artifactPrefix] of [
    ['public', false, 'hi harness', 'dev.hh.desktop.public', 'hiharness', 'hi-harness'],
    ['public', true, 'hi harness-sit', 'dev.hh.desktop.public.sit', 'hiharness-sit', 'hi-harness'],
    ['employee', false, 'hi harness', 'dev.hh.desktop', 'HH', 'HH'],
    ['employee', true, 'hi harness sit', 'dev.hh.desktop.sit', 'HH SIT', 'HH'],
  ]) {
    assert.deepEqual(macOSAppIdentity('@hi-harness/distribution-' + edition, sit), {
      appName,
      bundleIdentifier,
      dataDirectoryName,
      artifactPrefix,
    });
  }
});
