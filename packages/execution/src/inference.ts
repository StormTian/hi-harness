import {
  ExecutionEventGapError,
  type Harness,
  type RunResult,
  type TokenUsage,
} from '@hi-harness/harness-adapter';

/** One product inference request; connection lifetime remains with Host. */
export async function runHarnessInference(
  sdk: Harness,
  input: {
    prompt: string;
    signal: AbortSignal;
    model?: string;
    provider?: string;
    reasoningEffort?: string;
  },
  onUsage: (usage: TokenUsage) => void,
): Promise<RunResult> {
  const session = await sdk.createConversation({
    ...(input.model
      ? {
          model: {
            id: input.model,
            ...(input.provider ? { provider: input.provider } : {}),
            ...(input.reasoningEffort && { reasoningEffort: input.reasoningEffort }),
          },
        }
      : {}),
    toolNames: [],
  });
  const run = await sdk.startRun(session.id, input.prompt, {
    signal: input.signal,
    authorizeTool: async () => 'deny',
    userInputDeniedReason: 'Independent inference does not accept user input',
  });
  try {
    for await (const event of run.events())
      if (event.type === 'usage.updated') onUsage(event.usage);
  } catch (error) {
    if (!(error instanceof ExecutionEventGapError)) throw error;
    console.warn('Inference usage observation incomplete: execution event gap');
  }
  return await run.result;
}
