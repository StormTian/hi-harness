import { resolve } from 'node:path';
import semver from 'semver';
import {
  activationResources,
  notification,
  migrateRecords,
  type Cleanup,
  type Observer,
} from './plugin-lifecycle.js';
import { removeDirectory } from '@hi-harness/fs';
import { packageRegistration, prepareExtension, type ExtensionSource } from './loader.js';
import { discoverPackages, executePackage, packageTools } from './package-tools.js';
import {
  ideaDefinitionSchema,
  ideaPreparationSchema,
  startIdeaSchema,
  ideaStatusSchema,
} from '@hi-harness/contracts';
import { z } from 'zod';
import { AsyncLocalStorage } from 'node:async_hooks';
import { createHash, randomUUID } from 'node:crypto';
import {
  ApplicationError,
  ChannelError,
  dataScopeKey,
  pluginPackageSpec,
  PluginPermissionError,
  pluginPermissionsSchema,
  type PluginInstallation,
  type PluginUninstallResult,
  type PluginUpdateResult,
  type ConversationRunDetail,
  type DiagnosticRange,
  type JsonValue,
  type Page,
  type PluginCapability,
  type PluginView,
  type RequestContext,
  type ToolDefinition,
  type ToolInvocation,
} from '@hi-harness/contracts';
import { observePreparation } from '@hi-harness/observability';
import type {
  ConversationRowQuery,
  DiagnosticCollection,
  StoredRecord,
  StorageService,
  StorageTransaction,
  StorageTransactionOptions,
  StoredScheduleQuery,
} from '@hi-harness/storage';
import type {
  PluginHost,
  PluginHostContext,
  PluginLifecycle,
  PluginRegistration,
  StorageInterceptor,
} from './api.js';
import type { PluginHostDependencies } from './ports.js';
import { createPluginRegistry } from './registry.js';

const promptTransformResult = z.strictObject({
  text: z.string().max(1_048_576),
  memoryRecall: z
    .strictObject({
      source: z.string().min(1).max(128),
      items: z
        .array(
          z.strictObject({
            content: z.string().min(1).max(32000),
            title: z.string().max(512).optional(),
            readPath: z.string().max(512).optional(),
            memoryId: z.string().max(128).optional(),
            confidence: z.number().min(0).max(1).optional(),
            occurredAt: z.iso.date().optional(),
          }),
        )
        .max(50),
      partial: z.boolean(),
      reason: z.string().max(256).optional(),
    })
    .optional(),
});

type Settings = {
  source?: ExtensionSource;
  schemaVersion?: number;
  version: string;
  enabled: boolean;
  config: Record<string, JsonValue>;
};
type Route = Parameters<PluginHostContext['http']['register']>[0];
interface Instance {
  activationId: string;
  registration: PluginRegistration;
  context: RequestContext;
  settings: Settings;
  state: PluginView['state'];
  error?: string;
  abort: AbortController;
  ideas: Map<string, Parameters<PluginHostContext['ideas']['register']>>;
  routes: Route[];
  tools: Array<{
    definition: ToolDefinition;
    handle: (call: ToolInvocation) => Promise<JsonValue>;
    available?: () => Promise<boolean>;
  }>;
  outputs: import('@hi-harness/contracts').OutputChannel[];
  prompts: Array<Parameters<PluginHostContext['prompts']['transform']>[0]>;
  storage: StorageInterceptor[];
  cleanups: Cleanup[];
  observers: Observer[];
  lifecycle?: PluginLifecycle;
  pending: Set<Promise<unknown>>;
}
const capabilities: readonly PluginCapability[] = [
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
];
const registry = 'plugin_registry_v1';
const key = (context: RequestContext) => dataScopeKey(context.scope);
const digest = (value: unknown) => createHash('sha256').update(JSON.stringify(value)).digest('hex');
function json(value: unknown): JsonValue {
  const encoded = JSON.stringify(value);
  if (encoded === undefined || encoded.length > 1_048_576)
    throw new ApplicationError('invalid_request', 'Plugin JSON is missing or exceeds 1 MiB');
  return JSON.parse(encoded) as JsonValue;
}
function freeze<T>(value: T): T {
  if (value && typeof value === 'object') {
    Object.freeze(value);
    for (const child of Object.values(value)) freeze(child);
  }
  return value;
}

/** Trusted, in-process extensions. This is a capability boundary, not a code sandbox. */
export function createPluginHost(deps: PluginHostDependencies): PluginHost {
  const catalog = deps.registry ?? createPluginRegistry();
  const registrations = new Map<string, PluginRegistration>();
  const scopes = new Map<string, Map<string, Instance>>();
  const initializing = new Map<string, Promise<void>>();
  const mutations = new Map<string, Promise<unknown>>();
  const inStorageHook = new AsyncLocalStorage<boolean>();
  const notifying = new AsyncLocalStorage<boolean>();
  const invocationContext = new AsyncLocalStorage<RequestContext>();
  let closing = false;
  let closePromise: Promise<void> | undefined;

  function invoke<T>(context: RequestContext, operation: () => Promise<T>): Promise<T> {
    return invocationContext.run(freeze(structuredClone(context)), operation);
  }
  function caller(entry: Instance): RequestContext {
    const context = invocationContext.getStore() ?? entry.context;
    if (key(context) !== key(entry.context))
      throw new ApplicationError('forbidden', 'Plugin invocation scope mismatch');
    return context;
  }

  function available() {
    if (closing) throw new ApplicationError('unavailable', 'Plugin host is closing');
    if (inStorageHook.getStore())
      throw new ApplicationError('conflict', 'Host reentry is unavailable inside storage hooks');
  }
  function view(entry: Instance): PluginView {
    return structuredClone({
      manifest: entry.registration.definition.manifest,
      state: entry.state,
      desiredEnabled: entry.settings.enabled,
      configurationSource: entry.registration.staticConfiguration ? 'file' : 'runtime',
      removable: Boolean(entry.settings.source),
      ...(entry.settings.source ? { packageName: entry.settings.source.name } : {}),
      // Static parameters may contain deployment secrets. Only setup receives them.
      config: entry.registration.staticConfiguration ? {} : entry.settings.config,
      grants: entry.registration.grants,
      storageCollections: entry.registration.storageCollections ?? [],
      routes:
        entry.state === 'enabled' ? entry.routes.map(({ method, path }) => ({ method, path })) : [],
      ...(entry.error ? { error: entry.error } : {}),
    });
  }
  function instance(context: RequestContext, id: string) {
    const entry = scopes.get(key(context))?.get(id);
    if (!entry) throw new ApplicationError('not_found', 'Plugin is not registered');
    return entry;
  }
  function requireRuntimeManaged(entry: Instance): void {
    if (entry.registration.staticConfiguration)
      throw new ApplicationError(
        'forbidden',
        'Plugin is managed by hh.json; edit the file and restart',
      );
  }
  async function save(entry: Instance, settings: Settings, migrate = false) {
    const id = entry.registration.definition.manifest.id;
    const from = settings.schemaVersion ?? 0;
    const to = migrate && settings.source ? (settings.source.schemaVersion ?? 0) : from;
    if (from !== to) settings = { ...settings, schemaVersion: to };
    await deps.storage.transaction(entry.context, async (tx) => {
      if (from !== to) {
        const transform = entry.registration.migrate;
        if (!transform)
          throw new ApplicationError('invalid_request', 'Missing plugin data migration');
        await inStorageHook.run(true, () => migrateRecords(tx, id, from, to, transform, json));
      }
      const previous = await tx.get(registry, 'settings');
      const values = { ...((previous?.value ?? {}) as Record<string, JsonValue>) };
      values[id] = json(settings);
      await tx.put(registry, {
        id: 'settings',
        expectedRevision: previous?.revision ?? null,
        value: values,
      });
    });
    entry.settings = structuredClone(settings);
  }
  async function removeSettings(context: RequestContext, id: string) {
    await deps.storage.transaction(context, async (tx) => {
      const previous = await tx.get(registry, 'settings');
      if (!previous?.value || typeof previous.value !== 'object' || Array.isArray(previous.value))
        return;
      const values = { ...(previous.value as Record<string, JsonValue>) };
      if (!Object.hasOwn(values, id)) return;
      delete values[id];
      await tx.put(registry, {
        id: 'settings',
        expectedRevision: previous.revision,
        value: values,
      });
    });
  }
  function permit(entry: Instance, capability: PluginCapability, registration = false) {
    available();
    if (registration ? entry.state !== 'enabling' : entry.state !== 'enabled')
      throw new ApplicationError(
        'conflict',
        registration ? 'Register hooks during setup only' : 'Plugin is not enabled',
      );
    if (
      !entry.registration.grants.includes(capability) ||
      !entry.registration.definition.manifest.capabilities?.includes(capability)
    )
      throw new ApplicationError('forbidden', 'Plugin capability not granted: ' + capability);
  }
  async function tracked<T>(entry: Instance, operation: () => Promise<T>): Promise<T> {
    return leased([entry], operation);
  }
  async function leased<T>(entries: readonly Instance[], operation: () => Promise<T>): Promise<T> {
    const pending = Promise.resolve().then(operation);
    for (const entry of entries) entry.pending.add(pending);
    try {
      return await pending;
    } finally {
      for (const entry of entries) entry.pending.delete(pending);
    }
  }
  async function hook<T>(entry: Instance, operation: () => Promise<T>): Promise<T> {
    try {
      return await operation();
    } catch (error) {
      deps.onError?.(error, entry.registration.definition.manifest.id);
      throw new ApplicationError(
        'unavailable',
        'Plugin hook failed: ' + entry.registration.definition.manifest.id,
      );
    }
  }
  async function dispose(entry: Instance) {
    entry.abort.abort();
    await Promise.allSettled([...entry.pending]);
    const lifecycle = entry.lifecycle;
    delete entry.lifecycle;
    entry.ideas.clear();
    entry.routes = [];
    entry.tools = [];
    entry.outputs = [];
    entry.prompts = [];
    entry.storage = [];
    entry.observers = [];
    const errors: unknown[] = [];
    try {
      await lifecycle?.stop();
    } catch (error) {
      errors.push(error);
    }
    for (const cleanup of entry.cleanups.splice(0).reverse()) {
      try {
        await cleanup();
      } catch (error) {
        errors.push(error);
      }
    }
    if (errors.length) throw new AggregateError(errors, 'Plugin cleanup failed');
  }
  async function activate(entry: Instance, persist: boolean, restoring = false) {
    entry.state = 'enabling';
    delete entry.error;
    entry.abort = new AbortController();
    const generation = entry.abort;
    function granted(capability: PluginCapability, registration = false) {
      if (entry.abort !== generation || generation.signal.aborted)
        throw new ApplicationError('conflict', 'Plugin activation has been revoked');
      permit(entry, capability, registration);
    }
    const manifest = entry.registration.definition.manifest;
    function secrets() {
      granted('secrets:manage');
      if (!deps.secrets)
        throw new ApplicationError('unavailable', 'Plugin secret store unavailable');
      return deps.secrets(caller(entry), manifest.id);
    }
    const api: PluginHostContext = {
      resources: activationResources(
        entry.cleanups,
        generation.signal,
        () => entry.state === 'enabled',
        (work) => {
          void tracked(entry, work).catch((error) => deps.onError?.(error, manifest.id));
        },
      ),
      hooks: {
        on(topic, handle) {
          granted('hooks:listen', true);
          if (!['message', 'conversation', 'event'].includes(topic) || typeof handle !== 'function')
            throw new ApplicationError('invalid_request', 'Invalid notification hook');
          entry.observers.push({
            topic,
            handle: (value) => handle(value as Parameters<typeof handle>[0]),
          });
        },
      },
      secrets: {
        read: (ref) => secrets().read(ref),
        write: (ref, value) => secrets().write(ref, value),
        delete: (ref) => secrets().delete(ref),
      },
      get request() {
        return freeze(structuredClone(caller(entry)));
      },
      config: freeze(structuredClone(entry.settings.config)),
      signal: entry.abort.signal,
      tools: {
        register(definition, handle, available) {
          granted('tools:register', true);
          if (
            entry.settings.source &&
            (typeof handle !== 'function' ||
              typeof definition.name !== 'string' ||
              typeof definition.description !== 'string' ||
              !definition.description.trim() ||
              !definition.inputSchema ||
              typeof definition.inputSchema !== 'object' ||
              Array.isArray(definition.inputSchema))
          )
            throw new ApplicationError('invalid_request', 'Invalid extension tool');
          if (
            !/^[a-zA-Z][a-zA-Z0-9_]{0,63}$/.test(definition.name) ||
            entry.tools.some((tool) => tool.definition.name === definition.name)
          )
            throw new ApplicationError('invalid_request', 'Invalid or duplicate plugin tool');
          entry.tools.push({
            definition: freeze(structuredClone(definition)),
            handle,
            ...(available ? { available } : {}),
          });
        },
      },
      outputs: {
        register(channel) {
          granted('tools:register', true);
          const id = channel.declaration.channelId;
          if (
            !id.startsWith(manifest.id + ':') ||
            !/^[a-zA-Z0-9_:-]{1,100}$/.test(id) ||
            entry.outputs.some((c) => c.declaration.channelId === id)
          )
            throw new ApplicationError(
              'invalid_request',
              'Output channel must have a unique plugin namespace',
            );
          entry.outputs.push({
            ...channel,
            declaration: freeze(structuredClone(channel.declaration)),
          });
        },
      },
      events: {
        get(id) {
          granted('events:read');
          if (!deps.getEvent) throw new ApplicationError('unavailable', 'Events are unavailable');
          return tracked(entry, () => deps.getEvent!(caller(entry), id));
        },
      },
      ideas: {
        register(definition, prepare) {
          granted('ideas:register', true);
          const parsed = ideaDefinitionSchema.parse(definition);
          if (entry.ideas.has(parsed.id)) throw new ApplicationError('conflict', 'Duplicate idea');
          entry.ideas.set(parsed.id, [freeze(parsed), prepare]);
        },
      },
      http: {
        register(route) {
          granted('http:register', true);
          if (
            !['GET', 'POST'].includes(route.method) ||
            !/^\/[a-zA-Z0-9_-]+(?:\/[a-zA-Z0-9_-]+)*$/.test(route.path)
          )
            throw new ApplicationError(
              'invalid_request',
              'Plugin routes must be literal relative paths',
            );
          if (
            entry.routes.some(
              (existing) => existing.method === route.method && existing.path === route.path,
            )
          )
            throw new ApplicationError('conflict', 'Duplicate plugin route');
          entry.routes.push({ ...route });
        },
      },
      channels: {
        deliver(input) {
          granted('channels:deliver');
          if (!deps.deliver) throw new ApplicationError('unavailable', 'Channels are unavailable');
          return tracked(entry, () => deps.deliver!(caller(entry), structuredClone(input)));
        },
        invokeTool(name, input) {
          granted(
            entry.registration.grants.includes('channels:invoke')
              ? 'channels:invoke'
              : 'channels:manage',
          );
          if (!deps.invokeChannelTool)
            throw new ApplicationError('unavailable', 'Channel tools are not configured');
          const invoke = deps.invokeChannelTool;
          const payload = json(input);
          return tracked(entry, () => invoke(caller(entry), name, payload));
        },
        request(connectionId, method, path, input) {
          granted('channels:manage');
          if (!deps.requestChannel)
            throw new ApplicationError('unavailable', 'Channel management is not configured');
          const request = deps.requestChannel;
          const payload = { query: { ...input.query }, body: json(input.body) };
          return tracked(entry, () => request(caller(entry), connectionId, method, path, payload));
        },
      },
      conversations: {
        push(input) {
          granted('conversation:push');
          if (
            typeof input.messageKey !== 'string' ||
            !input.messageKey ||
            input.messageKey.length > 256
          )
            throw new ApplicationError('invalid_request', 'Invalid plugin message key');
          return tracked(entry, () =>
            deps.pushMessage(caller(entry), {
              ...structuredClone(input),
              messageKey: 'plugin-' + digest([manifest.id, input.messageKey]),
              sourceRef: 'plugin:' + manifest.id,
            }),
          );
        },
      },
      prompts: {
        transform(handler) {
          granted('prompt:transform', true);
          entry.prompts.push(handler);
        },
      },
      storage: {
        list(query) {
          granted('storage:read');
          return tracked(entry, () =>
            host.wrapStorage(deps.storage).transaction(caller(entry), async (tx) => {
              const page = await tx.list<JsonValue>('plugin:' + manifest.id, query);
              return {
                ...page,
                items: page.items.map(({ value, revision }) => ({ value, revision })),
              };
            }),
          );
        },
        get(id) {
          granted('storage:read');
          if (!id || id.length > 256)
            throw new ApplicationError('invalid_request', 'Invalid plugin record id');
          return tracked(entry, () =>
            host.wrapStorage(deps.storage).transaction(caller(entry), async (tx) => {
              const result = await tx.get<JsonValue>('plugin:' + manifest.id, digest(id));
              return result ? { ...result, id } : null;
            }),
          );
        },
        put(input) {
          granted('storage:write');
          if (!input.id || input.id.length > 256)
            throw new ApplicationError('invalid_request', 'Invalid plugin record id');
          const value = json(input.value);
          return tracked(entry, () =>
            host.wrapStorage(deps.storage).transaction(caller(entry), async (tx) => {
              const result = await tx.put('plugin:' + manifest.id, {
                ...input,
                id: digest(input.id),
                value,
              });
              return { ...result, id: input.id };
            }),
          );
        },
        intercept(interceptor) {
          granted('storage:intercept', true);
          if (
            !interceptor.collections.length ||
            interceptor.collections.some(
              (collection) =>
                collection === registry ||
                !(entry.registration.storageCollections ?? []).includes(collection),
            )
          )
            throw new ApplicationError('forbidden', 'Storage collection not granted');
          entry.storage.push({ ...interceptor, collections: [...interceptor.collections] });
        },
      },
    };
    try {
      if (manifest.implementation === 'scaffold')
        throw new ApplicationError('not_implemented', 'Scaffold plugins cannot be enabled');
      if (
        (manifest.capabilities ?? []).some(
          (capability) => !entry.registration.grants.includes(capability),
        )
      )
        throw new ApplicationError('forbidden', 'Required plugin capabilities are not granted');
      entry.activationId = randomUUID();
      const channel = entry.registration.loadChannel;
      if (channel && !deps.mountChannel)
        throw new ApplicationError('not_implemented', 'Channel host unavailable');
      let lifecycle: PluginLifecycle | void;
      if (channel) {
        const plugin = await channel();
        lifecycle = await deps.mountChannel!(
          entry.context,
          {
            ...plugin,
            manifest,
            create(context) {
              return plugin.create({ ...context, config: api.config });
            },
          },
          !restoring,
        );
      } else lifecycle = await entry.registration.definition.create(api);
      if (lifecycle) entry.lifecycle = lifecycle;
      await lifecycle?.start?.();
      if (persist)
        await save(entry, { ...entry.settings, version: manifest.version, enabled: true }, true);
      entry.state = 'enabled';
    } catch (error) {
      entry.state = 'error';
      entry.error = 'Plugin enable failed; inspect host logs';
      await dispose(entry).catch((cleanupError) => deps.onError?.(cleanupError, manifest.id));
      deps.onError?.(error, manifest.id);
      throw error;
    }
  }
  function newInstance(
    context: RequestContext,
    registration: PluginRegistration,
    settings?: Settings,
  ): Instance {
    return {
      registration,
      context: structuredClone(context),
      settings: structuredClone(
        registration.staticConfiguration
          ? {
              version: registration.definition.manifest.version,
              enabled: registration.staticConfiguration.enabled,
              config: registration.staticConfiguration.config ?? {},
            }
          : settings
            ? settings
            : {
                version: registration.definition.manifest.version,
                enabled: registration.defaults?.enabled ?? false,
                config: registration.defaults?.config ?? {},
              },
      ),
      state: 'registered',
      activationId: randomUUID(),
      abort: new AbortController(),
      ideas: new Map(),
      routes: [],
      tools: [],
      outputs: [],
      prompts: [],
      storage: [],
      pending: new Set(),
      cleanups: [],
      observers: [],
    };
  }
  function reserved(id: string) {
    return catalog.list().some((item) => item.manifest.id === id) || Boolean(catalog.policy(id));
  }
  async function initialize(context: RequestContext) {
    available();
    const scopeKey = key(context);
    let pending = initializing.get(scopeKey);
    if (!pending) {
      pending = (async () => {
        const settings = await deps.storage.transaction(
          context,
          async (tx) =>
            (await tx.get(registry, 'settings'))?.value as Record<string, Settings> | undefined,
        );
        const entries = new Map<string, Instance>();
        scopes.set(scopeKey, entries);
        for (const [id, registration] of registrations) {
          const entry = newInstance(
            context,
            registration,
            settings && Object.hasOwn(settings, id) && !settings[id]?.source
              ? settings[id]
              : undefined,
          );
          entries.set(id, entry);
          if (entry.settings.enabled) {
            if (entry.settings.version !== registration.definition.manifest.version) {
              entry.state = 'error';
              entry.error = 'Plugin version changed; explicitly enable to accept the new version';
            } else await activate(entry, false).catch(() => undefined);
          }
        }
        if (deps.packages)
          for (const [id, saved] of Object.entries(settings ?? {})) {
            if (!saved.source || reserved(id)) continue;
            try {
              const registration = packageRegistration(deps.packages.root, saved.source);
              if (
                registration.definition.manifest.id !== id ||
                saved.version !== registration.definition.manifest.version
              )
                throw new Error('Invalid stored extension identity');
              const entry = newInstance(context, registration, saved);
              entries.set(id, entry);
              if (saved.enabled) await activate(entry, false, true).catch(() => undefined);
            } catch (error) {
              deps.onError?.(error, id);
            }
          }
      })();
      initializing.set(scopeKey, pending);
      void pending.catch(() => {
        initializing.delete(scopeKey);
        scopes.delete(scopeKey);
      });
    }
    await pending;
  }
  async function mutate<T>(context: RequestContext, operation: () => Promise<T>) {
    available();
    const scopeKey = key(context);
    const result = (mutations.get(scopeKey) ?? Promise.resolve())
      .catch(() => undefined)
      .then(async () => {
        await initialize(context);
        return operation();
      });
    mutations.set(scopeKey, result);
    try {
      return await result;
    } finally {
      if (mutations.get(scopeKey) === result) mutations.delete(scopeKey);
    }
  }
  function active(context: RequestContext, capability: PluginCapability) {
    const entries = [...(scopes.get(key(context))?.values() ?? [])];
    const failed = entries.find(
      (entry) =>
        (!entry.settings.source || capability === 'storage:intercept') &&
        entry.settings.enabled &&
        entry.state === 'error' &&
        entry.registration.definition.manifest.capabilities?.includes(capability),
    );
    if (failed)
      throw new ApplicationError(
        'unavailable',
        'Required plugin is unavailable: ' + failed.registration.definition.manifest.id,
      );
    return entries
      .filter((entry) => entry.state === 'enabled')
      .sort((a, b) =>
        a.registration.definition.manifest.id.localeCompare(
          b.registration.definition.manifest.id,
          'en',
        ),
      );
  }
  function enabledIdea(
    context: RequestContext,
    pluginId: string,
    ideaId: string,
    activationId: string,
  ) {
    const entry = instance(context, pluginId);
    const idea = entry.ideas.get(ideaId);
    if (entry.state !== 'enabled' || entry.activationId !== activationId || !idea)
      throw new ApplicationError('not_found', 'Enabled idea not found');
    return { entry, prepare: idea[1] };
  }
  function bindings(pluginId: string, ideaId: string) {
    if (!deps.ideaBindings)
      throw new ApplicationError('unavailable', 'Follow-up drafts unavailable');
    return deps.ideaBindings(pluginId, ideaId);
  }
  // Exclusive resources and schema changes require draining the previous activation first.
  async function deployPackage(
    context: RequestContext,
    packages: NonNullable<PluginHostDependencies['packages']>,
    name: string,
    version?: string,
    previous?: Instance,
    allow: readonly string[] = [],
  ) {
    const entries = scopes.get(key(context))!;
    const directory = randomUUID();
    const target = resolve(packages.root, directory);
    let source: ExtensionSource;
    let suspended = false;
    try {
      await packages.install(version ? name + '@' + version : name, target);
      available();
      const prepared = await prepareExtension(
        packages.root,
        directory,
        name,
        version,
        [...(previous?.settings.source?.permissions ?? []), ...allow],
        previous?.settings.source,
      ).catch((error) => {
        if (error instanceof PluginPermissionError) {
          // Each retry is a new request. A partial confirmation must not lose earlier grants.
          throw new PluginPermissionError([...new Set([...allow, ...error.permissions])]);
        }
        throw new ApplicationError(
          'invalid_request',
          'Invalid or unsupported hi harness plugin package',
        );
      });
      source = prepared.source;
      const id = source.manifest.id;
      if (reserved(id) || entries.get(id) !== previous)
        throw new ApplicationError('conflict', 'Unexpected or already registered plugin ID');
      const oldSource = previous?.settings.source;
      if (oldSource && source.manifest.kind !== oldSource.manifest.kind)
        throw new ApplicationError('conflict', 'Plugin family cannot change');
      const schemaVersion = previous
        ? (previous.settings.schemaVersion ?? 0)
        : (source.schemaVersion ?? 0);
      if ((source.schemaVersion ?? 0) < schemaVersion)
        throw new ApplicationError('conflict', 'Cannot downgrade plugin data');
      const next = newInstance(context, prepared.registration, {
        schemaVersion,
        version: source.manifest.version,
        enabled: previous?.settings.enabled ?? true,
        config: previous?.settings.config ?? {},
        source,
      });
      if (
        previous?.state === 'enabled' &&
        (oldSource?.exclusive ||
          source.exclusive ||
          source.manifest.kind === 'channel' ||
          schemaVersion !== (source.schemaVersion ?? 0))
      ) {
        previous.state = 'disabling';
        try {
          await dispose(previous);
        } catch (error) {
          previous.state = 'error';
          previous.error = 'Plugin cleanup failed. Check the resource before enabling again.';
          deps.onError?.(error, id);
          throw new ApplicationError(
            'unknown_outcome',
            'Could not safely stop the previous plugin',
          );
        }
        suspended = true;
      }
      if (next.settings.enabled)
        await activate(next, true).catch(() => {
          throw new ApplicationError('unavailable', 'Extension activation failed');
        });
      else await save(next, next.settings, true);
      entries.set(id, next);
    } catch (error) {
      await removeDirectory(target).catch((cleanup) => deps.onError?.(cleanup, name));
      if (suspended && previous) {
        try {
          await activate(previous, false);
        } catch {
          throw new ApplicationError(
            'unknown_outcome',
            'Could not restore the previous plugin activation',
          );
        }
      }
      if (error instanceof ApplicationError) throw error;
      throw new ApplicationError('unavailable', 'Could not install npm package');
    }
    if (previous?.settings.source) {
      previous.state = 'disabling';
      if (!suspended)
        await dispose(previous).catch((error) => deps.onError?.(error, source.manifest.id));
      await removeDirectory(resolve(packages.root, previous.settings.source.directory)).catch(
        (error) => deps.onError?.(error, source.manifest.id),
      );
    }
    return source;
  }
  const host: PluginHost = {
    catalog(context) {
      const result = [...catalog.list()];
      if (context)
        for (const entry of scopes.get(key(context))?.values() ?? []) {
          if (entry.settings.source)
            result.push({
              manifest: structuredClone(entry.registration.definition.manifest),
              configurationSource: 'host',
              enabledByConfiguration: true,
              removable: true,
              packageName: entry.settings.source.name,
              installation: {
                state:
                  entry.state === 'enabled'
                    ? 'loaded'
                    : entry.state === 'error'
                      ? 'error'
                      : 'unloaded',
              },
            });
        }
      return result;
    },
    async install(context, spec, allow) {
      if (allow !== undefined && !pluginPermissionsSchema.safeParse(allow).success)
        throw new ApplicationError('invalid_request', 'Invalid plugin grants');
      const packages = deps.packages;
      if (!packages)
        throw new ApplicationError('not_implemented', 'Package installation is unavailable');
      const request = pluginPackageSpec(spec);
      if (!request)
        throw new ApplicationError(
          'invalid_request',
          'Use an npm package name with an optional exact version',
        );
      return mutate<PluginInstallation>(context, async () => {
        const entries = scopes.get(key(context))!;
        for (const entry of entries.values()) {
          const source = entry.settings.source;
          if (source?.name !== request.name) continue;
          if (request.version && request.version !== source.version) {
            const installed = await deployPackage(
              context,
              packages,
              request.name,
              request.version,
              entry,
              allow,
            );
            const current = entries.get(installed.manifest.id)!;
            if (current.state !== 'enabled')
              await activate(current, true).catch(() => {
                throw new ApplicationError('unavailable', 'Extension activation failed');
              });
            return {
              name: installed.name,
              version: installed.version,
              pluginId: installed.manifest.id,
              state: 'enabled',
            };
          }
          if (entry.state !== 'enabled')
            await activate(entry, true).catch(() => {
              throw new ApplicationError('unavailable', 'Extension activation failed');
            });
          return {
            name: source.name,
            version: source.version,
            pluginId: source.manifest.id,
            state: 'enabled',
          };
        }
        const source = await deployPackage(
          context,
          packages,
          request.name,
          request.version,
          undefined,
          allow,
        );
        return {
          name: source.name,
          version: source.version,
          pluginId: source.manifest.id,
          state: 'enabled',
        };
      });
    },
    async update(context, { name, checkOnly, allow }) {
      if (
        allow !== undefined &&
        (!name || checkOnly || !pluginPermissionsSchema.safeParse(allow).success)
      )
        throw new ApplicationError('invalid_request', 'Grant permissions only for a named update');
      const packages = deps.packages;
      const latestVersion = packages?.latestVersion?.bind(packages);
      if (!packages || !latestVersion)
        throw new ApplicationError('not_implemented', 'Package updates are unavailable');
      if (name !== undefined && pluginPackageSpec(name)?.name !== name)
        throw new ApplicationError('invalid_request', 'Expected an installed npm package name');
      return mutate(context, async () => {
        const results: PluginUpdateResult[] = [];
        for (const entry of scopes.get(key(context))!.values()) {
          const source = entry.settings.source;
          if (!source || (name !== undefined && name !== source.name)) continue;
          const result: PluginUpdateResult = {
            name: source.name,
            pluginId: source.manifest.id,
            currentVersion: source.version,
            status: 'current',
          };
          results.push(result);
          available();
          try {
            const latest = await latestVersion(source.name);
            if (
              !semver.valid(latest) ||
              pluginPackageSpec(source.name + '@' + latest)?.version !== latest
            )
              throw new Error('Invalid npm latest version');
            const newer = semver.gt(latest, source.version);
            result.latestVersion = latest;
            if (!newer) continue;
            if (checkOnly) {
              result.status = 'available';
              continue;
            }
            await deployPackage(context, packages, source.name, latest, entry, allow);
            result.status = 'updated';
          } catch (error) {
            result.status = 'failed';
            if (error instanceof PluginPermissionError) {
              result.error = 'approval_required';
              result.requiredPermissions = error.permissions;
              continue;
            }
            result.error =
              error instanceof ApplicationError && error.code === 'unknown_outcome'
                ? 'restore_failed'
                : result.latestVersion
                  ? 'update_failed'
                  : 'check_failed';
            deps.onError?.(error, source.manifest.id);
          }
        }
        if (name && !results.length)
          throw new ApplicationError(
            'not_found',
            'This npm package is not installed for this Agent',
          );
        return results;
      });
    },
    async uninstall(context, target) {
      const trimmed = target.trim();
      if (
        !trimmed ||
        trimmed.length > 214 ||
        /\s/.test(trimmed) ||
        (pluginPackageSpec(trimmed)?.name !== trimmed && !/^[a-z][a-z0-9-]{0,63}$/.test(trimmed))
      )
        throw new ApplicationError(
          'invalid_request',
          'Expected an installed npm package or plugin ID',
        );
      const packages = deps.packages;
      if (!packages)
        throw new ApplicationError('not_implemented', 'Package management is unavailable');
      return mutate<PluginUninstallResult>(context, async () => {
        const entries = scopes.get(key(context))!;
        const entry = [...entries.values()].find(
          (item) =>
            item.settings.source?.name === trimmed ||
            item.registration.definition.manifest.id === trimmed,
        );
        if (!entry) {
          if (
            registrations.has(trimmed) ||
            catalog.list().some((item) => item.manifest.id === trimmed)
          )
            throw new ApplicationError(
              'forbidden',
              'Built-in system plugins cannot be uninstalled',
            );
          throw new ApplicationError('not_found', 'This plugin is not installed for this Agent');
        }
        const source = entry.settings.source;
        if (!source)
          throw new ApplicationError('forbidden', 'Built-in system plugins cannot be uninstalled');
        const id = entry.registration.definition.manifest.id;
        if (entry.state === 'enabled') {
          entry.state = 'disabling';
          try {
            await dispose(entry);
          } catch (error) {
            entry.state = 'error';
            entry.error = 'Plugin cleanup failed. Check the resource before uninstalling again.';
            deps.onError?.(error, id);
            throw new ApplicationError('unknown_outcome', 'Could not safely stop the plugin');
          }
        }
        await removeSettings(context, id);
        entries.delete(id);
        await removeDirectory(resolve(packages.root, source.directory)).catch((error) =>
          deps.onError?.(error, id),
        );
        return {
          name: source.name,
          pluginId: id,
          version: source.version,
          status: 'uninstalled',
        };
      });
    },
    register(registration) {
      available();
      if (initializing.size)
        throw new ApplicationError('conflict', 'Register plugin catalog before serving identities');
      const { manifest } = registration.definition;
      if (
        !/^[a-z][a-z0-9-]{0,63}$/.test(manifest.id) ||
        manifest.contractVersion !== 1 ||
        manifest.kind !== 'extension' ||
        !manifest.version ||
        (manifest.capabilities ?? []).some((capability) => !capabilities.includes(capability))
      )
        throw new ApplicationError(
          'invalid_request',
          'Invalid plugin manifest or unsupported capability',
        );
      if (registrations.has(manifest.id))
        throw new ApplicationError('conflict', 'Plugin already registered');
      catalog.register(registration.definition);
      for (const settings of [registration.staticConfiguration, registration.defaults]) {
        if (!settings) continue;
        const value = json(settings.config ?? {});
        if (
          typeof settings.enabled !== 'boolean' ||
          !value ||
          typeof value !== 'object' ||
          Array.isArray(value) ||
          Buffer.byteLength(JSON.stringify(value), 'utf8') > 65_536
        )
          throw new ApplicationError('invalid_request', 'Invalid initial plugin configuration');
      }
      registrations.set(manifest.id, {
        ...registration,
        ...(registration.staticConfiguration
          ? { staticConfiguration: freeze(structuredClone(registration.staticConfiguration)) }
          : {}),
        ...(registration.defaults
          ? { defaults: freeze(structuredClone(registration.defaults)) }
          : {}),
        grants: [...registration.grants],
        storageCollections: [...(registration.storageCollections ?? [])],
        definition: { ...registration.definition, manifest: freeze(structuredClone(manifest)) },
      });
    },
    initialize,
    async outputs(context) {
      await initialize(context);
      return active(context, 'tools:register').flatMap((entry) =>
        entry.outputs.map((channel) => {
          const generation = entry.abort;
          const available = () => {
            if (
              generation.signal.aborted ||
              entry.abort !== generation ||
              entry.state !== 'enabled'
            )
              throw new ApplicationError('forbidden', 'Output channel activation revoked');
            permit(entry, 'tools:register');
          };
          return {
            declaration: structuredClone(channel.declaration),
            authorize: async (...args: Parameters<typeof channel.authorize>) => {
              available();
              return invoke(context, () => tracked(entry, () => channel.authorize(...args)));
            },
            deliver: async (...args: Parameters<typeof channel.deliver>) => {
              available();
              return invoke(context, () => tracked(entry, () => channel.deliver(...args)));
            },
          };
        }),
      );
    },
    tools: {
      async list(context, _runId, catalog) {
        await initialize(context);
        const tools = active(context, 'tools:register')
          .filter((entry) => !entry.settings.source)
          .flatMap((entry) => entry.tools.map((tool) => ({ entry, tool })));
        const listed = await Promise.all(
          tools.map(async ({ entry, tool }) => {
            const available = tool.available;
            if (
              catalog !== 'registered' &&
              available &&
              !(await invoke(context, () => tracked(entry, available)))
            )
              return [];
            return [structuredClone(tool.definition)];
          }),
        );
        const result = listed.flat();
        if (deps.packages) result.push(...structuredClone(packageTools));
        if (catalog === 'registered') {
          // Native sessions fix their schema at startup. Keeping a declaration here
          // does not make an inactive or unavailable handler callable.
          const names = new Set(result.map((tool) => tool.name));
          for (const { definition, grants } of registrations.values()) {
            if (
              !definition.tools ||
              !grants.includes('tools:register') ||
              !definition.manifest.capabilities?.includes('tools:register')
            )
              continue;
            for (const tool of definition.tools)
              if (!names.has(tool.name)) {
                names.add(tool.name);
                result.push(structuredClone(tool));
              }
          }
        }
        return result.sort((a, b) => a.name.localeCompare(b.name));
      },
      async invoke(context, call) {
        await initialize(context);
        const enabled = active(context, 'tools:register');
        let selected: string | undefined;
        if (deps.packages && call.name === 'plugins_discover') {
          const input = discoverPackages.safeParse(call.input);
          if (!input.success)
            throw new ApplicationError('invalid_request', 'Invalid plugin discovery');
          const tools = [];
          for (const entry of enabled) {
            const pluginId = entry.settings.source?.manifest.id;
            if (!pluginId || (input.data.pluginId && pluginId !== input.data.pluginId)) continue;
            for (const tool of entry.tools) {
              const available = tool.available;
              if (!available || (await invoke(context, () => tracked(entry, available))))
                tools.push({ ...tool.definition, pluginId });
            }
          }
          return { callId: call.callId, isError: false, output: json(tools) };
        }
        if (deps.packages && call.name === 'plugins_execute') {
          const input = executePackage.safeParse(call.input);
          if (!input.success)
            throw new ApplicationError('invalid_request', 'Invalid plugin tool call');
          selected = input.data.pluginId;
          call = { ...call, name: input.data.name, input: input.data.arguments };
        }
        const matches = enabled
          .filter((entry) => entry.settings.source?.manifest.id === selected)
          .flatMap((entry) =>
            entry.tools
              .filter((tool) => tool.definition.name === call.name)
              .map((tool) => ({ entry, tool })),
          );
        if (matches.length !== 1)
          throw new ApplicationError('not_found', 'Unique enabled plugin tool not found');
        const { entry, tool } = matches[0]!;
        return invoke(context, () =>
          tracked(entry, async () => {
            try {
              if (tool.available && !(await tool.available()))
                throw new ApplicationError('unavailable', 'Plugin tool is not configured');
              return {
                callId: call.callId,
                isError: false,
                output: json(await tool.handle(freeze(structuredClone(call)))),
              };
            } catch (error) {
              if (!(error instanceof ApplicationError || error instanceof ChannelError))
                throw error;
              return {
                callId: call.callId,
                isError: true,
                output: { error: error.code, message: error.message },
              };
            }
          }),
        );
      },
    },
    async list(context) {
      await initialize(context);
      return [...scopes.get(key(context))!.values()].map(view);
    },
    async ui(context, platform) {
      await initialize(context);
      const items = [...scopes.get(key(context))!.values()]
        .filter(
          (entry) =>
            entry.state === 'enabled' &&
            entry.registration.definition.manifest.ui?.entries[platform],
        )
        .map((entry) => {
          const { entries, ...definition } = entry.registration.definition.manifest.ui!;
          return {
            pluginId: entry.registration.definition.manifest.id,
            version: entry.registration.definition.manifest.version,
            activationId: entry.activationId,
            definition: { ...structuredClone(definition), entry: entries[platform]! },
          };
        });
      const ideas = [...scopes.get(key(context))!.values()]
        .filter((entry) => entry.state === 'enabled')
        .flatMap((entry) =>
          [...entry.ideas.values()].map(([definition]) => ({
            ...structuredClone(definition),
            pluginId: entry.registration.definition.manifest.id,
            activationId: entry.activationId,
          })),
        );
      return { revision: digest([items, ideas]), items, ideas };
    },
    async startIdea(context, pluginId, ideaId, body) {
      const input = startIdeaSchema.safeParse(body);
      if (!input.success) throw new ApplicationError('invalid_request', 'Invalid idea selection');
      await initialize(context);
      const { entry, prepare } = enabledIdea(context, pluginId, ideaId, input.data.activationId);
      return invoke(context, () =>
        tracked(entry, async () => {
          const locale = input.data.locale ?? (await deps.displayLanguage?.()) ?? 'en';
          entry.abort.signal.throwIfAborted();
          const prepared = await prepare(
            caller(entry),
            input.data.selection,
            entry.abort.signal,
            locale,
          );
          entry.abort.signal.throwIfAborted();
          const parsed = ideaPreparationSchema.safeParse(json(prepared));
          if (!parsed.success)
            throw new ApplicationError('invalid_request', 'Invalid idea preparation');
          const result = parsed.data;
          if ('draft' in result) return { draft: result.draft };
          const saved = await bindings(pluginId, ideaId).start(
            context,
            input.data.requestId,
            result.items,
            locale,
          );
          return {
            conversationId: saved.conversationId,
            draftIds: saved.items.map((item) => item.draftId),
          };
        }),
      );
    },
    async ideaStatus(context, pluginId, ideaId, body) {
      const input = ideaStatusSchema.safeParse(body);
      if (!input.success)
        throw new ApplicationError('invalid_request', 'Invalid idea status query');
      await initialize(context);
      const { entry } = enabledIdea(context, pluginId, ideaId, input.data.activationId);
      return tracked(entry, () =>
        bindings(pluginId, ideaId).status(context, input.data.sourceKeys),
      );
    },
    async asset(context, id, version, activationId, path) {
      await initialize(context);
      const entry = instance(context, id);
      if (
        entry.state !== 'enabled' ||
        entry.activationId !== activationId ||
        entry.registration.definition.manifest.version !== version ||
        !entry.registration.readAsset
      )
        throw new ApplicationError('not_found', 'Enabled plugin asset not found');
      return tracked(entry, () => entry.registration.readAsset!(path));
    },
    configure(context, id, config) {
      return mutate(context, async () => {
        const entry = instance(context, id);
        requireRuntimeManaged(entry);
        if (entry.state === 'enabled' || entry.settings.enabled)
          throw new ApplicationError('conflict', 'Disable plugin before changing configuration');
        const value = json(config);
        if (
          !value ||
          typeof value !== 'object' ||
          Array.isArray(value) ||
          JSON.stringify(value).length > 65_536
        )
          throw new ApplicationError(
            'invalid_request',
            'Plugin config must be a JSON object under 64 KiB',
          );
        await save(entry, { ...entry.settings, config: value as Record<string, JsonValue> });
        return view(entry);
      });
    },
    enable(context, id) {
      return mutate(context, async () => {
        const entry = instance(context, id);
        requireRuntimeManaged(entry);
        if (entry.state !== 'enabled') await activate(entry, true);
        return view(entry);
      });
    },
    disable(context, id) {
      return mutate(context, async () => {
        const entry = instance(context, id);
        requireRuntimeManaged(entry);
        await save(entry, { ...entry.settings, enabled: false });
        entry.state = 'disabling';
        try {
          await dispose(entry);
          entry.state = 'registered';
          delete entry.error;
        } catch (error) {
          entry.state = 'error';
          entry.error = 'Plugin disabled; cleanup failed';
          deps.onError?.(error, id);
          throw new ApplicationError('unavailable', entry.error);
        }
        return view(entry);
      });
    },
    async handleHttp(context, id, method, path, input) {
      await initialize(context);
      const entry = instance(context, id);
      const route =
        entry.state === 'enabled' &&
        entry.routes.find((route) => route.method === method && route.path === path);
      if (!route) throw new ApplicationError('not_found', 'Enabled plugin route not found');
      return invoke(context, () =>
        tracked(entry, async () => {
          const response = await route.handle({
            ...structuredClone(input),
            context: freeze(structuredClone(context)),
            signal: entry.abort.signal,
          });
          const status = response.status ?? 200;
          if (!Number.isInteger(status) || status < 200 || status > 599)
            throw new ApplicationError('invalid_request', 'Invalid plugin response status');
          return { status, body: json(response.body) };
        }),
      );
    },
    async transformPrompt(context, prompt) {
      await observePreparation('prompt.initialize', () => initialize(context));
      let text = prompt.text;
      const memoryRecalls: NonNullable<
        import('@hi-harness/contracts').PluginPromptResult['memoryRecalls']
      >[number][] = [];
      const applied: Array<{ pluginId: string; version: string }> = [];
      const entries = active(context, 'prompt:transform');
      return invoke(context, () =>
        leased(entries, async () => {
          for (const entry of entries) {
            for (const transform of entry.prompts) {
              const result = await observePreparation(
                'prompt.hook.' + entry.registration.definition.manifest.id,
                () => hook(entry, () => transform(freeze(structuredClone({ ...prompt, text })))),
              );
              if (typeof result === 'string') text = result;
              else {
                const parsed = promptTransformResult.safeParse(result);
                if (!parsed.success)
                  throw new ApplicationError('invalid_request', 'Invalid transformed prompt');
                text = parsed.data.text;
                if (parsed.data.memoryRecall) memoryRecalls.push(parsed.data.memoryRecall);
              }
              if (typeof text !== 'string' || text.length > 1_048_576)
                throw new ApplicationError('invalid_request', 'Invalid transformed prompt');
            }
            if (entry.prompts.length)
              applied.push({
                pluginId: entry.registration.definition.manifest.id,
                version: entry.registration.definition.manifest.version,
              });
          }
          return { ...prompt, text, applied, ...(memoryRecalls.length ? { memoryRecalls } : {}) };
        }),
      );
    },
    wrapStorage(storage: StorageService): StorageService {
      return {
        ...(storage.readHistory
          ? {
              async readHistory(context, query, startedAt) {
                await initialize(context);
                const hooks = active(context, 'storage:intercept');
                return leased(hooks, async () => {
                  const sources = [
                    'conversation-views',
                    'conversation-messages',
                    'conversation-run-details',
                  ];
                  if (
                    hooks.some((entry) =>
                      entry.storage.some(
                        (h) => h.afterRead && h.collections.some((c) => sources.includes(c)),
                      ),
                    )
                  )
                    throw new ApplicationError(
                      'forbidden',
                      'History search is restricted by the active storage read policy.',
                    );
                  return storage.readHistory!(context, query, startedAt);
                });
              },
            }
          : {}),
        accountTransaction: (context, operation) => storage.accountTransaction(context, operation),
        async transaction<T>(
          context: RequestContext,
          operation: (tx: StorageTransaction) => Promise<T>,
          options?: StorageTransactionOptions,
        ) {
          await initialize(context);
          const entries = active(context, 'storage:intercept').filter(
            (entry) => entry.storage.length || (!notifying.getStore() && entry.observers.length),
          );
          const observe = !notifying.getStore() && entries.some((entry) => entry.observers.length);
          // Pin the hook set through commit. Only the final successful transaction attempt publishes.
          return invoke(context, () =>
            leased(entries, async () => {
              const changes: NonNullable<ReturnType<typeof notification>>[] = [];
              const result = await storage.transaction(
                context,
                async (tx) => {
                  changes.length = 0;
                  const protectedCollection = (name: string) => name === registry;
                  const hasReadHook = (collection: string) =>
                    !protectedCollection(collection) &&
                    entries.some((entry) =>
                      entry.storage.some(
                        (interceptor) =>
                          interceptor.afterRead && interceptor.collections.includes(collection),
                      ),
                    );
                  async function afterRead<T>(
                    collection: string,
                    id: string,
                    stored: StoredRecord<T> | null,
                  ) {
                    if (protectedCollection(collection)) return stored;
                    let record = stored as StoredRecord<JsonValue> | null;
                    for (const entry of entries)
                      for (const interceptor of entry.storage) {
                        if (!interceptor.collections.includes(collection) || !interceptor.afterRead)
                          continue;
                        const read = interceptor.afterRead;
                        const value = await hook(entry, () =>
                          inStorageHook.run(true, () =>
                            read(freeze(structuredClone({ context, collection, id, record }))),
                          ),
                        );
                        if (value !== null && !record)
                          throw new ApplicationError(
                            'conflict',
                            'Read hook cannot fabricate a storage revision',
                          );
                        record = value === null ? null : { ...record!, value: json(value) };
                      }
                    return record as StoredRecord<T> | null;
                  }
                  async function hookedRows<T>(
                    collection: string,
                    rows: readonly StoredRecord<T>[],
                  ) {
                    const visible = await Promise.all(
                      rows.map((row) => afterRead(collection, row.id, row)),
                    );
                    return visible.filter((row): row is StoredRecord<T> => row !== null);
                  }
                  async function hookedPage<T>(collection: string, page: Page<StoredRecord<T>>) {
                    if (!hasReadHook(collection)) return page;
                    return { ...page, items: await hookedRows(collection, page.items) };
                  }
                  const wrapped: StorageTransaction = {
                    // Host queue projections select bounded candidates; event/delivery bodies
                    // still pass through wrapped.get immediately before use.
                    eventInboxTargets: (query) => tx.eventInboxTargets(query),
                    async eventInboxPage(query) {
                      const page = await tx.eventInboxPage(query);
                      return { ...page, items: await hookedRows('event_inbox', [...page.items]) };
                    },
                    eventDeliveryPage: (query) => tx.eventDeliveryPage(query),
                    eventOutstanding: (id) => tx.eventOutstanding(id),
                    outputReservations: (principal, since, except) =>
                      tx.outputReservations(principal, since, except),
                    outputIds: (principal, query) => tx.outputIds(principal, query),
                    lastConversationMessageSeq: (id) => tx.lastConversationMessageSeq(id),
                    async *diagnosticRows<T>(
                      collection: DiagnosticCollection,
                      range: DiagnosticRange,
                    ) {
                      const transform = hasReadHook(collection);
                      for await (const row of tx.diagnosticRows<T>(collection, range)) {
                        const visible = transform ? await afterRead(collection, row.id, row) : row;
                        if (visible) yield visible;
                      }
                    },
                    async activeFollowups<T>(principal: string, conversationId: string) {
                      const rows = await tx.activeFollowups<T>(principal, conversationId);
                      return hasReadHook('goal-followups')
                        ? hookedRows('goal-followups', rows)
                        : rows;
                    },
                    async followupStatus(principal, ids, pluginId, ideaId, legacy) {
                      if (!hasReadHook('goal-followups'))
                        return tx.followupStatus(principal, ids, pluginId, ideaId, legacy);
                      const rows = await wrapped.getMany<{
                        owner: string;
                        pluginId?: string;
                        ideaId?: string;
                        state: string;
                        goalId?: string;
                      }>('goal-followups', ids);
                      return rows
                        .filter(
                          ({ value }) =>
                            value.owner === principal &&
                            ((value.pluginId === pluginId && value.ideaId === ideaId) ||
                              (legacy && !value.pluginId && !value.ideaId)),
                        )
                        .map(({ id, value }) => ({
                          id,
                          state: value.state,
                          ...(value.goalId && { goalId: value.goalId }),
                        }));
                    },
                    async conversationRows<T>(query: ConversationRowQuery) {
                      const collection =
                        query.kind === 'runs'
                          ? 'conversation-run-index'
                          : 'conversation-' + query.kind;
                      const rows = await tx.conversationRows<T>(query);
                      return hasReadHook(collection) ? hookedRows(collection, rows) : rows;
                    },
                    async getConversationRuns(ids) {
                      const collection = 'conversation-run-details';
                      if (!hasReadHook(collection)) return tx.getConversationRuns(ids);
                      const rows = await wrapped.getMany<ConversationRunDetail>(collection, ids);
                      return rows.map(({ id, revision, value }) => ({
                        id,
                        revision,
                        value: value.run,
                      }));
                    },
                    async getMany<T>(collection: string, ids: readonly string[]) {
                      const rows = await tx.getMany<T>(collection, ids);
                      return hasReadHook(collection) ? hookedRows(collection, rows) : rows;
                    },
                    ...(tx.wikiPage &&
                    !entries.some((entry) =>
                      entry.registration.storageCollections?.includes('memory-documents'),
                    )
                      ? { wikiPage: tx.wikiPage.bind(tx) }
                      : {}),
                    listScheduleTiming: (query) => tx.listScheduleTiming(query),
                    async listSchedules<T>(query: StoredScheduleQuery) {
                      return hookedPage('schedules', await tx.listSchedules<T>(query));
                    },
                    async canReuse(collection, id, revision) {
                      // Read transforms can change without a DB revision, including enable/disable.
                      // Keep the original read path for every collection eligible for interception.
                      if (
                        !protectedCollection(collection) &&
                        [...scopes.get(key(context))!.values()].some(
                          ({ registration: entry }) =>
                            entry.grants.includes('storage:intercept') &&
                            entry.storageCollections?.includes(collection),
                        )
                      )
                        return false;
                      return tx.canReuse(collection, id, revision);
                    },
                    async searchEvents(query) {
                      return hookedPage('events', await tx.searchEvents(query));
                    },
                    async delete(collection, id) {
                      if (!protectedCollection(collection)) {
                        const record = await tx.get<JsonValue>(collection, id);
                        for (const entry of entries)
                          for (const interceptor of entry.storage) {
                            if (
                              !interceptor.collections.includes(collection) ||
                              !interceptor.beforeDelete
                            )
                              continue;
                            const remove = interceptor.beforeDelete;
                            await hook(entry, () =>
                              inStorageHook.run(true, () =>
                                remove(
                                  freeze(structuredClone({ context, collection, id, record })),
                                ),
                              ),
                            );
                          }
                      }
                      await tx.delete(collection, id);
                    },
                    async list<T>(
                      collection: string,
                      query: import('@hi-harness/contracts').PageQuery,
                    ) {
                      return hookedPage(collection, await tx.list<T>(collection, query));
                    },
                    async get<T>(collection: string, id: string) {
                      return afterRead(collection, id, await tx.get<T>(collection, id));
                    },
                    async getItem<T, R>(
                      collection: string,
                      id: string,
                      selector: (value: T, key: string) => R,
                      key: string,
                    ) {
                      if (!hasReadHook(collection))
                        return tx.getItem(collection, id, selector, key);
                      const record = await wrapped.get<T>(collection, id);
                      if (!record) return null;
                      const json = JSON.stringify(selector(record.value, key));
                      if (json === undefined)
                        throw new TypeError('getItem selector must return JSON data');
                      return { ...record, value: JSON.parse(json) as R };
                    },
                    async put<T>(
                      collection: string,
                      input: { id: string; expectedRevision: number | null; value: T },
                    ) {
                      let value = input.value as JsonValue;
                      if (!protectedCollection(collection))
                        for (const entry of entries)
                          for (const interceptor of entry.storage) {
                            if (
                              !interceptor.collections.includes(collection) ||
                              !interceptor.beforeWrite
                            )
                              continue;
                            const write = interceptor.beforeWrite;
                            value = json(
                              await hook(entry, () =>
                                inStorageHook.run(true, () =>
                                  write(
                                    freeze(
                                      structuredClone({ context, collection, ...input, value }),
                                    ),
                                  ),
                                ),
                              ),
                            );
                          }
                      const written = await tx.put(collection, { ...input, value });
                      if (observe && input.expectedRevision === null) {
                        const change = notification(collection, value);
                        if (change) changes.push(structuredClone(change));
                      }
                      return written as {
                        id: string;
                        revision: number;
                        value: T;
                      };
                    },
                    // Outbox identity/destination stay under storage authority; only payload transforms.
                    async appendOutbox(input) {
                      let value: JsonValue = input.payload;
                      for (const entry of entries)
                        for (const interceptor of entry.storage) {
                          if (
                            !interceptor.collections.includes('outbox') ||
                            !interceptor.beforeWrite
                          )
                            continue;
                          const write = interceptor.beforeWrite;
                          value = json(
                            await hook(entry, () =>
                              inStorageHook.run(true, () =>
                                write(
                                  freeze(
                                    structuredClone({
                                      context,
                                      collection: 'outbox',
                                      id: input.id,
                                      expectedRevision: null,
                                      value,
                                    }),
                                  ),
                                ),
                              ),
                            ),
                          );
                        }
                      await tx.appendOutbox({ ...input, payload: value });
                    },
                  };
                  return operation(wrapped);
                },
                options,
              );
              for (const change of changes) {
                for (const entry of entries) {
                  if (entry.abort.signal.aborted) continue;
                  for (const observer of entry.observers) {
                    if (observer.topic !== change.topic) continue;
                    void tracked(entry, async () =>
                      notifying.run(true, () => observer.handle(freeze(change.value))),
                    ).catch((error) =>
                      deps.onError?.(error, entry.registration.definition.manifest.id),
                    );
                  }
                }
              }
              return result;
            }),
          );
        },
      };
    },
    close() {
      closePromise ??= (async () => {
        closing = true;
        await Promise.allSettled([...initializing.values(), ...mutations.values()]);
        const entries = [...scopes.values()].flatMap((scope) => [...scope.values()]);
        for (const entry of entries) entry.state = 'disabling';
        await Promise.all(
          entries.map(async (entry) => {
            await dispose(entry).catch((error) =>
              deps.onError?.(error, entry.registration.definition.manifest.id),
            );
            entry.state = 'registered';
          }),
        );
      })();
      return closePromise;
    },
  };
  return host;
}
