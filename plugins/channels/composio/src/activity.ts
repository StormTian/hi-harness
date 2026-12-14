import type { JsonValue } from '@hi-harness/contracts';

const privateField = /password|secret|token|authorization|cookie|private.?key|api.?key/i;
const words = (key: string) =>
  key
    .replace(/([a-z])([A-Z])/g, '$1 $2')
    .replace(/[_-]+/g, ' ')
    .toLowerCase();

function fields(value: JsonValue) {
  const pending: { value: JsonValue; path: string[] }[] = [{ value, path: [] }];
  const result: { label: string; text: string; priority: number; depth: number }[] = [];
  for (let index = 0; index < pending.length; index++) {
    const { value, path } = pending[index]!;
    if (value === null) continue;
    if (typeof value === 'object') {
      if (path.length >= 6) continue;
      for (const [key, child] of Object.entries(value)) {
        if (pending.length >= 240 || (Array.isArray(value) && Number(key) >= 2)) break;
        if (!privateField.test(key))
          pending.push({ value: child, path: Array.isArray(value) ? path : [...path, words(key)] });
      }
      continue;
    }
    const text = String(value).replace(/\s+/g, ' ').trim().slice(0, 180);
    if (!text) continue;
    const key = path.at(-1) ?? '';
    const priority = /(?:^| )(title|subject|headline)$/.test(key)
      ? 0
      : /^(summary|message|text|description|snippet|body)$/.test(key)
        ? 1
        : /(?:^| )name$/.test(key)
          ? 2
          : /^(status|state|action|result)$/.test(key)
            ? 3
            : /(?:^| )(id|url|uuid|sha|etag|key)$/.test(key) || typeof value === 'boolean'
              ? 6
              : 4;
    result.push({ label: path.join(' / '), text, priority, depth: path.length });
  }
  return result.sort((a, b) => a.priority - b.priority || a.depth - b.depth);
}
function lines(items: ReturnType<typeof fields>) {
  return items.map((f) => [f.label, f.text].filter(Boolean).join(': ')).join('\n');
}
export function displayFields(value: JsonValue, max = 5) {
  return lines(fields(value).slice(0, max));
}
export function activityPreview(kind: string, raw: JsonValue) {
  const items = fields(raw);
  const main = items[0];
  if (main && main.priority <= 2)
    return { title: main.text, text: [kind, lines(items.slice(1, 5))].filter(Boolean).join('\n') };
  return { title: kind, text: lines(items.slice(0, 5)) };
}
export function activityTitle(slug: string, app: string) {
  const prefix = app.toUpperCase() + '_';
  const label = slug.startsWith(prefix) ? slug.slice(prefix.length) : slug;
  return label
    .replaceAll('_', ' ')
    .toLowerCase()
    .replace(/^./, (c) => c.toUpperCase());
}
