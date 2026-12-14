import { captureModelPrompt } from '@hi-harness/model-usage';
import { DecisionProviderError, type DecisionRequestRecorder } from '@hi-harness/contracts';
import type { DecisionHttpConfig } from './api.js';

// Recognize provider codes and the router's explicit context-limit rejection. Never log error bodies,
// which can contain credentials or echoed source content. Some gateways wrap JSON
// errors in detail/error/message strings before returning them to the caller.
function isContextLimit(value: unknown): boolean {
  for (let depth = 0; depth < 6; depth++) {
    if (typeof value === 'string') {
      try {
        value = JSON.parse(value);
      } catch {
        return false;
      }
    }
    if (!value || typeof value !== 'object') return false;
    const error = value as Record<string, unknown>;
    if (
      [error.code, error.error_type].some(
        (code) => code === 'max_tokens_exceeded' || code === 'context_length_exceeded',
      )
    )
      return true;
    // Some routers reject oversized input before the provider, without an error code.
    if (
      error.origin === 'router' &&
      typeof error.message === 'string' &&
      error.message.startsWith(
        'Your input is larger than the context window of the requested model',
      )
    )
      return true;
    value = error.error ?? error.detail ?? error.message;
  }
  return false;
}

async function readJsonWithSignal(response: Response, signal: AbortSignal): Promise<unknown> {
  signal.throwIfAborted();
  const body = response.body;
  if (!body) return await response.json();
  const text = await new Response(body.pipeThrough(new TransformStream(), { signal })).text();
  signal.throwIfAborted();
  return JSON.parse(text);
}

/** Shared transport for the concrete Decision HTTP protocols. Never returns error bodies. */
export function createDecisionHttpClient(
  config: DecisionHttpConfig,
  defaultHeaders: Record<string, string>,
): (body: unknown, recordRequest?: DecisionRequestRecorder) => Promise<unknown> {
  let endpoint: URL;
  try {
    endpoint = new URL(config.endpoint);
    if (!['http:', 'https:'].includes(endpoint.protocol) || endpoint.username || endpoint.password)
      throw new Error();
  } catch {
    throw new Error('Decision endpoint must be an HTTP(S) URL without embedded credentials');
  }
  const timeoutMs = config.timeoutMs ?? 30_000;
  if (!Number.isInteger(timeoutMs) || timeoutMs <= 0 || timeoutMs > 4_294_967_295)
    throw new Error('Invalid decision timeoutMs');
  let headers: Headers;
  try {
    headers = new Headers({ 'Content-Type': 'application/json', ...defaultHeaders });
    for (const [name, value] of Object.entries(config.headers ?? {})) headers.set(name, value);
  } catch {
    throw new Error('Invalid decision headers');
  }
  return async (body, recordRequest) => {
    const serialized = JSON.stringify(body);
    // Persist the same string sent below, so later inspection never reconstructs a request.
    await recordRequest?.(serialized);
    const signal = AbortSignal.timeout(timeoutMs);
    try {
      captureModelPrompt(body);
      const response = await fetch(endpoint, {
        method: 'POST',
        headers,
        body: serialized,
        signal,
        redirect: 'error',
      });
      if (!response.ok) {
        if (response.status === 400) {
          let errorBody: unknown;
          try {
            errorBody = await readJsonWithSignal(response, signal);
          } catch (error) {
            if (!(error instanceof SyntaxError)) throw error;
          }
          if (isContextLimit(errorBody))
            throw new DecisionProviderError('input_too_large', response.status);
        } else await response.body?.cancel();
        throw new DecisionProviderError('http_error', response.status);
      }
      return await readJsonWithSignal(response, signal);
    } catch (error) {
      if (error instanceof DecisionProviderError) throw error;
      if (signal.aborted) throw new DecisionProviderError('timeout');
      if (error instanceof SyntaxError) throw new DecisionProviderError('invalid_response');
      throw new DecisionProviderError('connection_error');
    }
  };
}

/** Budget the serialized wire request, including instructions and JSON escaping. */
export function boundedDecisionRequest<Q, T>(
  state: string,
  questions: readonly Q[],
  build: (state: string, questions: readonly Q[]) => T,
): T {
  const fits = (request: T, text: string) =>
    JSON.stringify(request).length <= 60_000 &&
    questions.every((question) => JSON.stringify(build(text, [question])).length <= 30_000);
  const original = build(state, questions);
  if (fits(original, state)) return original;
  const marker = '\n[中间内容已省略；此处仅为判断预览，原始事件保留完整内容]\n';
  let result = build(marker, questions);
  if (!fits(result, marker)) throw new DecisionProviderError('input_too_large');
  const characters = Array.from(state);
  let low = 0;
  let high = characters.length;
  // Search the retained head/tail length; JSON quotes, newlines and emoji have different costs.
  while (low < high) {
    const count = Math.ceil((low + high) / 2);
    const head = characters.slice(0, Math.ceil(count / 2)).join('');
    const tail = characters.slice(characters.length - Math.floor(count / 2)).join('');
    const text = head + marker + tail;
    const candidate = build(text, questions);
    if (fits(candidate, text)) {
      low = count;
      result = candidate;
    } else high = count - 1;
  }
  return result;
}
