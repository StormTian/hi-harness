import { generateImage } from './provider.js';
import { randomUUID } from 'node:crypto';
import { createPrivateFile, removePrivateFile } from '@hi-harness/fs';
import { join } from 'node:path';
import { z } from 'zod';
import { ApplicationError, type JsonValue } from '@hi-harness/contracts';
import { registerMediaModelSettings, type PluginDefinition } from '@hi-harness/plugin-sdk';

const promptSchema = z.strictObject({ prompt: z.string().trim().min(1).max(32000) });
const invalid = (message: string) => new ApplicationError('invalid_request', message);

export const imagePlugin: PluginDefinition = {
  manifest: {
    id: 'openai-images',
    kind: 'extension',
    version: '1.0.0',
    contractVersion: 1,
    implementation: 'implemented',
    name: 'OpenAI 生图',
    description: '使用独立配置的 OpenAI Images 兼容服务生成图片。',
    localization: {
      defaultLocale: 'zh-CN',
      translations: {
        en: {
          name: 'OpenAI Images',
          description: 'Generate images with a separately configured OpenAI Images endpoint.',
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
      /(?:gpt-image|chatgpt-image|dall-e|qwen-image(?!-edit)|cogview|glm-image|seedream|grok-imagine-image|gemini-.*-image|flux\.)/i,
      'image',
    );
    api.tools.register(
      {
        name: 'generate_image',
        description:
          'Use this independently configured image provider for image requests by default. If the user explicitly requests built-in GPT image generation, use the native image tool when available. Use the returned absolute path with request_output (content.type=artifacts, artifact type=image) to deliver the image to the user.',
        inputSchema: {
          type: 'object',
          properties: {
            prompt: { type: 'string', description: 'Visual description of the requested image' },
          },
          required: ['prompt'],
          additionalProperties: false,
        },
      },
      async (call): Promise<JsonValue> => {
        const root = call.origin?.artifactRoot;
        if (!root) throw invalid('A managed workspace is required');
        const parsed = promptSchema.safeParse(call.input);
        if (!parsed.success) throw invalid('Invalid image prompt');
        const config = await settings.connection();
        let image;
        try {
          image = await generateImage(
            config,
            parsed.data.prompt,
            AbortSignal.any([api.signal, AbortSignal.timeout(180000)]),
          );
        } catch (error) {
          if (error instanceof ApplicationError) throw error;
          throw new ApplicationError(
            'unavailable',
            'Image provider did not return a supported image',
          );
        }
        const path = join(root, 'image-' + randomUUID() + '.' + image.extension);
        const file = await createPrivateFile(path);
        try {
          try {
            await file.writeFile(image.bytes);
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
