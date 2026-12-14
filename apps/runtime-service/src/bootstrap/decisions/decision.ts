import type { DecisionProvider } from '@hi-harness/contracts';
import { readTextFile } from '@hi-harness/fs';
import {
  createDecisionProviderCatalog,
  resolveDecisionPreset,
  type PluginStaticConfiguration,
  type InstalledPlugins,
} from '@hi-harness/plugin-sdk';
import { installedPlugins } from '../../installed-plugins.js';
import type { DecisionConfiguration, DecisionProviderConfig } from '../../api.js';

/** Resolve only the explicitly named credential; never reflect configuration values in errors. */
export function readDecisionConfiguration(
  value: unknown,
  env: Readonly<Record<string, string | undefined>>,
): DecisionConfiguration {
  const invalid = (reason: string): never => {
    throw new Error('Invalid hh.json at decision: ' + reason);
  };
  if (!value || typeof value !== 'object' || Array.isArray(value))
    return invalid('expected an object');
  const { enabled = true, tokenEnv, ...provider } = value as Record<string, unknown>;
  if (typeof enabled !== 'boolean') return invalid('enabled must be a boolean');
  if (!enabled && tokenEnv === undefined && Object.keys(provider).length === 0)
    return { enabled: false };
  if (
    typeof provider['provider'] !== 'string' ||
    !/^[a-z][a-z0-9-]{0,63}$/.test(provider['provider'])
  )
    return invalid('provider must name an installed plugin');
  // Provider validation runs after loading the selected module at bootstrap.
  const config = provider as DecisionProviderConfig;
  if (tokenEnv !== undefined) {
    if (typeof tokenEnv !== 'string' || !/^[A-Za-z_][A-Za-z0-9_]*$/.test(tokenEnv))
      return invalid('tokenEnv must name an environment variable');
    if (config.token !== undefined) return invalid('use token or tokenEnv, not both');
  }
  if (!enabled) return { enabled: false };
  const token = tokenEnv === undefined ? config.token : env[tokenEnv as string];
  if (tokenEnv !== undefined && (typeof token !== 'string' || !token.trim()))
    return invalid('tokenEnv references a missing or empty environment variable');
  if (token !== undefined && (typeof token !== 'string' || /[\u0000-\u001f\u007f]/.test(token)))
    return invalid('token must not contain control characters');
  return {
    ...config,
    enabled: true,
    ...(token === undefined ? {} : { token }),
  };
}

export async function createConfiguredDecisionProvider(
  value: unknown,
  configuration: Readonly<Record<string, PluginStaticConfiguration>> = {},
  installed?: InstalledPlugins,
): Promise<DecisionProvider> {
  if (
    !value ||
    typeof value !== 'object' ||
    Array.isArray(value) ||
    !('provider' in value) ||
    typeof value.provider !== 'string'
  )
    throw new Error('Invalid decision configuration: provider is required');
  const registry = installed ?? (await installedPlugins());
  const config = resolveDecisionPreset(
    value as DecisionProviderConfig,
    registry.desktopDecisions(),
  );
  if (
    configuration[value.provider]?.enabled === false ||
    configuration[config.provider]?.enabled === false
  )
    throw new Error('decision_provider_disabled');
  const plugin = await registry.decision(config.provider);
  return createDecisionProviderCatalog([plugin], configuration).create(config);
}

export async function loadDecisionProvider(
  path: string,
  configuration: Readonly<Record<string, PluginStaticConfiguration>> = {},
  installed?: InstalledPlugins,
): Promise<DecisionProvider> {
  let text: string;
  try {
    text = await readTextFile(path);
  } catch {
    throw new Error('Cannot read decision configuration file');
  }
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    throw new Error('Decision configuration must be valid JSON');
  }
  return createConfiguredDecisionProvider(value, configuration, installed);
}
