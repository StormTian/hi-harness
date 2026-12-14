import { join } from 'node:path';
import { z } from 'zod';
import {
  ApplicationError,
  type DesktopEmbeddingStatus,
  type JsonValue,
  type RequestContext,
} from '@hi-harness/contracts';
import { createFileSecretStore } from '@hi-harness/credentials';
import { createLogger } from '@hi-harness/observability';
import {
  createEmbeddingProvider,
  parseMemoryConfiguration,
  type EmbeddingConfiguration,
  type EmbeddingTransport,
} from '@hi-harness/memory';
import { desktopEmbeddingComponent } from './embedding-component.js';

interface AccountEmbedding {
  endpoint: string;
  model: string;
  headers: NonNullable<EmbeddingTransport['headers']>;
}

const log = createLogger('desktop-embedding');
const accountScope = z.object({ tenantId: z.string(), accountId: z.string() });
const custom = z.object({
  endpoint: z
    .url()
    .max(2048)
    .refine((value) => {
      const url = new URL(value);
      return (
        !url.username &&
        !url.password &&
        !url.search &&
        !url.hash &&
        (url.protocol === 'https:' ||
          (url.protocol === 'http:' && ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname)))
      );
    }),
  model: z.string().trim().min(1).max(256),
  dimensions: z.number().int().min(1).max(8192),
  apiKey: z
    .string()
    .trim()
    .min(1)
    .max(4096)
    .regex(/^[\x21-\x7e]+$/)
    .optional(),
});
const preference = z.discriminatedUnion('mode', [
  z.object({ mode: z.literal('keyword'), explicit: z.literal(true).optional() }),
  z.object({ mode: z.literal('local') }),
  z.object({ mode: z.literal('configured') }),
  z.object({ mode: z.literal('account'), scope: accountScope.optional() }),
  custom.extend({ mode: z.literal('custom'), scope: accountScope }),
]);
type Preference = z.infer<typeof preference>;
const requestedPreference = z.object({
  mode: z.enum(['account', 'local', 'custom']),
  accountCheck: z.enum(['quota', 'unavailable']).optional(),
});
type RequestedPreference = z.infer<typeof requestedPreference>;
const storedPreference = z.union([
  z.object({ verified: preference, requested: requestedPreference }),
  preference.transform((verified) => ({ verified, requested: undefined })),
]);

const change = z.union([
  z.strictObject({ mode: z.enum(['keyword', 'local', 'configured', 'select-custom', 'cancel']) }),
  z.strictObject({ mode: z.literal('account'), consent: z.literal(true) }),
  custom.strict().extend({ mode: z.enum(['custom', 'validate-custom']), consent: z.literal(true) }),
]);

const syntheticProbe = [
  'Embedding connection check, synthetic example.',
  '合成测试文本，用于检查向量维度。',
];

function matchesAccount(context: RequestContext, scope: z.infer<typeof accountScope>) {
  return context.scope.tenantId === scope.tenantId && context.scope.accountId === scope.accountId;
}

/** Selection, consent and model files belong to the service installation. */
export async function runtimeMemoryConfiguration(
  configured: unknown,
  directory: string,
  account?: AccountEmbedding,
  environment: Readonly<Record<string, string | undefined>> = process.env,
) {
  if (
    configured !== undefined &&
    (configured === null || typeof configured !== 'object' || Array.isArray(configured))
  )
    throw new Error('desktop_memory_configuration_invalid');
  const memory = (configured ?? {}) as Readonly<Record<string, JsonValue>>;
  const credentials = createFileSecretStore(join(directory, 'auth', 'embedding.json'));
  const component = await desktopEmbeddingComponent(directory);
  let localReady = await component.ready();
  const saved = await credentials.read('selection');
  const configuredAvailable = memory.embedding !== undefined;
  let verified: Preference;
  let requested: RequestedPreference | undefined;
  const persist = (next: Preference, pending?: RequestedPreference) =>
    credentials.write(
      'selection',
      JSON.stringify(pending ? { verified: next, requested: pending } : next),
    );
  const save = async (next: Preference, pending?: RequestedPreference) => {
    await persist(next, pending);
    verified = next;
    requested = pending;
  };
  const previous = saved ? storedPreference.parse(JSON.parse(saved)) : undefined;
  // The first split-component release stored a bare keyword preference for existing databases.
  // Re-evaluate that legacy value once, and mark future explicit keyword selections.
  const migrateLegacyKeyword =
    previous?.verified.mode === 'keyword' &&
    !previous.verified.explicit &&
    !previous.requested &&
    !configuredAvailable &&
    memory.enabled !== false &&
    component.supported;
  if (previous && !migrateLegacyKeyword) {
    ({ verified, requested } = previous);
  } else if (configuredAvailable) {
    verified = { mode: 'configured' };
  } else if (memory.enabled !== false && component.supported) {
    verified = { mode: localReady ? 'local' : 'keyword' };
    await save(verified, localReady ? undefined : { mode: 'local' });
  } else {
    verified = { mode: 'keyword' };
  }

  function resolve(selection: Preference, localInstalled = localReady) {
    const { embedding: explicit, ...rest } = memory;
    const base = { enabled: true, ...rest };
    if (base.enabled === false) return { memory: { ...memory }, transport: {} };
    if (selection.mode === 'configured') {
      const local =
        explicit &&
        typeof explicit === 'object' &&
        'provider' in explicit &&
        explicit.provider === 'local-onnx';
      return {
        memory: local && !localInstalled ? base : { ...memory },
        transport: local ? { localRuntime: component.runtime } : {},
      };
    }
    if (selection.mode === 'local' && localInstalled) {
      return {
        memory: {
          ...base,
          embedding: {
            provider: 'local-onnx',
            model: component.model,
            artifactPath: component.artifactPath,
            dimensions: component.dimensions,
            dtype: 'q8',
          },
        },
        transport: { localRuntime: component.runtime },
      };
    }
    if (selection.mode === 'custom' || (selection.mode === 'account' && account)) {
      const online = selection.mode === 'custom' ? selection : account!;
      const transport: EmbeddingTransport = {
        async headers(context, signal) {
          if (selection.scope && !matchesAccount(context, selection.scope))
            throw new ApplicationError('forbidden', 'embedding_consent_required');
          if (selection.mode === 'account') return account!.headers(context, signal);
          return selection.apiKey ? { Authorization: 'Bearer ' + selection.apiKey } : {};
        },
      };
      return {
        memory: {
          ...base,
          embedding: {
            provider: 'openai-compatible',
            endpoint: online.endpoint,
            model: online.model,
            dimensions: selection.mode === 'account' ? 1536 : selection.dimensions,
            maxInputTokens: selection.mode === 'account' ? 8191 : 512,
          },
        },
        transport,
      };
    }
    return { memory: base, transport: {} };
  }

  let applied = verified;
  const resolved = resolve(applied);
  const modeFor = (
    selection: Preference,
    candidate: ReturnType<typeof resolve>,
  ): DesktopEmbeddingStatus['active'] =>
    memory.enabled === false
      ? 'disabled'
      : 'embedding' in candidate.memory
        ? selection.mode
        : 'keyword';
  let active = modeFor(applied, resolved);
  let downloading: AbortController | undefined;
  let install: Promise<boolean> | undefined;
  let download: DesktopEmbeddingStatus['download'];
  let saving = false;
  let validatedCustom: Extract<Preference, { mode: 'custom' }> | undefined;
  let activate:
    | ((
        configuration: EmbeddingConfiguration | undefined,
        transport: EmbeddingTransport,
      ) => Promise<void>)
    | undefined;
  const saveVerified = async (next: Preference) => {
    if (!activate) throw new ApplicationError('unavailable', 'embedding_settings_unavailable');
    const candidate = resolve(next);
    const configuration = parseMemoryConfiguration(
      candidate.memory,
      directory,
      environment,
    )?.embedding;
    await persist(next);
    try {
      await activate(configuration, candidate.transport);
    } catch (error) {
      await persist(verified, requested);
      throw error;
    }
    verified = next;
    requested = undefined;
    applied = next;
    active = modeFor(next, candidate);
  };
  const status = (context: RequestContext): DesktopEmbeddingStatus => ({
    active,
    selected: memory.enabled === false ? 'disabled' : (requested?.mode ?? applied.mode),
    accountAvailable: Boolean(account),
    localAvailable: component.supported,
    localDownloadBytes: component.downloadBytes,
    ...(active === 'account' && account ? { activeModel: account.model } : {}),
    ...(active === 'local' ? { activeModel: component.model } : {}),
    ...(active === 'custom' && applied.mode === 'custom' && matchesAccount(context, applied.scope)
      ? { activeModel: applied.model, activeEndpoint: applied.endpoint }
      : {}),
    localReady,
    configuredAvailable,
    restartRequired: false,
    ...(requested?.accountCheck ? { accountCheck: requested.accountCheck } : {}),
    ...(download ? { download } : {}),
    ...(verified.mode === 'custom' && matchesAccount(context, verified.scope)
      ? {
          custom: {
            endpoint: verified.endpoint,
            model: verified.model,
            dimensions: verified.dimensions,
          },
        }
      : {}),
  });

  async function probe(candidate: ReturnType<typeof resolve>, context?: RequestContext) {
    const config = parseMemoryConfiguration(candidate.memory, directory, environment)?.embedding;
    if (!config) throw new ApplicationError('unavailable', 'model_not_ready');
    const provider = await createEmbeddingProvider(config, undefined, candidate.transport);
    try {
      await provider.embedPassages(syntheticProbe, context);
    } finally {
      await provider.close();
    }
  }

  function startDownload() {
    const controller = new AbortController();
    downloading = controller;
    download = { state: 'downloading', bytes: 0 };
    const task = (async () => {
      try {
        await component.install(controller.signal, (bytes) => {
          download = { state: 'downloading', bytes };
        });
        controller.signal.throwIfAborted();
        await probe(resolve({ mode: 'local' }, true));
        controller.signal.throwIfAborted();
        localReady = true;
        await saveVerified({ mode: 'local' });
        download = undefined;
        return true;
      } catch (error) {
        if (!controller.signal.aborted)
          log.warn('embedding_component_install_failed', {
            reason:
              error instanceof Error && /^(embedding_[a-z_]+|model_not_ready)$/.test(error.message)
                ? error.message
                : 'embedding_component_unavailable',
          });
        download = {
          state: controller.signal.aborted ? 'cancelled' : 'failed',
          bytes: download?.bytes ?? 0,
        };
        return false;
      } finally {
        downloading = undefined;
        install = undefined;
      }
    })();
    install = task;
    return task;
  }

  return {
    ...resolved,
    setActivationHandler(handler: NonNullable<typeof activate>) {
      activate = handler;
    },
    async startInitialDownload() {
      if (
        active === 'disabled' ||
        active === 'local' ||
        !component.supported ||
        (requested?.mode ?? verified.mode) !== 'local' ||
        saving ||
        downloading
      )
        return false;
      return startDownload();
    },
    async close() {
      downloading?.abort();
      await install;
    },
    settings: {
      status: async (context: RequestContext) => status(context),
      async update(context: RequestContext, value: JsonValue) {
        const parsed = change.safeParse(value);
        if (!parsed.success || memory.enabled === false)
          throw new ApplicationError('invalid_request', 'embedding_settings_invalid');
        const input = parsed.data;
        if (input.mode === 'cancel') {
          downloading?.abort();
          return status(context);
        }
        if (saving) throw new ApplicationError('conflict', 'embedding_settings_busy');
        if (downloading && input.mode === 'local') return status(context);
        if (input.mode === 'configured' && !configuredAvailable)
          throw new ApplicationError('invalid_request', 'embedding_settings_invalid');
        saving = true;
        try {
          if (downloading) {
            downloading.abort();
            await install;
          }
          const scope = { tenantId: context.scope.tenantId, accountId: context.scope.accountId };
          let next: Preference;
          if (input.mode === 'select-custom') {
            await save(
              verified,
              verified.mode === 'custom' && matchesAccount(context, verified.scope)
                ? undefined
                : { mode: 'custom' },
            );
            return status(context);
          } else if (input.mode === 'local') {
            if (!localReady) {
              await save(verified, { mode: 'local' });
              if (component.supported) void startDownload();
              return status(context);
            }
            next = { mode: 'local' };
          } else if (input.mode === 'account') {
            next = { mode: 'account', scope };
            try {
              if (!account)
                throw new ApplicationError('unavailable', 'embedding_account_unavailable');
              await probe(resolve(next), context);
            } catch (error) {
              const quota = error instanceof ApplicationError && error.code === 'rate_limited';
              log.warn('embedding_account_probe_failed', {
                requestId: context.requestId,
                reason:
                  error instanceof ApplicationError && /^embedding_[a-z_]+$/.test(error.message)
                    ? error.message
                    : 'embedding_account_unavailable',
              });
              await save(verified, {
                mode: 'account',
                accountCheck: quota ? 'quota' : 'unavailable',
              });
              return status(context);
            }
          } else if (input.mode === 'custom' || input.mode === 'validate-custom') {
            const { consent: _consent, mode, ...settings } = input;
            next = { ...settings, mode: 'custom', scope };
            if (mode === 'validate-custom') {
              validatedCustom = undefined;
              await probe(resolve(next), context);
              validatedCustom = next;
              return status(context);
            }
            if (JSON.stringify(next) !== JSON.stringify(validatedCustom))
              await probe(resolve(next), context);
            validatedCustom = undefined;
          } else if (input.mode === 'keyword') {
            next = { mode: 'keyword', explicit: true };
          } else {
            next = preference.parse(input);
          }
          await saveVerified(next);
          download = undefined;
          return status(context);
        } finally {
          saving = false;
        }
      },
    },
  };
}
