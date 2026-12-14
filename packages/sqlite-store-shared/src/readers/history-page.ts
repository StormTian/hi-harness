import type { JsonValue } from '@hi-harness/contracts';

export type Position = [number, string, number, number];
export interface Hit {
  pos: Position;
  full?: JsonValue;
  header: {
    type: string;
    createdAt: string;
    seq: number;
    runId?: string;
    block?: number;
    callId?: string;
  };
  text: string;
  bodyTruncated: boolean;
}
export const byteLimit = 4 * 1024 * 1024;
export const recordLimit = 10_000;
export const runLimit = 100;
export const timeoutHint =
  'Search timed out. Narrow the time range, provide a runId, or pair a sessionId with its conversationId.';

export const messageCharacters = 8192;
export const previewCharacters = 128;

function characters(s: string): number {
  let count = 0;
  for (const _ of s) count++;
  return count;
}

export function historyPage(hits: Hit[], envelope: Record<string, JsonValue>): JsonValue {
  let length = 2;
  let fits = true;
  for (const h of hits) {
    if (h.full === undefined) {
      fits = false;
      break;
    }
    length += characters(JSON.stringify(h.full)) + (length === 2 ? 0 : 1);
    if (length > messageCharacters) {
      fits = false;
      break;
    }
  }
  if (fits) return { ...envelope, items: hits.map((h) => h.full!) };

  const compact = hits.map((h) => ({
    ...h.header,
    text: h.text,
    ...(h.bodyTruncated ? { bodyTruncated: true } : {}),
  }));
  const lengths = compact.map((item) => characters(JSON.stringify(item)));
  length = 2 + Math.max(0, compact.length - 1) + lengths.reduce((a, b) => a + b, 0);
  const oldest = hits
    .map((h, i) => ({ stamp: h.pos[0], i }))
    .sort((a, b) => a.stamp - b.stamp || a.i - b.i);
  const hidden = new Set<number>();
  let earliest: string | undefined;
  let latest: string | undefined;
  for (const { i } of oldest) {
    if (length <= messageCharacters) break;
    hidden.add(i);
    earliest ??= compact[i]!.createdAt;
    latest = compact[i]!.createdAt;
    length -= lengths[i]! + (hidden.size < compact.length ? 1 : 0);
  }
  const items = compact.filter((_, i) => !hidden.has(i));
  return {
    ...envelope,
    items,
    display: {
      bodyTruncatedCount: items.filter((i) => i.bodyTruncated).length,
      omittedOlderCount: hidden.size,
      ...(earliest
        ? {
            omittedFrom: earliest,
            omittedThrough: latest!,
            message:
              'Older matches were omitted from this display. Repeat this page with a smaller limit or narrow the time window.',
          }
        : {}),
    },
  };
}

export function preview(text: string, at: number): { text: string; bodyTruncated: boolean } {
  if (text.length <= 2 * previewCharacters && Array.from(text).length <= previewCharacters) {
    return { text, bodyTruncated: false };
  }
  let start = Math.max(0, at - 2 * previewCharacters);
  if (start && text.charCodeAt(start) >= 0xdc00 && text.charCodeAt(start) <= 0xdfff) start--;
  const before = Array.from(text.slice(start, at));
  const after = Array.from(text.slice(at, at + 2 * previewCharacters + 2));
  const left = Math.min(before.length, Math.max(32, previewCharacters - after.length));
  return {
    text: before
      .slice(before.length - left)
      .concat(after.slice(0, previewCharacters - left))
      .join(''),
    bodyTruncated: true,
  };
}
