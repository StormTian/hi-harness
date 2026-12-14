import { z } from 'zod';
import type { DecisionProvider } from '@hi-harness/contracts';
import {
  createDecisionHttpClient,
  decisionHttpFields,
  type DecisionProviderPlugin,
} from '@hi-harness/plugin-sdk';
import { createOpenAiChoiceProvider } from '@hi-harness/openai-decisions-client';

const configSchema = z.strictObject({
  ...decisionHttpFields,
  endpoint: z.url().default('https://api.openai.com/v1/decisions'),
  model: z.literal('gpt-6-luna').default('gpt-6-luna'),
});
export function createOpenAiDecisionProvider(
  config: z.input<typeof configSchema>,
): DecisionProvider {
  const parsed = configSchema.parse(config);
  const rawPost = createDecisionHttpClient(
    parsed,
    parsed.token ? { Authorization: `Bearer ${parsed.token}` } : {},
  );
  return createOpenAiChoiceProvider(parsed.model, rawPost);
}

export const decisionPlugin: DecisionProviderPlugin = {
  manifest: {
    id: 'openai-decisions',
    name: 'OpenAI Decisions',
    description: '使用 GPT 判断事件应立即处理、继续等待或仅记录。',
    kind: 'decision',
    localization: {
      defaultLocale: 'zh-CN',
      translations: {
        en: {
          name: 'OpenAI Decisions',
          description: 'Use GPT to decide whether to act on an event now, wait, or keep a record.',
        },
      },
    },
    version: '0.0.0',
    contractVersion: 1,
    implementation: 'implemented',
  },
  desktop: {
    label: 'OpenAI Decisions',
    description: '使用 OpenAI 专用判断接口。',
    authentication: 'token',
    defaultModel: 'gpt-6-luna',
    defaultEndpoint: 'https://api.openai.com/v1/decisions',
  },
  parseConfig(value) {
    const result = configSchema.safeParse(value);
    if (!result.success) throw new Error('Invalid OpenAI Decisions configuration');
    return result.data;
  },
  create: (config) => createOpenAiDecisionProvider(configSchema.parse(config)),
};
