/** Characters a model re-spaces or drops when it copies a quote out of Markdown text. */
const loose = /[\s*`_~]/u;
/** Full-width punctuation that models retype as ASCII when quoting Chinese text. */
const halfWidth: Record<string, string> = {
  '，': ',',
  '。': '.',
  '：': ':',
  '；': ';',
  '？': '?',
  '！': '!',
  '（': '(',
  '）': ')',
  '“': '"',
  '”': '"',
  '‘': "'",
  '’': "'",
};
/** One UTF-16 unit in, one out, so positions in the folded text map back to the source. */
const fold = (unit: string) =>
  halfWidth[unit] ?? (unit >= 'A' && unit <= 'Z' ? unit.toLowerCase() : unit);

function locate(fragment: string, text: string): string | undefined {
  if (text.includes(fragment)) return fragment;
  let compact = '';
  const at: number[] = [];
  for (let i = 0; i < text.length; i++) {
    if (loose.test(text[i]!)) continue;
    compact += fold(text[i]!);
    at.push(i);
  }
  let needle = '';
  for (const unit of fragment) if (!loose.test(unit)) needle += fold(unit);
  // A very short loose match could land anywhere; exact matches above have no such limit.
  if (needle.length < 4) return undefined;
  const start = compact.indexOf(needle);
  return start < 0 ? undefined : text.slice(at[start]!, at[start + needle.length - 1]! + 1);
}

/**
 * Exact source substrings for a model-written quote, or undefined when none of it is in the source.
 * Models often join non-adjacent passages with an ellipsis or lose Markdown emphasis; each passage
 * is mapped back to the source's own characters, so stored evidence stays verbatim. Passages of an
 * ellipsis-joined quote that cannot be found are left out rather than stored unverified.
 */
export function groundQuote(quote: string, text: string): string[] | undefined {
  const whole = locate(quote, text);
  if (whole) return [whole];
  const found = quote
    .split(/\.{3,}|…+/u)
    .map((part) => part.trim())
    .filter(Boolean)
    .map((part) => locate(part, text))
    .filter((part) => part !== undefined);
  return found.length ? found : undefined;
}
