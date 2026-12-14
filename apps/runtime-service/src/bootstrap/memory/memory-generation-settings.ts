import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import {
  ApplicationError,
  type MemoryDirectGenerationConfig,
  type MemoryGenerationSettings,
  type MemoryGraphModelSelection,
  type RequestContext,
} from '@hi-harness/contracts';
import { createScopedSecretStore, type SecretStore } from '@hi-harness/credentials';
import { createLogger } from '@hi-harness/observability';
import type { StorageService } from '@hi-harness/storage';

const collection = 'memory-generation-config';
const id = 'current';
const modelId = z
  .string()
  .trim()
  .min(1)
  .max(256)
  .regex(/^[^\u0000-\u001f\u007f]+$/);
const fieldValue = z
  .string()
  .min(1)
  .max(16384)
  .regex(/^[^\u0000-\u001f\u007f]+$/);
function parseEndpoint(value: string) {
  const url = URL.parse(value);
  return url &&
    ['http:', 'https:'].includes(url.protocol) &&
    !url.username &&
    !url.password &&
    !url.search &&
    !url.hash
    ? url
    : null;
}
const endpoint = z
  .string()
  .max(4096)
  .refine((value) => !!parseEndpoint(value));
const direct = z.strictObject({
  endpoint,
  model: modelId,
  protocol: z.enum(['openai', 'anthropic', 'google']).optional(),
  apiKey: fieldValue.optional(),
  headers: z
    .record(z.string().regex(/^[!#$%&'*+.^_`|~0-9A-Za-z-]{1,128}$/), fieldValue)
    .refine((value) => Object.keys(value).length <= 24)
    .optional(),
});
const profile = z.strictObject({
  profileId: modelId,
  model: modelId.optional(),
  provider: modelId.optional(),
});
const model = z.union([
  z.strictObject({ model: modelId, configurationId: z.uuid() }),
  z.strictObject({ model: modelId, accountProviderId: modelId }),
]);
const inputSchema = z
  .strictObject({
    profileModel: profile.nullish(),
    model: model.nullable(),
    direct: direct.optional(),
  })
  .refine((value) => [value.profileModel, value.model, value.direct].filter(Boolean).length <= 1);
const graphSchema = z.strictObject({
  graphModel: z
    .union([z.strictObject({ profileModel: profile }), z.strictObject({ model })])
    .nullable(),
});
const recallSchema = z.strictObject({ recallProvider: modelId.nullable() });

type ProfileModel = NonNullable<MemoryGenerationSettings['profileModel']>;
export interface MemoryGenerationConfiguration {
  profileModel?: ProfileModel;
  model?: NonNullable<MemoryGenerationSettings['model']>;
  direct?: MemoryDirectGenerationConfig;
}
type StoredConfiguration = MemoryGenerationConfiguration & {
  graphModel?: MemoryGraphModelSelection | null;
  recallProvider?: string | null;
  principalId?: string;
  secretRef?: string;
  hasApiKey?: boolean;
  hasExtraHeaders?: boolean;
};

function profileSelection(value: z.infer<typeof profile>): ProfileModel {
  return {
    profileId: value.profileId,
    ...(value.model ? { model: value.model } : {}),
    ...(value.provider ? { provider: value.provider } : {}),
  };
}

function publicSettings(value?: StoredConfiguration): MemoryGenerationSettings {
  const direct = value?.direct;
  const url = direct && URL.parse(direct.endpoint);
  const publicEndpoint =
    url && ['http:', 'https:'].includes(url.protocol) ? url.origin + url.pathname : '';
  return {
    profileModel: value?.profileModel ?? null,
    model: value?.model ?? null,
    ...(value?.graphModel !== undefined ? { graphModel: value.graphModel } : {}),
    ...(direct
      ? {
          direct: {
            endpoint: publicEndpoint,
            model: direct.model,
            protocol: direct.protocol ?? 'openai',
            hasApiKey: Boolean(value.hasApiKey || direct.apiKey),
            hasExtraHeaders: Boolean(
              value.hasExtraHeaders || Object.keys(direct.headers ?? {}).length,
            ),
          },
        }
      : {}),
  };
}

export function createMemoryGenerationSettings(options: {
  storage: StorageService;
  secrets: SecretStore;
  validate(context: RequestContext, value: MemoryGenerationConfiguration): Promise<void>;
  validateRecallProvider?(provider: string | null): Promise<void>;
}) {
  const log = createLogger('memory-settings');
  const secrets = (context: RequestContext) =>
    createScopedSecretStore(options.secrets, context, 'memory-generation', 'direct');
  async function credentials(context: RequestContext, value: StoredConfiguration) {
    if (!value.secretRef) return { apiKey: value.direct?.apiKey, headers: value.direct?.headers };
    const raw = await secrets(context).read(value.secretRef);
    return raw
      ? (JSON.parse(raw) as Pick<MemoryDirectGenerationConfig, 'apiKey' | 'headers'>)
      : undefined;
  }
  async function retire(context: RequestContext, ref: string | undefined) {
    if (ref)
      await secrets(context)
        .delete(ref)
        .catch(() => log.info('memory_settings.credential_cleanup_failed'));
  }
  const owned = (context: RequestContext, value: StoredConfiguration) =>
    !value.principalId || value.principalId === context.principalId;
  return {
    recallProvider: (context: RequestContext) =>
      options.storage.transaction(context, async (tx) => {
        const row = await tx.get<StoredConfiguration>(collection, id);
        return row && owned(context, row.value) ? row.value.recallProvider : undefined;
      }),
    get: (context: RequestContext) =>
      options.storage.transaction(context, async (tx) => {
        const row = await tx.get<StoredConfiguration>(collection, id);
        return publicSettings(row && owned(context, row.value) ? row.value : undefined);
      }),
    resolve: (context: RequestContext) =>
      options.storage.transaction(context, async (tx) => {
        const row = await tx.get<StoredConfiguration>(collection, id);
        if (!row || !owned(context, row.value)) return undefined;
        const value = row.value;
        if (!value.direct) return value;
        if (!endpoint.safeParse(value.direct.endpoint).success)
          throw new ApplicationError('invalid_request', 'memory_generation_config_invalid');
        const saved = await credentials(context, value);
        if (!saved)
          throw new ApplicationError('unavailable', 'memory_generation_credential_missing');
        return { ...value, direct: { ...value.direct, ...saved } };
      }),
    async set(context: RequestContext, input: unknown) {
      const graph = graphSchema.safeParse(input);
      const recall = recallSchema.safeParse(input);
      if (graph.success || recall.success) {
        const selection = graph.data?.graphModel;
        const value: MemoryGraphModelSelection | null =
          selection && 'profileModel' in selection
            ? { profileModel: profileSelection(selection.profileModel) }
            : (selection ?? null);
        if (value) await options.validate(context, value);
        if (recall.success) {
          if (!options.validateRecallProvider)
            throw new ApplicationError('invalid_request', 'memory_recall_model_unavailable');
          await options.validateRecallProvider(recall.data.recallProvider);
        }
        return options.storage.transaction(context, async (tx) => {
          const existing = await tx.get<StoredConfiguration>(collection, id);
          if (existing && !owned(context, existing.value))
            throw new ApplicationError('forbidden', 'memory_generation_config_forbidden');
          const next: StoredConfiguration = {
            ...existing?.value,
            principalId: context.principalId,
            ...(recall.success ? recall.data : { graphModel: value }),
          };
          await tx.put(collection, {
            id,
            expectedRevision: existing?.revision ?? null,
            value: next,
          });
          return publicSettings(next);
        });
      }
      const parsed = inputSchema.safeParse(input);
      if (!parsed.success)
        throw new ApplicationError('invalid_request', 'memory_generation_config_invalid');
      const value = parsed.data;
      const next: StoredConfiguration = {
        principalId: context.principalId,
        ...(value.profileModel
          ? {
              profileModel: profileSelection(value.profileModel),
            }
          : {}),
        ...(value.model ? { model: value.model } : {}),
      };
      await options.validate(context, next);
      let createdSecret: string | undefined;
      let retiredSecret: string | undefined;
      try {
        await options.storage.transaction(context, async (tx) => {
          const existing = await tx.get<StoredConfiguration>(collection, id);
          if (existing && !owned(context, existing.value))
            throw new ApplicationError('forbidden', 'memory_generation_config_forbidden');
          if (existing?.value.graphModel !== undefined) next.graphModel = existing.value.graphModel;
          if (existing?.value.recallProvider !== undefined)
            next.recallProvider = existing.value.recallProvider;
          if (value.direct) {
            const { apiKey, headers, ...settings } = value.direct;
            const before = existing?.value;
            const sameEndpoint =
              before?.direct &&
              parseEndpoint(before.direct.endpoint)?.href ===
                parseEndpoint(settings.endpoint)?.href &&
              (before.direct.protocol ?? 'openai') === (settings.protocol ?? 'openai');
            const hasSavedApiKey = Boolean(before?.hasApiKey || before?.direct?.apiKey);
            const hasSavedHeaders = Boolean(
              before?.hasExtraHeaders || Object.keys(before?.direct?.headers ?? {}).length,
            );
            const preserve =
              (apiKey === undefined && hasSavedApiKey) ||
              (headers === undefined && hasSavedHeaders);
            const previous =
              before && sameEndpoint && preserve ? await credentials(context, before) : undefined;
            if (
              sameEndpoint &&
              preserve &&
              !previous &&
              apiKey === undefined &&
              headers === undefined
            )
              throw new ApplicationError('unavailable', 'memory_generation_credential_missing');
            const key = apiKey ?? previous?.apiKey;
            const extra = headers ?? previous?.headers;
            next.direct = settings;
            next.hasApiKey = Boolean(key);
            next.hasExtraHeaders = Boolean(Object.keys(extra ?? {}).length);
            if (next.hasApiKey || next.hasExtraHeaders) {
              createdSecret = randomUUID();
              await secrets(context).write(
                createdSecret,
                JSON.stringify({ apiKey: key, headers: extra }),
              );
              next.secretRef = createdSecret;
            }
          }
          await tx.put(collection, {
            id,
            expectedRevision: existing?.revision ?? null,
            value: next,
          });
          retiredSecret = existing?.value.secretRef;
        });
      } catch (error) {
        await retire(context, createdSecret);
        throw error;
      }
      await retire(context, retiredSecret);
      return publicSettings(next);
    },
  };
}
