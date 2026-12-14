import { basename, extname, isAbsolute, relative, sep } from 'node:path';
import { z } from 'zod';
import { ApplicationError } from '@hi-harness/contracts';
import { readWorkspaceBytes, WorkspaceReadError } from '@hi-harness/fs';
import {
  readMediaResponse,
  registerSpeechInput,
  speechProvider,
  registerMediaModelSettings,
  type PluginDefinition,
} from '@hi-harness/plugin-sdk';

const formats: Record<string, string> = {
  '.wav': 'audio/wav',
  '.mp3': 'audio/mpeg',
  '.m4a': 'audio/mp4',
  '.mp4': 'video/mp4',
  '.webm': 'audio/webm',
  '.ogg': 'audio/ogg',
  '.flac': 'audio/flac',
  '.mpga': 'audio/mpeg',
  '.mpeg': 'audio/mpeg',
};
const input = z.strictObject({ path: z.string().min(1).max(8192) });
export const audioPlugin: PluginDefinition = {
  manifest: {
    id: 'openai-asr',
    kind: 'extension',
    version: '1.0.0',
    contractVersion: 1,
    implementation: 'implemented',
    name: '语音转写',
    description: '听写或实时转写到输入框，支持 OpenAI、豆包和阿里云。',
    localization: {
      defaultLocale: 'zh-CN',
      translations: {
        en: {
          name: 'Speech transcription',
          description:
            'Dictate or transcribe live into the composer with OpenAI, Doubao or Bailian.',
        },
      },
    },
    capabilities: [
      'http:register',
      'storage:read',
      'storage:write',
      'secrets:manage',
      'tools:register',
    ],
  },
  async create(api) {
    const settings = registerMediaModelSettings(
      api,
      /(?:whisper|^gpt(?:-.*)?-transcribe(?:-|$)|SenseVoice|TeleSpeechASR)/i,
      'asr',
    );
    registerSpeechInput(api, settings);
    api.tools.register(
      {
        name: 'transcribe_audio',
        description:
          'Transcribe a user-selected audio attachment or a recording in the current workspace. Supply its file path. Returns the spoken text.',
        inputSchema: {
          type: 'object',
          properties: { path: { type: 'string' } },
          required: ['path'],
          additionalProperties: false,
        },
      },
      async (call) => {
        const parsed = input.safeParse(call.input);
        const origin = call.origin;
        if (!parsed.success || !origin?.artifactRoot)
          throw new ApplicationError(
            'invalid_request',
            'A managed workspace and an audio file path are required',
          );
        const path = parsed.data.path;
        const type = formats[extname(path).toLowerCase()];
        if (!type)
          throw new ApplicationError('invalid_request', 'Unsupported audio file extension');
        let root = origin.artifactRoot;
        if (origin.attachmentWorkspace && isAbsolute(path)) {
          const parts = relative(origin.attachmentWorkspace, path).split(sep);
          if (
            parts.length === 3 &&
            parts[0] === '.hh-attachments' &&
            z.uuid().safeParse(parts[1]).success
          )
            root = origin.attachmentWorkspace;
        }
        let bytes;
        try {
          bytes = await readWorkspaceBytes(
            root,
            isAbsolute(path) ? relative(root, path) : path,
            25_000_000,
          );
        } catch (error) {
          if (error instanceof WorkspaceReadError)
            throw new ApplicationError('invalid_request', 'Cannot read audio file: ' + error.code);
          throw error;
        }
        if (!bytes.length) throw new ApplicationError('invalid_request', 'Audio file is empty');
        const config = await settings.connection();
        const form = new FormData();
        form.set('model', config.model);
        form.set('file', new Blob([new Uint8Array(bytes)], { type }), basename(path));
        const response = await fetch(config.baseUrl + '/audio/transcriptions', {
          method: 'POST',
          headers: config.headers,
          body: form,
          redirect: 'error',
          signal: AbortSignal.any([api.signal, AbortSignal.timeout(180000)]),
        }).catch(() => {
          throw new ApplicationError('unavailable', 'Transcription service unreachable');
        });
        if (!response.ok) {
          await response.body?.cancel();
          throw new ApplicationError(
            'unavailable',
            'Transcription service returned HTTP ' + response.status,
          );
        }
        const bytesOut = await readMediaResponse(response, 1024 * 1024);
        try {
          return z
            .object({ text: z.string().max(200000) })
            .parse(JSON.parse(bytesOut.toString('utf8')));
        } catch {
          throw new ApplicationError('unavailable', 'Invalid transcription response');
        }
      },
      async () =>
        (await settings.available()) &&
        speechProvider((await settings.connection()).baseUrl) === 'openai',
    );
  },
};
