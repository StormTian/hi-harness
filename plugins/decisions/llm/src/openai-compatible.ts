import { captureModelResponse } from '@hi-harness/model-usage';
import { z } from 'zod';
import {
  DecisionAnswersSchema,
  DecisionProviderError,
  type DecisionProvider,
} from '@hi-harness/contracts';
import { createDecisionHttpClient } from '@hi-harness/plugin-sdk';
import { createPromptService } from '@hi-harness/prompts';
import type { LlmDecisionConfig } from './api.js';

const responseSchema = z.object({
  choices: z
    .array(
      z.object({
        finish_reason: z.literal('stop'),
        message: z.object({ content: z.string(), refusal: z.null().optional() }),
      }),
    )
    .length(1),
});

export function createOpenAiCompatibleDecisionProvider(
  config: LlmDecisionConfig,
): DecisionProvider {
  const rawPost = createDecisionHttpClient(
    config,
    config.token ? { Authorization: `Bearer ${config.token}` } : {},
  );
  const prompts = createPromptService();
  const post: typeof rawPost = async (...args) => {
    const response = await rawPost(...args);
    captureModelResponse('openai', config.model, response);
    return response;
  };
  return {
    async evaluate(context, _invocation, recordRequest) {
      if (context.questions.length && context.memoryQuestions?.length)
        throw new DecisionProviderError('invalid_response');
      const memoryOnly = Boolean(context.memoryQuestions?.length);
      const criteria = await prompts.render({
        id: 'decision.criteria',
        version: memoryOnly ? '1.3.0' : '1.0.0',
        variables: {},
      });
      const prompt = await prompts.render({
        id: memoryOnly ? 'decision.memory-answers' : 'decision.answers',
        version: memoryOnly ? '1.0.0' : '1.1.0',
        variables: {
          criteria:
            memoryOnly && context.memoryCriteria
              ? JSON.stringify(context.memoryCriteria)
              : memoryOnly
                ? JSON.stringify(
                    Object.fromEntries(
                      Object.entries(JSON.parse(criteria.text)).filter(
                        ([tag]) => tag === 'record' || tag === 'trash',
                      ),
                    ),
                  )
                : criteria.text,
        },
      });
      const parsed = responseSchema.safeParse(
        await post(
          {
            model: config.model,
            stream: false,
            messages: [
              { role: 'system', content: prompt.text },
              { role: 'user', content: JSON.stringify(context) },
            ],
            response_format: { type: 'json_object' },
            max_tokens: config.maxOutputTokens ?? 4096,
          },
          recordRequest,
        ),
      );
      if (!parsed.success) throw new DecisionProviderError('invalid_response');
      let value: unknown;
      try {
        value = JSON.parse(parsed.data.choices[0]!.message.content);
      } catch {
        throw new DecisionProviderError('invalid_response');
      }
      const answers = DecisionAnswersSchema.safeParse(value);
      if (!answers.success) throw new DecisionProviderError('invalid_response');
      return answers.data;
    },
  };
}
