import {
  dataScopeKey,
  type MemoryRecallItem,
  type RequestContext,
  type JsonValue,
} from '@hi-harness/contracts';
import { tokenizeMemoryText } from '@hi-harness/memory';
import type { PlannedMemoryStore } from '@hi-harness/storage';

const budget = 3000;
const expandBudget = 2400;
const messageLimit = 200;
const expandMessageLimit = 260;
const maxNeighborDistance = 6;
const length = (s: string) => Array.from(s).length;
const speakerHeader =
  /^(\[\d{4}-\d\d-\d\d \d\d:\d\d:\d\d [+-]\d\d:\d\d\] ([^\n]{1,120})：\r?\n)([\s\S]*)$/;

// Only split the timestamped speaker headers used by the IM transcript format.
// Arbitrary line breaks (lists, code, quotes) do not define new messages.
function messages(text: string) {
  const offsets = [
    ...text.matchAll(/^\[\d{4}-\d\d-\d\d \d\d:\d\d:\d\d [+-]\d\d:\d\d\] [^\n]{1,120}：\r?$/gm),
  ].map((m) => m.index);
  offsets[0] = 0;
  return offsets.map((start, i) => ({ start, text: text.slice(start, offsets[i + 1]) }));
}

function splitSender(raw: string): { sender: string; body: string } {
  const match = speakerHeader.exec(raw);
  if (!match) return { sender: '', body: raw };
  return { sender: match[2]!, body: match[3]! };
}

function preview(item: MemoryRecallItem, terms: Set<string>) {
  const score = (text: string) =>
    tokenizeMemoryText(text).reduce((n, t) => n + (terms.has(t) ? Math.min(8, length(t)) : 0), 0);
  const parts = messages(item.content);
  const part = parts.reduce((best, m) => (score(m.text) > score(best.text) ? m : best));
  const chars = Array.from(part.text);
  let offset = 0,
    best = -1;
  for (let i = 0; i < chars.length; i += 30) {
    const start = Math.min(i, Math.max(0, chars.length - messageLimit));
    const value = score(chars.slice(start, start + messageLimit).join(''));
    if (value > best) {
      best = value;
      offset = start;
    }
    if (start + messageLimit >= chars.length) break;
  }
  const start = item.sourceSpan.start + part.start + chars.slice(0, offset).join('').length;
  const content = chars.slice(offset, offset + messageLimit).join('');
  return {
    ...item,
    content,
    sourceSpan: { start, end: start + content.length },
    truncated: item.truncated || content !== item.content,
  };
}

type Hit = { revision: number; start: number };
export function createOriginalReads() {
  // Never retain user text. Only expand paths returned to this main chat in this run.
  const hits = new Map<string, Hit>();
  const key = (ctx: RequestContext, conversation: string, run: string, id: string) =>
    JSON.stringify([dataScopeKey(ctx.scope), ctx.principalId, conversation, run, id]);

  return {
    search(
      ctx: RequestContext,
      conversation: string,
      run: string,
      query: string,
      visible: readonly MemoryRecallItem[],
      partial: boolean,
      render: (item: MemoryRecallItem) => Record<string, JsonValue>,
    ) {
      const terms = new Set(tokenizeMemoryText(query));
      const items: ReturnType<typeof render>[] = [];
      const seen = new Set<string>();
      for (const item of visible) {
        if (item.source.kind !== 'original' || seen.has(item.memoryId)) continue;
        const hit = preview(item, terms);
        const result = render(hit);
        if (length(JSON.stringify({ partial, items: [...items, result] })) > budget) continue;
        items.push(result);
        seen.add(item.memoryId);
        const k = key(ctx, conversation, run, item.memoryId);
        hits.delete(k);
        hits.set(k, { revision: item.revision, start: hit.sourceSpan.start });
        if (hits.size > 2500) hits.delete(hits.keys().next().value!);
      }
      return items;
    },
    async read(
      ctx: RequestContext,
      conversation: string,
      run: string,
      id: string,
      revision: number,
      text: string,
      neighbors: PlannedMemoryStore['originalNeighbors'] | undefined,
    ) {
      const hit = hits.get(key(ctx, conversation, run, id));
      if (!hit || hit.revision !== revision) return text;
      const parts = messages(text);
      const index = parts.findIndex(
        (m) => m.start <= hit.start && hit.start < m.start + m.text.length,
      );
      if (index < 0) return text;
      const leftParts = parts.slice(Math.max(0, index - maxNeighborDistance), index);
      const rightParts = parts.slice(index + 1, index + 1 + maxNeighborDistance);
      // A missing optional index must not hide the document that was already authorized.
      const adjacent =
        neighbors && (index < maxNeighborDistance || index + maxNeighborDistance >= parts.length)
          ? await neighbors(ctx.scope, id, revision).catch(() => [])
          : [];
      const before = adjacent
        .filter((m) => m.side === 'before')
        .flatMap((m) => messages(m.content).map((p) => p.text));
      const after = adjacent
        .filter((m) => m.side === 'after')
        .flatMap((m) => messages(m.content).map((p) => p.text));
      const leftPool = [...before, ...leftParts.map((m) => m.text)].slice(-maxNeighborDistance);
      const rightPool = [...rightParts.map((m) => m.text), ...after].slice(0, maxNeighborDistance);
      const center = parts[index]!;
      let used = length(center.text);
      const pickedLeft = new Array<string>(leftPool.length);
      const pickedRight = new Array<string>(rightPool.length);
      for (let dist = 1; dist <= maxNeighborDistance; dist++) {
        const li = leftPool.length - dist;
        if (li >= 0) {
          const item = Array.from(leftPool[li]!).slice(-expandMessageLimit).join('');
          const cost = length(item) + 1;
          if (used + cost <= expandBudget) {
            pickedLeft[li] = item;
            used += cost;
          }
        }
        const ri = dist - 1;
        if (ri < rightPool.length) {
          const item = Array.from(rightPool[ri]!).slice(0, expandMessageLimit).join('');
          const cost = length(item) + 1;
          if (used + cost <= expandBudget) {
            pickedRight[ri] = item;
            used += cost;
          }
        }
      }
      const formatSide = (items: string[], initialSender: string) => {
        let prevSender = initialSender;
        const out: string[] = [];
        for (const raw of items) {
          if (!raw) continue;
          const { sender, body } = splitSender(raw);
          const sameSender = Boolean(sender && prevSender && sender === prevSender);
          out.push(sameSender ? body : raw);
          prevSender = sender;
        }
        return out;
      };
      const leftFormatted = formatSide(pickedLeft, '');
      const centerSender = splitSender(center.text).sender;
      const rightFormatted = formatSide(pickedRight, centerSender);
      const prefix = leftFormatted.map((s) => s + '\n').join('');
      const suffix = rightFormatted.map((s) => '\n' + s).join('');
      const remaining = budget - length(prefix) - length(suffix);
      const chars = Array.from(center.text);
      const anchor = length(center.text.slice(0, hit.start - center.start));
      const start = Math.max(
        0,
        Math.min(anchor - Math.floor(remaining / 2), chars.length - remaining),
      );
      return prefix + chars.slice(start, start + remaining).join('') + suffix;
    },
  };
}
