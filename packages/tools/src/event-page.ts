import { z } from 'zod';
import type { EventRecord } from '@hi-harness/contracts';

export const eventPageInput = z.strictObject({
  field: z.enum(['body', 'event']).optional(),
  offset: z.number().int().nonnegative().optional(),
  find: z.string().min(1).max(256).optional(),
});

const pageSize = 2048;

// Offsets index the original JS string, never its escaped transport representation.
export function readEventPage(record: EventRecord, page: z.infer<typeof eventPageInput>) {
  const event = record.received.event;
  const field = page.field ?? 'body';
  const value = field === 'body' ? event.body : event;
  const text = typeof value === 'string' ? value : JSON.stringify(value);
  const total = text.length;
  const offset = Math.min(page.offset ?? 0, total);
  const source = { eventId: record.eventId, field, total };
  const match = page.find ? text.indexOf(page.find, offset) : offset;
  if (match < 0) return { ...source, match: null, next: null };
  function boundary(index: number) {
    return index > 0 && text.codePointAt(index - 1)! > 0xffff ? index - 1 : index;
  }
  const start = boundary(page.find ? Math.max(0, match - pageSize / 2) : offset);
  const end = boundary(Math.min(start + pageSize, total));
  // Search resumes one code point past the match, including overlapping occurrences.
  const next = page.find ? match + (text.codePointAt(match)! > 0xffff ? 2 : 1) : end;
  return {
    ...source,
    start,
    end,
    text: text.slice(start, end),
    ...(page.find ? { match } : {}),
    next: next < total ? next : null,
  };
}
