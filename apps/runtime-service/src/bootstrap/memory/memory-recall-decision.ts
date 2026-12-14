import { randomUUID } from 'node:crypto';
import {
  DecisionProviderError,
  type DecisionProvider,
  type RequestContext,
} from '@hi-harness/contracts';
import { parseMemoryGenerationOutput } from '@hi-harness/memory/generation';
import { createPromptService } from '@hi-harness/prompts';
import type { ConfiguredRuntimeHost } from '@hi-harness/runtime';
import { z } from 'zod';
import type { MemoryContextAssessor } from './memory-context.js';

export const codexRecallProvider = 'codex-luna';
type AssessRecall = NonNullable<MemoryContextAssessor['assess']>;
type RecallInput = Parameters<AssessRecall>[1];
type RecallRuntime = Pick<ConfiguredRuntimeHost, 'list' | 'nativeInferenceModels' | 'complete'>;
const recallAnswers = z.record(z.string(), z.enum(['record', 'trash']));

export function createChatMemoryAssessor(options: {
  selection(context: RequestContext): Promise<string | null | undefined>;
  runtimes: RecallRuntime | undefined;
  assessConfigured(
    context: RequestContext,
    input: RecallInput,
    selection: string | null,
  ): ReturnType<AssessRecall>;
}): AssessRecall {
  return async (context, input, signal) => {
    const selection = await options.selection(context);
    signal.throwIfAborted();
    if (selection !== undefined && selection !== codexRecallProvider)
      return options.assessConfigured(context, input, selection);

    return assessRecallWithDecision(
      {
        async evaluate({ state, memoryCriteria, memoryQuestions }) {
          if (!options.runtimes) throw new DecisionProviderError('http_error', 503);
          const runtimes = options.runtimes;
          for (const profile of runtimes.list(context)) {
            if (profile.kind !== 'codex') continue;
            signal.throwIfAborted();
            const models = await runtimes
              .nativeInferenceModels(context, profile.profileId)
              .catch(() => []);
            signal.throwIfAborted();
            const luna = models.find(
              (model) =>
                model.source === 'native' &&
                model.available !== false &&
                !model.configurationId &&
                !model.accountProviderId &&
                (!model.provider || model.provider === 'openai') &&
                (model.id === 'gpt-6-luna' || model.id === 'luna'),
            );
            if (!luna) continue;
            const prompt = [
              '按规则为每个候选给出一个 JSON 对象中的键值对：键为候选 id，值只能是 record 或 trash。只输出 JSON。',
              JSON.stringify({
                criteria: memoryCriteria,
                questions: memoryQuestions?.map(({ id, instructions }) => ({ id, instructions })),
              }),
              state,
            ].join('\n');
            let text: string;
            try {
              text = await runtimes.complete(context, profile.profileId, {
                model: luna.id,
                provider: 'openai',
                prompt,
                maxOutputTokens: 512,
                signal,
                namespace: 'memory-recall',
              });
            } catch {
              signal.throwIfAborted();
              throw new DecisionProviderError('connection_error');
            }
            try {
              return recallAnswers.parse(parseMemoryGenerationOutput(text));
            } catch {
              throw new DecisionProviderError('invalid_response');
            }
          }
          throw new DecisionProviderError('http_error', 503);
        },
      },
      context,
      input,
    );
  };
}

export async function assessRecallWithDecision(
  provider: DecisionProvider,
  request: RequestContext,
  input: RecallInput,
): ReturnType<AssessRecall> {
  const prompt = await createPromptService().render({
    id: 'memory.relevance-decision',
    version: '1.1.0',
    variables: {},
  });
  const { instructions, criteria } = JSON.parse(prompt.text) as {
    instructions: string;
    criteria: { record: string; trash: string };
  };
  const memoryQuestions = input.candidates.map(({ id }, index) => ({
    id: `memory-${index}`,
    request_id: id,
    instructions: `${instructions} 候选标识 memory-${index}。`,
  }));
  const state = JSON.stringify({
    query: input.query,
    conversation: input.context,
    candidates: input.candidates.map(({ snippets }, index) => ({
      id: memoryQuestions[index]!.id,
      snippets: snippets.map(({ title, headingPath, content }) => ({
        title,
        headingPath,
        content,
      })),
    })),
  });
  const answers = await provider.evaluate(
    { state, questions: [], memoryQuestions, memoryCriteria: criteria },
    { request, batchId: randomUUID(), sessionId: 'hh-memory-recall' },
  );
  if (
    Object.keys(answers).length !== memoryQuestions.length ||
    memoryQuestions.some(({ id }) => answers[id] !== 'record' && answers[id] !== 'trash')
  )
    throw new DecisionProviderError('invalid_response');
  return memoryQuestions.map(({ id, request_id: candidateId }) => ({
    id: candidateId,
    relevant: answers[id] === 'record',
  }));
}
