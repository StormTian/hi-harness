import {
  captureModelPrompt,
  captureModelResponse,
  modelPromptFields,
  type ModelUsageService,
} from '@hi-harness/model-usage';
import { createHash, randomUUID, randomBytes, timingSafeEqual } from 'node:crypto';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { z } from 'zod';
import {
  ApplicationError,
  dataScopeKey,
  requireInferenceModel,
  type OutputService,
  type RequestContext,
  type SidechatTitleSettings,
  type RuntimeModel,
  type RuntimeModelConfiguration,
  type RuntimeModelSelection,
  type RuntimeModelSettings,
} from '@hi-harness/contracts';
import type { StorageService, StorageTransaction, StoredRecord } from '@hi-harness/storage';
import { createScopedSecretStore, type SecretStore } from '@hi-harness/credentials';
import type { AccountModelProvider } from '@hi-harness/plugin-sdk';
import { observeModelCall } from './model-call-receipt.js';
import type { RuntimeModelRegistry } from './api.js';

const collection = 'runtime-model-configurations';
const titleCollection = 'sidechat-title-settings';
export const managedModelProviderPrefix = 'hh-user-';
const text = z
  .string()
  .trim()
  .min(1)
  .max(256)
  .regex(/^[^\u0000-\u001f\u007f]+$/);
const openAiUrl = 'https://api.openai.com/v1';
const usesOpenAi = (baseUrl?: string) => baseUrl?.replace(/\/+$/, '') === openAiUrl;
const credentialSchema = z.union([
  z.strictObject({
    apiKey: z
      .string()
      .trim()
      .min(1)
      .max(16384)
      .regex(/^[!-~]+$/),
  }),
  z.strictObject({ configurationId: z.uuid() }),
]);
const isGptModel = (id: string) =>
  /^(?:ft:)?(?:chatgpt-|gpt-)/i.test(id) &&
  !/(?:^|-)(?:image|audio|realtime|transcribe|tts|instruct|search)(?:-|:|$)/i.test(id);
const inputSchema = z.strictObject({
  id: z.string().uuid(),
  expectedRevision: z.number().int().positive().nullable(),
  name: text,
  model: text,
  protocol: z.enum(['responses', 'chat-completions']),
  baseUrl: z.url().refine((value) => {
    const u = new URL(value);
    return (
      ['http:', 'https:'].includes(u.protocol) && !u.username && !u.password && !u.search && !u.hash
    );
  }),
  apiKey: z.string().min(1).max(16384).nullable().optional(),
});
type Saved = {
  principalId: string;
  name: string;
  model: string;
  protocol: 'responses' | 'chat-completions';
  baseUrl?: string;
  accountProviderId?: string;
  secretRef?: string;
  retiredSecretRefs?: string[];
};
type InferenceReference = Pick<RuntimeModelSelection, 'configurationId' | 'accountProviderId'> & {
  model: string;
};
const safe = (row: StoredRecord<Saved>): RuntimeModelConfiguration => ({
  id: row.id,
  revision: row.revision,
  name: row.value.name,
  model: row.value.model,
  protocol: row.value.protocol,
  ...(row.value.baseUrl ? { baseUrl: row.value.baseUrl } : {}),
  ...(row.value.accountProviderId ? { accountProviderId: row.value.accountProviderId } : {}),
  hasApiKey: Boolean(row.value.secretRef),
});
const digest = (value: unknown) => createHash('sha256').update(JSON.stringify(value)).digest('hex');

function protocolsFor(provider: AccountModelProvider, kind: string) {
  return Object.hasOwn(provider.runtimes, kind) ? provider.runtimes[kind] : undefined;
}

export function createSidechatTitleSettings(
  storage: StorageService,
  catalog: OutputService['reviewModels'],
) {
  return async (
    context: RequestContext,
    update?: SidechatTitleSettings,
  ): Promise<SidechatTitleSettings> => {
    if (update?.model)
      requireInferenceModel(
        await catalog(context),
        update.model,
        'Side chat title model unavailable',
      );
    return storage.transaction(context, async (tx) => {
      const row = await tx.get<SidechatTitleSettings>(titleCollection, context.principalId);
      if (!update) return row?.value ?? { model: null };
      // A saved configuration can change between catalog discovery and this write.
      if (update.model && 'configurationId' in update.model) {
        const config = await tx.get<Saved>(collection, update.model.configurationId);
        if (
          config?.value.principalId !== context.principalId ||
          config.value.model !== update.model.model
        )
          throw new ApplicationError('invalid_request', 'Side chat title model unavailable');
      }
      if (update.model)
        await tx.put(titleCollection, {
          id: context.principalId,
          expectedRevision: row?.revision ?? null,
          value: update,
        });
      else if (row) await tx.delete(titleCollection, context.principalId);
      return update;
    });
  };
}

/** Product settings and private model transport. Never imports a vendor implementation. */
export function createRuntimeModelSettings(options: {
  storage: StorageService;
  secrets: SecretStore;
  providers: readonly AccountModelProvider[];
  modelUsage?: Pick<ModelUsageService, 'capturePrompt' | 'recordCall' | 'isPromptRetentionEnabled'>;
  assertUnused(context: RequestContext, id: string): Promise<void>;
}) {
  const providers = new Map(options.providers.map((p) => [p.id, p]));
  if (providers.size !== options.providers.length)
    throw new Error('duplicate_account_model_provider');
  const secretStore = (context: RequestContext) =>
    createScopedSecretStore(options.secrets, context, 'runtime-models', 'settings');
  const scopedRecords = async (context: RequestContext, tx: StorageTransaction) => {
    const rows: StoredRecord<Saved>[] = [];
    let cursor: string | undefined;
    do {
      const page = await tx.list<Saved>(collection, { limit: 100, ...(cursor ? { cursor } : {}) });
      rows.push(...page.items.filter((row) => row.value.principalId === context.principalId));
      cursor = page.nextCursor ?? undefined;
    } while (cursor);
    return rows;
  };
  const records = (context: RequestContext) =>
    options.storage.transaction(context, (tx) => scopedRecords(context, tx));
  async function get(context: RequestContext, id: string) {
    const row = await options.storage.transaction(context, (tx) => tx.get<Saved>(collection, id));
    if (!row || row.value.principalId !== context.principalId)
      throw new ApplicationError('not_found', 'Model configuration not found');
    return row;
  }
  function reference(context: RequestContext, row: StoredRecord<Saved>): RuntimeModelSelection {
    return {
      id: row.value.model,
      provider:
        managedModelProviderPrefix +
        digest([dataScopeKey(context.scope), context.principalId, row.id, row.revision]).slice(
          0,
          32,
        ),
      configurationId: row.id,
    };
  }
  function accountReference(
    context: RequestContext,
    accountProviderId: string,
    id: string,
  ): RuntimeModelSelection {
    return {
      id,
      accountProviderId,
      provider:
        managedModelProviderPrefix +
        digest([dataScopeKey(context.scope), context.principalId, accountProviderId, id]).slice(
          0,
          32,
        ),
    };
  }
  const provider = (id: string) => {
    const result = providers.get(id);
    if (!result) throw new ApplicationError('not_found', 'Account model provider is unavailable');
    return result;
  };
  async function available(context: RequestContext, row: Saved, protocol?: Saved['protocol']) {
    if (!row.accountProviderId) return undefined;
    const found = (await provider(row.accountProviderId).models(context, protocol)).find(
      (m) => m.id === row.model,
    );
    if (!found || found.available === false)
      throw new ApplicationError(
        'forbidden',
        found?.unavailableReason ?? 'Account model is unavailable',
      );
    return found;
  }
  const compatible = (target: import('./api.js').RuntimeModelTarget, row: Saved) =>
    target.protocols.includes(row.protocol) &&
    (!row.accountProviderId ||
      protocolsFor(provider(row.accountProviderId), target.kind)?.includes(row.protocol) === true);
  async function importKey(context: RequestContext, credential: z.infer<typeof credentialSchema>) {
    if ('apiKey' in credential) return credential.apiKey;
    const { value } = await get(context, credential.configurationId);
    if (!usesOpenAi(value.baseUrl) || !value.secretRef)
      throw new ApplicationError('invalid_request', 'No OpenAI key in this configuration');
    const key = await secretStore(context).read(value.secretRef);
    if (!key) throw new ApplicationError('not_found', 'Saved OpenAI key unavailable');
    return key;
  }
  const api: RuntimeModelSettings = {
    async discoverGptModels(context, input) {
      const parsed = z
        .union([
          credentialSchema,
          credentialSchema.options[0].extend({ baseUrl: inputSchema.shape.baseUrl }),
        ])
        .safeParse(input);
      if (!parsed.success)
        throw new ApplicationError('invalid_request', 'Invalid OpenAI credential');
      const key = await importKey(context, parsed.data);
      const base = 'baseUrl' in parsed.data ? parsed.data.baseUrl.replace(/\/+$/, '') : openAiUrl;
      const response = await fetch(base + '/models', {
        headers: { authorization: 'Bearer ' + key },
        redirect: 'error',
        signal: AbortSignal.timeout(10000),
      }).catch(() => {
        throw new ApplicationError('unavailable', 'OpenAI model catalog unreachable');
      });
      if (!response.ok) {
        const code =
          response.status === 401 || response.status === 403
            ? 'forbidden'
            : response.status === 429
              ? 'rate_limited'
              : 'unavailable';
        throw new ApplicationError(code, 'OpenAI model catalog request failed');
      }
      const catalog = z
        .object({ data: z.array(z.object({ id: z.string() })) })
        .safeParse(await response.json().catch(() => null));
      if (!catalog.success)
        throw new ApplicationError('unavailable', 'Invalid OpenAI model catalog');
      return [
        ...new Set(
          catalog.data.data
            .map((m) => m.id)
            .filter((id) => text.safeParse(id).success && (base !== openAiUrl || isGptModel(id))),
        ),
      ].sort();
    },
    async importGptModels(context, input) {
      const parsed = z
        .strictObject({
          credential: credentialSchema,
          models: z.array(text.refine(isGptModel)).nonempty(),
        })
        .safeParse(input);
      if (!parsed.success) throw new ApplicationError('invalid_request', 'Invalid GPT import');
      const key = await importKey(context, parsed.data.credential);
      const store = secretStore(context);
      const written: string[] = [];
      try {
        return await options.storage.transaction(context, async (tx) => {
          const rows = await scopedRecords(context, tx);
          const existing = new Set(
            rows.filter((row) => usesOpenAi(row.value.baseUrl)).map((row) => row.value.model),
          );
          for (const model of new Set(parsed.data.models)) {
            if (existing.has(model)) continue;
            const secretRef = randomUUID();
            await store.write(secretRef, key);
            written.push(secretRef);
            await tx.put<Saved>(collection, {
              id: randomUUID(),
              expectedRevision: null,
              value: {
                principalId: context.principalId,
                name: model,
                model,
                baseUrl: openAiUrl,
                protocol: 'responses',
                secretRef,
              },
            });
          }
          return { added: written.length };
        });
      } catch (error) {
        await Promise.all(written.map((ref) => store.delete(ref)));
        throw error;
      }
    },
    list: async (context) =>
      (await records(context)).filter((row) => !row.value.accountProviderId).map(safe),
    async save(context, input) {
      const parsed = inputSchema.safeParse(input);
      if (!parsed.success)
        throw new ApplicationError('invalid_request', 'Invalid model configuration');
      const value = parsed.data;
      const previous = value.expectedRevision === null ? null : await get(context, value.id);
      if (previous && previous.revision !== value.expectedRevision)
        throw new ApplicationError(
          'conflict',
          'Model configuration changed; refresh before saving',
        );
      const next: Saved = {
        principalId: context.principalId,
        name: value.name,
        model: value.model,
        protocol: value.protocol,
        baseUrl: value.baseUrl,
      };
      const store = secretStore(context);
      if (typeof value.apiKey === 'string') {
        next.secretRef = randomUUID();
        await store.write(next.secretRef, value.apiKey);
      } else if (value.apiKey === undefined && previous?.value.secretRef)
        next.secretRef = previous.value.secretRef;
      const retired = [...(previous?.value.retiredSecretRefs ?? [])];
      if (previous?.value.secretRef && previous.value.secretRef !== next.secretRef)
        retired.push(previous.value.secretRef);
      if (retired.length) next.retiredSecretRefs = retired;
      const result = await options.storage.transaction(context, async (tx) => {
        const existing = await tx.get<Saved>(collection, value.id);
        if (existing?.value.principalId && existing.value.principalId !== context.principalId)
          throw new ApplicationError('forbidden', 'Model configuration is not owned');
        if ((existing?.revision ?? null) !== value.expectedRevision)
          throw new ApplicationError(
            'conflict',
            'Model configuration changed; refresh before saving',
          );
        return tx.put(collection, {
          id: value.id,
          expectedRevision: value.expectedRevision,
          value: next,
        });
      });
      // The old immutable credential may still serve an accepted native Run. Do not revoke it here.
      return safe(result);
    },
    async remove(context, id, expectedRevision) {
      await get(context, id);
      await options.assertUnused(context, id);
      const removed = await options.storage.transaction(context, async (tx) => {
        const title = (await tx.get<SidechatTitleSettings>(titleCollection, context.principalId))
          ?.value.model;
        if (title && 'configurationId' in title && title.configurationId === id)
          throw new ApplicationError(
            'conflict',
            'Change the side chat title model before deleting this configuration',
          );
        const current = await tx.get<Saved>(collection, id);
        if (!current || current.revision !== expectedRevision)
          throw new ApplicationError(
            'conflict',
            'Model configuration changed; refresh before deleting',
          );
        await tx.delete(collection, id);
        return current.value;
      });
      for (const [key, route] of routes) {
        if (
          route.configurationId === id &&
          route.context.principalId === context.principalId &&
          dataScopeKey(route.context.scope) === dataScopeKey(context.scope)
        )
          routes.delete(key);
      }
      for (const reference of [
        ...(removed.retiredSecretRefs ?? []),
        ...(removed.secretRef ? [removed.secretRef] : []),
      ])
        await secretStore(context).delete(reference);
    },
    providers: async () =>
      options.providers.map(({ id, name, runtimes }) => ({ id, name, runtimes })),
    providerModels: (context, id) => provider(id).models(context),
  };
  type Route = {
    context: RequestContext;
    configurationId: string;
    row: Saved;
    conversationId: string;
    runId?: string;
    namespace?: string;
    token: string;
  };
  const routes = new Map<string, Route>();
  const modelUsage = options.modelUsage;
  let address: string | undefined;
  let listening: Promise<string> | undefined;
  const activeRequests = new Set<Promise<void>>();
  const server = createServer((req, res) => {
    const operation = forwardModel(req, res);
    activeRequests.add(operation);
    const remove = () => activeRequests.delete(operation);
    void operation.then(remove, remove);
  });
  async function forwardModel(req: IncomingMessage, res: ServerResponse) {
    const route = routes.get(
      new URL(req.url ?? '', 'http://localhost').pathname.replace(
        /\/(?:responses|chat\/completions)$/,
        '',
      ),
    );
    const authorization = Buffer.from(req.headers.authorization ?? '');
    const expected = Buffer.from('Bearer ' + route?.token);
    if (
      !route ||
      authorization.length !== expected.length ||
      !timingSafeEqual(authorization, expected) ||
      req.method !== 'POST' ||
      req.headers.origin
    ) {
      res.writeHead(401);
      res.end();
      return;
    }
    const endpoint = route.row.protocol === 'responses' ? '/responses' : '/chat/completions';
    const runId = route.runId;
    const namespace = route.namespace ?? 'direct';
    if (!req.url?.endsWith(endpoint) || !runId) {
      res.writeHead(409);
      res.end();
      return;
    }
    const observationId = 'run:' + runId;
    let receipt: ReturnType<typeof observeModelCall> | undefined;
    let receivedProviderResponse = false;
    let forwarded = false;
    let inputCapture: Promise<void> | undefined;
    const controller = new AbortController();
    res.on('close', () => {
      if (!res.writableFinished) controller.abort();
    });
    try {
      const chunks: Buffer[] = [];
      let size = 0;
      for await (const bytes of req) {
        size += bytes.length;
        if (size > 8 * 1024 * 1024)
          throw new ApplicationError('too_large', 'Model request too large');
        chunks.push(Buffer.from(bytes));
      }
      const body: unknown = JSON.parse(Buffer.concat(chunks).toString());
      if (!body || typeof body !== 'object' || Array.isArray(body))
        throw new ApplicationError('invalid_request', 'Invalid model request');
      const retainOutput =
        (await modelUsage?.isPromptRetentionEnabled(route.context).catch(() => false)) ?? false;
      const upstream = await provider(route.row.accountProviderId!).forward(route.context, {
        model: route.row.model,
        protocol: route.row.protocol,
        conversationId: route.conversationId,
        runId,
        namespace,
        body: body as Record<string, unknown>,
        ...(modelUsage && {
          onModelRequest(outbound: Record<string, unknown>) {
            const capturedAt = new Date().toISOString();
            const callId = randomUUID();
            receipt = observeModelCall(callId, capturedAt, retainOutput);
            inputCapture = modelUsage
              .capturePrompt(
                route.context,
                observationId,
                'provider_request',
                () =>
                  Object.fromEntries(
                    Object.entries(modelPromptFields(outbound)).map(([key, value]) => [
                      key,
                      JSON.stringify(value),
                    ]),
                  ),
                capturedAt,
                callId,
              )
              .catch(() => undefined);
          },
          onModelResponse(response: Response, protocol: 'openai' | 'responses' | 'google') {
            receivedProviderResponse = true;
            return receipt?.wrap(response, protocol) ?? response;
          },
        }),
        signal: controller.signal,
      });
      const response = receivedProviderResponse
        ? upstream
        : (receipt?.wrap(upstream, route.row.protocol === 'responses' ? 'responses' : 'openai') ??
          upstream);
      res.writeHead(response.status, {
        'content-type': response.headers.get('content-type') ?? 'application/json',
        'cache-control': 'no-store',
      });
      if (response.body) await pipeline(Readable.fromWeb(response.body as never), res);
      else res.end();
      forwarded = true;
    } catch (error) {
      if (res.headersSent) {
        res.destroy();
        return;
      }
      const code = error instanceof ApplicationError ? error.code : 'unavailable';
      res.writeHead(
        code === 'unauthenticated'
          ? 401
          : code === 'forbidden'
            ? 403
            : code === 'invalid_request'
              ? 400
              : code === 'too_large'
                ? 413
                : 502,
        { 'content-type': 'application/json' },
      );
      res.end(JSON.stringify({ error: { message: code, type: code } }));
    } finally {
      if (modelUsage && receipt) {
        const { call, output } = receipt.finish(forwarded);
        // Retention failures are reported by the sink and cannot change the forwarded response.
        await Promise.allSettled([
          inputCapture,
          output
            ? modelUsage.capturePrompt(
                route.context,
                call.id,
                'provider_response',
                () => ({ modelOutput: JSON.stringify({ choices: output }) }),
                call.capturedAt,
              )
            : undefined,
        ]);
        await modelUsage.recordCall(route.context, observationId, call).catch(() => undefined);
      }
    }
  }
  async function listen() {
    listening ??= new Promise<string>((resolve, reject) => {
      server.once('error', reject);
      server.listen(0, '127.0.0.1', () => {
        server.off('error', reject);
        const bound = server.address();
        if (!bound || typeof bound === 'string') {
          reject(new Error('model_proxy_address_missing'));
          return;
        }
        address = 'http://127.0.0.1:' + bound.port;
        resolve(address);
      });
    });
    return listening;
  }
  const registry: RuntimeModelRegistry = {
    async list(context, target) {
      const custom = (await records(context))
        .filter((row) => !row.value.accountProviderId && compatible(target, row.value))
        .map((row) => ({
          ...reference(context, row),
          name: row.value.name,
          source: 'custom' as const,
          sourceName: '自定义服务',
          ...(row.value.baseUrl && { vendor: new URL(row.value.baseUrl).hostname }),
        }));
      const accounts: RuntimeModel[] = [];
      for (const source of providers.values()) {
        const protocol = protocolsFor(source, target.kind)?.find((item) =>
          target.protocols.includes(item),
        );
        if (!protocol) continue;
        for (const model of await source.models(context, protocol)) {
          accounts.push({
            ...model,
            ...accountReference(context, source.id, model.id),
            source: 'custom',
            sourceName: source.name,
          });
        }
      }
      return [...custom, ...accounts];
    },
    async resolve(context, target, selection, conversationId, lifetime) {
      let value: Saved;
      let ref: RuntimeModelSelection;
      let routeId: string;
      let revision: number;
      if (selection.accountProviderId) {
        const source = provider(selection.accountProviderId);
        const protocol = protocolsFor(source, target.kind)?.find((protocol) =>
          target.protocols.includes(protocol),
        );
        if (!protocol)
          throw new ApplicationError(
            'invalid_request',
            'This Harness does not support the account model',
          );
        ref = accountReference(context, source.id, selection.id);
        value = {
          principalId: context.principalId,
          name: selection.id,
          model: selection.id,
          accountProviderId: source.id,
          protocol,
        };
        routeId = ref.provider!;
        revision = 0;
      } else {
        const row = await get(context, selection.configurationId!);
        ref = reference(context, row);
        value = row.value;
        routeId = row.id;
        revision = row.revision;
      }
      if (ref.id !== selection.id || ref.provider !== selection.provider)
        throw new ApplicationError(
          'conflict',
          'Model configuration changed; refresh the selection',
        );
      if (!compatible(target, value))
        throw new ApplicationError(
          'invalid_request',
          'This Harness does not support the model protocol',
        );
      const model = await available(context, value, value.protocol);
      if (model) value = { ...value, name: model.name };
      if (value.accountProviderId) {
        const baseUrl = await listen();
        const key =
          '/models/' +
          digest([
            dataScopeKey(context.scope),
            context.principalId,
            routeId,
            revision,
            value.protocol,
            conversationId,
            ...(lifetime === 'one-shot' ? [randomUUID()] : []),
          ]);
        let route = routes.get(key);
        if (!route) {
          route = {
            context: structuredClone(context),
            configurationId: routeId,
            row: structuredClone(value),
            conversationId,
            token: randomBytes(32).toString('base64url'),
          };
          routes.set(key, route);
        }
        return {
          model: {
            id: value.model,
            provider: ref.provider!,
            protocol: value.protocol,
            name: value.name,
            baseUrl: baseUrl + key,
            apiKey: route.token,
          },
          ...(lifetime === 'one-shot' && {
            release: () => {
              routes.delete(key);
            },
          }),
          beginRun: (runId: string, namespace = 'direct') => {
            route.runId = runId;
            route.namespace = namespace;
          },
        };
      }
      const key = value.secretRef ? await secretStore(context).read(value.secretRef) : null;
      if (value.secretRef && !key)
        throw new ApplicationError('unavailable', 'Model credential is missing');
      return {
        model: {
          id: value.model,
          provider: ref.provider!,
          protocol: value.protocol,
          name: value.name,
          baseUrl: value.baseUrl!,
          ...(key ? { apiKey: key } : {}),
        },
      };
    },
  };
  async function inferenceTarget(context: RequestContext, input: InferenceReference) {
    if (Boolean(input.configurationId) === Boolean(input.accountProviderId))
      throw new ApplicationError('invalid_request', 'model_reference_required');
    let row: Saved;
    if (input.configurationId) {
      row = (await get(context, input.configurationId)).value;
      if (row.model !== input.model)
        throw new ApplicationError('conflict', 'model_configuration_changed');
    } else {
      const source = provider(input.accountProviderId!);
      const protocol = source.inferenceProtocol;
      if (!protocol) throw new ApplicationError('unavailable', 'model_protocol_unavailable');
      row = {
        principalId: context.principalId,
        name: input.model,
        model: input.model,
        accountProviderId: source.id,
        protocol,
      };
    }
    if (row.accountProviderId) await available(context, row);
    const key = row.secretRef ? await secretStore(context).read(row.secretRef) : null;
    if (row.secretRef && !key)
      throw new ApplicationError('unavailable', 'model_credential_missing');
    return { row, key };
  }

  return {
    api,
    registry,
    // Keep catalogs independent: a signed-out provider must not hide local configurations.
    inferenceModelCatalogs(context: RequestContext): Promise<RuntimeModel[]>[] {
      const saved = api.list(context).then((rows) =>
        rows.map((row) => ({
          id: row.model,
          configurationId: row.id,
          name: row.name,
          source: 'custom' as const,
        })),
      );
      return [
        saved,
        ...options.providers
          .filter((source) => source.inferenceProtocol)
          .map(async (source) =>
            (await source.models(context, source.inferenceProtocol))
              .filter((m) => m.available !== false)
              .map((m) => ({
                ...m,
                accountProviderId: source.id,
                sourceName: source.name,
              })),
          ),
      ];
    },
    async checkInference(context: RequestContext, input: InferenceReference): Promise<void> {
      await inferenceTarget(context, input);
    },
    /** Pure inference for host services. Reuses scoped saved credentials/account transport. */
    async complete(
      context: RequestContext,
      input: InferenceReference & {
        namespace?: string;
        prompt: string;
        maxOutputTokens: number;
        signal: AbortSignal;
      },
    ): Promise<string> {
      const { row, key } = await inferenceTarget(context, input);
      const body =
        row.protocol === 'responses'
          ? {
              model: row.model,
              stream: false,
              store: false,
              input: [{ role: 'user', content: input.prompt }],
              max_output_tokens: input.maxOutputTokens,
            }
          : {
              model: row.model,
              stream: false,
              messages: [{ role: 'user', content: input.prompt }],
              max_tokens: input.maxOutputTokens,
            };
      let response: Response;
      if (row.accountProviderId) {
        const requestId = randomUUID();
        response = await provider(row.accountProviderId).forward(context, {
          model: row.model,
          protocol: row.protocol,
          conversationId: 'memory-' + requestId,
          runId: 'memory-' + requestId,
          namespace: input.namespace ?? 'memory-compress',
          body,
          onModelRequest: captureModelPrompt,
          signal: input.signal,
        });
      } else {
        const endpoint =
          row.baseUrl!.replace(/\/$/, '') +
          (row.protocol === 'responses' ? '/responses' : '/chat/completions');
        input.signal.throwIfAborted();
        captureModelPrompt(body);
        response = await fetch(endpoint, {
          method: 'POST',
          redirect: 'error',
          signal: input.signal,
          headers: {
            'content-type': 'application/json',
            ...(key ? { authorization: 'Bearer ' + key } : {}),
          },
          body: JSON.stringify(body),
        });
      }
      if (!response.ok) {
        await response.body?.cancel();
        throw new ApplicationError('unavailable', 'model_http_error');
      }
      const value: unknown = await response.json();
      captureModelResponse(
        row.protocol === 'responses' ? 'responses' : 'openai',
        row.model,
        value,
        row.accountProviderId,
      );
      if (row.protocol === 'responses') {
        const parsed = z
          .object({
            status: z.literal('completed'),
            output: z.array(
              z.object({
                type: z.string(),
                content: z
                  .array(z.object({ type: z.string(), text: z.string().optional() }))
                  .optional(),
              }),
            ),
          })
          .safeParse(value);
        if (
          !parsed.success ||
          parsed.data.output.some((item) => !['message', 'reasoning'].includes(item.type))
        )
          throw new ApplicationError('unavailable', 'model_invalid_response');
        const parts = parsed.data.output
          .filter((item) => item.type === 'message')
          .flatMap((item) => item.content ?? []);
        if (parts.some((item) => item.type !== 'output_text'))
          throw new ApplicationError('unavailable', 'model_invalid_response');
        const text = parts.map((item) => item.text ?? '').join('');
        if (!text) throw new ApplicationError('unavailable', 'model_invalid_response');
        return text;
      }
      // Reasoning models can spend the whole output budget before answering; name that case.
      if (
        z
          .object({ choices: z.array(z.object({ finish_reason: z.literal('length') })).min(1) })
          .safeParse(value).success
      )
        throw new ApplicationError('unavailable', 'model_output_truncated');
      const parsed = z
        .object({
          choices: z
            .array(
              z.object({
                finish_reason: z.literal('stop'),
                message: z.object({ content: z.string().min(1), tool_calls: z.never().optional() }),
              }),
            )
            .length(1),
        })
        .safeParse(value);
      if (!parsed.success) throw new ApplicationError('unavailable', 'model_invalid_response');
      return parsed.data.choices[0]!.message.content;
    },
    async selection(context: RequestContext, model: RuntimeModelSelection) {
      return model.configurationId
        ? reference(context, await get(context, model.configurationId))
        : model;
    },
    async close() {
      if (address) {
        server.closeAllConnections();
        await new Promise<void>((resolve, reject) =>
          server.close((error) => (error ? reject(error) : resolve())),
        );
      }
      await Promise.allSettled(activeRequests);
      routes.clear();
    },
  };
}
