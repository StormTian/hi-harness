import { isDeepStrictEqual } from 'node:util';
import { createHash } from 'node:crypto';
import { dirname, extname, isAbsolute, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { readLocalConfigText, readPackageAsset } from '@hi-harness/fs';
import {
  ApplicationError,
  pluginDisplayLocalizationSchema,
  pluginPackageSpec,
  PluginPermissionError,
  pluginPermissionsSchema,
  pluginLocaleTagSchema,
  type PluginManifest,
  type PluginCatalogEntry,
  type DesktopDecisionContribution,
} from '@hi-harness/contracts';
import { z } from 'zod';
import type { StorageFormatRegistration } from '@hi-harness/storage';
import type {
  AgentDefineProviderPlugin,
  DecisionProviderPlugin,
  PluginDefinition,
  PluginRegistration,
  StoragePluginDefinition,
  StoragePluginRegistration,
} from './api.js';
import type { ChannelPluginFactory } from './channel-deployment.js';
import type { PluginRegistry } from './registry.js';
import { prepareInstalledPets, type PetCatalogPort } from './pets.js';

const id = z.string().regex(/^[a-z][a-z0-9-]{0,63}$/);
const assetPath = z
  .string()
  .regex(/^[a-zA-Z0-9_/-]+(?:\.[a-zA-Z0-9_-]+)*$/)
  .refine((path) => path.split('/').every((part) => part !== '' && part !== '.' && part !== '..'));
const capability = z.enum([
  'hooks:listen',
  'tools:register',
  'events:read',
  'channels:deliver',
  'channels:invoke',
  'channels:manage',
  'ideas:register',
  'http:register',
  'conversation:push',
  'prompt:transform',
  'storage:read',
  'storage:write',
  'storage:intercept',
  'secrets:manage',
]);
const ui = z
  .strictObject({
    contractVersion: z.literal(1),
    defaultLocale: pluginLocaleTagSchema.optional(),
    entries: z
      .strictObject({
        desktop: assetPath.optional(),
        ios: assetPath.optional(),
        android: assetPath.optional(),
      })
      .refine((entries) => Object.keys(entries).length > 0),
    files: z
      .array(z.strictObject({ path: assetPath, sha256: z.string().regex(/^[a-f0-9]{64}$/) }))
      .min(1)
      .max(256),
    contributions: z
      .array(
        z.strictObject({
          id,
          label: z.string().min(1).max(100),
          labels: z.record(pluginLocaleTagSchema, z.string().max(100)).optional(),
          kind: z.enum(['page', 'slot']),
          target: z.string().regex(/^[a-z][a-z0-9.-]{0,100}$/),
          mode: z.enum(['append', 'replace']),
          replaces: z
            .string()
            .regex(/^[a-z][a-z0-9.:-]{0,150}$/)
            .optional(),
          layout: z.enum(['document', 'workspace']).optional(),
          icon: assetPath.optional(),
          order: z.number().int().min(-1000).max(1000).optional(),
        }),
      )
      .max(32),
  })
  .superRefine((value, context) => {
    if (
      Object.values(value.entries).some(
        (entry) => !value.files.some((file) => file.path === entry),
      ) ||
      new Set(value.files.map((file) => file.path)).size !== value.files.length ||
      new Set(value.contributions.map((item) => item.id)).size !== value.contributions.length ||
      (!value.defaultLocale && value.contributions.some((item) => item.labels)) ||
      value.contributions.some(
        (item) =>
          item.icon &&
          !['ideas', 'apps', 'link', 'puzzle'].includes(item.icon) &&
          !value.files.some((file) => file.path === item.icon),
      ) ||
      value.contributions.some((item) => (item.mode === 'replace') !== Boolean(item.replaces))
    )
      context.addIssue({
        code: 'custom',
        message: 'Invalid UI entry, contributions or resource allowlist',
      });
  });
const manifest = z.strictObject({
  id,
  kind: z.enum(['extension', 'channel', 'decision', 'agent-definition', 'runtime', 'storage']),
  version: z.string().regex(/^[a-zA-Z0-9][a-zA-Z0-9._-]{0,79}$/),
  contractVersion: z.number().int().positive(),
  implementation: z.enum(['implemented', 'experimental', 'scaffold']),
  capabilities: z.array(capability).optional(),
  name: z.string().min(1).max(100).optional(),
  description: z.string().max(1000).optional(),
  localization: pluginDisplayLocalizationSchema.optional(),
  ui: ui.optional(),
});
const schema = z.strictObject({
  version: z.literal(1),
  desktop: z.strictObject({ defaultPetId: id }).optional(),
  plugins: z
    .array(
      z.union([
        z.strictObject({
          manifest,
          module: z.string().min(1),
          export: z.string().regex(/^[a-zA-Z_$][\w$]*$/),
          grants: z.array(capability).default([]),
          tools: z
            .array(
              z.strictObject({
                name: z.string().regex(/^[A-Za-z][A-Za-z0-9_]{0,63}$/),
                description: z.string().min(1),
                inputSchema: z.json(),
                interactiveOnly: z.literal(true).optional(),
              }),
            )
            .max(256)
            .optional(),
          storageCollections: z.array(z.string().min(1)).default([]),
          /** Asset root relative to the resolved server module, not the current working directory. */
          assets: z.string().optional(),
          configurationKey: id.optional(),
          configurationOptional: z.literal(true).optional(),
          desktopSetup: z.literal(true).optional(),
          desktopDecision: z
            .strictObject({
              label: z.string().min(1).max(100),
              labels: z.record(z.string(), z.string().min(1).max(100)).optional(),
              description: z.string().max(1000),
              authentication: z.enum(['token', 'account', 'none']),
              loginProviderId: id.optional(),
              previousPreset: z
                .strictObject({ providerId: id, model: z.string(), keepEmptyForModel: z.string() })
                .optional(),
              defaultModel: z.string().max(256),
              defaultEndpoint: z.url().optional(),
              modelOptional: z.boolean().optional(),
            })
            .refine(
              (value) => (value.authentication === 'account') === Boolean(value.loginProviderId),
            )
            .optional(),
          defaults: z
            .strictObject({
              enabled: z.boolean(),
              config: z.record(z.string(), z.json()).optional(),
            })
            .optional(),
        }),
        z.strictObject({
          manifest: z.looseObject({
            id,
            kind: z.literal('pet'),
            version: z.string().regex(/^[a-zA-Z0-9][a-zA-Z0-9._-]{0,79}$/),
            name: z.string().min(1).max(100),
            description: z.string().max(1000).optional(),
          }),
          assets: z.unknown(),
          files: z.unknown(),
          contentDigest: z.unknown(),
        }),
      ]),
    )
    .max(256),
});
export interface InstalledPlugins {
  register(registry: PluginRegistry): void;
  storages(isEnabled?: (pluginId: string) => boolean): Promise<StoragePluginRegistration[]>;
  extensions(): PluginRegistration[];
  agents(): AgentDefineProviderPlugin[];
  channels(): ChannelPluginFactory[];
  desktopDecisions(): readonly DesktopDecisionContribution[];
  decision(id: string): Promise<DecisionProviderPlugin>;
  pets(registry: PluginRegistry): PetCatalogPort;
}

const storageFormatNamePattern = /^[a-z][a-z0-9]*(?:-[a-z0-9]+)*$/;

function validateStorageFormatRegistration(value: unknown): StorageFormatRegistration {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new Error('Invalid storage format registration');
  }
  const candidate = value as Record<string, unknown>;
  if (
    typeof candidate['format'] !== 'string' ||
    candidate['format'].length > 64 ||
    !storageFormatNamePattern.test(candidate['format'])
  ) {
    throw new Error('Invalid storage format name');
  }
  if (
    typeof candidate['formatVersion'] !== 'number' ||
    !Number.isSafeInteger(candidate['formatVersion']) ||
    candidate['formatVersion'] < 1
  ) {
    throw new Error('Invalid storage formatVersion');
  }
  if (
    candidate['displayName'] !== undefined &&
    (typeof candidate['displayName'] !== 'string' || candidate['displayName'].length === 0)
  ) {
    throw new Error('Invalid storage format displayName');
  }
  if (candidate['creatable'] !== undefined && typeof candidate['creatable'] !== 'boolean') {
    throw new Error('Invalid storage format creatable flag');
  }
  const factory = candidate['factory'];
  if (
    !factory ||
    typeof factory !== 'object' ||
    typeof (factory as Record<string, unknown>)['open'] !== 'function'
  ) {
    throw new Error('Storage format registration requires a factory with open()');
  }
  return value as StorageFormatRegistration;
}
const mime: Record<string, string> = {
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.woff2': 'font/woff2',
};
async function readUiAsset(
  root: string,
  files: NonNullable<PluginManifest['ui']>['files'],
  path: string,
  prefix = '',
) {
  const file = files.find((file) => file.path === path);
  const contentType = mime[extname(path)];
  if (!file || !contentType) throw new ApplicationError('not_found', 'Plugin asset not found');
  const bytes = await readPackageAsset(root, prefix + file.path);
  if (createHash('sha256').update(bytes).digest('hex') !== file.sha256)
    throw new ApplicationError('unavailable', 'Plugin asset integrity check failed');
  return { bytes, contentType };
}

/** Local installation authority. Neither the catalog path nor module specifiers come from HTTP. */
export async function loadInstalledPlugins(
  filename: string,
  resolvePackage: (specifier: string) => string,
  options?: { loadPets?: boolean | undefined },
): Promise<InstalledPlugins> {
  const loadPets = options?.loadPets ?? true;
  const text = await readLocalConfigText(filename);
  let value: unknown;
  try {
    value = JSON.parse(text!);
  } catch {
    throw new Error('Invalid installed plugin catalog JSON');
  }
  const parsed = schema.safeParse(value);
  if (!parsed.success) throw new Error('Invalid installed plugin catalog');
  // JSON input cannot contain explicit undefined properties; Zod optional fields are wider.
  const all = parsed.data.plugins;
  if (new Set(all.map((entry) => entry.manifest.id)).size !== all.length)
    throw new Error('Duplicate installed plugin ID');
  const pets = loadPets
    ? await prepareInstalledPets(
        all.filter((entry) => !('module' in entry)),
        dirname(filename),
        parsed.data.desktop?.defaultPetId,
      )
    : undefined;
  const entries = all
    .filter((entry) => 'module' in entry)
    .map((entry) => ({
      ...entry,
      manifest: entry.manifest as PluginManifest,
    }));
  const channels = entries.filter((entry) => entry.manifest.kind === 'channel');
  if (
    new Set(channels.map((entry) => entry.configurationKey ?? entry.manifest.id)).size !==
    channels.length
  )
    throw new Error('Duplicate channel configuration key');
  if (new Set(entries.map((entry) => entry.manifest.id)).size !== entries.length)
    throw new Error('Duplicate installed plugin ID');
  if (
    entries.some(
      (entry) =>
        (entry.desktopSetup && entry.manifest.kind !== 'channel') ||
        (entry.desktopDecision && entry.manifest.kind !== 'decision'),
    )
  )
    throw new Error('Invalid desktop plugin contribution');
  const statuses = new Map<string, NonNullable<PluginCatalogEntry['installation']>>();
  const modules = new Map<string, Promise<unknown>>();
  const urls = new Map<string, string>();
  for (const entry of entries) {
    statuses.set(
      entry.manifest.id,
      entry.manifest.contractVersion === 1
        ? { state: 'unloaded' }
        : { state: 'error', error: 'Unsupported plugin contract version' },
    );
  }
  function url(entry: (typeof entries)[number]) {
    let value = urls.get(entry.manifest.id);
    if (!value) {
      value =
        entry.module.startsWith('.') || isAbsolute(entry.module)
          ? pathToFileURL(resolve(dirname(filename), entry.module)).href
          : resolvePackage(entry.module);
      if (new URL(value).protocol !== 'file:')
        throw new Error('Only installed local plugin modules are supported');
      urls.set(entry.manifest.id, value);
    }
    return value;
  }
  function verify(expected: PluginManifest, actual: PluginManifest) {
    if (
      !actual ||
      ['id', 'kind', 'version', 'contractVersion', 'implementation'].some(
        (key) => actual[key as keyof PluginManifest] !== expected[key as keyof PluginManifest],
      ) ||
      JSON.stringify([...(actual.capabilities ?? [])].sort()) !==
        JSON.stringify([...(expected.capabilities ?? [])].sort())
    )
      throw new Error('Installed plugin manifest does not match module');
  }
  function load(entry: (typeof entries)[number]): Promise<unknown> {
    const pluginId = entry.manifest.id;
    let pending = modules.get(pluginId);
    if (!pending) {
      pending = (async () => {
        try {
          if (entry.manifest.contractVersion !== 1) throw new Error('Unsupported plugin contract');
          // Reviewed dynamic import boundary: only trusted, locally installed catalog entries.
          const namespace = (await import(url(entry))) as Record<string, unknown>;
          const exported = namespace[entry.export];
          const value = Array.isArray(exported)
            ? exported.find(
                (plugin: { manifest?: PluginManifest }) => plugin.manifest?.id === pluginId,
              )
            : exported;
          if (!value || typeof value !== 'object') throw new Error('Missing plugin export');
          if (entry.manifest.kind === 'channel') {
            const factory = value as ChannelPluginFactory;
            if (
              factory.id !== (entry.configurationKey ?? pluginId) ||
              typeof factory.configure !== 'function'
            )
              throw new Error('Invalid channel factory');
            if (
              entry.desktopSetup &&
              (!factory.desktop ||
                typeof factory.desktop.bundle !== 'function' ||
                typeof factory.desktop.prepare !== 'function')
            )
              throw new Error('Invalid desktop channel setup');
          } else if (entry.manifest.kind === 'storage') {
            const storagePlugin = value as StoragePluginDefinition;
            verify(entry.manifest, storagePlugin.manifest);
            const hasCreate = typeof storagePlugin.create === 'function';
            const hasFormat = storagePlugin.storageFormat !== undefined;
            if (!hasCreate && !hasFormat) {
              throw new Error('Invalid storage plugin export');
            }
            if (hasFormat) {
              validateStorageFormatRegistration(storagePlugin.storageFormat);
            }
          } else {
            verify(entry.manifest, (value as PluginDefinition).manifest);
            if (typeof (value as PluginDefinition).create !== 'function')
              throw new Error('Invalid plugin factory');
          }
          statuses.set(pluginId, { state: 'loaded' });
          return value;
        } catch {
          statuses.set(pluginId, {
            state: 'error',
            error: 'Plugin module unavailable or incompatible; check installation and restart',
          });
          throw new ApplicationError('unavailable', 'Plugin module unavailable: ' + pluginId);
        }
      })();
      modules.set(pluginId, pending);
    }
    return pending;
  }
  const family = (kind: PluginManifest['kind']) =>
    entries.filter((entry) => entry.manifest.kind === kind && entry.manifest.contractVersion === 1);
  return {
    register(registry) {
      pets?.register(registry);
      for (const entry of entries)
        registry.register({
          manifest: entry.manifest,
          installation: () => ({ ...statuses.get(entry.manifest.id)! }),
        });
    },
    pets: (registry) => {
      if (!pets) throw new Error('Installed plugin catalog loaded without pets');
      return pets.port(registry);
    },
    async storages(isEnabled = () => true): Promise<StoragePluginRegistration[]> {
      const storageEntries = entries.filter(
        (entry) => entry.manifest.kind === 'storage' && isEnabled(entry.manifest.id),
      );
      const seenFormats = new Set<string>();
      const loadedRegistrations: StoragePluginRegistration[] = [];

      // Fail closed: any incompatible, unreadable, or malformed storage plugin rejects startup.
      for (const entry of storageEntries) {
        if (entry.manifest.contractVersion !== 1) {
          statuses.set(entry.manifest.id, {
            state: 'error',
            error: 'Unsupported plugin contract version',
          });
          throw new ApplicationError(
            'unavailable',
            'Unsupported storage plugin contract version: ' + entry.manifest.id,
          );
        }
        const plugin = (await load(entry)) as StoragePluginDefinition;
        let formats: readonly StorageFormatRegistration[];
        try {
          if (typeof plugin.create === 'function') {
            const created = await plugin.create();
            const list = Array.isArray(created) ? created : [created];
            if (list.length === 0) {
              throw new Error('Storage plugin returned no format registrations');
            }
            formats = list.map((item) => validateStorageFormatRegistration(item));
          } else {
            formats = [validateStorageFormatRegistration(plugin.storageFormat)];
          }
        } catch (error) {
          statuses.set(entry.manifest.id, {
            state: 'error',
            error: 'Storage plugin unavailable or incompatible; check installation and restart',
          });
          if (error instanceof ApplicationError) throw error;
          throw new ApplicationError(
            'unavailable',
            'Invalid storage plugin registration: ' + entry.manifest.id,
          );
        }
        const storageManifest = { ...entry.manifest, kind: 'storage' as const };
        const migratorHooks = {
          ...(typeof plugin.migrateFromV1 === 'function'
            ? { migrateFromV1: plugin.migrateFromV1 }
            : {}),
          ...(typeof plugin.migrateFromV2 === 'function'
            ? { migrateFromV2: plugin.migrateFromV2 }
            : {}),
          ...(typeof plugin.cleanupAbandonedStaging === 'function'
            ? { cleanupAbandonedStaging: plugin.cleanupAbandonedStaging }
            : {}),
        };
        for (const storageFormat of formats) {
          const key = `${storageFormat.format}@${storageFormat.formatVersion}`;
          if (seenFormats.has(key)) {
            statuses.set(entry.manifest.id, {
              state: 'error',
              error: `Duplicate storage format registration: ${key}`,
            });
            throw new ApplicationError(
              'conflict',
              `Duplicate storage format registration "${key}" from plugin "${entry.manifest.id}"`,
            );
          }
          seenFormats.add(key);
          loadedRegistrations.push({ manifest: storageManifest, storageFormat, ...migratorHooks });
        }
      }
      return loadedRegistrations;
    },
    extensions: () =>
      family('extension').map((entry) => ({
        definition: {
          manifest: entry.manifest,
          ...(entry.tools && {
            tools: entry.tools.map(({ interactiveOnly, ...tool }) => ({
              ...tool,
              ...(interactiveOnly ? { interactiveOnly } : {}),
            })),
          }),
          create: async (context) => ((await load(entry)) as PluginDefinition).create(context),
        },
        grants: entry.grants,
        storageCollections: entry.storageCollections,
        ...(entry.defaults
          ? {
              defaults: {
                enabled: entry.defaults.enabled,
                ...(entry.defaults.config ? { config: entry.defaults.config } : {}),
              },
            }
          : {}),
        ...(entry.manifest.ui
          ? {
              async readAsset(path: string) {
                const root = resolve(dirname(fileURLToPath(url(entry))), entry.assets ?? '.');
                return readUiAsset(root, entry.manifest.ui!.files, path);
              },
            }
          : {}),
      })),
    agents: () =>
      family('agent-definition').map((entry) => ({
        manifest: { ...entry.manifest, kind: 'agent-definition' as const },
        create: async (input) => ((await load(entry)) as AgentDefineProviderPlugin).create(input),
      })),
    channels: () =>
      family('channel').map((entry) => ({
        id: entry.configurationKey ?? entry.manifest.id,
        pluginId: entry.manifest.id,
        ...(entry.configurationOptional ? { configurationOptional: true as const } : {}),
        ...(entry.desktopSetup
          ? {
              desktop: {
                async bundle(
                  value: unknown,
                  context: { baseDirectory: string; resources: string },
                ) {
                  await ((await load(entry)) as ChannelPluginFactory).desktop!.bundle(
                    value,
                    context,
                  );
                },
                async prepare(value: unknown, context: { directory: string; resources: string }) {
                  return ((await load(entry)) as ChannelPluginFactory).desktop!.prepare(
                    value,
                    context,
                  );
                },
              },
            }
          : {}),
        async configure(value, context) {
          const deployment = await ((await load(entry)) as ChannelPluginFactory).configure(
            value,
            context,
          );
          try {
            verify(entry.manifest, deployment.manifest);
          } catch (error) {
            await deployment.close();
            throw error;
          }
          return deployment;
        },
      })),
    desktopDecisions: () =>
      family('decision').flatMap((entry) =>
        entry.desktopDecision
          ? [
              {
                providerId: entry.manifest.id,
                ...entry.desktopDecision,
              } as DesktopDecisionContribution,
            ]
          : [],
      ),
    async decision(pluginId) {
      const entry = family('decision').find((entry) => entry.manifest.id === pluginId);
      if (!entry) throw new Error('Decision provider is not installed or compatible');
      const plugin = (await load(entry)) as DecisionProviderPlugin;
      if (typeof plugin.parseConfig !== 'function') throw new Error('Invalid decision parser');
      return plugin;
    },
  };
}

// Runtime-installed packages run as trusted Node code. Only grant scoped extension APIs.
const packageUi = ui.refine(
  ({ entries, contributions }) =>
    entries.desktop?.endsWith('.js') &&
    Object.keys(entries).length === 1 &&
    contributions.length > 0 &&
    contributions.every(
      (item) => item.kind === 'page' && item.target === 'app.navigation' && item.mode === 'append',
    ),
  'An npm UI may only append desktop settings pages',
);
const serverManifest = manifest.omit({ ui: true }).extend({
  kind: z.enum(['extension', 'channel']),
  contractVersion: z.literal(1),
  implementation: z.enum(['implemented', 'experimental']),
  capabilities: z
    .array(
      z.enum([
        'hooks:listen',
        'storage:intercept',
        'events:read',
        'channels:invoke',
        'channels:deliver',
        'channels:manage',
        'secrets:manage',
        'tools:register',
        'http:register',
        'prompt:transform',
        'storage:read',
        'storage:write',
      ]),
    )
    .optional(),
});
const packageManifest = serverManifest.extend({ ui: packageUi.optional() });
const packageMetadata = z.object({
  name: z.string(),
  version: z.string(),
  hhPlugin: z.strictObject({
    kind: z.enum(['extension', 'channel']),
    permissions: pluginPermissionsSchema.optional(),
    schemaVersion: z.number().int().nonnegative().optional(),
    exclusive: z.boolean().optional(),
    ui: packageUi.optional(),
    entry: z
      .string()
      .transform((value) => value.replace(/^\.\//, ''))
      .pipe(assetPath.regex(/\.(?:cjs|mjs|js)$/)),
    export: z
      .string()
      .regex(/^[a-zA-Z_$][\w$]*$/)
      .default('default'),
  }),
});
const sourceSchema = z.strictObject({
  directory: z.uuid(),
  name: z.string(),
  version: z.string(),
  manifest: packageManifest,
  permissions: pluginPermissionsSchema.optional(),
  schemaVersion: z.number().int().nonnegative().optional(),
  exclusive: z.boolean().optional(),
});
const channelPresentation = z.object({
  name: z.string().min(1),
  description: z.string(),
  summary: z.string(),
  logo: z.string(),
  categories: z.array(z.string()).optional(),
  abilities: z.array(z.string()),
  permissions: z.array(z.string()),
  sources: z.array(
    z.object({
      id: z.string().min(1),
      name: z.string(),
      icon: z.enum(['mail', 'message', 'calendar', 'document', 'notification', 'computer']),
      eventApp: z.string().optional(),
    }),
  ),
  userCreated: z.literal(false).optional(),
  nativeOnly: z.literal(false).optional(),
});
const basicPermissions = new Set([
  'tools:register',
  'http:register',
  'prompt:transform',
  'storage:read',
  'storage:write',
]);
function checkPermissions(source: ExtensionSource) {
  const { permissions = [], manifest } = source;
  const collections = permissions
    .filter((p) => p.startsWith('storage:intercept:'))
    .map((p) => p.slice('storage:intercept:'.length));
  const elevated = (manifest.capabilities ?? []).filter((c) => !basicPermissions.has(c));
  if (manifest.kind === 'channel') {
    if (
      permissions.length !== 1 ||
      permissions[0] !== 'channel:register' ||
      manifest.capabilities?.length ||
      source.schemaVersion
    )
      throw new Error('Invalid channel permissions');
  } else if (
    elevated.some((c) =>
      c === 'storage:intercept' ? !collections.length : !permissions.includes(c),
    ) ||
    permissions.some(
      (p) =>
        !(manifest.capabilities ?? []).some((c) =>
          c === 'storage:intercept' ? p.startsWith('storage:intercept:') : p === c,
        ),
    )
  )
    throw new Error('Package permissions do not match its manifest');
  return collections;
}
export type ExtensionSource = z.infer<typeof sourceSchema>;

async function packageDefinition(
  root: string,
  source: Pick<ExtensionSource, 'name' | 'directory'>,
  version?: string,
  allowed: readonly string[] = [],
) {
  const directory = resolve(root, source.directory, 'node_modules', source.name);
  const bytes = await readPackageAsset(directory, 'package.json');
  const metadata = packageMetadata.parse(JSON.parse(new TextDecoder().decode(bytes)));
  if (
    metadata.name !== source.name ||
    (version && metadata.version !== version) ||
    !pluginPackageSpec(metadata.name + '@' + metadata.version)
  )
    throw new Error('Unexpected npm package identity');
  const { entry, export: key, ui, kind, schemaVersion, exclusive } = metadata.hhPlugin;
  const permissions =
    metadata.hhPlugin.permissions ?? (kind === 'channel' ? ['channel:register'] : []);
  const missing = permissions.filter((p) => !allowed.includes(p));
  if (missing.length) throw new PluginPermissionError(missing);
  const policy = {
    ...(permissions.length && { permissions }),
    ...(schemaVersion !== undefined && { schemaVersion }),
    ...(exclusive !== undefined && { exclusive }),
  };
  // Validate the complete UI before publishing a page or running the extension.
  if (ui) {
    for (const file of ui.files) await readUiAsset(directory, ui.files, file.path, 'ui/');
  }
  // Validate the local entry's containment, size and file type before importing it.
  await readPackageAsset(directory, entry);
  const namespace = await import(pathToFileURL(resolve(directory, entry)).href);
  const definition = namespace[key] as PluginDefinition;
  if (typeof definition?.create !== 'function') throw new Error('Missing extension factory');
  const parsed = serverManifest.parse(definition.manifest);
  if (parsed.kind !== kind) throw new Error('Plugin kind does not match package metadata');
  if (kind === 'channel') {
    const channel = definition as unknown as import('./api.js').PackageChannel;
    channelPresentation.parse(channel.presentation);
    if (channel.toolExposure === 'direct')
      throw new Error('Dynamic channels must use tool discovery');
    if (
      channel.authorization &&
      (channel.authorization.accountWide ||
        ['begin', 'status', 'revoke'].some(
          (key) => typeof Reflect.get(channel.authorization!, key) !== 'function',
        ))
    )
      throw new Error('Invalid channel authorization');
  }
  return {
    definition,
    source: {
      ...source,
      ...policy,
      version: metadata.version,
      manifest: { ...parsed, ...(ui && { ui }) },
    },
  };
}

export async function prepareExtension(
  root: string,
  directory: string,
  name: string,
  version?: string,
  allowed: readonly string[] = [],
  previous?: ExtensionSource,
) {
  const loaded = await packageDefinition(root, { directory, name }, version, allowed);
  const { source } = loaded;
  const registration = packageRegistration(root, source, loaded.definition);
  // Legacy packages declare their basic grants in the JS manifest only.
  if (previous) {
    const missing = (source.manifest.capabilities ?? []).filter(
      (c) =>
        basicPermissions.has(c) &&
        !previous.manifest.capabilities?.some((old) => old === c) &&
        !allowed.includes(c),
    );
    if (missing.length) throw new PluginPermissionError(missing);
  }
  return { source, registration };
}

export function packageRegistration(
  root: string,
  saved: ExtensionSource,
  loaded?: PluginDefinition,
): PluginRegistration {
  const source = sourceSchema.parse(saved);
  if (pluginPackageSpec(source.name + '@' + source.version)?.name !== source.name)
    throw new Error('Invalid stored package');
  const files = source.manifest.ui?.files;
  const storageCollections = checkPermissions(source);
  async function load() {
    if (!loaded) {
      const current = await packageDefinition(
        root,
        { name: source.name, directory: source.directory },
        source.version,
        source.permissions,
      );
      if (!isDeepStrictEqual(current.source, source))
        throw new Error('Installed plugin metadata changed');
      loaded = current.definition;
    }
    return loaded;
  }
  return {
    storageCollections,
    ...(source.manifest.kind === 'channel' && {
      async loadChannel() {
        return (await load()) as unknown as import('./api.js').PackageChannel;
      },
    }),
    async migrate(value, from, to) {
      const definition = await load();
      if (typeof definition.migrate !== 'function') throw new Error('Missing plugin migration');
      return definition.migrate(value, from, to);
    },
    ...(files && {
      readAsset: (path: string) =>
        readUiAsset(
          resolve(root, source.directory, 'node_modules', source.name),
          files,
          path,
          'ui/',
        ),
    }),
    grants: source.manifest.capabilities ?? [],
    definition: {
      manifest: source.manifest as PluginManifest,
      async create(context) {
        return (await load()).create(context);
      },
    },
  };
}
