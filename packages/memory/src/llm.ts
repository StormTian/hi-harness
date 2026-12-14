import {
  captureHarnessPrompt,
  captureModelOutput,
  captureModelPrompt,
  captureModelResponse,
} from '@hi-harness/model-usage';
import { z } from 'zod';
import { ApplicationError, type RequestContext } from '@hi-harness/contracts';
import type { GraphLlmConfiguration, MemoryModelCompletion } from './ports.js';

/**
 * Runtime models are not always constrained to JSON mode and may wrap the object in a Markdown
 * fence or add a sentence around it. Take the single outermost object; callers validate strictly.
 */
export function jsonText(content: string): string {
  const fenced = /^\s*```(?:json)?\s*\n([\s\S]*?)\n\s*```\s*$/i.exec(content);
  if (fenced) return fenced[1]!;
  if (content.trimStart().startsWith('[')) return content.trim();
  const start = content.indexOf('{'),
    end = content.lastIndexOf('}');
  return start >= 0 && end > start ? content.slice(start, end + 1) : content;
}

const envelopeSchema = z.object({
  choices: z
    .array(
      z.object({
        finish_reason: z.string().nullable().optional(),
        message: z.object({ content: z.string() }),
      }),
    )
    .min(1),
});

/** Anthropic messages 响应：content 是分块文本数组。 */
const anthropicSchema = z.object({
  stop_reason: z.string().nullable().optional(),
  content: z.array(z.object({ type: z.string(), text: z.string().optional() })).min(1),
});

/** Google generateContent 响应：candidates[0].content.parts 是分块文本数组。 */
const googleSchema = z.object({
  candidates: z
    .array(
      z.object({
        finishReason: z.string().nullable().optional(),
        content: z.object({
          parts: z.array(z.object({ text: z.string().optional() })).min(1),
        }),
      }),
    )
    .min(1),
});

interface ProtocolCall {
  headers: Record<string, string>;
  body: Record<string, unknown>;
  /** 从协议响应中取文本与结束原因；非 stop/max_tokens 的结束原因视为失败。 */
  parse: (value: unknown) => { content: string; finish: string | null };
}

/**
 * 同一份 prompt 按不同厂商协议构造请求体与响应解析。
 * endpoint 都要求调用方提供完整 API 地址（含路径）。
 */
function protocolCall(
  prompt: string,
  config: {
    protocol: 'openai' | 'anthropic' | 'google';
    endpoint: string;
    model: string;
    maxOutputTokens: number;
    apiKey?: string;
    apiKeyHeader?: 'authorization' | 'api-key';
    thinking?: 'enabled' | 'disabled';
  },
): ProtocolCall {
  if (config.protocol === 'anthropic') {
    return {
      headers: {
        'Content-Type': 'application/json',
        'anthropic-version': '2023-06-01',
        ...(config.apiKey ? { 'x-api-key': config.apiKey } : {}),
      },
      body: {
        model: config.model,
        stream: false,
        max_tokens: config.maxOutputTokens,
        temperature: 0,
        messages: [{ role: 'user', content: prompt }],
      },
      parse: (value) => {
        const parsed = anthropicSchema.parse(value);
        return {
          content: parsed.content.map((part) => part.text ?? '').join(''),
          finish: parsed.stop_reason ?? null,
        };
      },
    };
  }
  if (config.protocol === 'google') {
    return {
      headers: {
        'Content-Type': 'application/json',
        ...(config.apiKey ? { 'x-goog-api-key': config.apiKey } : {}),
      },
      body: {
        contents: [{ role: 'user', parts: [{ text: prompt }] }],
        generationConfig: {
          maxOutputTokens: config.maxOutputTokens,
          temperature: 0,
          responseMimeType: 'application/json',
        },
      },
      parse: (value) => {
        const parsed = googleSchema.parse(value);
        return {
          content: parsed.candidates[0]!.content.parts.map((part) => part.text ?? '').join(''),
          finish: parsed.candidates[0]!.finishReason ?? null,
        };
      },
    };
  }
  return {
    headers: {
      'Content-Type': 'application/json',
      ...(config.apiKey
        ? config.apiKeyHeader === 'api-key'
          ? { 'api-key': config.apiKey }
          : { Authorization: 'Bearer ' + config.apiKey }
        : {}),
    },
    body: {
      model: config.model,
      stream: false,
      ...(config.thinking ? { thinking: { type: config.thinking } } : {}),
      messages: [{ role: 'user', content: prompt }],
      max_tokens: config.maxOutputTokens,
      temperature: 0,
    },
    parse: (value) => {
      const parsed = envelopeSchema.parse(value);
      const choice = parsed.choices[0]!;
      return { content: choice.message.content, finish: choice.finish_reason ?? null };
    },
  };
}

/**
 * One JSON-producing call through the graph model: the configured OpenAI-compatible endpoint, or
 * the host's selected model via model settings. Returns the parsed JSON value; schema checks belong
 * to the caller. Failures carry stable graph_* reasons.
 */
export async function requestModelJson(
  config: GraphLlmConfiguration,
  complete: MemoryModelCompletion | undefined,
  context: RequestContext,
  prompt: string,
  signal: AbortSignal,
  namespace = 'graph-generate',
): Promise<unknown> {
  const bounded = AbortSignal.any([signal, AbortSignal.timeout(config.timeoutMs)]);
  let value: unknown;
  try {
    if (config.provider === 'model-settings') {
      if (!complete) throw new ApplicationError('unavailable', 'memory_model_settings_unavailable');
      captureHarnessPrompt(prompt);
      const content = await complete(context, { ...config, prompt, signal: bounded, namespace });
      captureModelOutput(content);
      value = { choices: [{ finish_reason: 'stop', message: { content } }] };
    } else {
      const call = protocolCall(prompt, {
        protocol: config.protocol ?? 'openai',
        endpoint: config.endpoint,
        model: config.model,
        maxOutputTokens: config.maxOutputTokens,
        ...(config.apiKey ? { apiKey: config.apiKey } : {}),
        ...(config.apiKeyHeader ? { apiKeyHeader: config.apiKeyHeader } : {}),
        ...(config.thinking ? { thinking: config.thinking } : {}),
      });
      captureModelPrompt(call.body);
      const response = await fetch(config.endpoint, {
        method: 'POST',
        redirect: 'error',
        signal: bounded,
        headers: {
          ...call.headers,
          ...(config.headers ?? {}),
        },
        body: JSON.stringify(call.body),
      });
      if (!response.ok) {
        await response.body?.cancel();
        throw new ApplicationError('unavailable', 'graph_http_error');
      }
      const envelope: unknown = await response.json();
      captureModelResponse(config.protocol ?? 'openai', config.model, envelope);
      const parsed = call.parse(envelope);
      captureModelOutput(parsed.content);
      // 推理模型可能耗尽全部输出预算仍未给出回答；各协议的正常结束原因白名单。
      const naturalFinish = new Set(['stop', 'end_turn', 'END', 'STOP', 'finish']);
      if (parsed.finish && !naturalFinish.has(parsed.finish))
        throw new ApplicationError(
          'unavailable',
          parsed.finish === 'length' || parsed.finish === 'MAX_TOKENS'
            ? 'graph_output_truncated'
            : 'graph_invalid_response',
        );
      value = { choices: [{ finish_reason: 'stop', message: { content: parsed.content } }] };
    }
  } catch (error) {
    if (error instanceof ApplicationError) throw error;
    throw new ApplicationError(
      'unavailable',
      signal.aborted ? 'memory_provider_closed' : 'graph_connection_error',
    );
  }
  const envelope = envelopeSchema.safeParse(value);
  if (!envelope.success) throw new ApplicationError('unavailable', 'graph_invalid_response');
  const choice = envelope.data.choices[0]!;
  // Reasoning models can spend the whole output budget before answering.
  if (choice.finish_reason === 'length')
    throw new ApplicationError('unavailable', 'graph_output_truncated');
  if (choice.finish_reason && choice.finish_reason !== 'stop')
    throw new ApplicationError('unavailable', 'graph_invalid_response');
  try {
    return JSON.parse(jsonText(choice.message.content));
  } catch {
    throw new ApplicationError('unavailable', 'graph_invalid_response');
  }
}
