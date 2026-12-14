import { isDeepStrictEqual } from 'node:util';
import {
  ApplicationError,
  type ChatSnapshot,
  type ConversationArtifact,
} from '@hi-harness/contracts';
import type { createChatClient } from '@hi-harness/client-sdk';
import type { BrowserAction } from './actions.js';
import type { Binding } from './operations.js';
import { artifactImages, completeImageLinks, messageImages } from './images.js';

const limit = 60;
const maxPageBytes = 700_000;
const previewLength = 32_768;
type Message = ChatSnapshot['messages'][number];
type Source = NonNullable<BrowserAction['source']>;
type Boundary = {
  before?: string | undefined;
  beforeSeq?: number | undefined;
  nativePage?: true | undefined;
  nativeCursor?: string | undefined;
  source?: 'conversation' | 'native' | undefined;
};
type Row = Pick<Message, 'id' | 'role' | 'text' | 'createdAt'> & {
  clientMessageId?: string;
  selection?: Source;
  images?: ReturnType<typeof messageImages>;
  truncated?: true;
};

function prefix(text: string, length: number) {
  if (text.length <= length) return text;
  // Never detach the two UTF-16 code units of an emoji at the end of a preview.
  const end = /[\uD800-\uDBFF]/u.test(text[length - 1]!) ? length - 1 : length;
  // Copy a short preview so a live cache does not retain the original multi-megabyte string.
  return Buffer.from(text.slice(0, end)).toString('utf8');
}

export function quoteCaption(source: { title: string; quote: string }) {
  const excerpt = source.quote.replace(/\s+/gu, ' ').trim();
  return (
    '\n\n“' +
    prefix(excerpt, 240) +
    (excerpt.length > 240 ? '…' : '') +
    '” · ' +
    prefix(source.title, 160)
  );
}
function inputText(text: string) {
  // JSON can use up to six bytes per code unit (an escaped control character).
  if (text.length < maxPageBytes / 6) return text;
  if (text.length > maxPageBytes || Buffer.byteLength(JSON.stringify(text)) > maxPageBytes)
    return prefix(text, previewLength);
  return text;
}

export function createBrowserHistoryPage(
  b: Binding,
  conversationId: string,
  quotes: (rows: Message[]) => Promise<Map<string, Source | null>>,
) {
  type Cached = {
    raw: string;
    clipped: boolean;
    artifacts: ConversationArtifact[];
    selection: Source | undefined;
    row: Row;
    bytes: number;
  };
  let cache = new Map<string, Cached>();
  let quoteCache = new Map<
    string,
    { clientId: string; selection: Source | null | undefined; checkedAt: number }
  >();
  function previous(m: Message) {
    const value = cache.get(m.id);
    return value && value.row.role === m.role && value.row.clientMessageId === m.clientMessageId
      ? value
      : undefined;
  }
  return async (
    snap: ChatSnapshot,
    before?: string,
    source?: Boundary['source'],
    refreshQuotes = false,
  ) => {
    const rows = snap.messages.filter(
      (m) =>
        m.origin !== 'session' &&
        m.origin !== 'event' &&
        m.source?.kind !== 'event' &&
        m.source?.kind !== 'session',
    );
    const lastAssistant = new Map(
      rows.filter((m) => m.role === 'assistant' && m.runId).map((m) => [m.runId, m.id]),
    );
    const artifacts = new Map<
      string,
      { files: Map<string, ConversationArtifact>; minBytes: number; overflow: boolean }
    >();
    for (const a of snap.artifacts ?? []) {
      const id = lastAssistant.get(a.runId);
      if (!id || !a.path || !/\.(png|jpe?g|gif|webp)$/i.test(a.path)) continue;
      const group = artifacts.get(id) ?? { files: new Map(), minBytes: 0, overflow: false };
      if (group.overflow || group.files.has(a.path)) continue;
      // The src and the 64-character capability are both present in every unique image.
      group.minBytes += a.path.length + 64;
      group.overflow = group.minBytes > maxPageBytes;
      if (!group.overflow) group.files.set(a.path, a);
      artifacts.set(id, group);
    }
    const display = rows.filter((m) => m.text || artifacts.has(m.id));
    const end = before ? display.findIndex((m) => m.id === before) : display.length;
    if (end < 0) throw new ApplicationError('conflict', 'conflict');
    const candidates = display.slice(Math.max(0, end - limit), end);
    const now = Date.now();
    const nextQuotes: typeof quoteCache = new Map();
    const missing: Message[] = [];
    for (const m of candidates) {
      if (m.role !== 'user' || !m.clientMessageId) continue;
      const cached = quoteCache.get(m.id);
      if (cached?.clientId === m.clientMessageId) {
        nextQuotes.set(m.id, cached);
        if (cached.selection !== undefined || (!refreshQuotes && now - cached.checkedAt < 500))
          continue;
      }
      missing.push(m);
    }
    let newUnresolved = false;
    if (missing.length) {
      const found = await quotes(missing);
      for (const m of missing) {
        const selection = found.get(m.id);
        if (selection === undefined && !nextQuotes.has(m.id)) newUnresolved = true;
        nextQuotes.set(m.id, { clientId: m.clientMessageId!, selection, checkedAt: now });
      }
    }
    // Keep lookup results for this page even when its byte budget trims some rendered rows.
    quoteCache = nextQuotes;
    let bytes = 2;
    const accepted: Row[] = [];
    const retained = new Map<string, Cached>();
    for (let i = candidates.length - 1; i >= 0; i--) {
      const m = candidates[i]!;
      const prev = previous(m);
      const group = artifacts.get(m.id);
      const files = group?.overflow
        ? [...group.files.values()].slice(0, 8)
        : group
          ? [...group.files.values()]
          : [];
      const selection = quoteCache.get(m.id)?.selection ?? undefined;
      const caption = selection && quoteCaption(selection);
      const body = caption && m.text.endsWith(caption) ? m.text.slice(0, -caption.length) : m.text;
      const raw = prev?.raw === body ? prev.raw : inputText(body);
      const clipped = raw.length < body.length || !!group?.overflow;
      let prepared = prev;
      if (
        !prepared ||
        prepared.raw !== raw ||
        prepared.clipped !== clipped ||
        prepared.row.role !== m.role ||
        prepared.row.createdAt !== m.createdAt ||
        prepared.row.clientMessageId !== m.clientMessageId ||
        prepared.selection !== selection ||
        !isDeepStrictEqual(prepared.artifacts, files)
      ) {
        const text = m.role === 'assistant' ? completeImageLinks(raw) : raw;
        const images = artifactImages(
          b,
          conversationId,
          files,
          messageImages(b, conversationId, text, m.role),
        );
        const row: Row = {
          id: m.id,
          role: m.role,
          text,
          createdAt: m.createdAt,
          ...(m.clientMessageId && { clientMessageId: m.clientMessageId }),
          ...(selection && {
            selection: {
              ...selection,
              quote: prefix(selection.quote, 12000),
            },
          }),
          ...(images.length && { images }),
          ...((clipped || (selection && selection.quote.length > 12000)) && { truncated: true }),
        };
        let size = Buffer.byteLength(JSON.stringify(row));
        if (size + 2 > maxPageBytes) {
          row.text = prefix(text, previewLength);
          row.truncated = true;
          size = Buffer.byteLength(JSON.stringify(row));
          if (size + 2 > maxPageBytes) {
            // Keep the original quote and message identity even when attachment metadata
            // overflows. A shortened signed file path could never be opened.
            delete row.images;
            if (selection)
              row.selection = {
                quote: prefix(selection.quote, 12000),
                title: prefix(selection.title, 1000),
                url: selection.url.length <= 8192 ? selection.url : '',
              };
            size = Buffer.byteLength(JSON.stringify(row));
          }
        }
        prepared = {
          raw,
          clipped,
          artifacts: files,
          selection,
          row,
          bytes: size,
        };
      }
      retained.set(m.id, prepared); // Reuse the overflow boundary row on the next live refresh too.
      const cost = prepared.bytes + Number(accepted.length > 0);
      if (bytes + cost > maxPageBytes) break;
      bytes += cost;
      accepted.push(prepared.row);
    }
    cache = retained;
    const messages = accepted.reverse();
    const trimmed = messages.length < end;
    const first = messages[0]?.id;
    let historyCursor: (Boundary & { chooseSource?: true }) | undefined;
    if (trimmed || snap.hasEarlier) {
      if (snap.messageWindow)
        historyCursor = trimmed
          ? { beforeSeq: snap.messageWindow.lastSeq + 1, before: first }
          : { beforeSeq: snap.messageWindow.firstSeq };
      else if (snap.nativeWindow) {
        if (trimmed)
          historyCursor = {
            nativePage: true,
            nativeCursor: snap.nativeWindow.start,
            before: first,
          };
        else if (snap.nativeWindow.next)
          historyCursor = { nativePage: true, nativeCursor: snap.nativeWindow.next };
      } else if (snap.purpose === 'history') historyCursor = { chooseSource: true };
      else if (first) historyCursor = { before: first };
    }
    return {
      newUnresolved,
      page: {
        messages,
        hasEarlier: !!historyCursor,
        ...(historyCursor && { historyCursor: { ...historyCursor, ...(source && { source }) } }),
      },
    };
  };
}

export async function browserHistory(
  chat: ReturnType<typeof createChatClient>,
  id: string,
  route: Boundary,
  watch: boolean,
  project: ReturnType<typeof createBrowserHistoryPage>,
  state: (snapshot: ChatSnapshot) => object,
  notify: (value: unknown) => Promise<void>,
  signal: AbortSignal,
) {
  const { before, beforeSeq, nativePage, nativeCursor, source } = route;
  const snap = await chat.get(id, limit, {
    paged: true,
    ...(source && { source }),
    ...(nativeCursor && { nativeCursor }),
    ...(beforeSeq !== undefined
      ? { beforeSeq }
      : before && !nativePage
        ? { beforeMessageId: before }
        : {}),
  });
  if (!watch) {
    const { page } = await project(
      snap,
      beforeSeq !== undefined || nativePage ? before : undefined,
      source,
    );
    return { ...page, ...(snap.cursor && { cursor: snap.cursor }) };
  }
  let last: object | undefined;
  let closed = false,
    running = false,
    pending: ChatSnapshot | undefined;
  let retry: ReturnType<typeof setTimeout> | undefined;
  let retrySnapshot: ChatSnapshot | undefined;
  let refreshQuotes = false;
  let stop!: () => void, fail!: (err: unknown) => void;
  const done = new Promise<void>((ok, no) => {
    stop = ok;
    fail = no;
  });
  const enqueue = (snapshot: ChatSnapshot) => {
    pending = snapshot;
    if (!running) void drain().catch(fail);
  };
  const drain = async () => {
    running = true;
    try {
      while (pending && !closed && !signal.aborted) {
        const s = pending;
        pending = undefined;
        if (retry) retrySnapshot = s;
        const force = refreshQuotes;
        refreshQuotes = false;
        const { page, newUnresolved } = await project(s, undefined, undefined, force);
        if (closed || signal.aborted) return;
        const value = { ...page, ...state(s) };
        if (!isDeepStrictEqual(value, last)) {
          await notify({ ...value, ...(s.cursor && { cursor: s.cursor }) });
          last = value;
        }
        // A quiet conversation may have no invalidation after a late journal write.
        // Retry once for newly seen unquoted messages. Subsequent live updates also recheck them.
        if (newUnresolved && !retry && !closed && !signal.aborted) {
          retrySnapshot = s;
          retry = setTimeout(() => {
            retry = undefined;
            refreshQuotes = true;
            const latest = pending ?? retrySnapshot;
            retrySnapshot = undefined;
            if (latest && !closed && !signal.aborted) enqueue(latest);
          }, 500);
        }
      }
    } finally {
      running = false;
    }
  };
  signal.addEventListener('abort', stop, { once: true });
  let sub: ReturnType<typeof chat.watch> | undefined;
  try {
    if (signal.aborted) return;
    enqueue(snap);
    sub = chat.watch(id, {
      ...(snap.cursor && { cursor: snap.cursor }),
      limit: () => limit,
      paged: true,
      onSnapshot: enqueue,
      onState: (s) => {
        if (s === 'reconnecting' || s === 'disconnected') fail(Error('offline'));
      },
      onError: fail,
    });
    await done;
  } finally {
    closed = true;
    pending = undefined;
    clearTimeout(retry);
    signal.removeEventListener('abort', stop);
    sub?.close();
  }
}
