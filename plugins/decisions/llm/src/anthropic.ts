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
  stop_reason: z.literal('tool_use'),
  content: z.array(z.object({ type: z.string() }).passthrough()),
});
const toolSchema = z.object({ name: z.literal('submit_decisions'), input: DecisionAnswersSchema });

export function createAnthropicDecisionProvider(config: LlmDecisionConfig): DecisionProvider {
  const rawPost = createDecisionHttpClient(config, {
    'anthropic-version': '2023-06-01',
    ...(config.token ? { 'x-api-key': config.token } : {}),
  });
  const prompts = createPromptService();
  const post: typeof rawPost = async (...args) => {
    const response = await rawPost(...args);
    captureModelResponse('anthropic', config.model, response);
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
            max_tokens: config.maxOutputTokens ?? 4096,
            system: prompt.text,
            messages: [{ role: 'user', content: JSON.stringify(context) }],
            tools: [
              {
                name: 'submit_decisions',
                input_schema: {
                  type: 'object',
                  properties: Object.fromEntries(
                    [...context.questions, ...(context.memoryQuestions ?? [])].map(({ id }) => [
                      id,
                      {
                        type: 'string',
                        enum: memoryOnly ? ['record', 'trash'] : ['do', 'wait', 'record'],
                      },
                    ]),
                  ),
                  required: [...context.questions, ...(context.memoryQuestions ?? [])].map(
                    ({ id }) => id,
                  ),
                  additionalProperties: false,
                },
              },
            ],
            tool_choice: {
              type: 'tool',
              name: 'submit_decisions',
              disable_parallel_tool_use: true,
            },
          },
          recordRequest,
        ),
      );
      if (!parsed.success) throw new DecisionProviderError('invalid_response');
      const tools = parsed.data.content.filter((block) => block.type === 'tool_use');
      if (tools.length !== 1) throw new DecisionProviderError('invalid_response');
      const answer = toolSchema.safeParse(tools[0]);
      if (!answer.success) throw new DecisionProviderError('invalid_response');
      return answer.data.input;
    },
  };
}
