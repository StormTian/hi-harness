import { resolveDecisionPreset } from '@hi-harness/plugin-sdk';
import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import {
  ApplicationError,
  DecisionProviderError,
  type DecisionProvider,
  type DecisionModelSettings,
  type EventProcessingSettings,
  type RequestContext,
  type SaveDecisionModelConfiguration,
} from '@hi-harness/contracts';
import { createScopedSecretStore, type SecretStore } from '@hi-harness/credentials';
import type { StorageService, StorageTransaction } from '@hi-harness/storage';
import type { InstalledPlugins, PluginStaticConfiguration } from '@hi-harness/plugin-sdk';
import { createConfiguredDecisionProvider } from './decision.js';
import type { DecisionConfiguration } from '../../api.js';

const collection = 'decision-model-settings';
const inputSchema = z.strictObject({
  expectedRevision: z.number().int().positive().nullable(),
  enabled: z.boolean(),
  provider: z.string().min(1).max(64),
  endpoint: z.string().max(4096),
  model: z.string().max(256),
  apiKey: z
    .string()
    .trim()
    .min(1)
    .max(16384)
    .regex(/^[^\u0000-\u001f\u007f]+$/)
    .optional(),
});
type Saved = {
  enabled: boolean;
  provider: string;
  endpoint: string;
  model: string;
  secretRef?: string;
};

export function createDecisionModelSettings(options: {
  storage: StorageService;
  modelUsage?: import('@hi-harness/model-usage').ModelUsageService;
  secrets: SecretStore;
  installed: InstalledPlugins;
  configuration?: Readonly<Record<string, PluginStaticConfiguration>>;
  defaults?: DecisionConfiguration;
  fallback?: DecisionProvider;
  mainUnavailable?(context: RequestContext): Promise<string | undefined>;
}) {
  const providers = options.installed.desktopDecisions();
  const configured = options.defaults;
  const defaults = configured?.enabled ? resolveDecisionPreset(configured, providers) : configured;
  const read = async (context: RequestContext) => {
    const row = await options.storage.transaction(context, (tx) =>
      tx.get<Saved>(collection, context.principalId),
    );
    if (!row) return row;
    // Legacy account settings omitted the preset model; the deployment identifies it.
    return {
      ...row,
      value: resolveDecisionPreset(
        row.value,
        providers,
        configured?.enabled ? configured : undefined,
      ),
    };
  };
  const secrets = (context: RequestContext) =>
    createScopedSecretStore(options.secrets, context, 'decision-models', 'settings');
  const initial = (): Saved => {
    const d = defaults;
    return {
      enabled: Boolean(options.fallback),
      provider: d?.enabled ? d.provider : options.fallback ? 'deployment' : 'openai-decisions',
      endpoint:
        d?.enabled && typeof d.endpoint === 'string'
          ? d.endpoint
          : options.fallback
            ? ''
            : 'https://api.openai.com/v1/decisions',
      model:
        d?.enabled && typeof d.model === 'string' ? d.model : options.fallback ? '' : 'gpt-6-luna',
    };
  };
  const publicValue = (value: Saved, revision: number | null) => ({
    enabled: value.enabled,
    provider: value.provider,
    endpoint: value.endpoint,
    model: value.model,
    revision,
    inherited: revision === null,
    hasApiKey: Boolean(
      value.secretRef || (revision === null && defaults?.enabled && defaults.token),
    ),
  });
  const accountModels = () =>
    options.installed
      .desktopDecisions()
      .filter(
        (p) =>
          p.authentication === 'account' &&
          options.configuration?.[p.providerId]?.enabled !== false,
      );
  async function prepare(
    context: RequestContext,
    input: SaveDecisionModelConfiguration,
    requireConnection: boolean,
  ) {
    const parsed = inputSchema.safeParse(input);
    if (!parsed.success) throw new ApplicationError('invalid_request', 'Invalid decision settings');
    const value = parsed.data;
    const previous = await read(context);
    if ((previous?.revision ?? null) !== value.expectedRevision)
      throw new ApplicationError('conflict', 'Decision settings changed');
    const before = previous?.value ?? initial();
    const same = before.provider === value.provider && before.endpoint === value.endpoint;
    if (value.provider === 'deployment' && options.fallback && !defaults?.enabled) {
      if (value.apiKey || value.endpoint || value.model)
        throw new ApplicationError('invalid_request', 'Deployment settings are read-only');
      return { value, previous, token: undefined, provider: options.fallback, account: true };
    }
    const contribution = options.installed
      .desktopDecisions()
      .find((p) => p.providerId === value.provider);
    if (!contribution || options.configuration?.[value.provider]?.enabled === false)
      throw new ApplicationError('invalid_request', 'Decision provider unavailable');
    const account = contribution.authentication === 'account';
    if (account) value.model = contribution.defaultModel;
    if (account && value.apiKey !== undefined)
      throw new ApplicationError('invalid_request', 'This provider uses account authentication');
    const token =
      contribution.authentication !== 'token'
        ? undefined
        : (value.apiKey ??
          (same
            ? previous?.value.secretRef
              ? ((await secrets(context).read(previous.value.secretRef)) ?? undefined)
              : !previous && defaults?.enabled
                ? defaults.token
                : undefined
            : undefined));
    if (token !== undefined && typeof token !== 'string')
      throw new ApplicationError('invalid_request', 'Invalid decision credential');
    if (contribution.authentication === 'none' && value.apiKey !== undefined)
      throw new ApplicationError('invalid_request', 'This provider uses no API key');
    if (requireConnection && contribution.authentication === 'token' && !token)
      throw new ApplicationError('invalid_request', 'decision_api_key_required');
    let provider: DecisionProvider | undefined;
    if (requireConnection) {
      const matchingDefaults =
        same &&
        defaults?.enabled &&
        defaults.provider === value.provider &&
        (account || defaults.endpoint === value.endpoint)
          ? defaults
          : { enabled: false };
      const { enabled: _enabled, ...legacy } = matchingDefaults;
      try {
        provider = await createConfiguredDecisionProvider(
          {
            ...legacy,
            provider: value.provider,
            ...(account
              ? { model: value.model }
              : { endpoint: value.endpoint, model: value.model, ...(token ? { token } : {}) }),
          },
          options.configuration,
          options.installed,
        );
      } catch {
        throw new ApplicationError('invalid_request', 'Invalid decision provider configuration');
      }
    }
    return { value, previous, token, provider, account };
  }
  async function probe(
    context: RequestContext,
    provider: DecisionProvider,
  ): ReturnType<DecisionModelSettings['test']> {
    try {
      const result = await provider.evaluate(
        {
          state:
            'Synthetic connection check: a cafeteria menu is unrelated to preparing a project report.',
          questions: [
            {
              id: 'connection',
              request_id: 'connection',
              target: { type: 'main_session', id: 'connection' },
              instructions:
                'Classify the cafeteria menu for the project report target using do, wait or record.',
            },
          ],
        },
        { request: context, batchId: randomUUID(), sessionId: 'connection' },
      );
      return Object.keys(result).length === 1 &&
        ['do', 'wait', 'record'].includes(result.connection ?? '')
        ? { ok: true }
        : { ok: false, reason: 'invalid_response' };
    } catch (error) {
      return error instanceof DecisionProviderError
        ? {
            ok: false,
            reason: error.reason,
            ...(error.http_status ? { httpStatus: error.http_status } : {}),
          }
        : { ok: false, reason: 'provider_error' };
    }
  }
  const processingCollection = 'event-processing-settings';
  const processingInput = z.strictObject({
    mode: z.enum(['main', 'dedicated', 'collect']),
    intervalMinutes: z.union([z.literal(5), z.literal(15), z.literal(30), z.literal(60)]),
    expectedRevision: z.number().int().positive().nullable(),
  });
  async function processing(
    tx: StorageTransaction,
    context: RequestContext,
  ): Promise<EventProcessingSettings> {
    const row = await tx.get<Omit<EventProcessingSettings, 'revision'>>(
      processingCollection,
      context.principalId,
    );
    if (row) return { ...row.value, revision: row.revision };
    const model = await tx.get<Saved>(collection, context.principalId);
    return {
      mode: model
        ? model.value.enabled
          ? 'dedicated'
          : 'collect'
        : options.fallback
          ? 'dedicated'
          : 'main',
      intervalMinutes: 5,
      revision: null,
    };
  }
  const api: DecisionModelSettings = {
    async get(context) {
      const row = await read(context);
      const prefs = await options.storage.transaction(context, (tx) => processing(tx, context));
      const mainUnavailable =
        prefs.mode === 'main' ? await options.mainUnavailable?.(context) : undefined;
      return {
        ...publicValue(row?.value ?? initial(), row?.revision ?? null),
        dedicatedConfigured: row
          ? Boolean(
              row.value.secretRef ||
                row.value.provider === 'deployment' ||
                providers.some(
                  (p) => p.providerId === row.value.provider && p.authentication !== 'token',
                ),
            )
          : Boolean(options.fallback),
        enabled: prefs.mode === 'dedicated',
        processing: prefs,
        ...(mainUnavailable ? { mainUnavailable } : {}),
      };
    },
    async saveProcessing(context, input) {
      const parsed = processingInput.safeParse(input);
      if (!parsed.success)
        throw new ApplicationError('invalid_request', 'Invalid event processing settings');
      const { mode, intervalMinutes, expectedRevision } = parsed.data;
      const model = await read(context);
      if (mode === 'dedicated') {
        const saved = model?.value ?? initial();
        await prepare(
          context,
          {
            expectedRevision: model?.revision ?? null,
            enabled: true,
            provider: saved.provider,
            endpoint: saved.endpoint,
            model: saved.model,
          },
          true,
        );
      }
      await options.storage.transaction(context, async (tx) => {
        const current = await tx.get<Saved>(collection, context.principalId);
        if (mode === 'dedicated' && current?.revision !== model?.revision)
          throw new ApplicationError('conflict', 'Decision settings changed');
        await tx.put(processingCollection, {
          id: context.principalId,
          expectedRevision,
          value: { mode, intervalMinutes },
        });
      });
      return api.get(context);
    },
    async providers() {
      const items = options.installed
        .desktopDecisions()
        .filter((p) => options.configuration?.[p.providerId]?.enabled !== false);
      return options.fallback && !defaults?.enabled
        ? [
            ...items,
            {
              providerId: 'deployment',
              label: '部署配置',
              description: '沿用宿主提供的判断服务。',
              authentication: 'token' as const,
              defaultModel: '',
            },
          ]
        : items;
    },
    async ollamaModels(_context, endpoint) {
      if (
        typeof endpoint !== 'string' ||
        !endpoint ||
        endpoint.length > 4096 ||
        !providers.some((p) => p.providerId === 'ollama') ||
        options.configuration?.ollama?.enabled === false
      )
        throw new ApplicationError('invalid_request', 'Ollama unavailable');
      const plugin = await options.installed.decision('ollama');
      if (!plugin.listModels)
        throw new ApplicationError('unavailable', 'Ollama discovery unavailable');
      try {
        return await plugin.listModels(endpoint);
      } catch {
        throw new ApplicationError('unavailable', 'Could not read the Ollama model list');
      }
    },
    async save(context, input) {
      const { value, previous, token, account, provider } = await prepare(
        context,
        input,
        input.enabled,
      );
      if (value.enabled && value.provider === 'ollama') {
        const result = await probe(context, provider!);
        if (!result.ok)
          throw new ApplicationError(
            result.httpStatus === 400 ||
            result.httpStatus === 404 ||
            result.reason === 'invalid_response'
              ? 'invalid_request'
              : 'unavailable',
            'Ollama Decision validation failed',
          );
      }
      const next: Saved = {
        enabled: value.enabled,
        provider: value.provider,
        endpoint: account ? '' : value.endpoint,
        model: value.model,
      };
      const same =
        previous?.value.provider === next.provider && previous.value.endpoint === next.endpoint;
      if (!account && token) {
        if (same && previous?.value.secretRef && value.apiKey === undefined)
          next.secretRef = previous.value.secretRef;
        else {
          next.secretRef = randomUUID();
          await secrets(context).write(next.secretRef, token);
        }
      }

      try {
        await options.storage.transaction(context, async (tx) => {
          const current = await tx.get<Saved>(collection, context.principalId);
          if ((current?.revision ?? null) !== value.expectedRevision)
            throw new ApplicationError('conflict', 'Decision settings changed');
          const prefs = await processing(tx, context);
          await tx.put(processingCollection, {
            id: context.principalId,
            expectedRevision: prefs.revision,
            value: {
              mode: value.enabled ? 'dedicated' : 'collect',
              intervalMinutes: prefs.intervalMinutes,
            },
          });
          return tx.put(collection, {
            id: context.principalId,
            expectedRevision: value.expectedRevision,
            value: next,
          });
        });
      } catch (error) {
        if (next.secretRef && next.secretRef !== previous?.value.secretRef)
          await secrets(context).delete(next.secretRef);
        throw error;
      }
      // In-flight providers already hold their resolved token.
      if (previous?.value.secretRef && previous.value.secretRef !== next.secretRef)
        await secrets(context).delete(previous.value.secretRef);
      return api.get(context);
    },
    async test(context, input) {
      const { provider } = await prepare(context, input, true);
      return probe(context, provider!);
    },
  };
  async function resolveSelection(request: RequestContext, forRecall = false) {
    const row = await read(request);
    if (
      !forRecall &&
      (await options.storage.transaction(request, (tx) => processing(tx, request))).mode !==
        'dedicated'
    )
      throw new Error('decision_not_configured');
    const value = row?.value ?? initial();
    const provider = row
      ? (
          await prepare(
            request,
            {
              expectedRevision: row.revision,
              enabled: row.value.enabled,
              provider: row.value.provider,
              endpoint: row.value.endpoint,
              model: row.value.model,
            },
            true,
          )
        ).provider
      : options.fallback;
    return { provider, providerId: value.provider, model: value.model };
  }
  return {
    api,
    accountModels,
    processing,
    async enabled(context: RequestContext) {
      return (
        (await options.storage.transaction(context, (tx) => processing(tx, context))).mode ===
        'dedicated'
      );
    },
    async resolveRecallProvider(request: RequestContext, providerId: string | null) {
      if (!providerId) {
        try {
          const selected = await resolveSelection(request, true);
          if (selected.provider) return { ...selected, provider: selected.provider };
        } catch (error) {
          if (!(error instanceof ApplicationError) || error.code === 'conflict') throw error;
        }
        throw new DecisionProviderError('http_error', 503);
      }
      const model = accountModels().find(
        (option) => option.providerId === providerId,
      )?.defaultModel;
      if (!model) throw new DecisionProviderError('http_error', 503);
      const provider = await createConfiguredDecisionProvider(
        { provider: providerId, model },
        options.configuration,
        options.installed,
      );
      return { provider, providerId, model };
    },
    async resolveProvider(request: RequestContext): Promise<DecisionProvider> {
      const { provider: selected, providerId } = await resolveSelection(request);
      if (!selected) throw new Error('decision_not_configured');
      const usage = options.modelUsage;
      if (!usage) return selected;
      return {
        ...selected,
        evaluate(context, invocation, recordRequest) {
          if (!invocation) throw new Error('decision_not_configured');
          return usage.observe(
            request,
            {
              id: 'decision:' + randomUUID(),
              scenario: 'event_decision',
              source: 'background',
              ...(providerId ? { provider: providerId } : {}),
              sessionId: invocation.sessionId,
              title: '事件判断',
            },
            () => selected.evaluate(context, invocation, recordRequest),
          );
        },
      };
    },
  };
}
