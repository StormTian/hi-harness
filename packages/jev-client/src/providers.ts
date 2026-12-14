import { captureModelResponse } from '@hi-harness/model-usage';
import { z } from 'zod';
import {
  DecisionTagSchema,
  DecisionProviderError,
  type DecisionProvider,
} from '@hi-harness/contracts';
import { boundedDecisionRequest, createDecisionHttpClient } from '@hi-harness/plugin-sdk';
import { renderDecisionChoices } from '@hi-harness/prompts';
import type { JevChoiceInput, JevConfig } from './api.js';

export type * from './api.js';

const MAX_JEV_REQUEST_CHARS = 60_000;

const answersSchema = z.record(
  z.string(),
  z.object({ type: z.literal('choice'), choice: DecisionTagSchema }),
);
const systemOneSchema = z.object({ answers: answersSchema });
const chatSchema = z.object({
  choices: z
    .array(
      z.object({
        finish_reason: z.literal('stop'),
        message: z.object({ content: z.string(), refusal: z.null().optional() }),
      }),
    )
    .length(1),
});

type ChoiceQuestion = Awaited<ReturnType<typeof renderDecisionChoices>>[number];

function wireQuestions(questions: readonly ChoiceQuestion[]) {
  return Object.fromEntries(
    questions.map(({ id, instructions, criteria }) => [
      id,
      { type: 'choice', instructions, criteria },
    ]),
  );
}

function tagsFrom(questions: readonly ChoiceQuestion[], answers: z.infer<typeof answersSchema>) {
  if (
    Object.keys(answers).length !== questions.length ||
    questions.some(
      ({ id, criteria }) =>
        !Object.hasOwn(answers, id) || !Object.hasOwn(criteria, answers[id]!.choice),
    )
  )
    throw new DecisionProviderError('invalid_response');
  return Object.fromEntries(Object.entries(answers).map(([id, answer]) => [id, answer.choice]));
}

export function createJevDecisionProvider(config: JevConfig): DecisionProvider {
  const rawPost = createDecisionHttpClient(
    config,
    config.token ? { Authorization: `Bearer ${config.token}` } : {},
  );
  const post: typeof rawPost = async (...args) => {
    const response = await rawPost(...args);
    captureModelResponse('openai', config.model ?? 'jev', response);
    return response;
  };
  return {
    supportsMemoryQuestion: true,
    async evaluate(context, _invocation, recordRequest) {
      const questions = await renderDecisionChoices(
        context.questions,
        context.memoryQuestions,
        context.memoryCriteria,
      );
      const parsed = systemOneSchema.safeParse(
        await post(
          boundedDecisionRequest(context.state, questions, (state, questions) => ({
            model: config.model ?? 'jev-latest',
            state,
            questions: wireQuestions(questions),
          })),
          recordRequest,
        ),
      );
      if (!parsed.success) throw new DecisionProviderError('invalid_response');
      return tagsFrom(questions, parsed.data.answers);
    },
  };
}

/** Chat Completions with the JEV questions extension, not ordinary LLM JSON mode. */
export function createJevChatCompletionsDecisionProvider(config: JevConfig): DecisionProvider {
  const rawPost = createDecisionHttpClient(
    config,
    config.token ? { Authorization: `Bearer ${config.token}` } : {},
  );
  const post: typeof rawPost = async (...args) => {
    const response = await rawPost(...args);
    captureModelResponse('openai', config.model ?? 'jev', response);
    return response;
  };
  return {
    supportsMemoryQuestion: true,
    async evaluate(context, _invocation, recordRequest) {
      const questions = await renderDecisionChoices(
        context.questions,
        context.memoryQuestions,
        context.memoryCriteria,
      );
      const envelope = chatSchema.safeParse(
        await post(
          boundedDecisionRequest(context.state, questions, (state, questions) => ({
            model: config.model ?? 'jev',
            stream: false,
            messages: [{ role: 'user', content: state }],
            response_format: { type: 'questions', questions: wireQuestions(questions) },
          })),
          recordRequest,
        ),
      );
      if (!envelope.success) throw new DecisionProviderError('invalid_response');
      let value: unknown;
      try {
        value = JSON.parse(envelope.data.choices[0]!.message.content);
      } catch {
        throw new DecisionProviderError('invalid_response');
      }
      const parsed = answersSchema.safeParse(value);
      if (!parsed.success) throw new DecisionProviderError('invalid_response');
      return tagsFrom(questions, parsed.data);
    },
  };
}

const choiceAnswersSchema = z.record(
  z.string(),
  z.object({
    type: z.literal('choice'),
    choice: z.string(),
    confidence: z.number().optional(),
    probabilities: z.record(z.string(), z.number()).optional(),
  }),
);
export type JevChoiceAnswers = z.infer<typeof choiceAnswersSchema>;

function jevChoiceBody(model: string | undefined, input: JevChoiceInput) {
  const questions = Object.fromEntries(
    Object.entries(input.questions).map(([id, question]) => [id, { type: 'choice', ...question }]),
  );
  return {
    model: model ?? 'jev',
    stream: false,
    messages: [{ role: 'user', content: input.state }],
    response_format: { type: 'questions', questions },
  };
}

/** Check the same serialized body used to send the caller-defined choices. */
export function fitsJevChoices(model: string | undefined, input: JevChoiceInput): boolean {
  return JSON.stringify(jevChoiceBody(model, input)).length <= MAX_JEV_REQUEST_CHARS;
}

/**
 * Caller-defined choice questions over one shared state, through the Chat Completions questions
 * extension. Unlike Decision, the state is never trimmed: dropping material would leave questions
 * about candidates the model never saw, so an over-budget request is refused instead.
 */
export async function requestJevChoices(
  config: JevConfig,
  input: JevChoiceInput,
): Promise<JevChoiceAnswers> {
  const post = createDecisionHttpClient(
    config,
    config.token ? { Authorization: `Bearer ${config.token}` } : {},
  );
  const body = jevChoiceBody(config.model, input);
  if (JSON.stringify(body).length > MAX_JEV_REQUEST_CHARS)
    throw new DecisionProviderError('input_too_large');
  const response = await post(body);
  captureModelResponse('openai', config.model ?? 'jev', response);
  const envelope = chatSchema.safeParse(response);
  if (!envelope.success) throw new DecisionProviderError('invalid_response');
  let value: unknown;
  try {
    value = JSON.parse(envelope.data.choices[0]!.message.content);
  } catch {
    throw new DecisionProviderError('invalid_response');
  }
  const answers = choiceAnswersSchema.safeParse(value);
  if (
    !answers.success ||
    Object.keys(input.questions).some(
      (id) =>
        !answers.data[id] || !Object.hasOwn(input.questions[id]!.criteria, answers.data[id].choice),
    )
  )
    throw new DecisionProviderError('invalid_response');
  return answers.data;
}
