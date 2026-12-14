import type { MessageReference } from '@hi-harness/contracts';
export const referenceToken = (id: string) => '\uFFFC' + id + '\uFFFC';

export function referenceSegments<T extends MessageReference>(
  text: string,
  references: readonly T[],
) {
  const byId = new Map(references.map((ref) => [ref.id, ref]));
  const result: (string | T)[] = [];
  let end = 0;
  for (const match of text.matchAll(/\uFFFC([a-f0-9]{64})\uFFFC/g)) {
    const ref = byId.get(match[1]!);
    if (!ref) continue;
    result.push(text.slice(end, match.index), ref);
    end = match.index + match[0].length;
  }
  result.push(text.slice(end));
  return result;
}
export function orderedReferences<T extends MessageReference>(
  text: string,
  references: readonly T[],
) {
  return [
    ...new Map(
      referenceSegments(text, references)
        .filter((part): part is T => typeof part !== 'string')
        .map((ref) => [ref.id, ref]),
    ).values(),
  ];
}
export function referenceDraftText(text: string, references: readonly MessageReference[]) {
  return referenceSegments(text, references)
    .map((part) => (typeof part === 'string' ? part : `@${part.sourceLabel} · ${part.title}`))
    .join('');
}

export function referenceClipboardText(text: string, references: readonly MessageReference[]) {
  return referenceSegments(text, references)
    .map((part) =>
      typeof part === 'string' ? part : (part.sourceUrl ?? `@${part.sourceLabel} · ${part.title}`),
    )
    .join('');
}

/** A leading slash keeps pasted links literal; otherwise recognized sources may resolve them. */
export function referencePasteUrl(draft: string, pasted: string, start: number, end: number) {
  if ((draft.slice(0, start) + pasted + draft.slice(end)).trimStart().startsWith('/')) return;
  const text = pasted.trim().replace(/^@\s*(?=https:\/\/)/, '');
  try {
    const url = new URL(text);
    return url.protocol === 'https:' ? { text, origin: url.origin } : undefined;
  } catch {
    return;
  }
}

/** Treat references as one unit, including the separator inserted immediately after them. */
export function referenceDeleteRange(
  value: string,
  references: readonly MessageReference[],
  start: number,
  end: number,
  backward: boolean,
) {
  const ids = new Set(references.map((ref) => ref.id));
  let range: { start: number; end: number } | undefined;
  for (const match of value.matchAll(/\uFFFC([a-f0-9]{64})\uFFFC/g)) {
    if (!ids.has(match[1]!)) continue;
    const from = match.index,
      to = from + match[0].length;
    if (start !== end) {
      if (start < to && end > from)
        range = {
          start: Math.min(range?.start ?? start, from),
          end: Math.max(range?.end ?? end, to),
        };
    } else if (backward && (start === to || (start === to + 1 && /[ \u00a0]/.test(value[to]!)))) {
      return { start: from, end: start };
    } else if (!backward && start === from) {
      return { start: from, end: to };
    }
  }
  return range;
}
