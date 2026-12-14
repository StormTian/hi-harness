import {
  ApplicationError,
  type RecentJsonlChunk,
  type RecentJsonlFormat,
} from '@hi-harness/contracts';
import { tokenizeMemoryText } from './chunking.js';

type Fields = Record<string, unknown>;
type TextPart = Pick<RecentJsonlChunk, 'text' | 'role' | 'occurredAt'>;
type IndexedPart = Omit<RecentJsonlChunk, 'id' | 'chunkId'> & { searchText: string };

const maxBytes = 16 * 1024 * 1024;
const maxLines = 2_000;
const maxParts = 2_000;
const maxPartChars = 2_000;

function object(value: unknown): Fields | undefined {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Fields)
    : undefined;
}

function textPart(message: Fields, type: string, time: unknown): TextPart | undefined {
  const role = message['role'];
  const content = message['content'];
  if ((role !== 'user' && role !== 'assistant') || !Array.isArray(content)) return;
  const text = content
    .flatMap((entry: unknown) => {
      const part = object(entry);
      return part?.['type'] === type && typeof part['text'] === 'string' ? [part['text']] : [];
    })
    .join('\n');
  if (!text.trim()) return;
  const timestamp = typeof time === 'string' ? Date.parse(time) : NaN;
  return {
    text,
    role,
    ...(Number.isFinite(timestamp) ? { occurredAt: new Date(timestamp).toISOString() } : {}),
  };
}

function projectRecord(record: Fields, format: RecentJsonlFormat): TextPart[] {
  if (format === 'codex') {
    if (record['type'] !== 'response_item') return [];
    const message = object(record['payload']);
    if (message?.['type'] !== 'message') return [];
    const role = message['role'];
    if (
      role === 'assistant' &&
      message['phase'] !== undefined &&
      message['phase'] !== null &&
      message['phase'] !== 'final_answer'
    )
      return [];
    const part = textPart(
      message,
      role === 'user' ? 'input_text' : 'output_text',
      record['timestamp'],
    );
    return part ? [part] : [];
  }

  const run =
    format === 'hh-transcript'
      ? record
      : record['collection'] === 'conversation-run-details'
        ? object(object(record['value'])?.['run'])
        : undefined;
  if (object(run?.['trigger'])?.['kind'] !== 'human' || !Array.isArray(run?.['messages']))
    return [];
  return run['messages'].flatMap((entry: unknown) => {
    const message = object(entry);
    if (!message || (message['role'] === 'user' && object(message['origin'])?.['kind'] !== 'human'))
      return [];
    const part = textPart(message, 'text', message['createdAt'] ?? run['startedAt']);
    return part ? [part] : [];
  });
}

function* splitText(text: string) {
  for (let start = 0; start < text.length; ) {
    let end = Math.min(start + maxPartChars, text.length);
    if (end < text.length) {
      const newline = text.lastIndexOf('\n', end - 1);
      if (newline >= start + maxPartChars / 2) end = newline + 1;
      const code = text.charCodeAt(end);
      if (code >= 0xdc00 && code <= 0xdfff) end--;
    }
    const part = text.slice(start, end);
    if (part.trim()) yield part;
    start = end;
  }
}

/** Parse only the dialogue records for the selected source format. */
export function projectRecentJsonl(jsonl: string, format: RecentJsonlFormat, startLine: number) {
  if (Buffer.byteLength(jsonl, 'utf8') > maxBytes)
    throw new ApplicationError('too_large', 'recent_jsonl_batch_too_large');

  const chunks: IndexedPart[] = [];
  let skippedRecords = 0;
  let nextLine = startLine;
  for (let offset = 0; offset < jsonl.length; ) {
    const newline = jsonl.indexOf('\n', offset);
    const end = newline < 0 ? jsonl.length : newline;
    const raw = jsonl.slice(offset, end);
    offset = end + 1;
    const line = nextLine++;
    if (nextLine - startLine > maxLines)
      throw new ApplicationError('too_large', 'recent_jsonl_too_many_records');
    if (!Number.isSafeInteger(nextLine))
      throw new ApplicationError('invalid_request', 'invalid_recent_jsonl_line');
    if (!raw.trim()) {
      skippedRecords++;
      continue;
    }

    let record: Fields | undefined;
    try {
      record = object(JSON.parse(raw) as unknown);
    } catch (error) {
      if (!(error instanceof SyntaxError)) throw error;
      throw new ApplicationError('invalid_request', `invalid_recent_jsonl_record_at_line_${line}`);
    }
    if (!record)
      throw new ApplicationError('invalid_request', `invalid_recent_jsonl_record_at_line_${line}`);
    const messages = projectRecord(record, format);
    if (!messages.length) skippedRecords++;
    let part = 0;
    for (const message of messages) {
      for (const text of splitText(message.text)) {
        if (chunks.length >= maxParts)
          throw new ApplicationError('too_large', 'recent_jsonl_too_many_chunks');
        chunks.push({
          ...message,
          line,
          part: ++part,
          text,
          searchText: tokenizeMemoryText(text).join(' '),
        });
      }
    }
  }
  return { chunks, skippedRecords, nextLine };
}
