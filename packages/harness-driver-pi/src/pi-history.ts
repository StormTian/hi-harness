import type { SessionManager, SessionEntry } from '@earendil-works/pi-coding-agent';
import type { DriverPort, ModelSelection } from '@hi-harness/harness-adapter/driver';

export type HistoryPage = Awaited<ReturnType<NonNullable<DriverPort['readHistorySession']>>>;
type MessageEntry = Extract<SessionEntry, { type: 'message' }>;

// The selected CLI owns the native file format. Follow only the active parent chain, extending
// the in-memory index as the reader moves backwards. Old cursors can also name non-message entries.
export function transcript(manager: SessionManager, id: string, cwd: string | undefined) {
  const name = manager.getSessionName();
  let next = manager.getLeafEntry();
  const offsets = new Map<string, number>();
  const records: { entry: MessageEntry; run?: string }[] = [];
  let pendingRuns = 0;
  let model: ModelSelection | undefined;

  function visit(entry: SessionEntry) {
    if (entry.type === 'message') {
      if (entry.message.role === 'assistant') {
        model ??= { id: entry.message.model, provider: entry.message.provider };
      }
      if (entry.message.role === 'assistant' || entry.message.role === 'user') {
        records.push({ entry });
      }
    } else if (entry.type === 'model_change') {
      model ??= { id: entry.modelId, provider: entry.provider };
    } else if (entry.type === 'custom' && entry.customType === 'harness-run') {
      if (typeof entry.data !== 'string') throw new Error('Invalid Pi run identity');
      // Walking backwards, a run marker belongs to the newer messages we have just passed.
      while (pendingRuns < records.length) records[pendingRuns++]!.run = entry.data;
    }
    offsets.set(entry.id, records.length);
    next = entry.parentId ? manager.getEntry(entry.parentId) : undefined;
  }
  return (cursor?: string, limit?: number): HistoryPage => {
    if (cursor) {
      while (next && !offsets.has(cursor)) visit(next);
      if (!offsets.has(cursor)) throw new Error('Native history anchor no longer exists');
    }
    const start = cursor ? offsets.get(cursor)! : 0;
    const end = limit === undefined ? Infinity : start + limit;
    // One older message determines whether another page exists. Read to the nearest preceding
    // run marker when it straddles the page, or to the root for native sessions without markers.
    while (next && (records.length <= end || !model || pendingRuns < end)) visit(next);
    const page = records.slice(start, end).reverse();
    const messages: HistoryPage['messages'] = [];
    for (const { entry, run } of page) {
      const message = entry.message;
      if (message.role !== 'assistant' && message.role !== 'user') continue;
      const text =
        typeof message.content === 'string'
          ? message.content
          : message.content
              .filter((part) => part.type === 'text')
              .map((part) => part.text)
              .join('');
      if (text)
        messages.push({
          id: entry.id,
          role: message.role,
          text,
          createdAt: entry.timestamp,
          ...(run && { nativeRunId: run }),
        });
    }
    return {
      ...(end < records.length && { nextCursor: page[0]!.entry.id }),
      ...(model && { model }),
      messages,
      session: {
        nativeSessionId: id,
        nativeSessionVersion: id,
        ...(cwd && { cwd }),
        title: name ?? messages.find((m) => m.role === 'user')?.text ?? 'New session',
      },
    };
  };
}
