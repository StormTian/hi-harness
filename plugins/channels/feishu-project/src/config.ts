import { createHash } from 'node:crypto';
import { join } from 'node:path';
import { z } from 'zod';
import { ChannelError, type JsonValue, type RequestContext } from '@hi-harness/contracts';
import {
  createRuntimeSecretStore,
  createScopedSecretStore,
  type SecretStore,
} from '@hi-harness/credentials';
import { readOptionalTextFile, writePrivateTextFile } from '@hi-harness/fs';
import {
  mcpAuthConfigSchema,
  mcpTransportConfigSchema,
  type McpTransportConfig,
} from '@hi-harness/mcp-client';

const safeId = z
  .string()
  .trim()
  .min(1)
  .max(256)
  .regex(/^[^\u0000-\u001f\u007f]+$/u);

export const watchedSpaceSchema = z.strictObject({
  projectKey: safeId,
  label: safeId.max(120).optional(),
  workItemTypes: z.array(safeId.max(120)).max(32).optional(),
  mql: z.string().trim().min(1).max(8192).optional(),
  viewIds: z.array(safeId.max(120)).max(32).optional(),
  onlyMine: z.boolean().default(true),
});

export type WatchedSpace = z.infer<typeof watchedSpaceSchema>;

// Each project owns one checkpoint. Multiple views belong to the same watch.
export const watchedSpacesSchema = z
  .array(watchedSpaceSchema)
  .max(32)
  .refine(
    (spaces) => new Set(spaces.map((space) => space.projectKey)).size === spaces.length,
    'A project can only be watched once.',
  );

export const feishuProjectConfigSchema = z.strictObject({
  preset: z.enum(['remote-mcp', 'meegle-cli']).default('remote-mcp'),
  transport: mcpTransportConfigSchema,
  auth: mcpAuthConfigSchema.default({ mode: 'bearer' }),
  userKey: safeId.max(128).optional(),
  defaultProjectKey: safeId.max(128).optional(),
  allowWriteTools: z.boolean().default(false),
  allowedWriteTools: z.array(safeId.max(128)).max(64).default([]),
  syncEnabled: z.boolean().default(true),
  syncIntervalSeconds: z.number().int().min(30).max(3600).default(120),
  syncToolName: safeId.max(128).optional(),
  watchedSpaces: watchedSpacesSchema.default([]),
  requestTimeoutMs: z.number().int().min(2_000).max(120_000).optional(),
  /**
   * Non-secret identity of the current authorization scope. It changes only when
   * credentials or authentication settings are explicitly replaced, so a routine
   * access-token refresh keeps the saved baseline.
   */
  authScopeId: safeId.max(128).optional(),
});

export type FeishuProjectConfig = z.infer<typeof feishuProjectConfigSchema>;

export const feishuProjectSecretsPatchSchema = z.strictObject({
  bearerToken: z.string().max(16_384).optional(),
  secretHeaders: z.record(z.string().trim().min(1).max(128), z.string().max(16_384)).optional(),
  pluginId: z.string().max(512).optional(),
  pluginSecret: z.string().max(16_384).optional(),
  userToken: z.string().max(16_384).optional(),
  secretEnv: z
    .record(
      z
        .string()
        .trim()
        .min(1)
        .max(128)
        .regex(/^[A-Za-z_][A-Za-z0-9_]*$/),
      z.string().max(16_384),
    )
    .optional(),
  oauthClientSecret: z.string().max(16_384).optional(),
});

export type FeishuProjectSecretsPatch = z.infer<typeof feishuProjectSecretsPatchSchema>;

export interface FeishuProjectSecrets {
  bearerToken?: string | undefined;
  secretHeaders?: Record<string, string> | undefined;
  pluginId?: string | undefined;
  pluginSecret?: string | undefined;
  userToken?: string | undefined;
  secretEnv?: Record<string, string> | undefined;
  oauthClientSecret?: string | undefined;
}

const storedSecretsSchema = z.strictObject({
  bearerToken: z.string().optional(),
  secretHeaders: z.record(z.string(), z.string()).optional(),
  pluginId: z.string().optional(),
  pluginSecret: z.string().optional(),
  userToken: z.string().optional(),
  secretEnv: z.record(z.string(), z.string()).optional(),
  oauthClientSecret: z.string().optional(),
});

function ownerHash(context: RequestContext): string {
  return createHash('sha256')
    .update(
      JSON.stringify([
        context.scope.tenantId,
        context.scope.accountId,
        context.scope.agentId,
        context.principalId,
      ]),
    )
    .digest('hex');
}

export function resolveStdioSecrets(
  config: FeishuProjectConfig,
  secrets: FeishuProjectSecrets,
): Record<string, string> {
  const env: Record<string, string> = { ...(secrets.secretEnv ?? {}) };
  if (config.defaultProjectKey) env.FS_PROJ_PROJECT_KEY = config.defaultProjectKey;
  if (config.userKey) env.FS_PROJ_USER_KEY = config.userKey;
  if (secrets.pluginId) env.FS_PROJ_PLUGIN_ID = secrets.pluginId;
  if (secrets.pluginSecret) env.FS_PROJ_PLUGIN_SECRET = secrets.pluginSecret;
  if (secrets.userToken) env.FS_PROJ_USER_TOKEN = secrets.userToken;
  return env;
}

export function createFeishuProjectStore(dataDirectory: string) {
  const root = join(dataDirectory, 'channels', 'feishu-project');
  const secretsBackend = createRuntimeSecretStore(join(root, 'secrets.json'));

  const configPath = (context: RequestContext) => join(root, ownerHash(context), 'config.json');
  const scopedSecrets = (context: RequestContext) =>
    createScopedSecretStore(secretsBackend, context, 'feishu-project', 'feishu-project');

  return {
    secretsBackend: secretsBackend as SecretStore,

    async loadConfig(context: RequestContext): Promise<FeishuProjectConfig | null> {
      const text = await readOptionalTextFile(configPath(context));
      if (text === null) return null;
      try {
        return feishuProjectConfigSchema.parse(JSON.parse(text));
      } catch {
        throw new ChannelError('unavailable');
      }
    },

    async saveConfig(context: RequestContext, config: FeishuProjectConfig): Promise<void> {
      const validated = feishuProjectConfigSchema.parse(config);
      await writePrivateTextFile(configPath(context), JSON.stringify(validated, null, 2) + '\n');
    },

    async loadSecrets(context: RequestContext): Promise<FeishuProjectSecrets> {
      const raw = await scopedSecrets(context).read('bundle');
      if (!raw) return {};
      try {
        return storedSecretsSchema.parse(JSON.parse(raw));
      } catch {
        throw new ChannelError('unauthorized');
      }
    },

    async mergeSecrets(
      context: RequestContext,
      patch: FeishuProjectSecretsPatch,
    ): Promise<FeishuProjectSecrets> {
      const current = await this.loadSecrets(context);
      const next: FeishuProjectSecrets = {
        ...current,
        ...(patch.bearerToken !== undefined ? { bearerToken: patch.bearerToken || undefined } : {}),
        ...(patch.pluginId !== undefined ? { pluginId: patch.pluginId || undefined } : {}),
        ...(patch.pluginSecret !== undefined
          ? { pluginSecret: patch.pluginSecret || undefined }
          : {}),
        ...(patch.userToken !== undefined ? { userToken: patch.userToken || undefined } : {}),
        ...(patch.oauthClientSecret !== undefined
          ? { oauthClientSecret: patch.oauthClientSecret || undefined }
          : {}),
      };
      if (patch.secretHeaders !== undefined) {
        const merged = { ...(current.secretHeaders ?? {}) };
        for (const [k, v] of Object.entries(patch.secretHeaders)) {
          if (v === '') delete merged[k];
          else merged[k] = v;
        }
        next.secretHeaders = Object.keys(merged).length ? merged : undefined;
      }
      if (patch.secretEnv !== undefined) {
        const merged = { ...(current.secretEnv ?? {}) };
        for (const [k, v] of Object.entries(patch.secretEnv)) {
          if (v === '') delete merged[k];
          else merged[k] = v;
        }
        next.secretEnv = Object.keys(merged).length ? merged : undefined;
      }
      const cleaned = storedSecretsSchema.parse(
        Object.fromEntries(Object.entries(next).filter(([, value]) => value !== undefined)),
      );
      await scopedSecrets(context).write('bundle', JSON.stringify(cleaned));
      return cleaned;
    },

    async clearSecrets(context: RequestContext): Promise<void> {
      await scopedSecrets(context).delete('bundle');
    },

    toPublicView(
      config: FeishuProjectConfig | null,
      secrets: FeishuProjectSecrets,
    ): Record<string, JsonValue> {
      const view = {
        configured: config !== null,
        preset: config?.preset ?? 'remote-mcp',
        ...(config ? { transport: config.transport, auth: config.auth } : {}),
        ...(config?.userKey ? { userKey: config.userKey } : {}),
        ...(config?.defaultProjectKey ? { defaultProjectKey: config.defaultProjectKey } : {}),
        allowWriteTools: config?.allowWriteTools ?? false,
        allowedWriteTools: config?.allowedWriteTools ?? [],
        ...(config?.requestTimeoutMs ? { requestTimeoutMs: config.requestTimeoutMs } : {}),
        syncEnabled: config?.syncEnabled ?? true,
        syncIntervalSeconds: config?.syncIntervalSeconds ?? 120,
        ...(config?.syncToolName ? { syncToolName: config.syncToolName } : {}),
        ...(config?.authScopeId ? { authScopeId: config.authScopeId } : {}),
        watchedSpaces: config?.watchedSpaces ?? [],
        secrets: {
          hasBearerToken: Boolean(secrets.bearerToken),
          secretHeaderNames: Object.keys(secrets.secretHeaders ?? {}).sort(),
          hasPluginId: Boolean(secrets.pluginId),
          hasPluginSecret: Boolean(secrets.pluginSecret),
          hasUserToken: Boolean(secrets.userToken),
          secretEnvKeys: Object.keys(secrets.secretEnv ?? {}).sort(),
          hasOAuthClientSecret: Boolean(secrets.oauthClientSecret),
        },
      };
      return JSON.parse(JSON.stringify(view)) as Record<string, JsonValue>;
    },
  };
}

export function describeFeishuProjectAccount(
  config: FeishuProjectConfig | null,
): string | undefined {
  if (!config) return undefined;
  const target: McpTransportConfig = config.transport;
  const host =
    target.type === 'stdio'
      ? `meegle-cli (${target.command})`
      : (() => {
          try {
            return new URL(target.url).host;
          } catch {
            return target.url;
          }
        })();
  return config.userKey ? `${config.userKey} · ${host}` : host;
}
