import { createHash } from 'node:crypto';
import { join } from 'node:path';
import { z } from 'zod';
import { ChannelError, type JsonValue, type RequestContext } from '@hi-harness/contracts';
import {
  createRuntimeSecretStore,
  createScopedSecretStore,
  type SecretStore,
} from '@hi-harness/credentials';
import { readOptionalTextFile, removePrivateFile, writePrivateTextFile } from '@hi-harness/fs';
import {
  mcpAuthConfigSchema,
  mcpTransportConfigSchema,
  type McpAuthConfig,
  type McpTransportConfig,
} from '@hi-harness/mcp-client';

export const mcpConnectionConfigSchema = z.strictObject({
  transport: mcpTransportConfigSchema,
  auth: mcpAuthConfigSchema.default({ mode: 'none' }),
  allowWriteTools: z.boolean().default(false),
  requestTimeoutMs: z.number().int().min(1_000).max(120_000).optional(),
});

export type McpConnectionConfig = z.infer<typeof mcpConnectionConfigSchema>;

export const mcpSecretsPatchSchema = z.strictObject({
  bearerToken: z.string().max(16_384).optional(),
  secretHeaders: z.record(z.string().trim().min(1).max(128), z.string().max(16_384)).optional(),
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

export type McpSecretsPatch = z.infer<typeof mcpSecretsPatchSchema>;

export interface McpStoredSecrets {
  bearerToken?: string | undefined;
  secretHeaders?: Record<string, string> | undefined;
  secretEnv?: Record<string, string> | undefined;
  oauthClientSecret?: string | undefined;
}

const storedSecretsSchema = z.strictObject({
  bearerToken: z.string().optional(),
  secretHeaders: z.record(z.string(), z.string()).optional(),
  secretEnv: z.record(z.string(), z.string()).optional(),
  oauthClientSecret: z.string().optional(),
});

export interface McpPublicConfigView {
  readonly configured: boolean;
  readonly transport?: McpTransportConfig;
  readonly auth?: McpAuthConfig;
  readonly allowWriteTools: boolean;
  readonly requestTimeoutMs?: number;
  readonly secrets: {
    readonly hasBearerToken: boolean;
    readonly secretHeaderNames: readonly string[];
    readonly secretEnvKeys: readonly string[];
    readonly hasOAuthClientSecret: boolean;
  };
}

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

function safeIdHash(connectionId: string): string {
  return createHash('sha256').update(connectionId).digest('hex');
}

/** Applies a patch to a stored bundle without touching the secret store. */
export function mergeSecretBundle(
  current: McpStoredSecrets,
  patch: McpSecretsPatch,
): McpStoredSecrets {
  const next: McpStoredSecrets = {
    ...current,
    ...(patch.bearerToken !== undefined
      ? patch.bearerToken === ''
        ? { bearerToken: undefined }
        : { bearerToken: patch.bearerToken }
      : {}),
    ...(patch.oauthClientSecret !== undefined
      ? patch.oauthClientSecret === ''
        ? { oauthClientSecret: undefined }
        : { oauthClientSecret: patch.oauthClientSecret }
      : {}),
  };
  if (patch.secretHeaders !== undefined) {
    const merged = { ...(current.secretHeaders ?? {}) };
    for (const [key, value] of Object.entries(patch.secretHeaders)) {
      if (value === '') delete merged[key];
      else merged[key] = value;
    }
    next.secretHeaders = Object.keys(merged).length > 0 ? merged : undefined;
  }
  if (patch.secretEnv !== undefined) {
    const merged = { ...(current.secretEnv ?? {}) };
    for (const [key, value] of Object.entries(patch.secretEnv)) {
      if (value === '') delete merged[key];
      else merged[key] = value;
    }
    next.secretEnv = Object.keys(merged).length > 0 ? merged : undefined;
  }
  return storedSecretsSchema.parse(
    Object.fromEntries(Object.entries(next).filter(([, value]) => value !== undefined)),
  );
}

export function createMcpConfigStore(dataDirectory: string, namespace = 'mcp') {
  const root = join(dataDirectory, 'channels', namespace);
  const baseSecrets = createRuntimeSecretStore(join(root, 'secrets.json'));

  const configPath = (context: RequestContext, connectionId: string) =>
    join(root, ownerHash(context), `${safeIdHash(connectionId)}.json`);

  const scopedSecrets = (context: RequestContext, connectionId: string) =>
    createScopedSecretStore(baseSecrets, context, namespace, connectionId);

  return {
    secretsBackend: baseSecrets as SecretStore,

    async loadConfig(
      context: RequestContext,
      connectionId: string,
    ): Promise<McpConnectionConfig | null> {
      const text = await readOptionalTextFile(configPath(context, connectionId));
      if (text === null) return null;
      try {
        return mcpConnectionConfigSchema.parse(JSON.parse(text));
      } catch {
        throw new ChannelError('unavailable');
      }
    },

    async saveConfig(
      context: RequestContext,
      connectionId: string,
      config: McpConnectionConfig,
    ): Promise<void> {
      const validated = mcpConnectionConfigSchema.parse(config);
      await writePrivateTextFile(
        configPath(context, connectionId),
        JSON.stringify(validated, null, 2) + '\n',
      );
    },

    async deleteConfig(context: RequestContext, connectionId: string): Promise<void> {
      await removePrivateFile(configPath(context, connectionId));
    },

    async loadSecrets(context: RequestContext, connectionId: string): Promise<McpStoredSecrets> {
      const raw = await scopedSecrets(context, connectionId).read('bundle');
      if (!raw) return {};
      try {
        return storedSecretsSchema.parse(JSON.parse(raw));
      } catch {
        throw new ChannelError('unauthorized');
      }
    },

    async mergeSecrets(
      context: RequestContext,
      connectionId: string,
      patch: McpSecretsPatch,
    ): Promise<McpStoredSecrets> {
      const cleaned = mergeSecretBundle(await this.loadSecrets(context, connectionId), patch);
      await scopedSecrets(context, connectionId).write('bundle', JSON.stringify(cleaned));
      return cleaned;
    },

    async clearSecrets(context: RequestContext, connectionId: string): Promise<void> {
      await scopedSecrets(context, connectionId).delete('bundle');
    },

    toPublicView(
      config: McpConnectionConfig | null,
      secrets: McpStoredSecrets,
    ): McpPublicConfigView {
      return {
        configured: config !== null,
        ...(config
          ? {
              transport: config.transport,
              auth: config.auth,
              allowWriteTools: config.allowWriteTools,
              ...(config.requestTimeoutMs !== undefined
                ? { requestTimeoutMs: config.requestTimeoutMs }
                : {}),
            }
          : { allowWriteTools: false }),
        secrets: {
          hasBearerToken: Boolean(secrets.bearerToken),
          secretHeaderNames: Object.keys(secrets.secretHeaders ?? {}).sort(),
          secretEnvKeys: Object.keys(secrets.secretEnv ?? {}).sort(),
          hasOAuthClientSecret: Boolean(secrets.oauthClientSecret),
        },
      };
    },
  };
}

export function describeTransportTarget(config: McpConnectionConfig | null): string | undefined {
  if (!config) return undefined;
  if (config.transport.type === 'stdio') {
    return `stdio: ${config.transport.command}`;
  }
  try {
    const parsed = new URL(config.transport.url);
    return parsed.host + parsed.pathname;
  } catch {
    return config.transport.url;
  }
}

export function toJsonView(view: McpPublicConfigView): Record<string, JsonValue> {
  return JSON.parse(JSON.stringify(view)) as Record<string, JsonValue>;
}
