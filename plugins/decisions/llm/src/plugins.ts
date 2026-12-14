import { z } from 'zod';
import { decisionHttpFields, type DecisionProviderPlugin } from '@hi-harness/plugin-sdk';
import { createOpenAiCompatibleDecisionProvider } from './openai-compatible.js';
import { createAnthropicDecisionProvider } from './anthropic.js';

const schema = z.strictObject({
  ...decisionHttpFields,
  model: z.string().refine((value) => value.trim().length > 0),
  maxOutputTokens: z.number().int().positive().optional(),
});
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
      id: 'openai-compatible',
      name: 'OpenAI Chat Completions',
      description:
        '使用支持 OpenAI 兼容接口的模型，判断通知、邮件等事件应立即处理、继续等待或仅记录。',
      kind: 'decision',
      localization: {
        defaultLocale: 'zh-CN',
        translations: {
          en: {
            name: 'OpenAI Chat Completions',
            description:
              'Use an OpenAI-compatible model to decide whether to act on notifications and email now, wait, or keep a record.',
          },
        },
      },
      version: '0.0.0',
      contractVersion: 1,
      implementation: 'implemented',
    },
    parseConfig,
    desktop: {
      label: 'OpenAI Chat Completions',
      description: '适用于支持 Chat Completions 接口的自定义模型服务。',
      authentication: 'token',
      defaultModel: '',
    },
    create: (config) => createOpenAiCompatibleDecisionProvider(schema.parse(config)),
  },
  {
    manifest: {
      id: 'anthropic',
      name: 'Anthropic Messages',
      description:
        '通过 Anthropic Messages 接口调用模型，判断通知、邮件等事件应立即处理、继续等待或仅记录。',
      kind: 'decision',
      localization: {
        defaultLocale: 'zh-CN',
        translations: {
          en: {
            name: 'Anthropic Messages',
            description:
              'Use the Anthropic Messages API to decide whether to act on notifications and email now, wait, or keep a record.',
          },
        },
      },
      version: '0.0.0',
      contractVersion: 1,
      implementation: 'implemented',
    },
    parseConfig,
    desktop: {
      label: 'Anthropic Messages',
      description: '通过 Anthropic Messages 接口判断消息与目标的关联。',
      authentication: 'token',
      defaultModel: '',
    },
    create: (config) => createAnthropicDecisionProvider(schema.parse(config)),
  },
];
