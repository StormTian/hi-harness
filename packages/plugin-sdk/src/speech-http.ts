import { createHash, randomUUID } from 'node:crypto';
import { z } from 'zod';
import { ApplicationError } from '@hi-harness/contracts';
import type { PluginHostContext } from './api.js';
import type { registerMediaModelSettings } from './media-model-settings.js';
import {
  openTranscription,
  pcmWave,
  speechProvider,
  speechLanguages,
  synthesizeSpeech,
  transcribeFile,
  type SpeechConnection,
  type TranscriptionStream,
} from './speech-protocol.js';

function registerRoute(
  api: PluginHostContext,
  route: Parameters<PluginHostContext['http']['register']>[0],
) {
  api.http.register({
    ...route,
    async handle(request) {
      try {
        return await route.handle(request);
      } catch (error) {
        if (error instanceof z.ZodError)
          throw new ApplicationError('invalid_request', 'Invalid speech request');
        throw error;
      }
    },
  });
}
type Settings = ReturnType<typeof registerMediaModelSettings>;
const idSchema = z.strictObject({ id: z.uuid() });
const unavailable = (message: string) => new ApplicationError('unavailable', message);
/** A bounded PCM stream over the existing authenticated native HTTP bridge. */
export interface SpeechInputAdapters {
  sampleRate?(config: SpeechConnection): 16000 | 24000;
  supportsRealtime?(config: SpeechConnection): boolean;
  openTranscription?: typeof openTranscription;
  transcribeFile?: typeof transcribeFile;
}
export interface SpeechOutputAdapters {
  synthesizeSpeech?: typeof synthesizeSpeech;
}
export function registerSpeechInput(
  api: PluginHostContext,
  settings: Settings,
  adapters: SpeechInputAdapters = {},
) {
  const sampleRate = (config: SpeechConnection) =>
    adapters.sampleRate?.(config) ?? (speechProvider(config.baseUrl) === 'openai' ? 24000 : 16000);
  const supportsRealtime = (config: SpeechConnection) =>
    adapters.supportsRealtime?.(config) ??
    Boolean(
      adapters.openTranscription ||
        speechProvider(config.baseUrl) !== 'openai' ||
        config.realtimeModel,
    );
  type Capture = {
    config: SpeechConnection;
    owner: string;
    abort: AbortController;
    mode: 'dictation' | 'realtime';
    pcm: Buffer[];
    bytes: number;
    sequence: number;
    stream?: TranscriptionStream;
    timer: ReturnType<typeof setTimeout>;
    rate: number;
    busy: boolean;
  };
  const captures = new Map<string, Capture>();
  const close = (id: string) => {
    const capture = captures.get(id);
    if (!capture) return;
    captures.delete(id);
    clearTimeout(capture.timer);
    capture.stream?.close();
    capture.abort.abort();
  };
  api.signal.addEventListener(
    'abort',
    () => {
      for (const id of captures.keys()) close(id);
    },
    { once: true },
  );
  const touch = (capture: Capture) => {
    clearTimeout(capture.timer);
    capture.timer = setTimeout(() => {
      for (const [id, item] of captures) if (item === capture) close(id);
    }, 45000);
    capture.timer.unref();
  };
  function get(id: string, owner: string) {
    const capture = captures.get(id);
    if (!capture || capture.owner !== owner)
      throw new ApplicationError('not_found', 'Recording expired');
    touch(capture);
    return capture;
  }
  registerRoute(api, {
    method: 'GET',
    path: '/capabilities',
    async handle() {
      if (!(await settings.available())) return { body: { dictation: false, realtime: false } };
      const config = await settings.connection();
      return {
        body: {
          dictation: true,
          realtime: supportsRealtime(config),
          sampleRate: sampleRate(config),
        },
      };
    },
  });
  registerRoute(api, {
    method: 'POST',
    path: '/capture/start',
    async handle({ body, context, signal }) {
      const input = z
        .strictObject({
          mode: z.enum(['dictation', 'realtime']),
          locale: z.string().max(35).optional(),
        })
        .parse(body);
      if (!(await settings.available())) throw unavailable('Speech model is not configured');
      if ([...captures.values()].some((c) => c.owner === context.principalId))
        throw new ApplicationError('conflict', 'Recording already active');
      if (captures.size >= 8) throw unavailable('Too many speech sessions');
      const config = await settings.connection(),
        provider = speechProvider(config.baseUrl),
        abort = new AbortController();
      if (
        new URL(config.baseUrl).hostname === 'api.openai.com' &&
        (config.language ?? 'default') === 'default'
      )
        config.languages = speechLanguages('default', input.locale);
      if (input.mode === 'realtime' && !supportsRealtime(config))
        throw unavailable('Live transcription is not supported by this provider');
      const id = randomUUID();
      const capture: Capture = {
        config,
        owner: context.principalId,
        abort,
        mode: input.mode,
        pcm: [],
        bytes: 0,
        sequence: 0,
        timer: setTimeout(() => {}, 0),
        rate: sampleRate(config),
        busy: false,
      };
      captures.set(id, capture);
      touch(capture);
      const cancelled = () => close(id);
      signal.addEventListener('abort', cancelled, { once: true });
      try {
        if (
          input.mode === 'realtime' ||
          (!adapters.transcribeFile && (adapters.openTranscription || provider !== 'openai'))
        )
          capture.stream = await (adapters.openTranscription ?? openTranscription)(
            config,
            AbortSignal.any([api.signal, abort.signal]),
          );
        if (abort.signal.aborted) {
          capture.stream?.close();
          throw unavailable('Recording cancelled');
        }
        return { body: { id, sampleRate: capture.rate } };
      } catch (error) {
        close(id);
        throw error;
      } finally {
        signal.removeEventListener('abort', cancelled);
      }
    },
  });
  registerRoute(api, {
    method: 'POST',
    path: '/capture/push',
    async handle({ body, context }) {
      const input = idSchema
        .extend({
          sequence: z.number().int().nonnegative(),
          audio: z
            .string()
            .min(1)
            .max(96000)
            .regex(/^[A-Za-z0-9+/]+={0,2}$/),
        })
        .parse(body);
      const capture = get(input.id, context.principalId);
      if (capture.busy || input.sequence !== capture.sequence)
        throw new ApplicationError('conflict', 'Invalid audio sequence');
      const bytes = Buffer.from(input.audio, 'base64');
      if (!bytes.length || bytes.length % 2)
        throw new ApplicationError('invalid_request', 'Expected PCM16 audio');
      capture.bytes += bytes.length;
      if (capture.bytes > capture.rate * 2 * 300) {
        close(input.id);
        throw new ApplicationError('too_large', 'Recording exceeds five minutes');
      }
      capture.sequence++;
      if (capture.stream) capture.stream.push(bytes);
      else capture.pcm.push(bytes);
      return { body: { text: capture.stream?.text() ?? '' } };
    },
  });
  registerRoute(api, {
    method: 'POST',
    path: '/capture/finish',
    async handle({ body, context }) {
      const { id } = idSchema.parse(body),
        capture = get(id, context.principalId);
      if (capture.busy) throw new ApplicationError('conflict', 'Recording is finishing');
      capture.busy = true;
      clearTimeout(capture.timer);
      capture.timer = setTimeout(() => close(id), 180000);
      capture.timer.unref();
      try {
        if (!capture.bytes) return { body: { text: '' } };
        const text = capture.stream
          ? await capture.stream.finish()
          : await (adapters.transcribeFile ?? transcribeFile)(
              capture.config,
              pcmWave(Buffer.concat(capture.pcm), capture.rate),
              'dictation.wav',
              'audio/wav',
              AbortSignal.any([api.signal, capture.abort.signal, AbortSignal.timeout(150000)]),
            );
        return { body: { text } };
      } finally {
        close(id);
      }
    },
  });
  registerRoute(api, {
    method: 'POST',
    path: '/capture/cancel',
    async handle({ body, context }) {
      const { id } = idSchema.parse(body);
      const capture = captures.get(id);
      if (capture && capture.owner !== context.principalId)
        throw new ApplicationError('not_found', 'Recording not found');
      close(id);
      return { body: null };
    },
  });
}
export function registerSpeechOutput(
  api: PluginHostContext,
  settings: Settings,
  adapters: SpeechOutputAdapters = {},
) {
  const files = new Map<
    string,
    { owner: string; audio?: Buffer; abort: AbortController; timer: ReturnType<typeof setTimeout> }
  >();
  const cacheTtl = 12 * 60 * 60 * 1000;
  const cacheLimit = 64 * 1024 * 1024;
  const cache = new Map<
    string,
    {
      audio: Buffer;
      expiresAt: number;
      timer: ReturnType<typeof setTimeout>;
    }
  >();
  let cacheBytes = 0;
  const forget = (key: string) => {
    const entry = cache.get(key);
    if (!entry) return;
    clearTimeout(entry.timer);
    cacheBytes -= entry.audio.length;
    cache.delete(key);
  };
  const remember = (key: string, audio: Buffer) => {
    if (audio.length > cacheLimit) return;
    forget(key);
    while (cacheBytes + audio.length > cacheLimit || cache.size >= 32)
      forget(cache.keys().next().value!);
    const timer = setTimeout(() => forget(key), cacheTtl);
    timer.unref();
    cache.set(key, { audio, expiresAt: Date.now() + cacheTtl, timer });
    cacheBytes += audio.length;
  };
  const close = (id: string) => {
    const item = files.get(id);
    if (item) {
      clearTimeout(item.timer);
      item.abort.abort();
      files.delete(id);
    }
  };
  api.signal.addEventListener(
    'abort',
    () => {
      for (const id of files.keys()) close(id);
      for (const key of cache.keys()) forget(key);
    },
    { once: true },
  );
  registerRoute(api, {
    method: 'GET',
    path: '/capabilities',
    async handle() {
      return { body: { available: await settings.available() } };
    },
  });
  registerRoute(api, {
    method: 'POST',
    path: '/speech/start',
    async handle({ body, context, signal }) {
      const input = idSchema
        .extend({
          text: z.string().trim().min(1).max(4096),
          preview: z
            .object({
              baseUrl: z.string(),
              model: z.string(),
              voice: z.string(),
              apiKey: z.string().optional(),
            })
            .optional(),
        })
        .parse(body);
      if (!input.preview && !(await settings.available()))
        throw unavailable('Speech model is not configured');
      if (
        files.has(input.id) ||
        [...files.values()].some((item) => item.owner === context.principalId)
      )
        throw new ApplicationError('conflict', 'Speech is already active');
      if (files.size >= 8) throw unavailable('Too many speech sessions');
      const abort = new AbortController();
      const item: {
        owner: string;
        audio?: Buffer;
        abort: AbortController;
        timer: ReturnType<typeof setTimeout>;
      } = { owner: context.principalId, abort, timer: setTimeout(() => close(input.id), 240000) };
      item.timer.unref();
      files.set(input.id, item);
      try {
        const config = input.preview
          ? await settings.previewConnection(input.preview)
          : await settings.connection();
        const synthesisSignal = AbortSignal.any([
          api.signal,
          signal,
          abort.signal,
          AbortSignal.timeout(180000),
        ]);
        synthesisSignal.throwIfAborted();
        const cacheKey = input.preview
          ? undefined
          : createHash('sha256')
              .update(JSON.stringify([context.principalId, config, input.text]))
              .digest('hex');
        const cached = cacheKey ? cache.get(cacheKey) : undefined;
        if (cached && cached.expiresAt > Date.now()) {
          cache.delete(cacheKey!);
          cache.set(cacheKey!, cached);
          item.audio = cached.audio;
        } else {
          if (cacheKey) forget(cacheKey);
          item.audio = await (adapters.synthesizeSpeech ?? synthesizeSpeech)(
            config,
            input.text,
            synthesisSignal,
          );
          synthesisSignal.throwIfAborted();
          if (cacheKey) remember(cacheKey, item.audio);
        }
        return { body: { id: input.id, mimeType: 'audio/wav', bytes: item.audio.length } };
      } catch (error) {
        close(input.id);
        throw error;
      }
    },
  });
  registerRoute(api, {
    method: 'POST',
    path: '/speech/read',
    async handle({ body, context }) {
      const { id, offset } = idSchema
        .extend({ offset: z.number().int().nonnegative() })
        .parse(body);
      const item = files.get(id);
      if (!item || item.owner !== context.principalId || !item.audio)
        throw new ApplicationError('not_found', 'Speech audio expired');
      if (offset > item.audio.length)
        throw new ApplicationError('invalid_request', 'Invalid audio offset');
      const chunk = item.audio.subarray(offset, offset + 48000),
        next = offset + chunk.length;
      const done = next === item.audio.length;
      const result = { audio: chunk.toString('base64'), next, done };
      if (done) close(id);
      return { body: result };
    },
  });
  registerRoute(api, {
    method: 'POST',
    path: '/speech/cancel',
    async handle({ body, context }) {
      const { id } = idSchema.parse(body),
        item = files.get(id);
      if (item && item.owner !== context.principalId)
        throw new ApplicationError('not_found', 'Speech not found');
      close(id);
      return { body: null };
    },
  });
}
