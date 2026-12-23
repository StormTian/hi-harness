import { z } from 'zod';
import {
  ChannelError,
  type ChannelPresentation,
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
import type {
  ChannelAuthorization,
  ChannelManagementControl,
  ChannelPluginFactory,
} from '@hi-harness/plugin-sdk';
import {
  createMcpConfigStore,
  describeTransportTarget,
  mcpConnectionConfigSchema,
  mcpSecretsPatchSchema,
  mergeSecretBundle,
  toJsonView,
  type McpConnectionConfig,
  type McpStoredSecrets,
} from './config-store.js';

export const manifest = {
  id: 'mcp',
  name: 'MCP Server',
  description: 'Connect any remote HTTP/SSE or local Stdio Model Context Protocol server.',
  localization: {
    defaultLocale: 'en',
    translations: {
      'zh-CN': {
        name: 'MCP 服务',
        description: '连接任意远程 HTTP/SSE 或本地 Stdio 协议的 MCP 服务。',
      },
    },
  },
  kind: 'channel',
  version: '0.0.0',
  contractVersion: 1,
  implementation: 'experimental',
} as const satisfies PluginManifest;

const presentation: ChannelPresentation = {
  setupBeforeConnect: true,
  userCreated: true,
  name: manifest.name,
  description: manifest.description,
  summary:
    'Add a remote Streamable HTTP/SSE or local Stdio MCP server and expose its tools on demand.',
  logo:
    'data:image/svg+xml,' +
    encodeURIComponent(
      '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 32 32" fill="none" stroke="#2f5bea" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round"><rect x="4" y="6" width="24" height="20" rx="4"/><path d="M10 13h4m4 0h4M10 19h12"/><circle cx="16" cy="13" r="1.2" fill="#2f5bea"/></svg>',
    ),
  sources: [],
  abilities: [
    'Discover remote or local MCP tools on demand without bloating context',
    'Gate write and mutating tools per connection',
  ],
  permissions: [
    'Connect to the configured MCP server endpoint or local executable',
    'Store server tokens and sensitive environment variables in encrypted/private credentials',
  ],
  localization: {
    defaultLocale: 'en',
    translations: {
      'zh-CN': {
        name: 'MCP 服务',
        description: manifest.localization.translations['zh-CN'].description,
        summary: '添加远程 Streamable HTTP/SSE 或本地 Stdio MCP 服务，按需发现并调用其工具。',
        abilities: [
          '按需发现并调用远程或本地 MCP 工具，不撑爆上下文',
          '按连接独立管控写操作工具权限',
        ],
        permissions: [
          '连接所配置的 MCP 服务端点或本地可执行命令',
          '在受保护凭据库中保存令牌与敏感环境变量',
        ],
      },
    },
  },
};

const manageBodySchema = z.discriminatedUnion('action', [
  z.strictObject({ action: z.literal('get_config') }),
  z.strictObject({
    action: z.literal('save_config'),
    config: mcpConnectionConfigSchema,
    secrets: mcpSecretsPatchSchema.optional(),
  }),
  z.strictObject({
    action: z.literal('test_connection'),
    config: mcpConnectionConfigSchema.optional(),
    secrets: mcpSecretsPatchSchema.optional(),
  }),
  z.strictObject({ action: z.literal('list_tools') }),
  z.strictObject({ action: z.literal('clear_secrets') }),
]);

interface RuntimeInstance {
  config: McpConnectionConfig | null;
  client?: McpClient | undefined;
  catalog?: McpToolCatalog | undefined;
  serverInfo?: McpServerInfo | undefined;
  lastError?: string | undefined;
  onDisconnect?: (() => void) | undefined;
}

export const channelPlugin: ChannelPluginFactory = {
  id: manifest.id,
  configurationOptional: true,
  async configure(_value, { dataDirectory }) {
    const store = createMcpConfigStore(dataDirectory, 'mcp');
    const instances = new Map<string, RuntimeInstance>();
    const oauth = createMcpAuthorizationStore(store.secretsBackend);

    const instanceKey = (context: RequestContext, connectionId: string) =>
      JSON.stringify([
        context.scope.tenantId,
        context.scope.accountId,
        context.scope.agentId,
        context.principalId,
        connectionId,
      ]);

    function buildClient(
      context: RequestContext,
      connectionId: string,
      config: McpConnectionConfig,
      secrets: McpStoredSecrets,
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
          if (config.auth.mode === 'bearer') {
            if (!secrets.bearerToken) throw new ChannelError('unauthorized');
            return { Authorization: `Bearer ${secrets.bearerToken}` };
          }
          if (config.auth.mode === 'headers') {
            const headers: Record<string, string> = {};
            for (const name of config.auth.secretHeaderNames) {
              const value = secrets.secretHeaders?.[name];
              if (!value) throw new ChannelError('unauthorized');
              headers[name] = value;
            }
            return headers;
          }
          if (config.auth.mode === 'oauth') {
            const broker = await oauth.resolve(
              instanceKey(context, connectionId),
              `mcp:${connectionId}`,
              config,
              secrets.oauthClientSecret,
              signal,
            );
            const ref = broker.reference(context, `mcp:${connectionId}`, connectionId);
            const token = await broker.accessToken(context, ref);
            return { Authorization: `Bearer ${token}` };
          }
          return {};
        },
        resolveEnv: async () => {
          return { ...(secrets.secretEnv ?? {}) };
        },
      });
    }

    async function disconnectInstance(key: string): Promise<void> {
      const current = instances.get(key);
      if (!current) return;
      const client = current.client;
      current.client = undefined;
      current.catalog = undefined;
      current.serverInfo = undefined;
      if (client) await client.close().catch(() => {});
    }

    async function connectInstance(
      context: RequestContext,
      connectionId: string,
      signal: AbortSignal,
      onDisconnect?: () => void,
    ): Promise<RuntimeInstance> {
      const key = instanceKey(context, connectionId);
      await disconnectInstance(key);
      const config = await store.loadConfig(context, connectionId);
      const state: RuntimeInstance = {
        config,
        onDisconnect: onDisconnect ?? instances.get(key)?.onDisconnect,
      };
      instances.set(key, state);
      if (!config) throw new ChannelError('invalid_input');

      let catalog: McpToolCatalog | undefined;
      const client = buildClient(
        context,
        connectionId,
        config,
        await store.loadSecrets(context, connectionId),
        () => {
          catalog?.invalidate();
        },
        state.onDisconnect,
      );
      try {
        const info = await client.connect(signal);
        catalog = createMcpToolCatalog(client, {
          isToolAllowed: (_tool, access) =>
            access === 'read' || Boolean(state.config?.allowWriteTools),
        });
        state.client = client;
        state.catalog = catalog;
        state.serverInfo = info;
        state.lastError = undefined;
        return state;
      } catch (error) {
        await client.close().catch(() => {});
        state.lastError = error instanceof ChannelError ? error.code : 'unavailable';
        throw error;
      }
    }

    async function handleManage(
      connectionId: string,
      request: PluginHttpRequest,
      control?: ChannelManagementControl,
    ): Promise<PluginHttpResponse> {
      const parsed = manageBodySchema.safeParse(request.body);
      if (!parsed.success) throw new ChannelError('invalid_input');
      const { context } = request;
      const key = instanceKey(context, connectionId);
      const action = parsed.data;

      if (action.action === 'get_config') {
        const [config, secrets] = await Promise.all([
          store.loadConfig(context, connectionId),
          store.loadSecrets(context, connectionId),
        ]);
        const live = instances.get(key);
        return {
          status: 200,
          body: {
            ...toJsonView(store.toPublicView(config, secrets)),
            connected: Boolean(live?.client?.isConnected()),
            ...(live?.serverInfo ? { serverInfo: live.serverInfo as unknown as JsonValue } : {}),
            ...(live?.lastError ? { lastError: live.lastError } : {}),
          },
        };
      }

      if (action.action === 'save_config') {
        const previous = await store.loadConfig(context, connectionId);
        const stored = await store.loadSecrets(context, connectionId);
        const changedClientSecret =
          action.config.auth.mode === 'oauth' &&
          action.secrets?.oauthClientSecret !== undefined &&
          action.secrets.oauthClientSecret !== stored.oauthClientSecret;
        const resetsCredentials = !sameMcpTarget(previous, action.config) || changedClientSecret;
        // Validate the bundle this save would leave behind before disconnecting,
        // revoking or persisting anything, so a rejected edit leaves the saved
        // config, the stored credentials and the live connection untouched.
        const prospective = mergeSecretBundle(
          resetsCredentials ? {} : stored,
          action.secrets ?? {},
        );
        // A required header without a stored value would fail every later request,
        // so reject the edit instead of saving a connection that cannot reconnect.
        if (action.config.auth.mode === 'headers') {
          const missing = action.config.auth.secretHeaderNames.filter(
            (name) => !prospective.secretHeaders?.[name],
          );
          if (missing.length > 0) {
            throw new ChannelError(
              'invalid_input',
              undefined,
              `Missing secret header values: ${missing.join(', ')}`,
            );
          }
        }
        const reconnect = Boolean(control || instances.has(key));
        if (control) await control.disconnect();
        else {
          await disconnectInstance(key);
        }
        if (resetsCredentials) {
          await oauth.revoke(key, context, `mcp:${connectionId}`, connectionId);
          await store.clearSecrets(context, connectionId);
        } else await oauth.reset(key);
        await store.saveConfig(context, connectionId, action.config);
        const secrets = action.secrets
          ? await store.mergeSecrets(context, connectionId, action.secrets)
          : await store.loadSecrets(context, connectionId);
        await store.saveConfig(context, connectionId, action.config);
        let connected = false;
        let serverInfo: McpServerInfo | undefined;
        let connectError: string | undefined;
        if (reconnect) {
          try {
            if (control) await control.connect();
            const live = control
              ? instances.get(key)!
              : await connectInstance(context, connectionId, AbortSignal.timeout(20_000));

            connected = Boolean(live.client?.isConnected());
            serverInfo = live.serverInfo;
          } catch (error) {
            connectError = error instanceof ChannelError ? error.code : 'unavailable';
          }
        }
        return {
          status: 200,
          body: {
            ...toJsonView(store.toPublicView(action.config, secrets)),
            connected,
            ...(serverInfo ? { serverInfo: serverInfo as unknown as JsonValue } : {}),
            ...(connectError ? { lastError: connectError } : {}),
          },
        };
      }

      if (action.action === 'test_connection') {
        const previous = await store.loadConfig(context, connectionId);
        const config = action.config ?? previous;
        if (!config) throw new ChannelError('invalid_input', undefined, 'MCP config is required.');
        const matches = sameMcpTarget(previous, config);
        const savedSecrets: McpStoredSecrets = matches
          ? await store.loadSecrets(context, connectionId)
          : {};
        if (
          config.auth.mode === 'oauth' &&
          (!matches ||
            (action.secrets?.oauthClientSecret !== undefined &&
              action.secrets.oauthClientSecret !== savedSecrets.oauthClientSecret))
        )
          throw new ChannelError('unauthorized');
        const mergedSecrets: McpStoredSecrets = {
          ...savedSecrets,
          ...(action.secrets?.bearerToken ? { bearerToken: action.secrets.bearerToken } : {}),
          ...(action.secrets?.oauthClientSecret
            ? { oauthClientSecret: action.secrets.oauthClientSecret }
            : {}),
          ...(action.secrets?.secretHeaders
            ? {
                secretHeaders: {
                  ...(savedSecrets.secretHeaders ?? {}),
                  ...action.secrets.secretHeaders,
                },
              }
            : {}),
          ...(action.secrets?.secretEnv
            ? { secretEnv: { ...(savedSecrets.secretEnv ?? {}), ...action.secrets.secretEnv } }
            : {}),
        };
        const tempClient =
          config.auth.mode === 'oauth'
            ? buildClient(
                context,
                connectionId,
                { ...config, auth: { mode: 'bearer' } },
                await oauth.probe(context, `mcp:${connectionId}`, connectionId),
              )
            : buildClient(context, connectionId, config, mergedSecrets);
        try {
          const signal = AbortSignal.timeout(config.requestTimeoutMs ?? 15_000);
          const info = await tempClient.connect(signal);
          const catalog = createMcpToolCatalog(tempClient, {
            isToolAllowed: (_tool, access) => access === 'read' || config.allowWriteTools,
          });
          const tools = await catalog.listAll(signal);
          return {
            status: 200,
            body: {
              ok: true,
              serverInfo: info as unknown as JsonValue,
              toolCount: tools.length,
              tools: tools.slice(0, 50).map((tool) => ({
                name: tool.name,
                access: tool.access,
                enabled: tool.access === 'read' || config.allowWriteTools,
                description: tool.description.slice(0, 160),
              })),
            },
          };
        } finally {
          await tempClient.close().catch(() => {});
        }
      }

      if (action.action === 'list_tools') {
        const live = instances.get(key);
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
              enabled: tool.access === 'read' || Boolean(live.config?.allowWriteTools),
              description: tool.description.slice(0, 200),
            })),
          },
        };
      }

      if (control) await control.disconnect();
      else {
        await disconnectInstance(key);
      }
      instances.delete(key);
      await oauth.revoke(key, context, `mcp:${connectionId}`, connectionId);
      await store.clearSecrets(context, connectionId);
      return { status: 200, body: { cleared: true } };
    }

    return {
      manifest,
      async applications(_context, { applicationId, search = '', category }) {
        const term = search.toLowerCase();
        const matches =
          !category &&
          (!applicationId || applicationId === manifest.id) &&
          [
            manifest.id,
            manifest.name,
            manifest.description,
            manifest.localization.translations['zh-CN'].name,
            manifest.localization.translations['zh-CN'].description,
          ].some((value) => value.toLowerCase().includes(term));
        return {
          applications: matches
            ? [{ pluginId: manifest.id, applicationId: manifest.id, presentation }]
            : [],
          categories: [],
        };
      },
      bind(_bindContext, applicationId, connectionId) {
        if (applicationId !== manifest.id) throw new ChannelError('invalid_input');
        const authorization: ChannelAuthorization = {
          async begin(context, signal) {
            const config = await store.loadConfig(context, connectionId);
            if (!config || config.auth.mode !== 'oauth') throw new ChannelError('unsupported');
            const secrets = await store.loadSecrets(context, connectionId);
            const broker = await oauth.resolve(
              instanceKey(context, connectionId),
              `mcp:${connectionId}`,
              config,
              secrets.oauthClientSecret,
              signal,
            );
            return broker.beginAuthorization(
              context,
              { provider: `mcp:${connectionId}`, connectionId },
              signal,
            );
          },
          async status(context, flowId) {
            return oauth.status(instanceKey(context, connectionId), flowId);
          },
          async revoke(context) {
            await oauth.revoke(
              instanceKey(context, connectionId),
              context,
              `mcp:${connectionId}`,
              connectionId,
            );
          },
        };

        return {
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
            handle: (request, control) => handleManage(connectionId, request, control),
          },
          plugin: {
            manifest,
            toolExposure: 'discovery',
            presentation,
            async create(host) {
              const key = instanceKey(host.request, connectionId);
              return {
                capabilities: () => ({ ingress: [], outbound: false, resumable: false }),
                account: () => describeTransportTarget(instances.get(key)?.config ?? null),
                async start() {
                  await connectInstance(
                    host.request,
                    connectionId,
                    host.signal,
                    host.reportDisconnected,
                  );
                },
                async stop() {
                  await disconnectInstance(key);
                  instances.delete(key);
                },
                async discover(query) {
                  const live = instances.get(key);
                  if (!live?.catalog || !live.client?.isConnected()) return { items: [] };
                  return live.catalog.discover(query, host.signal);
                },
                async invokeTool(name, input) {
                  const live = instances.get(key);
                  if (!live?.catalog || !live.client?.isConnected()) {
                    throw new ChannelError(
                      'not_connected',
                      undefined,
                      'Configure and connect this MCP server in Settings → Connections first.',
                    );
                  }
                  return live.catalog.execute(name, input, { signal: host.signal });
                },
                async queryHttp(path, request) {
                  if (path === '/manage') return handleManage(connectionId, request);
                  throw new ChannelError('not_found');
                },
                async updateHttp(path, request) {
                  if (path === '/manage') return handleManage(connectionId, request);
                  throw new ChannelError('not_found');
                },
                async deliver() {
                  throw new ChannelError('unsupported');
                },
              };
            },
          },
        };
      },
      async close() {
        await Promise.allSettled([...instances.keys()].map((key) => disconnectInstance(key)));
        instances.clear();
        await oauth.close();
      },
    };
  },
};
