import type { ModelUsageCall, ModelTokenUsage } from '@hi-harness/contracts';
import { parseModelUsage } from '@hi-harness/model-usage';

type Protocol = 'openai' | 'responses' | 'google';
type ToolCall = { id?: string; name?: string; arguments?: string };
type Choice = { index: number; text?: string; toolCalls?: ToolCall[] };

const maxFrame = 1024 * 1024;
const maxOutput = 256 * 1024;
const object = (value: unknown): Record<string, unknown> =>
  value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
const items = (value: unknown): unknown[] => (Array.isArray(value) ? value : []);
const string = (value: unknown) => (typeof value === 'string' ? value : undefined);
const number = (value: unknown) =>
  typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 ? value : 0;

/** Reads model output and provider counters without changing the response or consuming a second stream. */
export function observeModelCall(id: string, capturedAt: string, retainOutput: boolean) {
  const choices = new Map<number, Choice>();
  let usage: ModelTokenUsage | null = null;
  let httpStatus: number | undefined;
  let finishReason: string | undefined;
  let terminal = false;
  let incomplete = false;
  let failed = false;
  let outputLength = 0;
  let collecting = retainOutput;
  function append(text: string | undefined, apply: (text: string) => void) {
    if (text === undefined || !collecting) return;
    outputLength += text.length;
    if (outputLength > maxOutput) {
      collecting = false;
      choices.clear();
      return;
    }
    apply(text);
  }
  function choice(index: unknown) {
    const position = number(index);
    const existing = choices.get(position);
    if (existing) return existing;
    const result: Choice = { index: position };
    choices.set(position, result);
    return result;
  }
  function addText(target: Choice, text: unknown) {
    append(string(text), (value) => (target.text = (target.text ?? '') + value));
  }
  function addTool(target: Choice, index: number, fields: ToolCall) {
    if (index >= 128 || !collecting) return;
    const output = (target.toolCalls ??= []);
    const tool = (output[index] ??= {});
    append(fields.id, (value) => (tool.id ??= value));
    append(fields.name, (value) => (tool.name = (tool.name ?? '') + value));
    append(fields.arguments, (value) => (tool.arguments = (tool.arguments ?? '') + value));
  }

  function frame(raw: string, protocol: Protocol) {
    if (raw === '[DONE]') {
      terminal = true;
      return;
    }
    let parsed: Record<string, unknown>;
    try {
      parsed = object(JSON.parse(raw) as unknown);
    } catch {
      // A malformed event must not interrupt the transport.
      return;
    }
    if (parsed.error || parsed.type === 'error') failed = true;
    if (protocol === 'responses') {
      if (
        parsed.type &&
        !['response.completed', 'response.incomplete', 'response.failed'].includes(
          String(parsed.type),
        )
      )
        return;
      const response = parsed.type ? object(parsed.response) : parsed;
      usage = parseModelUsage(protocol, response) ?? usage;
      const status = string(response.status);
      terminal ||= status === 'completed' || status === 'incomplete' || status === 'failed';
      failed ||= status === 'failed';
      incomplete ||= status === 'incomplete' || parsed.type === 'response.incomplete';
      finishReason = string(object(response.incomplete_details).reason) ?? status ?? finishReason;
      if (!collecting) return;
      const target = choice(0);
      for (const value of items(response.output)) {
        const item = object(value);
        if (item.type === 'message')
          for (const part of items(item.content)) {
            const { type, text, refusal } = object(part);
            if (type === 'output_text' || type === 'refusal') addText(target, text ?? refusal);
          }
        else if (item.type === 'function_call' || item.type === 'custom_tool_call')
          addTool(target, target.toolCalls?.length ?? 0, {
            ...field('id', item.call_id),
            ...field('name', item.name),
            ...field('arguments', item.arguments ?? item.input),
          });
      }
      return;
    }
    usage = parseModelUsage(protocol, parsed) ?? usage;
    for (const [index, value] of items(
      protocol === 'google' ? parsed.candidates : parsed.choices,
    ).entries()) {
      const row = object(value);
      const finish = string(protocol === 'google' ? row.finishReason : row.finish_reason);
      if (finish) {
        terminal = true;
        finishReason ??= finish;
      }
      if (!collecting || number(row.index ?? index) >= 128) continue;
      const target = choice(row.index ?? index);
      if (protocol === 'google') {
        for (const value of items(object(row.content).parts)) {
          const part = object(value);
          if (part.thought) continue;
          addText(target, part.text);
          if (part.functionCall) {
            const call = object(part.functionCall);
            addTool(target, target.toolCalls?.length ?? 0, {
              ...field('id', call.id),
              ...field('name', call.name),
              arguments: JSON.stringify(call.args ?? {}),
            });
          }
        }
      } else {
        const message = object(row.delta ?? row.message);
        addText(target, message.content ?? message.refusal);
        const tools = message.function_call
          ? [{ function: message.function_call }]
          : items(message.tool_calls);
        for (const [index, value] of tools.entries()) {
          const tool = object(value);
          const func = object(tool.function);
          addTool(target, number(tool.index ?? index), {
            ...field('id', tool.id),
            ...field('name', func.name),
            ...field('arguments', func.arguments),
          });
        }
      }
    }
  }

  function wrap(response: Response, protocol: Protocol): Response {
    httpStatus = response.status;
    if (!response.ok || !response.body) return response;
    const events = response.headers.get('content-type')?.includes('text/event-stream');
    const decoder = new TextDecoder();
    let pending = '';
    let event = '';
    let skipLine = false;
    let skipEvent = false;
    const read = (chunk: string) => {
      if (!events) {
        if (pending.length + chunk.length <= maxFrame) pending += chunk;
        else skipEvent = true;
        return;
      }
      for (const [index, part] of chunk.split('\n').entries()) {
        if (index > 0) {
          const line = pending.replace(/\r$/, '');
          if (!skipLine && !line) {
            if (event && !skipEvent) frame(event, protocol);
            event = '';
            skipEvent = false;
          } else if (!skipLine && line.startsWith('data:')) {
            const data = line.slice(5).replace(/^ /, '');
            if (event.length + data.length <= maxFrame) event += (event ? '\n' : '') + data;
            else skipEvent = true;
          }
          pending = '';
          skipLine = false;
        }
        if (!skipLine && pending.length + part.length <= maxFrame) pending += part;
        else {
          skipLine = true;
          skipEvent = true;
        }
      }
    };
    const body = response.body.pipeThrough(
      new TransformStream<Uint8Array, Uint8Array>({
        transform(bytes, controller) {
          read(decoder.decode(bytes, { stream: true }));
          controller.enqueue(bytes);
        },
        flush() {
          read(decoder.decode());
          if (!events && !skipEvent) frame(pending, protocol);
        },
      }),
    );
    return new Response(body, {
      status: response.status,
      statusText: response.statusText,
      headers: response.headers,
    });
  }
  return {
    wrap,
    finish(forwarded: boolean) {
      const call: ModelUsageCall = {
        id,
        capturedAt,
        finishedAt: new Date().toISOString(),
        status:
          failed || (httpStatus !== undefined && httpStatus >= 300) || !httpStatus
            ? 'failed'
            : forwarded &&
                terminal &&
                !['length', 'MAX_TOKENS', 'incomplete'].includes(finishReason ?? '')
              ? 'completed'
              : 'incomplete',
        ...(httpStatus === undefined ? {} : { httpStatus }),
        ...(finishReason ? { finishReason: finishReason.slice(0, 64) } : {}),
        usage,
      };
      const output = choices.size
        ? [...choices.values()]
            .sort((a, b) => a.index - b.index)
            .filter((row) => row.text || row.toolCalls?.length)
        : [];
      return { call, ...(output.length ? { output } : {}) };
    },
  };
}

function field<K extends string>(key: K, value: unknown) {
  return typeof value === 'string' ? ({ [key]: value } as Record<K, string>) : {};
}
