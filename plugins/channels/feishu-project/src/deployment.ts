import { createHash, randomUUID } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { z } from 'zod';
import {
  ChannelError,
  type ChannelPresentation,
  type Event,
  type JsonValue,
  type PluginHttpRequest,
  type PluginHttpResponse,
  type PluginManifest,
  type RequestContext,
} from '@hi-harness/contracts';
import {
  createMcpClient,
  createMcpAuthorizationStore,
  createMcpToolCatalog,
  sameMcpTarget,
  type McpClient,
  type McpServerInfo,
  type McpToolCatalog,
} from '@hi-harness/mcp-client';
import {
  createChannelWorker,
  singleApplication,
  type ChannelAuthorization,
  type ChannelManagementControl,
  type ChannelPluginFactory,
  type ChannelWorker,
} from '@hi-harness/plugin-sdk';
import {
  createFeishuProjectStore,
  describeFeishuProjectAccount,
  feishuProjectConfigSchema,
  feishuProjectSecretsPatchSchema,
  resolveStdioSecrets,
  watchedSpacesSchema,
  type FeishuProjectConfig,
  type FeishuProjectSecrets,
  type FeishuProjectSecretsPatch,
  type WatchedSpace,
} from './config.js';
import {
  fetchWatchedSpaceViaMcp,
  parseFeishuProjectWebhook,
  selectSyncToolName,
} from './sync-adapter.js';

export const manifest = {
  id: 'feishu-project',
  kind: 'channel',
  name: '飞书项目',
  description: '通过远程 MCP 或本地 Meegle MCP 客户端连接飞书项目，同步工作项变更并按需读写。',
  localization: {
    defaultLocale: 'zh-CN',
    translations: {
      en: {
        name: 'Feishu Project',
        description:
          'Connect Feishu Project (Meegle) via remote MCP or local Meegle MCP CLI to sync work items and run tools.',
      },
    },
  },
  version: '0.0.0',
  contractVersion: 1,
  implementation: 'experimental',
} as const satisfies PluginManifest;

const sources = [
  {
    id: 'work_items',
    name: '飞书项目工作项',
    icon: 'document',
    eventApp: 'feishu-project.work_items',
  },
] as const;

const presentation: ChannelPresentation = {
  setupBeforeConnect: true,
  name: '飞书项目',
  description: '连接飞书项目 MCP（远程或本地 Meegle CLI），同步工作项变更并按需查询与更新。',
  summary: '支持远程 Streamable HTTP/SSE 与本地 Meegle MCP，增量同步关注空间的工作项变更。',
  logo:
    'data:image/svg+xml,' +
    encodeURIComponent(
      '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 32 32" fill="none"><rect width="32" height="32" rx="7" fill="#3370FF"/><path d="M9 11h14M9 16h10M9 21h6" stroke="#fff" stroke-width="2.4" stroke-linecap="round"/><circle cx="22" cy="21" r="2.6" fill="#00D6B9"/></svg>',
    ),
  sources,
  abilities: [
    '按需发现并调用飞书项目 MCP 查询与统计工具',
    '定时增量同步关注空间/视图中的工作项指派、节点流转、状态和排期变化',
    '支持接收飞书项目流程自动化 Webhook 实时推送',
    '按助手独立开关写操作工具权限',
  ],
  permissions: [
    '连接配置的飞书项目远程 MCP 端点或本地 Meegle MCP 可执行文件',
    '在受保护凭据库中保存令牌、插件密钥或敏感环境变量',
  ],
  localization: {
    defaultLocale: 'zh-CN',
    translations: {
      en: {
        name: 'Feishu Project',
        description:
          'Connect Feishu Project MCP (remote or local Meegle CLI) to sync work items and query or update items on demand.',
        summary:
          'Supports remote Streamable HTTP/SSE and local Meegle MCP CLI with incremental work-item sync.',
        sourceNames: { work_items: 'Feishu Project work items' },
        abilities: [
          'Discover and call Feishu Project MCP read tools on demand',
          'Incrementally sync assignments, workflow node transitions, status, and schedule updates',
          'Accept real-time Feishu Project automation webhooks',
          'Gate mutating/write tools per assistant',
        ],
        permissions: [
          'Connect to the configured Feishu Project remote MCP endpoint or local Meegle CLI',
          'Store tokens, plugin secrets, or sensitive environment variables in protected credentials',
        ],
      },
    },
  },
};

const manageBodySchema = z.discriminatedUnion('action', [
  z.strictObject({ action: z.literal('get_config') }),
  z.strictObject({
    action: z.literal('save_config'),
    config: feishuProjectConfigSchema,
    secrets: feishuProjectSecretsPatchSchema.optional(),
  }),
  z.strictObject({
    action: z.literal('save_watch'),
    watchedSpaces: watchedSpacesSchema,
    syncEnabled: z.boolean().optional(),
    syncIntervalSeconds: z.number().int().min(30).max(3600).optional(),
    syncToolName: z.string().trim().max(128).optional(),
  }),
  z.strictObject({
    action: z.literal('test_connection'),
    config: feishuProjectConfigSchema.optional(),
    secrets: feishuProjectSecretsPatchSchema.optional(),
  }),
  z.strictObject({ action: z.literal('list_tools') }),
  z.strictObject({ action: z.literal('clear_secrets') }),
]);

/**
 * Identity of one watched space for checkpoint baselining. It covers the query
 * shape and the effective authorization scope, so replacing credentials starts a
 * quiet baseline instead of diffing the new scope against the previous one.
 */
export function watchSpaceFilter(config: FeishuProjectConfig, space: WatchedSpace): string {
  return createHash('sha256')
    .update(
      JSON.stringify([
        config.transport,
        config.userKey,
        config.syncToolName,
        space.onlyMine,
        space.workItemTypes,
        space.viewIds,
        space.mql,
        config.authScopeId,
      ]),
    )
    .digest('hex');
}

function sameSecretRecord(
  left: Record<string, string> | undefined,
  right: Record<string, string> | undefined,
): boolean {
  const entries = (value: Record<string, string> | undefined) =>
    Object.entries(value ?? {}).sort(([a], [b]) => a.localeCompare(b));
  return isDeepStrictEqual(entries(left), entries(right));
}

/** True when a save explicitly replaces stored credentials. */
function secretsReplaced(
  patch: FeishuProjectSecretsPatch | undefined,
  before: FeishuProjectSecrets,
): boolean {
  if (!patch) return false;
  const scalars = ['bearerToken', 'pluginId', 'pluginSecret', 'userToken', 'oauthClientSecret'];
  for (const field of scalars) {
    const value = patch[field as keyof FeishuProjectSecretsPatch];
    if (value === undefined) continue;
    const next = value === '' ? undefined : value;
    if (next !== before[field as keyof FeishuProjectSecrets]) return true;
  }
  for (const field of ['secretHeaders', 'secretEnv'] as const) {
    const value = patch[field];
    if (value === undefined) continue;
    const merged: Record<string, string> = { ...(before[field] ?? {}) };
    for (const [name, entry] of Object.entries(value)) {
      if (entry === '') delete merged[name];
      else merged[name] = entry;
    }
    if (!sameSecretRecord(merged, before[field])) return true;
  }
  return false;
}

interface LiveState {
  config: FeishuProjectConfig | null;
  client?: McpClient | undefined;
  catalog?: McpToolCatalog | undefined;
  serverInfo?: McpServerInfo | undefined;
  worker?: ChannelWorker | undefined;
  restartWorker?: (() => Promise<void>) | undefined;
  lastError?: string | undefined;
  onDisconnect?: (() => void) | undefined;
  diagnostics?: Map<string, string>;
}

export const channelPlugin: ChannelPluginFactory = {
  id: manifest.id,
  configurationOptional: true,
  async configure(_value, { dataDirectory }) {
    const store = createFeishuProjectStore(dataDirectory);
    const connectionId = manifest.id;
    const states = new Map<string, LiveState>();
    const oauth = createMcpAuthorizationStore(store.secretsBackend);
    const manageQueues = new Map<string, Promise<void>>();
    /** Flows whose committed grant already rotated the authorization scope. */
    const rotatedFlows = new Set<string>();

    /** Serializes management writes so a stale form cannot overwrite a newer save. */
    async function withConnectionLock<T>(key: string, task: () => Promise<T>): Promise<T> {
      const previous = manageQueues.get(key) ?? Promise.resolve();
      let release!: () => void;
      const gate = new Promise<void>((resolve) => {
        release = resolve;
      });
      const chain = previous.then(() => gate);
      manageQueues.set(key, chain);
      await previous;
      try {
        return await task();
      } finally {
        release();
        if (manageQueues.get(key) === chain) manageQueues.delete(key);
      }
    }

    const stateKey = (context: RequestContext) =>
      JSON.stringify([
        context.scope.tenantId,
        context.scope.accountId,
        context.scope.agentId,
        context.principalId,
      ]);

    const policyOverrides = {
      forceRead: ['meegle_list_work_items', 'feishu_project_list_work_items'],
    };

    function isToolAllowedForConfig(
      config: FeishuProjectConfig | null,
      toolName: string,
      access: 'read' | 'write',
    ): boolean {
      if (access === 'read') return true;
      if (!config) return false;
      if (config.allowWriteTools) return true;
      return config.allowedWriteTools.includes(toolName);
    }

    function buildClient(
      context: RequestContext,
      config: FeishuProjectConfig,
      secrets: FeishuProjectSecrets,
      onToolsChanged?: () => void,
      onDisconnect?: () => void,
    ): McpClient {
      return createMcpClient({
        transport: config.transport,
        ...(config.requestTimeoutMs !== undefined
          ? { requestTimeoutMs: config.requestTimeoutMs }
          : {}),
        ...(onDisconnect ? { onDisconnect } : {}),
        ...(onToolsChanged ? { onToolsChanged } : {}),
        resolveHeaders: async (signal) => {
          const headers: Record<string, string> = {};
          if (config.userKey) headers['X-User-Key'] = config.userKey;
          if (config.auth.mode === 'bearer') {
            if (!secrets.bearerToken) throw new ChannelError('unauthorized');
            headers.Authorization = `Bearer ${secrets.bearerToken}`;
          } else if (config.auth.mode === 'headers') {
            for (const name of config.auth.secretHeaderNames) {
              const value = secrets.secretHeaders?.[name];
              if (!value) throw new ChannelError('unauthorized');
              headers[name] = value;
            }
          } else if (config.auth.mode === 'oauth') {
            const broker = await oauth.resolve(
              stateKey(context),
              'feishu-project',
              config,
              secrets.oauthClientSecret,
              signal,
            );
            const ref = broker.reference(context, 'feishu-project', connectionId);
            const token = await broker.accessToken(context, ref);
            headers.Authorization = `Bearer ${token}`;
          }
          return headers;
        },
        resolveEnv: async () => {
          return resolveStdioSecrets(config, secrets);
        },
      });
    }

    async function closeClient(state: LiveState): Promise<void> {
      const client = state.client;
      state.client = undefined;
      state.catalog = undefined;
      state.serverInfo = undefined;
      if (client) await client.close().catch(() => {});
    }

    async function connectState(
      context: RequestContext,
      signal: AbortSignal,
      onDisconnect?: () => void,
    ): Promise<LiveState> {
      const key = stateKey(context);
      const current = states.get(key) ?? { config: null };
      current.onDisconnect = onDisconnect ?? current.onDisconnect;
      await closeClient(current);
      const config = await store.loadConfig(context);
      current.config = config;
      states.set(key, current);
      if (!config) return current;

      let catalog: McpToolCatalog | undefined;
      const client = buildClient(
        context,
        config,
        await store.loadSecrets(context),
        () => {
          catalog?.invalidate();
        },
        current.onDisconnect,
      );
      try {
        const serverInfo = await client.connect(signal);
        catalog = createMcpToolCatalog(client, {
          policyOverrides,
          isToolAllowed: (tool, access) =>
            isToolAllowedForConfig(current.config, tool.name, access),
        });
        current.client = client;
        current.catalog = catalog;
        current.serverInfo = serverInfo;
        current.lastError = undefined;
        return current;
      } catch (error) {
        await client.close().catch(() => {});
        current.lastError = error instanceof ChannelError ? error.code : 'unavailable';
        throw error;
      }
    }

    async function handleManage(
      request: PluginHttpRequest,
      control?: ChannelManagementControl,
    ): Promise<PluginHttpResponse> {
      const parsed = manageBodySchema.safeParse(request.body);
      if (!parsed.success) throw new ChannelError('invalid_input');
      // The connection form and the watch form write the same record, so they run
      // one at a time per connection.
      return withConnectionLock(stateKey(request.context), () =>
        runAction(parsed.data, request, control),
      );
    }

    async function runAction(
      action: z.infer<typeof manageBodySchema>,
      request: PluginHttpRequest,
      control?: ChannelManagementControl,
    ): Promise<PluginHttpResponse> {
      const { context } = request;
      const key = stateKey(context);

      if (action.action === 'get_config') {
        const [config, secrets] = await Promise.all([
          store.loadConfig(context),
          store.loadSecrets(context),
        ]);
        const live = states.get(key);
        return {
          status: 200,
          body: {
            ...store.toPublicView(config, secrets),
            connected: Boolean(live?.client?.isConnected()),
            ...(live?.serverInfo ? { serverInfo: live.serverInfo as unknown as JsonValue } : {}),
            ...(live?.lastError ? { lastError: live.lastError } : {}),
            ...(live?.diagnostics?.size
              ? {
                  syncDiagnostic: [...live.diagnostics.values()][0]!,
                  syncDiagnostics: Object.fromEntries(live.diagnostics),
                }
              : {}),
          },
        };
      }

      if (action.action === 'save_config') {
        const previous = await store.loadConfig(context);
        const reconnect = Boolean(states.get(key)?.client);
        if (control) await control.disconnect();
        else {
          const current = states.get(key);
          if (current) {
            await current.worker?.close();
            current.worker = undefined;
            await closeClient(current);
          }
        }
        const before = await store.loadSecrets(context);
        const changedClientSecret =
          action.config.auth.mode === 'oauth' &&
          action.secrets?.oauthClientSecret !== undefined &&
          action.secrets.oauthClientSecret !== before.oauthClientSecret;
        if (!sameMcpTarget(previous, action.config) || changedClientSecret) {
          await oauth.revoke(key, context, 'feishu-project', connectionId);
          await store.clearSecrets(context);
        } else await oauth.reset(key);
        // A new target, authentication setting or credential can change what the
        // server returns, so the next poll starts from a quiet baseline.
        const authorizationChanged =
          !previous ||
          !isDeepStrictEqual(previous.transport, action.config.transport) ||
          !isDeepStrictEqual(previous.auth, action.config.auth) ||
          secretsReplaced(action.secrets, before);
        const authScopeId = authorizationChanged ? randomUUID() : previous?.authScopeId;
        // The watch form owns the watch settings; this form only updates the
        // connection fields so a stale snapshot cannot restore older values.
        const watch = previous ?? action.config;
        const {
          watchedSpaces: _watchedSpaces,
          syncEnabled: _syncEnabled,
          syncIntervalSeconds: _syncIntervalSeconds,
          syncToolName: _syncToolName,
          authScopeId: _authScopeId,
          ...connection
        } = action.config;
        const next: FeishuProjectConfig = {
          ...connection,
          watchedSpaces: watch.watchedSpaces,
          syncEnabled: watch.syncEnabled,
          syncIntervalSeconds: watch.syncIntervalSeconds,
          ...(watch.syncToolName !== undefined ? { syncToolName: watch.syncToolName } : {}),
          ...(authScopeId !== undefined ? { authScopeId } : {}),
        };
        await store.saveConfig(context, next);
        const secrets = action.secrets
          ? await store.mergeSecrets(context, action.secrets)
          : await store.loadSecrets(context);
        let connected = false;
        let serverInfo: McpServerInfo | undefined;
        let lastError: string | undefined;
        if (reconnect) {
          try {
            if (control) await control.connect();
            const live = control
              ? states.get(key)!
              : await connectState(context, AbortSignal.timeout(20_000));
            if (!control) await live.restartWorker?.();
            connected = Boolean(live.client?.isConnected());
            serverInfo = live.serverInfo;
          } catch (error) {
            lastError = error instanceof ChannelError ? error.code : 'unavailable';
          }
        }
        return {
          status: 200,
          body: {
            ...store.toPublicView(next, secrets),
            connected,
            ...(serverInfo ? { serverInfo: serverInfo as unknown as JsonValue } : {}),
            ...(lastError ? { lastError } : {}),
          },
        };
      }

      if (action.action === 'save_watch') {
        const current = await store.loadConfig(context);
        if (!current) {
          throw new ChannelError(
            'invalid_input',
            undefined,
            'Configure the Feishu Project MCP connection first.',
          );
        }
        const next: FeishuProjectConfig = {
          ...current,
          watchedSpaces: action.watchedSpaces,
          ...(action.syncEnabled !== undefined ? { syncEnabled: action.syncEnabled } : {}),
          ...(action.syncIntervalSeconds !== undefined
            ? { syncIntervalSeconds: action.syncIntervalSeconds }
            : {}),
          ...(action.syncToolName !== undefined
            ? action.syncToolName
              ? { syncToolName: action.syncToolName }
              : { syncToolName: undefined }
            : {}),
        };
        await store.saveConfig(context, next);
        const live = states.get(key);
        if (live) {
          live.config = next;
          await live.restartWorker?.();
        }
        const secrets = await store.loadSecrets(context);
        return {
          status: 200,
          body: {
            ...store.toPublicView(next, secrets),
            connected: Boolean(live?.client?.isConnected()),
          },
        };
      }

      if (action.action === 'test_connection') {
        const previous = await store.loadConfig(context);
        const config = action.config ?? previous;
        if (!config) {
          throw new ChannelError('invalid_input', undefined, 'Feishu Project config is required.');
        }
        const matches = sameMcpTarget(previous, config);
        const saved: FeishuProjectSecrets = matches ? await store.loadSecrets(context) : {};
        if (
          config.auth.mode === 'oauth' &&
          (!matches ||
            (action.secrets?.oauthClientSecret !== undefined &&
              action.secrets.oauthClientSecret !== saved.oauthClientSecret))
        )
          throw new ChannelError('unauthorized');
        const merged: FeishuProjectSecrets = {
          ...saved,
          ...(action.secrets?.bearerToken ? { bearerToken: action.secrets.bearerToken } : {}),
          ...(action.secrets?.pluginId ? { pluginId: action.secrets.pluginId } : {}),
          ...(action.secrets?.pluginSecret ? { pluginSecret: action.secrets.pluginSecret } : {}),
          ...(action.secrets?.userToken ? { userToken: action.secrets.userToken } : {}),
          ...(action.secrets?.oauthClientSecret
            ? { oauthClientSecret: action.secrets.oauthClientSecret }
            : {}),
          ...(action.secrets?.secretHeaders
            ? { secretHeaders: { ...(saved.secretHeaders ?? {}), ...action.secrets.secretHeaders } }
            : {}),
          ...(action.secrets?.secretEnv
            ? { secretEnv: { ...(saved.secretEnv ?? {}), ...action.secrets.secretEnv } }
            : {}),
        };
        const tempClient =
          config.auth.mode === 'oauth'
            ? buildClient(
                context,
                { ...config, auth: { mode: 'bearer' } },
                await oauth.probe(context, 'feishu-project', connectionId),
              )
            : buildClient(context, config, merged);
        try {
          const signal = AbortSignal.timeout(config.requestTimeoutMs ?? 15_000);
          const info = await tempClient.connect(signal);
          const catalog = createMcpToolCatalog(tempClient, {
            policyOverrides,
            isToolAllowed: (tool, access) => isToolAllowedForConfig(config, tool.name, access),
          });
          const tools = await catalog.listAll(signal);
          let detectedSyncTool = await selectSyncToolName(catalog, config.syncToolName, signal);
          const syncDiagnostics: Record<string, string> = Object.create(null);
          if (config.syncEnabled) {
            for (const space of config.watchedSpaces) {
              const checked = await fetchWatchedSpaceViaMcp({
                catalog,
                space,
                signal,
                ...(config.userKey ? { userKey: config.userKey } : {}),
                ...(config.syncToolName ? { configuredToolName: config.syncToolName } : {}),
              });
              if (!checked.structured)
                syncDiagnostics[space.projectKey] = checked.reason ?? 'query_failed';
              else detectedSyncTool = checked.toolName ?? null;
            }
          }
          return {
            status: 200,
            body: {
              ok: Object.keys(syncDiagnostics).length === 0,
              syncDiagnostics,
              syncVerified:
                config.syncEnabled &&
                config.watchedSpaces.length > 0 &&
                Object.keys(syncDiagnostics).length === 0,
              serverInfo: info as unknown as JsonValue,
              toolCount: tools.length,
              ...(detectedSyncTool ? { detectedSyncTool } : {}),
              tools: tools.slice(0, 60).map((tool) => ({
                name: tool.name,
                access: tool.access,
                enabled: isToolAllowedForConfig(config, tool.name, tool.access),
                description: tool.description.slice(0, 160),
              })),
            },
          };
        } finally {
          await tempClient.close().catch(() => {});
        }
      }

      if (action.action === 'list_tools') {
        const live = states.get(key);
        if (!live?.catalog || !live.client?.isConnected()) {
          return { status: 200, body: { connected: false, tools: [] } };
        }
        const tools = await live.catalog.listAll(AbortSignal.timeout(15_000));
        return {
          status: 200,
          body: {
            connected: true,
            tools: tools.map((tool) => ({
              name: tool.name,
              access: tool.access,
              enabled: isToolAllowedForConfig(live.config, tool.name, tool.access),
              description: tool.description.slice(0, 200),
            })),
          },
        };
      }

      if (control) await control.disconnect();
      else {
        const current = states.get(key);
        if (current) {
          await current.worker?.close();
          current.worker = undefined;
          await closeClient(current);
        }
      }
      states.delete(key);
      await oauth.revoke(key, context, 'feishu-project', connectionId);
      // Removing the credentials removes the authorization scope as well.
      const cleared = await store.loadConfig(context);
      if (cleared) await store.saveConfig(context, { ...cleared, authScopeId: randomUUID() });
      await store.clearSecrets(context);
      return { status: 200, body: { cleared: true } };
    }

    const authorization: ChannelAuthorization = {
      async begin(context, signal) {
        const config = await store.loadConfig(context);
        if (!config || config.auth.mode !== 'oauth') throw new ChannelError('unsupported');
        const secrets = await store.loadSecrets(context);
        const broker = await oauth.resolve(
          stateKey(context),
          'feishu-project',
          config,
          secrets.oauthClientSecret,
          signal,
        );
        return broker.beginAuthorization(
          context,
          { provider: 'feishu-project', connectionId },
          signal,
        );
      },
      async status(context, flowId) {
        const status = await oauth.status(stateKey(context), flowId);
        // A replacement grant can carry a different scope, so the next poll must
        // establish a quiet baseline instead of diffing against the previous
        // scope. Only a committed grant rotates the identity: a cancelled,
        // expired or failed authorization keeps the existing grant, and its
        // checkpoints must survive the reconnect.
        if (status === 'ready') {
          await withConnectionLock(stateKey(context), async () => {
            if (rotatedFlows.has(flowId)) return;
            const current = await store.loadConfig(context);
            if (current) await store.saveConfig(context, { ...current, authScopeId: randomUUID() });
            rotatedFlows.add(flowId);
          });
        }
        return status;
      },
      async revoke(context) {
        await oauth.revoke(stateKey(context), context, 'feishu-project', connectionId);
      },
    };

    return singleApplication({
      close: async () => {
        for (const state of states.values()) {
          await state.worker?.close().catch(() => {});
          await closeClient(state);
        }
        states.clear();
        await oauth.close();
      },
      registration: {
        connectionId,
        authorization,
        managementHttp: {
          path: '/manage',
          resetsConnection: (request) => {
            const action = manageBodySchema.safeParse(request.body);
            return (
              action.success &&
              (action.data.action === 'save_config' || action.data.action === 'clear_secrets')
            );
          },
          handle: handleManage,
        },
        syncGroups: sources.map(({ id }) => ({ id, sourceIds: [id] })),
        plugin: {
          manifest,
          toolExposure: 'discovery',
          presentation,
          async create(host) {
            const key = stateKey(host.request);

            function startSyncWorker(state: LiveState) {
              const worker = createChannelWorker({
                url: new URL('./collection-worker.js', import.meta.url),
                reportSyncStatus: (status, kind) => host.reportSyncStatus?.(status, kind),
                async request(op, args, { signal }) {
                  signal.throwIfAborted();
                  if (op === 'checkpoint') {
                    return host.loadCheckpoint(connectionId, 'work_items');
                  }
                  if (op === 'watchedSpaces') {
                    if (!state.config?.syncEnabled || !state.client?.isConnected()) return [];
                    const config = state.config;
                    return config.watchedSpaces.map((space) => ({
                      filter: watchSpaceFilter(config, space),
                      projectKey: space.projectKey,
                      ...(space.label ? { label: space.label } : {}),
                    }));
                  }
                  if (op === 'fetchSpace') {
                    if (!state.config || !state.catalog || !state.client?.isConnected()) {
                      return { structured: false, items: [], reason: 'not_connected' };
                    }
                    const projectKey = String(args);
                    const space = state.config.watchedSpaces.find(
                      (entry) => entry.projectKey === projectKey,
                    );
                    if (!space) return { structured: true, items: [] };
                    const result = await fetchWatchedSpaceViaMcp({
                      catalog: state.catalog,
                      space,
                      ...(state.config.userKey ? { userKey: state.config.userKey } : {}),
                      ...(state.config.syncToolName
                        ? { configuredToolName: state.config.syncToolName }
                        : {}),
                      signal,
                    });
                    signal.throwIfAborted();
                    if (result.structured) state.diagnostics?.delete(projectKey);
                    else state.diagnostics?.set(projectKey, result.reason ?? 'query_failed');
                    return {
                      structured: result.structured,
                      items: result.items,
                      ...(result.reason ? { reason: result.reason } : {}),
                    };
                  }
                  throw new ChannelError('unsupported');
                },
                async commit(value, { signal }) {
                  signal.throwIfAborted();
                  const entry = value as { events: Event[] } | { checkpoint: JsonValue };
                  if ('events' in entry) return host.publishBatch(entry.events);
                  if ('checkpoint' in entry) {
                    return host.saveCheckpoint(
                      connectionId,
                      entry.checkpoint,
                      'work_items',
                      signal,
                    );
                  }
                  throw new ChannelError('invalid_input');
                },
              });
              state.worker = worker;
              const intervalMs = Math.max(
                30_000,
                (state.config?.syncIntervalSeconds ?? 120) * 1000,
              );
              worker.start(
                {
                  intervalMs,
                  timing: 'after-completion',
                  input: () => ({ groupId: 'work_items' as const }),
                },
                { groupId: 'work_items', signal: host.signal, progress() {} },
              );
            }

            return {
              capabilities: () => ({
                ingress: ['poll', 'webhook'],
                outbound: false,
                resumable: true,
              }),
              account: () => describeFeishuProjectAccount(states.get(key)?.config ?? null),
              async start() {
                const config = await store.loadConfig(host.request);
                if (!config) {
                  throw new ChannelError(
                    'unauthorized',
                    undefined,
                    'Configure the Feishu Project remote MCP URL or local Meegle CLI in Settings first.',
                  );
                }
                const live = await connectState(host.request, host.signal, host.reportDisconnected);
                live.restartWorker = async () => {
                  await live.worker?.close();
                  live.worker = undefined;
                  live.diagnostics = new Map();
                  if (
                    live.config?.syncEnabled &&
                    live.config.watchedSpaces.length &&
                    !host.signal.aborted
                  )
                    startSyncWorker(live);
                };
                await live.restartWorker();
              },
              async stop() {
                const live = states.get(key);
                if (!live) return;
                await live.worker?.close().catch(() => {});
                live.worker = undefined;
                await closeClient(live);
                states.delete(key);
              },
              async sync(run) {
                const live = states.get(key);
                if (!live?.worker || (run?.groupId && run.groupId !== 'work_items')) return;
                await live.worker.sync();
              },
              async discover(query) {
                const live = states.get(key);
                if (!live?.catalog || !live.client?.isConnected()) return { items: [] };
                return live.catalog.discover(query, host.signal);
              },
              async invokeTool(name, input) {
                const live = states.get(key);
                if (!live?.catalog || !live.client?.isConnected()) {
                  throw new ChannelError('not_connected');
                }
                return live.catalog.execute(name, input, { signal: host.signal });
              },
              async receive(body) {
                const live = states.get(key);
                const event = parseFeishuProjectWebhook(body, live?.config?.defaultProjectKey);
                if (!event) throw new ChannelError('invalid_input');
                const receipt = await host.publish(event);
                return [receipt];
              },
              async queryHttp(path, request) {
                if (path === '/manage') return handleManage(request);
                throw new ChannelError('not_found');
              },
              async updateHttp(path, request) {
                if (path === '/manage') return handleManage(request);
                throw new ChannelError('not_found');
              },
              async deliver() {
                throw new ChannelError('unsupported');
              },
            };
          },
        },
      },
    });
  },
};
