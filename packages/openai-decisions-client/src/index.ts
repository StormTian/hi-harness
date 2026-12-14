import { z } from 'zod';
import {
  DecisionProviderError,
  DecisionTagSchema,
  type DecisionProvider,
  type DecisionRequestRecorder,
} from '@hi-harness/contracts';
import { captureModelResponse } from '@hi-harness/model-usage';
import { renderDecisionChoices } from '@hi-harness/prompts';
import { boundedDecisionRequest } from '@hi-harness/plugin-sdk';

const responseSchema = z.object({
  answers: z.array(
    z.object({ type: z.literal('choice'), name: z.string(), choice: DecisionTagSchema }),
  ),
});

export function createOpenAiChoiceProvider(
  model: string,
  send: (body: unknown, recordRequest?: DecisionRequestRecorder) => Promise<unknown>,
): DecisionProvider {
  const post: typeof send = async (...args) => {
    const response = await send(...args);
    captureModelResponse('responses', model, response);
    return response;
  };
  return {
    supportsMemoryQuestion: true,
    async evaluate(context, _invocation, recordRequest) {
      const count = context.questions.length + (context.memoryQuestions?.length ?? 0);
      if (count > 400) throw new DecisionProviderError('input_too_large');
      if (!count) return {};
      const questions = (
        await renderDecisionChoices(
          context.questions,
          context.memoryQuestions,
          context.memoryCriteria,
        )
      ).map(({ id, instructions, criteria }) => ({
        type: 'choice' as const,
        name: id,
        instructions,
        choices: Object.entries(criteria).map(([value, description]) => ({ value, description })),
      }));
      const body = boundedDecisionRequest(context.state, questions, (input, questions) => ({
        model,
        input,
        questions,
      }));
      const result = responseSchema.safeParse(await post(body, recordRequest));
      if (!result.success) throw new DecisionProviderError('invalid_response');
      const expected = new Map(questions.map((q) => [q.name, q.choices]));
      const answers: Record<string, 'do' | 'wait' | 'record' | 'trash'> = {};
      for (const answer of result.data.answers) {
        if (!expected.get(answer.name)?.some(({ value }) => value === answer.choice))
          throw new DecisionProviderError('invalid_response');
        expected.delete(answer.name);
        answers[answer.name] = answer.choice;
      }
      if (expected.size) throw new DecisionProviderError('invalid_response');
      return answers;
    },
  };
}
