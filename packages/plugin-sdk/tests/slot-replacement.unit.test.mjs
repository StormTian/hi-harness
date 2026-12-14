import assert from 'node:assert/strict';
import test from 'node:test';
import { composePluginUi } from '@hi-harness/plugin-sdk/browser';

test('two plugins replacing the same slot leave the core item in place in either load order', () => {
  const core = [{ id: 'core.sources', label: 'Sources', order: 0, replaceable: true }];
  const plugins = ['calendar', 'mail'].map((pluginId) => ({
    pluginId,
    version: '1.0.0',
    activationId: pluginId,
    definition: {
      contributions: [
        {
          id: 'sources',
          target: 'connections.tabs',
          kind: 'slot',
          mode: 'replace',
          replaces: 'core.sources',
          label: pluginId,
        },
      ],
    },
  }));
  for (const order of [plugins, plugins.toReversed()]) {
    assert.deepEqual(composePluginUi('connections.tabs', 'slot', core, order), {
      items: core,
      errors: ['多个插件覆盖同一位置：core.sources'],
    });
  }
});
