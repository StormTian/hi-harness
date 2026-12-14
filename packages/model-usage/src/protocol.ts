import { AsyncLocalStorage } from 'node:async_hooks';
import type { ModelTokenUsage, PromptCaptureSource } from '@hi-harness/contracts';

export const usageCapture = new AsyncLocalStorage<{
  model?: string;
  provider?: string;
  usage?: ModelTokenUsage;
  modelOutput?: string;
  prompt?: {
    source: PromptCaptureSource;
    capturedAt: string;
    content: () => Record<string, string>;
  };
}>();
const object = (v: unknown): Record<string, unknown> =>
  v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : {};
const count = (v: unknown): number | undefined =>
  typeof v === 'number' && Number.isSafeInteger(v) && v >= 0 ? v : undefined;
export type UsageProtocol = 'openai' | 'responses' | 'anthropic' | 'google' | 'embeddings';

/** Protocol normalization only. Missing cache fields stay missing, including on compatible APIs. */
export function parseModelUsage(
  protocol: UsageProtocol,
  response: unknown,
): ModelTokenUsage | undefined {
  const envelope = object(response);
  const raw = object(protocol === 'google' ? envelope.usageMetadata : envelope.usage);
  let input: number | undefined,
    output: number | undefined,
    cached: number | undefined,
    written: number | undefined,
    reasoning: number | undefined;
  if (protocol === 'anthropic') {
    const uncached = count(raw.input_tokens);
    cached = count(raw.cache_read_input_tokens);
    written = count(raw.cache_creation_input_tokens);
    // Anthropic input_tokens excludes cache reads and writes, unlike OpenAI.
    input = uncached === undefined ? undefined : uncached + (cached ?? 0) + (written ?? 0);
    output = count(raw.output_tokens);
  } else if (protocol === 'google') {
    input = count(raw.promptTokenCount);
    cached = count(raw.cachedContentTokenCount);
    reasoning = count(raw.thoughtsTokenCount);
    const candidates = count(raw.candidatesTokenCount);
    output = candidates === undefined ? undefined : candidates + (reasoning ?? 0);
  } else {
    const responses = protocol === 'responses';
    input = count(raw[responses ? 'input_tokens' : 'prompt_tokens']);
    output =
      protocol === 'embeddings' ? 0 : count(raw[responses ? 'output_tokens' : 'completion_tokens']);
    const details = object(raw[responses ? 'input_tokens_details' : 'prompt_tokens_details']);
    cached = count(details.cached_tokens);
    written = count(details.cache_write_tokens);
    reasoning = count(
      object(raw[responses ? 'output_tokens_details' : 'completion_tokens_details'])
        .reasoning_tokens,
    );
  }
  if (input === undefined || output === undefined || !Number.isSafeInteger(input + output)) return;
  if (
    (cached !== undefined && cached > input) ||
    (written !== undefined && written > input) ||
    (reasoning !== undefined && reasoning > output)
  )
    return;
  return {
    inputTokens: input,
    outputTokens: output,
    ...(cached === undefined ? {} : { cachedInputTokens: cached }),
    ...(written === undefined ? {} : { cacheWriteTokens: written }),
    ...(reasoning === undefined ? {} : { reasoningOutputTokens: reasoning }),
  };
}

/** The active observer is async-local: concurrent accounts/models cannot share attribution. */
export function captureModelResponse(
  protocol: UsageProtocol,
  model: string,
  response: unknown,
  provider?: string,
): void {
  const capture = usageCapture.getStore();
  if (!capture) return;
  capture.model = model;
  if (provider) capture.provider = provider;
  const usage = parseModelUsage(protocol, response);
  if (usage) capture.usage = usage;
}
export function captureTokenUsage(usage: ModelTokenUsage, model?: string, provider?: string): void {
  const capture = usageCapture.getStore();
  if (capture) {
    capture.usage = usage;
    if (model) capture.model = model;
    if (provider) capture.provider = provider;
  }
}

/** Keep prompt-bearing body fields in request order. Headers never enter this path. */
export function modelPromptFields(body: unknown): Record<string, unknown> {
  return Object.fromEntries(
    Object.entries(object(body)).filter(
      ([key, value]) =>
        value !== undefined &&
        [
          'instructions',
          'system',
          'system_instruction',
          'systemInstruction',
          'messages',
          'input',
          'contents',
          'tools',
          'state',
          'questions',
          'prompt',
          'response_format',
          'tool_choice',
          'toolConfig',
          'previous_response_id',
          'conversation',
        ].includes(key),
    ),
  );
}

export function captureModelPrompt(body: unknown): void {
  const capture = usageCapture.getStore();
  if (!capture) return;
  capture.prompt = {
    source: 'model_request',
    capturedAt: new Date().toISOString(),
    content: () =>
      Object.fromEntries(
        Object.entries(modelPromptFields(body)).map(([key, value]) => [
          key,
          typeof value === 'string' ? value : JSON.stringify(value),
        ]),
      ),
  };
}

/** Attach the response text returned to the caller before business parsing or validation. */
export function captureModelOutput(text: string): void {
  const capture = usageCapture.getStore();
  if (capture) capture.modelOutput = text;
}

export function captureHarnessPrompt(instruction: string): void {
  const capture = usageCapture.getStore();
  if (capture)
    capture.prompt = {
      source: 'hh_input',
      capturedAt: new Date().toISOString(),
      content: () => ({ instruction }),
    };
}
