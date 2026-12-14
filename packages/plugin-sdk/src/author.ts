import type { PackageChannel, PluginDefinition } from './api.js';

export type {
  ChannelPluginContext,
  PackageChannel,
  PluginDefinition,
  PluginHostContext,
  PluginLifecycle,
  PluginMigration,
} from './api.js';
export type { ChannelAdapter, JsonValue, PluginManifest } from '@hi-harness/contracts';

/** Supply contextual types while preserving the plugin object's own exports. */
export function defineExtension<T extends PluginDefinition & { manifest: { kind: 'extension' } }>(
  plugin: T,
): T {
  return plugin;
}

export function defineChannel<T extends PackageChannel & { manifest: { kind: 'channel' } }>(
  plugin: T,
): T {
  return plugin;
}
