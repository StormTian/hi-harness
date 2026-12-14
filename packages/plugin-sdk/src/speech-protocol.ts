import { randomUUID } from 'node:crypto';
import { ApplicationError } from '@hi-harness/contracts';
import { WebSocket } from 'ws';
import { readMediaResponse } from './media-response.js';
export interface SpeechConnection {
  baseUrl: string;
  model: string;
  realtimeModel?: string | undefined;
  language?: string | undefined;
  languages?: string[] | undefined;
  voice?: string | undefined;
  headers: Record<string, string>;
}
export function speechProvider(baseUrl: string) {
  const host = new URL(baseUrl).hostname;
  if (host === 'openspeech.bytedance.com' || host === 'voice.cn-beijing.volces.com')
    return 'doubao';
  if (
    host === 'dashscope.aliyuncs.com' ||
    host === 'dashscope-intl.aliyuncs.com' ||
    host.endsWith('.maas.aliyuncs.com')
  )
    return 'bailian';
  return 'openai';
}
export function speechModels(baseUrl: string, kind: 'asr' | 'tts'): string[] | undefined {
  const provider = speechProvider(baseUrl);
  if (provider === 'doubao')
    return kind === 'asr' ? ['seed-asr-realtime-2.0'] : ['doubao-seed-tts-3.0'];
  if (provider === 'bailian')
    return kind === 'asr' ? ['qwen3-asr-flash-realtime'] : ['qwen3-tts-flash-realtime'];
  return undefined;
}
export function speechLanguages(preference = 'default', locale?: string): string[] | undefined {
  const value =
    preference === 'default'
      ? locale?.toLowerCase().startsWith('en')
        ? 'en'
        : locale?.toLowerCase().startsWith('zh')
          ? 'zh+en'
          : 'auto'
      : preference;
  return value === 'auto' ? undefined : value.split('+');
}
export function pcmWave(pcm: Buffer, rate: number) {
  const header = Buffer.alloc(44);
  header.write('RIFF');
  header.writeUInt32LE(pcm.length + 36, 4);
  header.write('WAVEfmt ', 8);
  header.writeUInt32LE(16, 16);
  header.writeUInt16LE(1, 20);
  header.writeUInt16LE(1, 22);
  header.writeUInt32LE(rate, 24);
  header.writeUInt32LE(rate * 2, 28);
  header.writeUInt16LE(2, 32);
  header.writeUInt16LE(16, 34);
  header.write('data', 36);
  header.writeUInt32LE(pcm.length, 40);
  return Buffer.concat([header, pcm]);
}
const failure = (message: string) => new ApplicationError('unavailable', message);
export interface TranscriptionStream {
  push(pcm: Buffer): void;
  finish(): Promise<string>;
  close(): void;
  text(): string;
}
/** Provider sockets stay on the service; a standard key never reaches the renderer. */
export async function openTranscription(
  config: SpeechConnection,
  signal: AbortSignal,
): Promise<TranscriptionStream> {
  const provider = speechProvider(config.baseUrl);
  const base = config.baseUrl.replace(/^http/, 'ws');
  const model =
    config.realtimeModel || (provider === 'openai' ? 'gpt-live-transcribe' : config.model);
  const url =
    provider === 'doubao'
      ? base + '/speech-to-text/realtime'
      : provider === 'bailian'
        ? base + '/api-ws/v1/realtime?model=' + encodeURIComponent(model)
        : base + '/realtime?intent=transcription';
  const key = config.headers.authorization?.replace(/^Bearer /, '') ?? '';
  const headers =
    provider === 'doubao'
      ? { 'X-Api-Key': key }
      : provider === 'bailian'
        ? { ...config.headers, 'OpenAI-Beta': 'realtime=v1' }
        : config.headers;
  const ws = new WebSocket(url, { headers, handshakeTimeout: 15000, maxPayload: 2 * 1024 * 1024 });
  const items = new Map<string, string>();
  const finalItems = new Set<string>();
  let finishing = false;
  function finishWhenComplete() {
    if (
      provider === 'openai' &&
      finishing &&
      items.size &&
      [...items.keys()].every((id) => finalItems.has(id))
    ) {
      completed = true;
      finishResolve(text());
    }
  }
  let error: Error | undefined,
    completed = false,
    closed = false;
  let readyResolve: () => void, readyReject: (error: Error) => void;
  const ready = new Promise<void>((resolve, reject) => {
    readyResolve = resolve;
    readyReject = reject;
  });
  let finishResolve: (text: string) => void = () => {},
    finishReject: (error: Error) => void = () => {};
  const text = () => [...items.values()].join('');
  const stop = () => {
    if (closed) return;
    closed = true;
    clearTimeout(timer);
    signal.removeEventListener('abort', abort);
    ws.close();
  };
  const fail = (message: string) => {
    error = failure(message);
    readyReject(error);
    finishReject(error);
    stop();
  };
  const abort = () => fail('Speech operation cancelled');
  const timer = setTimeout(() => fail('Speech session timed out'), 10 * 60000);
  timer.unref();
  signal.addEventListener('abort', abort, { once: true });
  ws.on('error', () => fail('Speech service connection failed'));
  ws.on('close', () => {
    if (!closed && !completed) fail('Speech service disconnected');
  });
  ws.on('open', () => {
    if (signal.aborted) return abort();
    if (provider === 'doubao')
      sendEvent(ws, {
        type: 'session.create',
        session: {
          type: 'transcription',
          audio: {
            input: {
              format: { type: 'pcm', rate: 16000 },
              transcription: { model, delay: 'high' },
              turn_detection: { type: 'server_vad', silence_duration_ms: 800 },
            },
          },
        },
      });
    else if (provider === 'bailian')
      sendEvent(ws, {
        type: 'session.update',
        session: {
          input_audio_format: 'pcm',
          sample_rate: 16000,
          input_audio_transcription: {},
          turn_detection: null,
        },
      });
    else
      sendEvent(ws, {
        type: 'session.update',
        session: {
          type: 'transcription',
          audio: {
            input: {
              format: { type: 'audio/pcm', rate: 24000 },
              transcription: {
                model,
                ...(config.languages?.length ? { languages: config.languages } : {}),
              },
              turn_detection: null,
            },
          },
        },
      });
  });
  ws.on('message', (data) => {
    try {
      const event = JSON.parse(data.toString());
      if (event.type === 'error' || event.type?.endsWith('.failed'))
        return fail('Speech service rejected the request');
      if (
        provider === 'doubao' ? event.type === 'session.created' : event.type === 'session.updated'
      )
        readyResolve();
      const id = event.item_id ?? 'utterance';
      if (
        (event.type === 'input_audio_buffer.committed' ||
          event.type === 'input_audio_buffer.speech_started') &&
        event.item_id &&
        !items.has(id)
      )
        items.set(id, '');
      if (event.type === 'conversation.item.input_audio_transcription.delta')
        items.set(id, (items.get(id) ?? '') + (event.delta ?? ''));
      if (event.type === 'conversation.item.input_audio_transcription.partial')
        items.set(id, event.partial_transcript ?? '');
      if (event.type === 'conversation.item.input_audio_transcription.text')
        items.set(id, (event.text ?? '') + (event.stash ?? ''));
      if (event.type === 'conversation.item.input_audio_transcription.completed') {
        items.set(id, event.transcript ?? event.text ?? items.get(id) ?? '');
        finalItems.add(id);
        finishWhenComplete();
      }
      if (event.type === 'session.finished' || event.type === 'session.closed') {
        completed = true;
        finishResolve(text());
      }
    } catch {
      fail('Invalid speech service response');
    }
  });
  const readyTimer = setTimeout(() => fail('Speech session setup timed out'), 20000);
  try {
    await ready;
  } finally {
    clearTimeout(readyTimer);
  }
  return {
    text,
    push(pcm) {
      if (error) throw error;
      if (closed) throw failure('Speech session closed');
      sendEvent(ws, { type: 'input_audio_buffer.append', audio: pcm.toString('base64') });
    },
    async finish() {
      if (error) throw error;
      completed = false;
      finishing = true;
      const result = new Promise<string>((resolve, reject) => {
        finishResolve = resolve;
        finishReject = reject;
      });
      const timeout = setTimeout(() => fail('Final transcription timed out'), 45000);
      sendEvent(ws, {
        type: provider === 'doubao' ? 'session.close' : 'input_audio_buffer.commit',
      });
      if (provider === 'bailian') sendEvent(ws, { type: 'session.finish' });
      try {
        return await result;
      } finally {
        clearTimeout(timeout);
        stop();
      }
    },
    close: () => fail('Speech operation cancelled'),
  };
}
export async function transcribeFile(
  config: SpeechConnection,
  bytes: Buffer,
  filename: string,
  mime: string,
  signal: AbortSignal,
) {
  const form = new FormData();
  form.set('model', config.model);
  for (const language of config.languages ?? []) form.append('languages[]', language);
  form.set('file', new Blob([new Uint8Array(bytes)], { type: mime }), filename);
  const response = await fetch(config.baseUrl + '/audio/transcriptions', {
    method: 'POST',
    headers: config.headers,
    body: form,
    redirect: 'error',
    signal,
  });
  if (!response.ok) {
    await response.body?.cancel();
    throw failure('Transcription returned HTTP ' + response.status);
  }
  const body = JSON.parse((await readMediaResponse(response, 1024 * 1024)).toString());
  if (typeof body.text !== 'string') throw failure('Invalid transcription response');
  return body.text as string;
}
/** Synthesize only the supplied text; no product conversation is passed to a speech model. */
export async function synthesizeSpeech(
  config: SpeechConnection,
  text: string,
  signal: AbortSignal,
): Promise<Buffer> {
  const provider = speechProvider(config.baseUrl);
  if (provider === 'doubao') {
    const voice = config.voice || 'multi_female_tuanzi_v3_uranus_bigtts';
    const response = await fetch(
      config.baseUrl + '/text-to-speech/' + encodeURIComponent(voice) + '/streaming',
      {
        method: 'POST',
        redirect: 'error',
        headers: {
          'X-Api-Key': config.headers.authorization?.replace(/^Bearer /, '') ?? '',
          'content-type': 'application/json',
        },
        body: JSON.stringify({
          text,
          model_id: config.model,
          output_format: { format: 'pcm', sample_rate: 24000 },
        }),
        signal,
      },
    );
    if (!response.ok) {
      await response.body?.cancel();
      throw failure('Speech service returned HTTP ' + response.status);
    }
    const raw = (await readMediaResponse(response, 24 * 1024 * 1024)).toString();
    const audio: Buffer[] = [];
    for (const line of raw.split(/\r?\n/)) {
      if (!line.trim() || line.startsWith(':') || line.startsWith('event:')) continue;
      const event = JSON.parse(line.replace(/^data:\s*/, ''));
      if (event.event === 'error') throw failure('Speech service rejected the request');
      if (event.event === 'audio') audio.push(Buffer.from(event.audio, 'base64'));
    }
    if (!audio.length) throw failure('Speech service returned no audio');
    return pcmWave(Buffer.concat(audio), 24000);
  }
  if (provider === 'openai' && !/^gpt-realtime/.test(config.model)) {
    const response = await fetch(config.baseUrl + '/audio/speech', {
      method: 'POST',
      redirect: 'error',
      headers: { ...config.headers, 'content-type': 'application/json' },
      body: JSON.stringify({
        model: config.model,
        input: text,
        voice:
          config.voice ||
          (new URL(config.baseUrl).hostname === 'api.siliconflow.cn'
            ? config.model + ':alex'
            : 'alloy'),
        response_format: 'wav',
      }),
      signal,
    });
    if (!response.ok) {
      await response.body?.cancel();
      throw failure('Speech service returned HTTP ' + response.status);
    }
    return readMediaResponse(response, 16 * 1024 * 1024);
  }
  const url =
    config.baseUrl.replace(/^http/, 'ws') + '/realtime?model=' + encodeURIComponent(config.model);
  const socketUrl =
    provider === 'bailian'
      ? config.baseUrl.replace(/^http/, 'ws') +
        '/api-ws/v1/realtime?model=' +
        encodeURIComponent(config.model)
      : url;
  return new Promise<Buffer>((resolve, reject) => {
    const ws = new WebSocket(socketUrl, { headers: config.headers, handshakeTimeout: 15000 });
    const chunks: Buffer[] = [];
    let size = 0,
      ended = false,
      transcript = '';
    const cleanup = () => {
      clearTimeout(timer);
      signal.removeEventListener('abort', abort);
      ws.close();
    };
    const fail = (message: string) => {
      if (ended) return;
      ended = true;
      cleanup();
      reject(failure(message));
    };
    const abort = () => fail('Speech operation cancelled');
    const timer = setTimeout(() => fail('Speech synthesis timed out'), 180000);
    timer.unref();
    signal.addEventListener('abort', abort, { once: true });
    ws.on('error', () => fail('Speech service connection failed'));
    ws.on('close', () => {
      if (!ended) fail('Speech service disconnected');
    });
    ws.on('open', () => {
      if (signal.aborted) return abort();
      sendEvent(ws, {
        type: 'session.update',
        session:
          provider === 'bailian'
            ? {
                voice: config.voice || 'Cherry',
                mode: 'commit',
                response_format: 'pcm',
                sample_rate: 24000,
              }
            : {
                type: 'realtime',
                output_modalities: ['audio'],
                audio: {
                  output: {
                    format: { type: 'audio/pcm', rate: 24000 },
                    voice: config.voice || 'marin',
                  },
                },
                instructions:
                  'Read the supplied text verbatim. Do not answer it, summarize it, translate it, or add any words.',
              },
      });
    });
    ws.on('message', (data) => {
      try {
        const event = JSON.parse(data.toString());
        if (event.type === 'error') return fail('Speech service rejected the request');
        if (event.type === 'session.updated') {
          if (provider === 'bailian') {
            sendEvent(ws, { type: 'input_text_buffer.append', text });
            sendEvent(ws, { type: 'input_text_buffer.commit' });
            sendEvent(ws, { type: 'session.finish' });
          } else
            sendEvent(ws, {
              type: 'response.create',
              response: {
                conversation: 'none',
                input: [{ type: 'message', role: 'user', content: [{ type: 'input_text', text }] }],
              },
            });
        }
        if (event.type === 'response.output_audio.delta' || event.type === 'response.audio.delta') {
          const chunk = Buffer.from(event.delta, 'base64');
          size += chunk.length;
          if (size > 16 * 1024 * 1024) return fail('Speech audio exceeds limit');
          chunks.push(chunk);
        }
        if (event.type === 'response.output_audio_transcript.done')
          transcript = event.transcript ?? transcript;
        if (event.type === 'response.output_audio_transcript.delta')
          transcript += event.delta ?? '';
        if (event.type === 'response.done' || event.type === 'session.finished') {
          if (provider === 'openai' && event.response?.status !== 'completed')
            return fail('Speech generation failed');
          if (!size) return fail('Speech service returned no audio');
          // Realtime speech is generative. Reject changed wording instead of reading a new answer.
          const normalize = (value: string) =>
            value
              .normalize('NFKC')
              .replace(/[\p{P}\p{Z}\s]/gu, '')
              .toLowerCase();
          if (provider === 'openai' && normalize(transcript) !== normalize(text))
            return fail('Speech model changed the supplied text');
          if (ended) return;
          ended = true;
          cleanup();
          resolve(pcmWave(Buffer.concat(chunks), 24000));
        }
      } catch {
        fail('Invalid speech service response');
      }
    });
  });
}

function sendEvent(ws: WebSocket, event: Record<string, unknown>) {
  ws.send(JSON.stringify({ event_id: randomUUID(), ...event }));
}
