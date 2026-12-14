import { defineChannel, defineExtension, type PackageChannel } from '@hi-harness/plugin-sdk';
import { localizePluginDisplay, type PluginUiModule } from '@hi-harness/plugin-sdk/browser';

export const extension = defineExtension({
  manifest: {
    id: 'clock',
    kind: 'extension',
    contractVersion: 1,
    version: '1.0.0',
    implementation: 'implemented',
  },
  async create(ctx) {
    ctx.tools.register(
      { name: 'utc_now', description: 'Read UTC time', inputSchema: { type: 'object' } },
      async () => ({ now: new Date().toISOString() }),
    );
  },
});

export const channelFactory: (
  plugin: PackageChannel & { manifest: { kind: 'channel' } },
) => PackageChannel = defineChannel;
export const ui: PluginUiModule = {
  mount() {
    return { unmount() {} };
  },
};

if (
  extension.manifest.id !== 'clock' ||
  typeof channelFactory !== 'function' ||
  localizePluginDisplay({ name: 'Clock' }, 'en').name !== 'Clock'
) {
  throw new Error('Installed plugin SDK entry points failed');
}
