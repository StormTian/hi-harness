import type { DecidedEventsBatch } from '@hi-harness/contracts';
import { eventIdFromRequestId } from '@hi-harness/contracts/event-id';

type Batch = DecidedEventsBatch & { summary?: string };

// One allowance for the entire turn, including held deliveries. This bounds source
// material in UTF-16 units, not the native session, tool schemas or host instructions.
const eventMaterialLimit = 24_576;
const previewLimit = 2_048;
// Protect brief messages before dividing space among previews. Count the JSON field too.
const shortBodyLimit = 128;

export function goalEventMaterial(batch: Batch): string {
  const events = batch.events.map(({ event }) => ({
    eventId: eventIdFromRequestId(event.request_id),
    body: event.body,
  }));
  return JSON.stringify(batch.summary ? { summary: batch.summary, events } : events);
}

function edges(text: string, count: number) {
  let left = Math.ceil(count / 2);
  let right = text.length - Math.floor(count / 2);
  if (left && text.codePointAt(left - 1)! > 0xffff) left--;
  if (right && text.codePointAt(right - 1)! > 0xffff) right++;
  return { head: text.slice(0, left), tail: text.slice(right) };
}

// The extra JSON fields replace the two braces of a standalone object with a comma.
function preview(text: string, allowance: number) {
  if (allowance < 22) return { part: {}, size: 0 };
  let count = Math.min(text.length, allowance, previewLimit);
  while (count > 0) {
    const part = edges(text, count);
    const size = JSON.stringify(part).length - 1;
    if (size <= allowance) return { part, size };
    count = Math.min(count - 1, Math.floor((count * allowance) / size));
  }
  return { part: {}, size: 0 };
}

export function renderEventBatches(batches: readonly Batch[], goal: boolean) {
  let remaining = eventMaterialLimit;
  const original: string[] = [];
  for (const batch of batches) {
    // Avoid materializing the common oversized plain-text case even once.
    if (
      batch.events.some(
        ({ event }) =>
          (typeof event.body === 'string' && event.body.length > remaining) ||
          (!goal && typeof event.context === 'string' && event.context.length > remaining),
      )
    )
      break;
    const raw = goal ? goalEventMaterial(batch) : JSON.stringify(batch);
    remaining -= raw.length;
    if (remaining < 0) break;
    original.push(raw);
  }
  if (original.length === batches.length) return { partial: false, texts: original };

  // Keep room for actual text in dense deliveries instead of repeating source labels.
  const includeSource = !goal && batches.reduce((n, b) => n + b.events.length, 0) <= 64;
  const index = batches.map((batch) => ({
    ...(goal ? { summary: batch.summary } : { batch_id: batch.batch_id }),
    partial: true,
    read: { tool: 'events_search', input: { eventId: '<eventId>', page: { offset: 0 } } },
    events: batch.events.map(({ event, decision_result }) => ({
      eventId: eventIdFromRequestId(event.request_id),
      ...(goal ? {} : { tag: decision_result.tag }),
      ...(includeSource && JSON.stringify(event.client.app).length <= 66
        ? { app: event.client.app, timestamp: event.timestamp }
        : {}),
    })),
  }));
  // IDs, routing order and host handoff summaries are never discarded. For very
  // large queues this minimum index can itself exceed the preview allowance.
  remaining =
    eventMaterialLimit - index.reduce((sum, item) => sum + JSON.stringify(item).length, 0);
  const render = () => ({ partial: true, texts: index.map((item) => JSON.stringify(item)) });
  if (remaining <= 0) return render();
  const entries = batches.flatMap((batch, i) =>
    batch.events.map(({ event: { body } }, j) => {
      const text = typeof body === 'string' ? body : JSON.stringify(body);
      // Skip serializing strings that cannot possibly fit, even after redistribution.
      const fullSize =
        text.length > eventMaterialLimit
          ? Infinity
          : (typeof body === 'string' ? JSON.stringify(body).length : text.length) +
            ',"body":'.length;
      return { row: index[i]!.events[j]!, body, text, fullSize };
    }),
  );
  // Allocate by serialized cost without changing delivery order.
  entries.sort((a, b) => a.fullSize - b.fullSize);
  const allocations = entries.map(({ body, text, fullSize }, i) => {
    const share = Math.floor(remaining / (entries.length - i));
    const keepWhole = fullSize <= shortBodyLimit && fullSize <= remaining;
    const reserved =
      keepWhole || (fullSize <= share && text.length <= previewLimit)
        ? { part: { body }, size: fullSize }
        : preview(text, share);
    remaining -= reserved.size;
    return { fullSize, ...reserved };
  });
  for (const [i, { row, body }] of entries.entries()) {
    const { fullSize, part, size } = allocations[i]!;
    if (fullSize <= remaining + size) {
      Object.assign(row, { body });
      remaining -= fullSize - size;
    } else {
      Object.assign(row, part);
    }
  }
  return render();
}
