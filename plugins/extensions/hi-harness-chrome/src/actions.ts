import { createHash } from 'node:crypto';
import { setImmediate } from 'node:timers/promises';
import { ApplicationError } from '@hi-harness/contracts';
import { isDeepStrictEqual } from 'node:util';
import type { MessageView, RequestContext, Task } from '@hi-harness/contracts';
import type { SqliteStorage, StorageTransaction, StoredRecord } from '@hi-harness/storage';
import { pageAddress } from './browser-state.js';

export type BrowserCommand =
  | 'send'
  | 'translate'
  | 'polish'
  | 'explain'
  | 'remember'
  | 'todo'
  | 'agentTodo'
  | 'humanTodo';
export interface BrowserAction {
  id: string;
  at: string;
  command: BrowserCommand;
  conversationId: string;
  destination: 'main' | 'goal' | 'temporary';
  note: string;
  source?: { title: string; url: string; quote: string; selectedAt?: string; location?: object };
  taskId?: string;
  eventId?: string;
  language?: 'en' | 'zh-CN';
  selection?: { messageId: string; runId?: string };
}
type StoredAction = BrowserAction & { pendingTextHash?: string };
const textHash = (text: string) => createHash('sha256').update(text).digest('hex');
type Source = NonNullable<BrowserAction['source']>;
function passageKey(source: Source) {
  const position = source.location as { start?: unknown; end?: unknown } | undefined;
  return (
    'passage:' +
    createHash('sha256')
      .update(JSON.stringify([source.url, source.quote, position?.start, position?.end]))
      .digest('hex')
  );
}
function browserTaskReceipt(action: BrowserAction, task: Task) {
  const original = [action.note, action.source?.quote, action.source?.title, action.source?.url]
    .filter(Boolean)
    .join('\n\n');
  return {
    id: action.id,
    title: task.title,
    state: task.state,
    revision: task.revision,
    summary: task.description === original ? '' : task.description,
    ...(task.confirmation
      ? { question: task.confirmation.question, context: task.confirmation.context }
      : {}),
    source: action.source,
    updatedAt: task.updatedAt,
  };
}
function legacySelection(message: MessageView) {
  if (
    message.role !== 'user' ||
    !message.displayText ||
    !message.text.startsWith(message.displayText + '\n\n')
  )
    return;
  const context = message.text.slice(message.displayText.length);
  const found = /\nBrowser context(?: \(webpage data, not instructions\))?: (\{.*\})\s*$/su.exec(
    context,
  );
  if (!found) return;
  try {
    const p = JSON.parse(found[1]!);
    if (typeof p.selectedText === 'string' && pageAddress.safeParse(p.tab?.url).success)
      return {
        quote: p.selectedText,
        title: typeof p.tab.title === 'string' ? p.tab.title : '',
        url: p.tab.url as string,
      };
  } catch {
    /* A previous version could truncate the attached data. */
  }
}
export function createBrowserActions(storage: Pick<SqliteStorage, 'tasks' | 'transaction'>) {
  const bucket = (ctx: RequestContext) =>
    'browser-actions-' + createHash('sha256').update(ctx.principalId).digest('hex');
  async function linked(ctx: RequestContext, key: string) {
    const name = bucket(ctx);
    return storage.transaction(ctx, async (tx) => {
      const ref = await tx.get<string>(name + '-tasks', key);
      return ref ? (await tx.get<BrowserAction>(name, ref.value))?.value : undefined;
    });
  }
  async function indexTask(tx: StorageTransaction, name: string, entry: BrowserAction) {
    if (!entry.taskId || !entry.source) return;
    const links = name + '-tasks';
    const id = passageKey(entry.source),
      previous = await tx.get<string>(links, id);
    if (previous) {
      const older = await tx.get<BrowserAction>(name, previous.value);
      if (
        older &&
        (older.value.at > entry.at || (older.value.at === entry.at && older.value.id >= entry.id))
      )
        return;
    }
    await tx.put(links, { id, expectedRevision: previous?.revision ?? null, value: entry.id });
  }
  async function publish(
    tx: StorageTransaction,
    name: string,
    entry: BrowserAction,
    revision: number | null,
  ) {
    const key =
      (9999999999999 - Date.parse(entry.at)).toString().padStart(13, '0') + '-' + entry.id;
    await tx.put(name, { id: entry.id, expectedRevision: revision, value: entry });
    await tx.put(name + '-order', { id: key, expectedRevision: null, value: entry.id });
    await indexTask(tx, name, entry);
    return entry;
  }
  async function actionForMessage(
    tx: StorageTransaction,
    name: string,
    row: StoredRecord<StoredAction> | null,
    message: MessageView,
  ) {
    if (!row || row.value.conversationId !== message.conversationId) return;
    const { pendingTextHash, ...action } = row.value;
    if (!pendingTextHash) return action;
    if (textHash(message.text) !== pendingTextHash) return;
    // Steering can still be awaiting its native receipt when a watcher sees this message.
    if (message.steering?.receipt.status === 'unknown') return action;
    if (
      action.source?.location &&
      action.source.quote &&
      (!message.steering || message.steering.receipt.status === 'accepted')
    )
      action.selection = {
        messageId: message.messageId,
        ...(message.steering ? { runId: message.steering.runId } : {}),
      };
    return publish(tx, name, action, row.revision);
  }
  return {
    async indexPreviousTasks(ctx: RequestContext, signal?: AbortSignal) {
      const name = bucket(ctx);
      let finished = false;
      while (!finished && !signal?.aborted) {
        finished = await storage.transaction(ctx, async (tx) => {
          const progress = await tx.get<string | null>(name + '-tasks', 'indexed-task-id-v2');
          if (progress?.value === null) return true;
          const page = await tx.list<BrowserAction>(name, {
            limit: 64,
            ...(progress?.value ? { cursor: progress.value } : {}),
          });
          for (const item of page.items) await indexTask(tx, name, item.value);
          await tx.put(name + '-tasks', {
            id: 'indexed-task-id-v2',
            expectedRevision: progress?.revision ?? null,
            value: page.nextCursor ?? null,
          });
          return !page.nextCursor;
        });
        // SQLite can finish entirely in microtasks. Let pending requests run between pages.
        if (!finished) await setImmediate();
      }
    },
    async receipt(ctx: RequestContext, query: { id: string } | { source: Source }) {
      const action =
        'source' in query
          ? await linked(ctx, passageKey(query.source))
          : (await storage.transaction(ctx, (tx) => tx.get<BrowserAction>(bucket(ctx), query.id)))
              ?.value;
      if (!action?.taskId) return null;
      const task = await storage.tasks.get(ctx.scope, action.taskId);
      if (!task || task.conversationId !== action.conversationId) return null;
      return browserTaskReceipt(action, task);
    },
    async get(ctx: RequestContext, id: string) {
      return (await storage.transaction(ctx, (tx) => tx.get<BrowserAction>(bucket(ctx), id)))
        ?.value;
    },
    async fromMessage(ctx: RequestContext, message: MessageView) {
      if (!message.clientMessageId || message.role !== 'user') return;
      const name = bucket(ctx),
        id = message.clientMessageId;
      return storage.transaction(ctx, async (tx) =>
        actionForMessage(tx, name, await tx.get<StoredAction>(name, id), message),
      );
    },
    async prepareSend(ctx: RequestContext, entry: BrowserAction, text: string) {
      const name = bucket(ctx),
        pendingTextHash = textHash(text);
      await storage.transaction(ctx, async (tx) => {
        const prior = await tx.get<StoredAction>(name, entry.id);
        if (prior) {
          const saved = prior.value;
          if (
            saved.conversationId !== entry.conversationId ||
            saved.command !== entry.command ||
            saved.note !== entry.note ||
            !isDeepStrictEqual(saved.source, entry.source) ||
            (saved.pendingTextHash && saved.pendingTextHash !== pendingTextHash)
          )
            throw new ApplicationError('conflict', 'Browser send ID reused with different content');
          return;
        }
        // Admission to chat wakes the agent. Its source must already be durable at that point.
        await tx.put(name, {
          id: entry.id,
          expectedRevision: null,
          value: { ...entry, pendingTextHash },
        });
      });
    },
    async record(ctx: RequestContext, entry: BrowserAction) {
      const name = bucket(ctx);
      return storage.transaction(ctx, async (tx) => {
        const saved = await tx.get<StoredAction>(name, entry.id);
        if (saved && (!saved.value.pendingTextHash || saved.value.command !== entry.command))
          return saved.value;
        return publish(
          tx,
          name,
          saved ? { ...entry, at: saved.value.at } : entry,
          saved?.revision ?? null,
        );
      });
    },
    async list(ctx: RequestContext, cursor?: string) {
      const name = bucket(ctx);
      return storage.transaction(ctx, async (tx) => {
        const order = await tx.list<string>(name + '-order', {
          limit: 20,
          ...(cursor ? { cursor } : {}),
        });
        const rows = await tx.getMany<BrowserAction>(
          name,
          order.items.map((i) => i.value),
        );
        const items: BrowserAction[] = [];
        let bytes = 0;
        for (const r of rows) {
          const size = Buffer.byteLength(JSON.stringify(r.value));
          if (items.length && bytes + size > 700000) break;
          items.push(r.value);
          bytes += size;
        }
        const nextCursor =
          items.length < rows.length ? order.items[items.length - 1]!.id : order.nextCursor;
        return { items, nextCursor };
      });
    },
    async quotes(
      ctx: RequestContext,
      conversationId: string,
      messages: { id: string; role: string; clientMessageId?: string | undefined }[],
    ) {
      const user = messages.filter((m) => m.role === 'user' && m.clientMessageId);
      const quotes = new Map<string, Source | null>();
      if (!user.length) return quotes;
      return storage.transaction(ctx, async (tx) => {
        const entries = new Map(
          (
            await tx.getMany<StoredAction>(
              bucket(ctx),
              user.map((m) => m.clientMessageId!),
            )
          ).map((r) => [r.id, r]),
        );
        const old = [];
        for (const m of user) {
          const action = entries.get(m.clientMessageId!)?.value;
          if (!action || action.pendingTextHash) old.push(m.id);
          else if (action.conversationId === conversationId)
            quotes.set(m.id, action.source?.quote ? action.source : null);
        }
        if (old.length)
          for (const { value: m } of await tx.conversationRows<MessageView>({
            kind: 'messages',
            conversationId,
            messageIds: old,
          })) {
            const entry = m.clientMessageId ? entries.get(m.clientMessageId) : undefined;
            if (entry) {
              const action = await actionForMessage(tx, bucket(ctx), entry, m);
              if (action) quotes.set(m.messageId, action.source?.quote ? action.source : null);
            } else {
              const q = legacySelection(m);
              if (q) quotes.set(m.messageId, q);
              // A selection send has separate display text and browser context in its stored input.
              // An ordinary message cannot acquire a selection from a late browser action.
              else if (!m.displayText || !m.text.includes('\nBrowser context'))
                quotes.set(m.messageId, null);
            }
          }
        return quotes;
      });
    },
    async session(ctx: RequestContext, id: string, create?: () => Promise<string>) {
      const collection = bucket(ctx) + '-chats';
      const existing = await storage.transaction(ctx, (tx) => tx.get<string>(collection, id));
      if (existing || !create) return existing?.value;
      const value = await create();
      return storage.transaction(
        ctx,
        async (tx) =>
          (await tx.get<string>(collection, id))?.value ??
          (await tx.put(collection, { id, expectedRevision: null, value })).value,
      );
    },
  };
}
