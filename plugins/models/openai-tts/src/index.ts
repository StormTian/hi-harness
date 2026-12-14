import { randomUUID } from 'node:crypto';
import { join } from 'node:path';
import { z } from 'zod';
import { ApplicationError } from '@hi-harness/contracts';
import { createPrivateFile, removePrivateFile } from '@hi-harness/fs';
import {
  synthesizeSpeech,
  registerSpeechOutput,
  registerMediaModelSettings,
  type PluginDefinition,
} from '@hi-harness/plugin-sdk';

const input = z.strictObject({
  text: z.string().trim().min(1).max(4096),
  voice: z.string().trim().min(1).max(100).optional(),
});
function readWave(bytes: Buffer) {
  if (
    bytes.length <= 44 ||
    bytes.toString('ascii', 0, 4) !== 'RIFF' ||
    bytes.toString('ascii', 8, 12) !== 'WAVE'
  )
    throw new ApplicationError('unavailable', 'Speech service did not return WAV audio');
  return bytes;
}
export const audioPlugin: PluginDefinition = {
  manifest: {
    id: 'openai-tts',
    kind: 'extension',
    version: '1.0.0',
    contractVersion: 1,
    implementation: 'implemented',
    name: '回答朗读',
    description: '使用配置的语音供应商朗读回答。',
    localization: {
      defaultLocale: 'zh-CN',
      translations: {
        en: {
          name: 'Read answers aloud',
          description: 'Read answers aloud with the configured speech provider.',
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
      /(?:^tts(?:-|$)|^gpt-.*-tts(?:-|$)|^gpt-realtime-2\.1-mini$|CosyVoice2)/i,
      'tts',
    );
    registerSpeechOutput(api, settings);
    api.tools.register(
      {
        name: 'read_aloud',
        description:
          'Read text aloud using the configured speech model. Pass the text verbatim (up to 4096 characters) and optionally a provider voice ID. Deliver the returned WAV path with request_output (artifacts, type=audio).',
        inputSchema: {
          type: 'object',
          properties: { text: { type: 'string', maxLength: 4096 }, voice: { type: 'string' } },
          required: ['text'],
          additionalProperties: false,
        },
      },
      async (call) => {
        const parsed = input.safeParse(call.input);
        const root = call.origin?.artifactRoot;
        if (!parsed.success || !root)
          throw new ApplicationError(
            'invalid_request',
            'A managed workspace and text of 1–4096 characters are required',
          );
        const config = await settings.connection();
        const bytes = readWave(
          await synthesizeSpeech(
            { ...config, voice: parsed.data.voice ?? config.voice },
            parsed.data.text,
            AbortSignal.any([api.signal, AbortSignal.timeout(180000)]),
          ),
        );
        const path = join(root, 'speech-' + randomUUID() + '.wav');
        const file = await createPrivateFile(path);
        try {
          try {
            await file.writeFile(bytes);
          } finally {
            await file.close();
          }
        } catch (error) {
          await removePrivateFile(path);
          throw error;
        }
        return { path };
      },
      settings.available,
    );
  },
};
