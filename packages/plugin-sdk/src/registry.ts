import type { PluginManifest, PluginCatalogEntry } from '@hi-harness/contracts';
import type { PluginStaticConfiguration } from './api.js';

export type { PluginCatalogEntry } from '@hi-harness/contracts';
interface CatalogDefinition {
  manifest: PluginManifest;
  installation?(): NonNullable<PluginCatalogEntry['installation']>;
}
/** A shared catalog/policy; lifecycle remains with the PA, channel or native Runtime host. */
export interface PluginRegistry {
  register(definition: CatalogDefinition): void;
  policy(id: string): PluginStaticConfiguration | undefined;
  list(): readonly PluginCatalogEntry[];
  validateConfiguration(): void;
}
export function createPluginRegistry(
  configuration: Readonly<Record<string, PluginStaticConfiguration>> = {},
): PluginRegistry {
  const manifests = new Map<string, CatalogDefinition>();
  return {
    register({ manifest, installation }) {
      if (!/^[a-z][a-z0-9-]{0,63}$/.test(manifest.id)) throw new Error('invalid_plugin_manifest');
      const existing = manifests.get(manifest.id);
      if (
        existing &&
        (existing.manifest.kind !== manifest.kind || existing.manifest.version !== manifest.version)
      )
        throw new Error('plugin_catalog_conflict');
      manifests.set(manifest.id, {
        manifest: structuredClone(manifest),
        ...(installation
          ? { installation }
          : existing?.installation
            ? { installation: existing.installation }
            : {}),
      });
    },
    policy: (id) => (configuration[id] ? structuredClone(configuration[id]) : undefined),
    list: () =>
      [...manifests.values()].map(({ manifest, installation }) => ({
        manifest: structuredClone(manifest),
        enabledByConfiguration: configuration[manifest.id]?.enabled ?? true,
        configurationSource: configuration[manifest.id] ? 'file' : 'host',
        ...(installation ? { installation: installation() } : {}),
      })),
    validateConfiguration() {
      if (Object.keys(configuration).some((id) => !manifests.has(id)))
        throw new Error('hh.json references a plugin that is not registered');
    },
  };
}
