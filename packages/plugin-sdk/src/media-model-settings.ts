import { speechLanguages, speechModels } from './speech-protocol.js';
import { mediaServices, type MediaKind } from './media-providers.js';
import { readMediaResponse } from './media-response.js';
import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import { ApplicationError } from '@hi-harness/contracts';
import type { PluginHostContext } from './api.js';

const settings = z.strictObject({
  enabled: z.boolean(),
  language: z.enum(['default', 'auto', 'zh', 'en', 'zh+en', 'ja', 'ko']).default('default'),
  realtimeModel: z.string().trim().max(256).default(''),
  voice: z.string().trim().max(256).default(''),
  model: z.string().trim().min(1).max(256),
  baseUrl: z.url().refine((value) => {
    const url = new URL(value);
    return (
      ['https:', 'http:'].includes(url.protocol) &&
      !url.username &&
      !url.password &&
      !url.search &&
      !url.hash
    );
  }),
});
const stored = settings.extend({
  models: z.array(z.string()).optional(),
  secretRef: z.uuid().optional(),
  verified: z.boolean().optional(),
});
const update = settings.extend({
  expectedRevision: z.number().int().positive().nullable(),
  apiKey: z
    .string()
    .trim()
    .regex(/^[!-~]+$/)
    .max(16384)
    .nullable()
    .optional(),
});
export interface MediaModelSettingsOptions {
  /** Return undefined to use the standard discovery implementation for this endpoint. */
  discoverModels?(input: {
    baseUrl: string;
    apiKey: string;
    kind: MediaKind;
    signal: AbortSignal;
  }): Promise<readonly string[] | undefined>;
}
export function registerMediaModelSettings(
  api: PluginHostContext,
  mediaModel: RegExp,
  kind: MediaKind,
  options: MediaModelSettingsOptions = {},
) {
  const recordId = () => api.request.principalId;
  async function read() {
    const row = await api.storage.get(recordId());
    return row && { ...stored.parse(row.value), revision: row.revision };
  }
  async function view(row: NonNullable<Awaited<ReturnType<typeof read>>>) {
    const { secretRef, models, ...config } = row;
    const hasApiKey = Boolean(secretRef && (await api.secrets.read(secretRef)));
    return {
      ...config,
      ...(hasApiKey && models && { models }),
      verified: hasApiKey && config.verified === true,
      hasApiKey,
    };
  }
  const discovery = z.strictObject({
    baseUrl: settings.shape.baseUrl,
    apiKey: update.shape.apiKey.unwrap().unwrap().optional(),
  });
  async function discover(
    baseUrl: string,
    apiKey: string | undefined,
    previous: Awaited<ReturnType<typeof read>>,
  ) {
    let key = apiKey;
    if (
      !key &&
      previous?.secretRef &&
      baseUrl.replace(/\/+$/, '') === previous.baseUrl.replace(/\/+$/, '')
    )
      key = (await api.secrets.read(previous.secretRef)) ?? undefined;
    if (!key) throw new ApplicationError('invalid_request', 'Enter an API key');
    if (options.discoverModels) {
      const ids = await options.discoverModels({
        baseUrl,
        apiKey: key,
        kind,
        signal: AbortSignal.any([api.signal, AbortSignal.timeout(12000)]),
      });
      if (ids !== undefined) return [...new Set(z.array(settings.shape.model).parse(ids))].sort();
    }
    if (kind !== 'image') {
      const catalog = speechModels(baseUrl, kind);
      if (catalog) return catalog;
    }
    const base = baseUrl.replace(/\/+$/, '');
    const host = new URL(base).hostname;
    const routerImages = host === 'openrouter.ai' && kind === 'image';
    const signal = AbortSignal.any([api.signal, AbortSignal.timeout(12000)]);
    // OpenRouter's catalog is public. Authenticate before presenting models.
    if (routerImages) {
      const check = await fetch(base + '/key', {
        headers: { authorization: 'Bearer ' + key },
        redirect: 'error',
        signal,
      });
      await check.body?.cancel();
      if (!check.ok) throw new ApplicationError('forbidden', 'OpenRouter key verification failed');
    }
    const response = await fetch(base + (routerImages ? '/images/models' : '/models'), {
      headers: { authorization: 'Bearer ' + key },
      redirect: 'error',
      signal: AbortSignal.any([api.signal, AbortSignal.timeout(12000)]),
    }).catch(() => {
      throw new ApplicationError('unavailable', 'Model service unreachable');
    });
    if (!response.ok) {
      await response.body?.cancel();
      throw new ApplicationError(
        response.status === 401 || response.status === 403 ? 'forbidden' : 'unavailable',
        'Model discovery failed',
      );
    }
    const bytes = await readMediaResponse(response, 2 * 1024 * 1024);
    let catalog;
    try {
      catalog = z
        .object({ data: z.array(z.object({ id: z.string() })) })
        .parse(JSON.parse(bytes.toString('utf8')));
    } catch {
      throw new ApplicationError('unavailable', 'Invalid model catalog');
    }
    const official = mediaServices(kind).some((service) => new URL(service.url).hostname === host);
    const ids = catalog.data
      .map((item) => item.id)
      .filter((id) => settings.shape.model.safeParse(id).success);
    if (routerImages) return [...new Set(ids)].sort();
    const matching = ids.filter((id) =>
      host === 'api.openai.com' && kind !== 'image'
        ? (kind === 'asr'
            ? /^gpt-(?:transcribe|live-transcribe)(?:-|$)/
            : /^gpt-realtime-(?:2(?:[.-]|$)|[3-9])/
          ).test(id)
        : mediaModel.test(id),
    );
    // Compatible services may publish deployment aliases without modality metadata.
    return [...new Set(!official && !matching.length ? ids : matching)].sort();
  }
  api.http.register({
    method: 'POST',
    path: '/models',
    async handle({ body }) {
      const parsed = discovery.safeParse(body);
      if (!parsed.success)
        throw new ApplicationError('invalid_request', 'Invalid model discovery request');
      return { body: await discover(parsed.data.baseUrl, parsed.data.apiKey, await read()) };
    },
  });
  api.http.register({
    method: 'POST',
    path: '/models/refresh',
    async handle({ body }) {
      const input = update.pick({ expectedRevision: true }).safeParse(body);
      if (!input.success) throw new ApplicationError('invalid_request', 'Invalid catalog refresh');
      const previous = await read();
      if (!previous || previous.revision !== input.data.expectedRevision)
        throw new ApplicationError('conflict', 'Model settings changed');
      const { revision, secretRef, verified, ...config } = previous;
      const models = await discover(config.baseUrl, undefined, previous);
      const value = {
        ...config,
        models,
        ...(secretRef && { secretRef }),
        verified: verified === true,
      };
      const row = await api.storage.put({ id: recordId(), expectedRevision: revision, value });
      return { body: await view({ ...value, revision: row.revision }) };
    },
  });
  api.http.register({
    method: 'GET',
    path: '/settings',
    async handle() {
      const row = await read();
      return { body: row ? await view(row) : null };
    },
  });
  api.http.register({
    method: 'POST',
    path: '/settings',
    async handle({ body }) {
      const parsed = update.safeParse(body);
      if (!parsed.success) throw new ApplicationError('invalid_request', 'Invalid model settings');
      const { apiKey, expectedRevision, ...config } = parsed.data;
      const previous = await read();
      if ((previous?.revision ?? null) !== expectedRevision)
        throw new ApplicationError('conflict', 'Model settings changed');
      if (
        previous?.secretRef &&
        apiKey === undefined &&
        config.baseUrl.replace(/\/+$/, '') !== previous.baseUrl.replace(/\/+$/, '')
      )
        throw new ApplicationError('invalid_request', 'Re-enter the API key for the new service');
      const clearing =
        !config.enabled &&
        apiKey === null &&
        previous?.model === config.model &&
        previous.realtimeModel === config.realtimeModel &&
        previous.voice === config.voice &&
        previous.language === config.language &&
        previous.baseUrl === config.baseUrl;
      const onlyToggle =
        previous?.model === config.model &&
        previous.realtimeModel === config.realtimeModel &&
        previous.voice === config.voice &&
        previous.language === config.language &&
        previous.baseUrl === config.baseUrl &&
        apiKey === undefined &&
        (!config.enabled || (previous.secretRef && previous.verified));
      let models = clearing ? undefined : previous?.models;
      if (!clearing && !onlyToggle) {
        if (apiKey === null) throw new ApplicationError('invalid_request', 'Enter an API key');
        models = await discover(config.baseUrl, apiKey, previous);
        if (!models.includes(config.model))
          throw new ApplicationError('invalid_request', 'Select an available model');
      }
      const fresh = apiKey ? randomUUID() : undefined;
      const secretRef = fresh ?? (apiKey === undefined ? previous?.secretRef : undefined);
      const verified = !clearing && (!onlyToggle || previous?.verified === true);
      const value = {
        ...config,
        ...(models && { models }),
        verified,
        ...(secretRef ? { secretRef } : {}),
      };
      if (fresh && apiKey) await api.secrets.write(fresh, apiKey);
      let row;
      try {
        row = await api.storage.put({ id: recordId(), expectedRevision, value });
      } catch (error) {
        if (fresh) await api.secrets.delete(fresh);
        throw error;
      }
      if (previous?.secretRef && previous.secretRef !== secretRef)
        await api.secrets.delete(previous.secretRef);
      return { body: await view({ ...value, revision: row.revision }) };
    },
  });
  return {
    async previewConnection(input: unknown) {
      const config = settings
        .pick({ baseUrl: true, model: true, voice: true })
        .extend({ apiKey: discovery.shape.apiKey })
        .parse(input);
      const previous = await read();
      let key = config.apiKey;
      if (
        !key &&
        previous?.secretRef &&
        config.baseUrl.replace(/\/+$/, '') === previous.baseUrl.replace(/\/+$/, '')
      )
        key = (await api.secrets.read(previous.secretRef)) ?? undefined;
      if (!key) throw new ApplicationError('invalid_request', 'Enter an API key');
      return {
        baseUrl: config.baseUrl.replace(/\/+$/, ''),
        model: config.model,
        voice: config.voice,
        realtimeModel: '',
        headers: { authorization: 'Bearer ' + key },
      };
    },
    available: async () => {
      const row = await read();
      return Boolean(row?.enabled && row.secretRef && (await api.secrets.read(row.secretRef)));
    },
    async connection() {
      const row = await read();
      if (!row?.enabled) throw new ApplicationError('unavailable', 'Enable this model in Settings');
      const key = row.secretRef ? await api.secrets.read(row.secretRef) : null;
      if (row.secretRef && !key) throw new ApplicationError('unavailable', 'Model key unavailable');
      const headers: Record<string, string> = {};
      if (key) headers.authorization = 'Bearer ' + key;
      return {
        model: row.model,
        language: row.language,
        languages:
          kind === 'asr' && new URL(row.baseUrl).hostname === 'api.openai.com'
            ? speechLanguages(row.language)
            : undefined,
        realtimeModel: row.realtimeModel,
        voice: row.voice,
        baseUrl: row.baseUrl.replace(/\/+$/, ''),
        headers,
      };
    },
  };
}
