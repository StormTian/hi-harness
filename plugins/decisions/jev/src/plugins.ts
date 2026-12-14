import { z } from 'zod';
import { decisionHttpFields, type DecisionProviderPlugin } from '@hi-harness/plugin-sdk';
import {
  createJevDecisionProvider,
  createJevChatCompletionsDecisionProvider,
} from '@hi-harness/jev-client';

const schema = z.strictObject({
  ...decisionHttpFields,
  model: z
    .string()
    .refine((value) => value.trim().length > 0)
    .optional(),
});
function ollamaUrl(endpoint: string, path: string): URL {
  const url = new URL(endpoint);
  if (
    !['http:', 'https:'].includes(url.protocol) ||
    url.username ||
    url.password ||
    url.search ||
    url.hash
  )
    throw new Error('Invalid Ollama service address');
  url.pathname = url.pathname.replace(/\/+$/, '') + '/' + path;
  return url;
}

function parseConfig(value: unknown) {
  const parsed = schema.safeParse(value);
  if (!parsed.success)
    throw new Error(
      'Invalid decision configuration fields: ' +
        [...new Set(parsed.error.issues.map((issue) => String(issue.path[0] ?? 'root')))].join(
          ', ',
        ),
    );
  return parsed.data;
}

export const decisionPlugins: readonly DecisionProviderPlugin[] = [
  {
    manifest: {
      id: 'jev',
      name: 'JEV 判断服务',
      description: '接入 JEV System One 服务，判断通知、邮件等事件应立即处理、继续等待或仅记录。',
      kind: 'decision',
      localization: {
        defaultLocale: 'zh-CN',
        translations: {
          en: {
            name: 'JEV decision service',
            description:
              'Use JEV System One to decide whether to act on notifications and email now, wait, or keep a record.',
          },
        },
      },
      version: '0.0.0',
      contractVersion: 1,
      implementation: 'implemented',
    },
    parseConfig,
    desktop: {
      label: 'JEV System One',
      description: '接入支持 JEV System One 协议的服务。',
      authentication: 'token',
      defaultModel: 'jev-latest',
      modelOptional: true,
    },
    create: (config) => createJevDecisionProvider(schema.parse(config)),
  },
  {
    manifest: {
      id: 'ollama',
      name: 'Ollama',
      kind: 'decision',
      version: '0.0.0',
      contractVersion: 1,
      implementation: 'implemented',
    },
    desktop: {
      label: 'Ollama',
      description: 'Ollama System One',
      authentication: 'none',
      defaultEndpoint: 'http://127.0.0.1:11434',
      defaultModel: '',
    },
    parseConfig,
    async listModels(endpoint) {
      const response = await fetch(ollamaUrl(endpoint, 'api/tags'), {
        signal: AbortSignal.timeout(8000),
        redirect: 'error',
      });
      if (!response.ok) throw new Error('Ollama model discovery failed');
      const catalog = z
        .object({ models: z.array(z.object({ name: z.string().min(1).max(256) })) })
        .parse(await response.json());
      return [...new Set(catalog.models.map((model) => model.name))];
    },
    create(config) {
      const settings = schema.extend({ model: z.string().trim().min(1) }).parse(config);
      return createJevDecisionProvider({
        ...settings,
        endpoint: ollamaUrl(settings.endpoint, 'v1/systemone').href,
      });
    },
  },
  {
    manifest: {
      id: 'jev-chat-completions',
      name: 'JEV Chat Completions 判断服务',
      description:
        '通过 Chat Completions 接口接入 JEV，判断通知、邮件等事件应立即处理、继续等待或仅记录。',
      kind: 'decision',
      localization: {
        defaultLocale: 'zh-CN',
        translations: {
          en: {
            name: 'JEV Chat Completions decision service',
            description:
              'Use JEV through Chat Completions to decide whether to act on notifications and email now, wait, or keep a record.',
          },
        },
      },
      version: '0.0.0',
      contractVersion: 1,
      implementation: 'implemented',
    },
    parseConfig,
    desktop: {
      label: 'JEV Chat Completions',
      description: '接入支持 JEV questions 扩展的 Chat Completions 服务。',
      authentication: 'token',
      defaultModel: 'jev',
      modelOptional: true,
    },
    create: (config) => createJevChatCompletionsDecisionProvider(schema.parse(config)),
  },
];
