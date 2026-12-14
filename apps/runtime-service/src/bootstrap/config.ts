import path from 'node:path';
import { validateGatewayAddress } from '@hi-harness/gateway';
import { readLocalConfigText } from '@hi-harness/fs';
import { parseLogLevel } from '@hi-harness/observability';
import { parseMemoryConfiguration } from '@hi-harness/memory';
import {
  assertAccountScope,
  assertDataScope,
  type JsonValue,
  type ModelProviderConfig,
} from '@hi-harness/contracts';
import type { PluginStaticConfiguration } from '@hi-harness/plugin-sdk';
import { readDecisionConfiguration } from './decisions/decision.js';
import { resolveServicePaths } from '../config-paths.js';
import type {
  HhConfigFile,
  LoadConfigOptions,
  LocalAccount,
  RuntimeServiceConfig,
} from '../api.js';
export type { RuntimeServiceConfig } from '../api.js';

type Environment = Readonly<Record<string, string | undefined>>;
function invalid(location: string, reason: string): never {
  // Never include offending values or native JSON/URL errors: they may contain credentials.
  throw new Error('Invalid hh.json at ' + location + ': ' + reason);
}
function record(value: unknown, location: string): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value))
    invalid(location, 'expected an object');
  return value as Record<string, unknown>;
}
function keys(value: Record<string, unknown>, allowed: readonly string[], location: string): void {
  if (Object.keys(value).some((key) => !allowed.includes(key))) invalid(location, 'unknown field');
}
function text(value: unknown, location: string, max = 4096): string {
  if (
    typeof value !== 'string' ||
    !value.trim() ||
    value.length > max ||
    /[\u0000-\u001f]/.test(value)
  )
    invalid(location, 'expected a nonempty string without control characters');
  return value;
}
function integer(value: unknown, location: string, min: number, max: number): number {
  if (!Number.isInteger(value) || typeof value !== 'number' || value < min || value > max)
    invalid(location, 'integer outside supported range');
  return value;
}
function id(value: string, location: string): string {
  if (!/^[a-z][a-z0-9-]{0,63}$/.test(value)) invalid(location, 'invalid identifier');
  return value;
}
function jsonObject(value: unknown, location: string): Record<string, JsonValue> {
  record(value, location);
  const check = (item: unknown, depth: number): void => {
    if (depth > 20) invalid(location, 'maximum nesting depth exceeded');
    if (item === null || typeof item === 'boolean' || typeof item === 'string') return;
    if (typeof item === 'number' && Number.isFinite(item)) return;
    if (Array.isArray(item)) {
      for (const child of item) check(child, depth + 1);
      return;
    }
    if (item && typeof item === 'object') {
      for (const child of Object.values(item)) check(child, depth + 1);
      return;
    }
    invalid(location, 'expected JSON values');
  };
  check(value, 0);
  if (Buffer.byteLength(JSON.stringify(value), 'utf8') > 65_536)
    invalid(location, 'object exceeds 64 KiB');
  return structuredClone(value) as Record<string, JsonValue>;
}
function parseFile(input: unknown): HhConfigFile {
  const file = record(input, 'root');
  keys(
    file,
    [
      'version',
      'memory',
      'logLevel',
      'gateway',
      'databasePath',
      'runtimeConfigPath',
      'ingestionConfigPath',
      'ingestionScope',
      'decision',
      'storage',
      'accounts',
      'debugExecution',
      'agent',
      'plugins',
      'pluginCatalog',
      'pluginDefaults',
      'models',
      'selfCheck',
      'startup',
      'eventMaxAgeSeconds',
    ],
    'root',
  );
  if (file['version'] !== 1) invalid('version', 'expected 1');
  if (file['eventMaxAgeSeconds'] !== undefined)
    integer(file['eventMaxAgeSeconds'], 'eventMaxAgeSeconds', 1, 315_360_000);
  if (file['startup'] !== undefined) {
    const startup = record(file['startup'], 'startup');
    for (const [key, value] of Object.entries(startup))
      if (typeof value !== 'boolean') invalid('startup.' + key, 'expected a boolean');
  }
  if (file['selfCheck'] !== undefined) {
    const selfCheck = record(file['selfCheck'], 'selfCheck');
    keys(selfCheck, ['enabled', 'intervalSeconds'], 'selfCheck');
    if (selfCheck['enabled'] !== undefined && typeof selfCheck['enabled'] !== 'boolean')
      invalid('selfCheck.enabled', 'expected a boolean');
    if (selfCheck['intervalSeconds'] !== undefined)
      integer(selfCheck['intervalSeconds'], 'selfCheck.intervalSeconds', 1, 315_360_000);
  }
  if (file['logLevel'] !== undefined) parseLogLevel(text(file['logLevel'], 'logLevel'));
  if (file['databasePath'] !== undefined) text(file['databasePath'], 'databasePath');
  if (
    file['debugExecution'] !== undefined &&
    !['echo', 'off'].includes(String(file['debugExecution']))
  )
    invalid('debugExecution', 'expected echo or off');
  if (file['gateway'] !== undefined) {
    const gateway = record(file['gateway'], 'gateway');
    keys(
      gateway,
      ['host', 'port', 'publicUrl', 'tls', 'allowedOrigins', 'syncIntervalMs', 'heartbeatMs'],
      'gateway',
    );
    if (gateway['host'] !== undefined) text(gateway['host'], 'gateway.host');
    if (gateway['publicUrl'] !== undefined) text(gateway['publicUrl'], 'gateway.publicUrl');
    if (gateway['tls'] !== undefined) {
      const tls = record(gateway['tls'], 'gateway.tls');
      keys(tls, ['certFile', 'keyFile'], 'gateway.tls');
      text(tls.certFile, 'gateway.tls.certFile');
      text(tls.keyFile, 'gateway.tls.keyFile');
    }
    if (gateway['port'] !== undefined) integer(gateway['port'], 'gateway.port', 0, 65535);
    if (gateway['syncIntervalMs'] !== undefined)
      integer(gateway['syncIntervalMs'], 'gateway.syncIntervalMs', 1, 60000);
    if (gateway['heartbeatMs'] !== undefined)
      integer(gateway['heartbeatMs'], 'gateway.heartbeatMs', 1, 300000);
    if (
      gateway['allowedOrigins'] !== undefined &&
      (!Array.isArray(gateway['allowedOrigins']) ||
        gateway['allowedOrigins'].some((origin) => typeof origin !== 'string'))
    )
      invalid('gateway.allowedOrigins', 'expected an array of origins');
    for (const origin of (gateway['allowedOrigins'] as string[]) ?? []) originUrl(origin);
  }
  for (const field of ['runtimeConfigPath', 'ingestionConfigPath', 'pluginCatalog'])
    if (file[field] !== undefined) text(file[field], field);
  if (file['ingestionScope'] !== undefined) assertDataScope(file['ingestionScope'] as never);
  if (file['storage'] !== undefined) {
    const storage = record(file['storage'], 'storage');
    keys(storage, ['dataRoot', 'legacyScope', 'legacyWorkspaceId', 'legacyV1Policy'], 'storage');
    text(storage['dataRoot'], 'storage.dataRoot');
    if (storage['legacyScope'] !== undefined) assertDataScope(storage['legacyScope'] as never);
    if (storage['legacyWorkspaceId'] !== undefined)
      text(storage['legacyWorkspaceId'], 'storage.legacyWorkspaceId');
    if (
      storage['legacyV1Policy'] !== undefined &&
      !['migrate', 'ignore', 'fail'].includes(String(storage['legacyV1Policy']))
    )
      invalid('storage.legacyV1Policy', 'expected migrate, ignore, or fail');
  }
  if (file['accounts'] !== undefined) parseAccounts(file['accounts'], 'accounts');
  if (file['agent'] !== undefined) {
    const agent = record(file['agent'], 'agent');
    keys(agent, ['provider', 'config'], 'agent');
    if (agent['provider'] !== undefined)
      id(text(agent['provider'], 'agent.provider'), 'agent.provider');
    if (agent['config'] !== undefined) jsonObject(agent['config'], 'agent.config');
  }
  if (file['plugins'] !== undefined) {
    const plugins = record(file['plugins'], 'plugins');
    for (const [name, value] of Object.entries(plugins)) {
      id(name, 'plugins');
      const plugin = record(value, 'plugins.' + name);
      keys(plugin, ['enabled', 'config'], 'plugins.' + name);
      if (typeof plugin['enabled'] !== 'boolean')
        invalid('plugins.' + name + '.enabled', 'expected a boolean');
      if (plugin['config'] !== undefined)
        jsonObject(plugin['config'], 'plugins.' + name + '.config');
    }
  }
  if (file['pluginDefaults'] !== undefined) {
    for (const [name, value] of Object.entries(record(file['pluginDefaults'], 'pluginDefaults'))) {
      id(name, 'pluginDefaults');
      const entry = record(value, 'pluginDefaults.' + name);
      keys(entry, ['enabled', 'config'], 'pluginDefaults.' + name);
      if (typeof entry['enabled'] !== 'boolean')
        invalid('pluginDefaults.' + name, 'expected enabled boolean');
      if (entry['config'] !== undefined)
        jsonObject(entry['config'], 'pluginDefaults.' + name + '.config');
    }
  }
  if (file['models'] !== undefined) {
    const models = record(file['models'], 'models');
    keys(models, ['defaultProvider', 'providers'], 'models');
    if (models['defaultProvider'] !== undefined)
      id(text(models['defaultProvider'], 'models.defaultProvider'), 'models.defaultProvider');
    const providers = record(models['providers'], 'models.providers');
    for (const [name, value] of Object.entries(providers)) {
      id(name, 'models.providers');
      const location = 'models.providers.' + name;
      const provider = record(value, location);
      keys(
        provider,
        [
          'enabled',
          'protocol',
          'baseUrl',
          'model',
          'apiKey',
          'apiKeyEnv',
          'timeoutMs',
          'parameters',
        ],
        location,
      );
      if (provider['enabled'] !== undefined && typeof provider['enabled'] !== 'boolean')
        invalid(location + '.enabled', 'expected a boolean');
      id(text(provider['protocol'], location + '.protocol'), location + '.protocol');
      text(provider['model'], location + '.model', 256);
      const url = text(provider['baseUrl'], location + '.baseUrl');
      try {
        const parsed = new URL(url);
        if (
          !['http:', 'https:'].includes(parsed.protocol) ||
          parsed.username ||
          parsed.password ||
          parsed.search ||
          parsed.hash
        )
          throw new Error();
      } catch {
        invalid(location + '.baseUrl', 'expected HTTP(S) URL without userinfo, query or fragment');
      }
      if (provider['apiKey'] !== undefined && provider['apiKeyEnv'] !== undefined)
        invalid(location, 'use apiKey or apiKeyEnv, not both');
      if (provider['apiKey'] !== undefined) text(provider['apiKey'], location + '.apiKey', 16384);
      if (
        provider['apiKeyEnv'] !== undefined &&
        !/^[A-Za-z_][A-Za-z0-9_]*$/.test(text(provider['apiKeyEnv'], location + '.apiKeyEnv', 256))
      )
        invalid(location + '.apiKeyEnv', 'invalid environment variable name');
      if (provider['timeoutMs'] !== undefined)
        integer(provider['timeoutMs'], location + '.timeoutMs', 1, 600000);
      if (provider['parameters'] !== undefined)
        jsonObject(provider['parameters'], location + '.parameters');
    }
  }
  return structuredClone(file) as unknown as HhConfigFile;
}
function originUrl(origin: string): void {
  try {
    const parsed = new URL(origin);
    if (!['http:', 'https:'].includes(parsed.protocol) || parsed.origin !== origin)
      throw new Error();
  } catch {
    throw new Error('HH_ALLOWED_ORIGINS / gateway.allowedOrigins must contain exact HTTP origins');
  }
}
function parseAccounts(value: unknown, location: string): LocalAccount[] {
  if (!Array.isArray(value) || !value.length || value.length > 100)
    invalid(location, 'expected 1–100 accounts');
  const accounts: LocalAccount[] = [];
  for (const raw of value) {
    const item = record(raw, location);
    keys(item, ['accountId', 'token', 'tenantId', 'manageHarnesses'], location);
    const manage = item['manageHarnesses'];
    if (manage !== undefined && typeof manage !== 'boolean')
      invalid(location + '.manageHarnesses', 'expected a boolean');
    const token = text(item['token'], location + '.token', 16384);
    if (token.length < 16) invalid(location, 'token must contain at least 16 characters');
    const scope = {
      accountId: text(item['accountId'], location + '.accountId'),
      tenantId: item['tenantId'] ?? 'local',
    };
    assertAccountScope(scope as LocalAccount);
    if (
      accounts.some(
        (account) =>
          (account.tenantId === scope.tenantId && account.accountId === scope.accountId) ||
          account.token === token,
      )
    )
      invalid(location, 'Account IDs and tokens must be unique');
    accounts.push({
      ...scope,
      token,
      ...(manage === undefined ? {} : { manageHarnesses: manage }),
    } as LocalAccount);
  }
  return accounts;
}

/** Pure parser. Environment overrides file values; no filesystem access. */
export function readConfig(
  env: Environment,
  input?: HhConfigFile,
  options: LoadConfigOptions = {},
): RuntimeServiceConfig {
  const file = input === undefined ? { version: 1 as const } : parseFile(input);
  const host = env['HH_HOST'] ?? file.gateway?.host ?? '127.0.0.1';
  validateGatewayAddress({ ...file.gateway, host });
  const port = env['HH_PORT'] ?? String(file.gateway?.port ?? 4317);
  if (!/^(0|[1-9][0-9]*)$/.test(port) || Number(port) > 65535)
    throw new Error('HH_PORT must be an integer between 0 and 65535');
  const token = env['HH_API_TOKEN'];
  if (token !== undefined && (token.length < 16 || /[\u0000-\u001f]/.test(token)))
    throw new Error('HH_API_TOKEN must contain at least 16 characters without controls');
  const accountJson = env['HH_ACCOUNTS_JSON'];
  let accounts = file.accounts ? parseAccounts(file.accounts, 'accounts') : [];
  if (accountJson !== undefined) {
    if (token !== undefined) throw new Error('Use HH_API_TOKEN or HH_ACCOUNTS_JSON, not both');
    let value: unknown;
    try {
      value = JSON.parse(accountJson);
    } catch {
      throw new Error('HH_ACCOUNTS_JSON must be a JSON array');
    }
    accounts = parseAccounts(value, 'HH_ACCOUNTS_JSON');
  } else if (token !== undefined)
    accounts = [{ accountId: 'local-developer', tenantId: 'local', token }];
  const mode = env['HH_DEBUG_EXECUTION'] ?? file.debugExecution;
  if (mode !== undefined && mode !== 'echo' && mode !== 'off')
    throw new Error('HH_DEBUG_EXECUTION must be echo or off');
  if (mode === 'echo' && !accounts.length)
    throw new Error('HH_DEBUG_EXECUTION requires configured account tokens');
  const allowedOrigins =
    env['HH_ALLOWED_ORIGINS'] !== undefined
      ? env['HH_ALLOWED_ORIGINS'].split(',').filter(Boolean)
      : (file.gateway?.allowedOrigins ??
        (file.gateway?.publicUrl ? [] : ['http://127.0.0.1:4318', 'http://localhost:4318']));
  for (const origin of allowedOrigins) originUrl(origin);
  const providers: Record<string, ModelProviderConfig> = {};
  for (const [name, provider] of Object.entries(file.models?.providers ?? {})) {
    if (provider.enabled === false) continue;
    const apiKey = provider.apiKeyEnv !== undefined ? env[provider.apiKeyEnv] : provider.apiKey;
    if (provider.apiKeyEnv !== undefined && !apiKey)
      invalid(
        'models.providers.' + name + '.apiKeyEnv',
        'referenced environment variable is missing or empty',
      );
    if (apiKey !== undefined) text(apiKey, 'models.providers.' + name + '.apiKey', 16384);
    providers[name] = {
      id: name,
      protocol: provider.protocol,
      baseUrl: provider.baseUrl,
      model: provider.model,
      timeoutMs: provider.timeoutMs ?? 60000,
      parameters: structuredClone(provider.parameters ?? {}),
      ...(apiKey === undefined ? {} : { apiKey }),
    };
  }
  const defaultProvider = file.models?.defaultProvider;
  if (defaultProvider !== undefined && !Object.hasOwn(providers, defaultProvider))
    invalid('models.defaultProvider', 'provider is missing or disabled');
  const { dataRoot, ...paths } = resolveServicePaths(file, env, options.cwd ?? process.cwd());
  const decision =
    file.decision === undefined ? undefined : readDecisionConfiguration(file.decision, env);
  let memory: ReturnType<typeof parseMemoryConfiguration>;
  try {
    memory = parseMemoryConfiguration(
      file.memory,
      path.resolve(options.cwd ?? process.cwd()),
      options.memoryEnvironment ?? env,
    );
  } catch {
    invalid('memory', 'invalid memory configuration');
  }
  return {
    ...(memory === undefined ? {} : { memory }),
    storage: { ...file.storage, dataRoot },
    eventMaxAgeSeconds: file.eventMaxAgeSeconds ?? 300,
    ...paths,
    ...(file.ingestionScope ? { ingestionScope: file.ingestionScope } : {}),
    ...(decision === undefined ? {} : { decision }),
    gateway: {
      ...file.gateway,
      host,
      port: Number(port),
      allowedOrigins,
      ...(file.gateway?.tls
        ? {
            tls: {
              certFile: path.resolve(options.cwd ?? process.cwd(), file.gateway.tls.certFile),
              keyFile: path.resolve(options.cwd ?? process.cwd(), file.gateway.tls.keyFile),
            },
          }
        : {}),
    },
    debugExecution: mode === 'echo',
    agent: {
      provider: file.agent?.provider ?? 'local',
      config: structuredClone(file.agent?.config ?? {}),
      baseDirectory: path.resolve(options.cwd ?? process.cwd()),
    },
    logLevel: parseLogLevel(env['HH_LOG_LEVEL'] ?? file.logLevel ?? 'info'),
    accounts,
    plugins: structuredClone(file.plugins ?? {}) as Record<string, PluginStaticConfiguration>,
    ...(file.pluginCatalog
      ? { pluginCatalog: path.resolve(options.cwd ?? process.cwd(), file.pluginCatalog) }
      : {}),
    ...(file.pluginDefaults ? { pluginDefaults: structuredClone(file.pluginDefaults) } : {}),
    models: { providers, ...(defaultProvider === undefined ? {} : { defaultProvider }) },
    ...(token === undefined ? {} : { apiToken: token }),
  };
}

/** Reads cwd/hh.json, or HH_CONFIG. An explicitly selected missing file is an error. */
export async function readConfigurationFile(
  env: Environment = process.env,
  options: LoadConfigOptions = {},
) {
  const cwd = path.resolve(options.cwd ?? process.cwd());
  const configured = env['HH_CONFIG'];
  if (configured !== undefined) text(configured, 'HH_CONFIG');
  const filename = path.resolve(cwd, configured ?? 'hh.json');
  let contents: string | undefined;
  try {
    contents = await readLocalConfigText(filename, { optional: configured === undefined });
  } catch {
    throw new Error(
      'Cannot read hh.json: check file path, permissions, UTF-8 and 1 MiB size limit',
    );
  }
  let file: HhConfigFile | undefined;
  if (contents !== undefined) {
    let value: unknown;
    try {
      value = JSON.parse(contents);
    } catch {
      throw new Error('hh.json must contain valid JSON');
    }
    file = parseFile(value);
  }
  return { file: file ?? { version: 1 as const }, directory: path.dirname(filename) };
}

export function resolveConfiguration(
  file: HhConfigFile,
  directory: string,
  env: Environment,
  options: LoadConfigOptions = {},
): RuntimeServiceConfig {
  const config = readConfig(env, file, { ...options, cwd: directory });
  const paths = resolveServicePaths(file, env, directory, options.cwd ?? process.cwd());
  return { ...config, databasePath: paths.databasePath };
}

export async function loadConfig(
  env: Environment = process.env,
  options: LoadConfigOptions = {},
): Promise<RuntimeServiceConfig> {
  const { file, directory } = await readConfigurationFile(env, options);
  return resolveConfiguration(file, directory, env, options);
}
