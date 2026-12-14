import { createHash } from 'node:crypto';
import { parentPort, workerData } from 'node:worker_threads';
import type {
  ConversationHistoryQuery,
  JsonValue,
  MessageContent,
  MessageView,
} from '@hi-harness/contracts';
import type { RRegex } from 'rregex';
import {
  byteLimit,
  historyPage,
  messageCharacters,
  preview,
  recordLimit,
  runLimit,
  timeoutHint,
  type Hit,
  type Position,
} from './history-page.js';
import type { HistoryRead, Source } from './history-read.js';

const { q, start, scope, principal, delegation } = workerData as {
  q: ConversationHistoryQuery;
  start: number;
  scope: string[];
  principal: string;
  delegation?: string;
};
const { query, kind } = q;
let regex: RRegex | undefined;

type ExecutionItem = {
  createdAt: string;
  seq: number;
  runId: string;
  block: number;
  role: string;
  content: MessageContent & { result?: JsonValue };
};

function matchBody(item: MessageView | ExecutionItem, pos: Position): Hit | null {
  const c = 'content' in item ? item.content : undefined;
  const text =
    'text' in item
      ? item.text
      : c?.type === 'text'
        ? c.text
        : (c?.name ?? '') +
          '\n' +
          (c?.type === 'tool_call'
            ? (c.arguments ?? '')
            : c?.type === 'tool_result'
              ? (c.content ?? JSON.stringify(c.result) ?? '')
              : '');
  const result = regex?.find(text);
  const at = regex
    ? result
      ? Buffer.from(text).subarray(0, result.start).toString().length
      : -1
    : query
      ? text.indexOf(query)
      : 0;
  if (at < 0) return null;
  const header = {
    type: c?.type ?? item.role,
    createdAt:
      typeof item.createdAt === 'string' && item.createdAt.length <= 48
        ? item.createdAt
        : 'unknown',
    seq: item.seq,
    ...(kind && c && c.type !== 'text' ? { callId: c.callId } : {}),
    ...('runId' in item ? { runId: item.runId, block: item.block } : {}),
  };
  const body = JSON.stringify(item);
  return {
    pos,
    header,
    ...(Buffer.byteLength(body) <= 4 * messageCharacters
      ? { full: { ...item, type: header.type } as unknown as JsonValue }
      : {}),
    ...preview(text, at),
  };
}

const port = parentPort!;
let end = start + 5000;
let requestId = 0;

class Deadline extends Error {}
class NotFound extends Error {}
class BadCursor extends Error {}

function checkTime() {
  if (performance.now() >= end) throw new Deadline();
}

async function read<T>(request: HistoryRead): Promise<T> {
  checkTime();
  const id = ++requestId;
  return await new Promise<T>((resolve, reject) => {
    const finish = () => {
      clearTimeout(timer);
      port.off('message', receive);
    };
    const receive = (m: { id: number; value: T }) => {
      if (m.id !== id) return;
      finish();
      if (m.value === undefined || performance.now() >= end) reject(new Deadline());
      else resolve(m.value);
    };
    const timer = setTimeout(
      () => {
        finish();
        reject(new Deadline());
      },
      Math.max(0, end - performance.now()),
    );
    port.on('message', receive);
    port.postMessage({ id, end, request });
  });
}

type Cursor = {
  day: number;
  row: number;
  run: string;
  message: number;
  block: number;
  seq: number;
  done: boolean;
};

const initial: Cursor = {
  day: 0,
  row: 0,
  run: '',
  message: 0,
  block: 0,
  seq: -1,
  done: false,
};

const signature = createHash('sha256')
  .update(
    JSON.stringify([
      scope,
      principal,
      delegation,
      q.conversationId,
      q.sessionId,
      q.runId,
      q.from,
      q.to,
      q.query,
      q.match ?? 'literal',
      q.kind,
    ]),
  )
  .digest('base64url');
const simple = !q.runId && !q.sessionId && !q.query && !q.from && !q.to && !q.kind;

function resume(): Cursor {
  if (!q.cursor) return { ...initial, seq: q.afterSeq ?? -1 };
  if (simple && /^\d+$/.test(q.cursor) && Number.isSafeInteger(Number(q.cursor))) {
    return { ...initial, seq: Number(q.cursor) };
  }
  let decoded;
  try {
    decoded = JSON.parse(Buffer.from(q.cursor, 'base64url').toString());
  } catch {
    throw new BadCursor();
  }
  const c = decoded?.[1];
  if (
    decoded?.[0] !== signature ||
    !c ||
    typeof c.run !== 'string' ||
    c.run.length > 512 ||
    typeof c.done !== 'boolean' ||
    ![c.message, c.block, c.seq].every(Number.isSafeInteger) ||
    !Number.isFinite(c.day) ||
    !Number.isSafeInteger(c.row) ||
    c.row < 0 ||
    c.message < 0 ||
    c.block < 0 ||
    c.seq < -1
  ) {
    throw new BadCursor();
  }
  return c;
}

async function search() {
  const hits: Hit[] = [];
  let pos = resume();
  let scannedBytes = 0;
  let scannedRecords = 0;
  let scannedRuns = 0;
  let more = false;
  let incomplete = false;
  let latest = false;
  let changed = false;
  let reason = '';
  let skippedCount = 0;
  const skipped: { collection: string; id: string; bytes: number }[] = [];
  let firstAt = '';
  let lastAt = '';
  let latestFirst = '';
  let latestLast = '';
  const from = q.from ? Date.parse(q.from) : -Infinity;
  const to = q.to ? Date.parse(q.to) : Infinity;

  function skip(collection: string, id: string, bytes: number) {
    incomplete = true;
    skippedCount++;
    if (skipped.length < 3) skipped.push({ collection, id, bytes });
  }

  async function source(collection: string, id: string) {
    const row = await read<Source | null>({
      op: 'source',
      collection,
      id,
      remaining: byteLimit - scannedBytes,
      ...(collection === 'conversation-run-details' && (q.from || q.to)
        ? {
            ...(q.from ? { from: q.from } : {}),
            ...(q.to ? { to: q.to } : {}),
            headerLimit: recordLimit - scannedRecords,
          }
        : {}),
    });
    if (!row) return undefined;
    if (row.value === null) {
      if (row.bytes > byteLimit) {
        skip(collection, id, row.bytes);
        return undefined;
      }
      reason = 'byte_limit';
      more = true;
      return undefined;
    }
    scannedBytes += row.bytes;
    scannedRecords += row.checkedHeaders ?? 0;
    return JSON.parse(row.value);
  }

  function budget() {
    checkTime();
    if (hits.length >= q.limit) {
      more = true;
      return false;
    }
    if (scannedRecords >= recordLimit) {
      reason = 'record_limit';
      more = true;
      return false;
    }
    return true;
  }

  function inspect(item: MessageView | ExecutionItem, k: string, block: number) {
    const stamp = Date.parse(item.createdAt);
    if (!Number.isFinite(stamp) && (q.from || q.to)) {
      incomplete = true;
      return;
    }
    if (stamp < from || stamp >= to) return;
    if (latest) {
      latestFirst ||= item.createdAt;
      latestLast = item.createdAt;
    } else {
      firstAt ||= item.createdAt;
      lastAt = item.createdAt;
    }
    if (k === 'unknown_human' && kind === 'human') incomplete = true;
    if (kind && !(kind === k || (kind === 'tool' && (k === 'tool_call' || k === 'tool_result')))) {
      return;
    }
    const found = matchBody(item, [
      Number.isFinite(stamp) ? stamp : 0,
      'runId' in item ? item.runId : '',
      item.seq,
      block,
    ]);
    if (found) hits.push(found);
  }

  async function scan() {
    if (
      !q.runId &&
      q.conversationId &&
      !(await read<boolean>({ op: 'view', id: q.conversationId }))
    ) {
      throw new NotFound();
    }
    if (!q.sessionId && !q.runId) {
      const timed = !!(q.from || q.to);
      let seq = latest ? Number.MAX_SAFE_INTEGER : pos.seq;
      let day = latest ? 1e10 : pos.day;
      let row = latest ? Number.MAX_SAFE_INTEGER : pos.row;
      while (budget()) {
        const count = Math.min(64, recordLimit - scannedRecords, latest ? 16 - latestCount : 64);
        if (count <= 0) return;
        const page = await read<{
          rows: (Source & { id: string; seq: number; day: number; row: number; other?: boolean })[];
          bytes: number;
          exhausted: boolean;
        }>({
          op: 'messages',
          conversation: q.conversationId!,
          seq,
          day,
          row,
          reverse: latest,
          limit: count,
          remaining: byteLimit - scannedBytes,
          ...(q.from ? { from: q.from } : {}),
          ...(q.to ? { to: q.to } : {}),
        });
        scannedBytes += page.bytes;
        for (const h of page.rows) {
          if (!budget()) return;
          if (
            latest &&
            (timed ? h.day < pos.day || (h.day === pos.day && h.row <= pos.row) : h.seq <= pos.seq)
          ) {
            return;
          }
          if (!h.other && h.value === null && h.bytes <= byteLimit) {
            reason = 'byte_limit';
            more = true;
            return;
          }
          scannedRecords++;
          if (timed) {
            day = h.day;
            row = h.row;
          } else {
            seq = h.seq;
          }
          if (latest) latestCount++;
          else {
            pos.day = day;
            pos.row = row;
            pos.seq = seq;
            changed = true;
          }
          if (h.other) continue;
          if (h.value === null) {
            skip('conversation-messages', h.id, h.bytes);
            continue;
          }
          const m = JSON.parse(h.value) as MessageView;
          if (m.conversationId !== q.conversationId || (!timed && m.seq !== seq)) {
            incomplete = true;
            continue;
          }
          inspect(m, m.role === 'user' && m.origin == null ? 'human' : 'other', 0);
        }
        if (page.exhausted) return;
      }
      return;
    }
    let seenSession = false;
    async function run(id: string) {
      scannedRuns++;
      const previousSkips = skippedCount;
      const advance = () => {
        pos = { ...initial, run: id, done: true };
        changed = true;
      };
      const ledger = await source('conversation-runs', id);
      if (more) return;
      if (ledger && ledger.principalId !== principal) throw new NotFound();
      if (q.sessionId && ledger?.binding && ledger.binding.bindingId !== q.sessionId) {
        if (q.runId) throw new NotFound();
        advance();
        return;
      }
      const detail =
        skippedCount === previousSkips ? await source('conversation-run-details', id) : undefined;
      if (more) return;
      if (!detail) {
        if (q.runId && !incomplete && previousSkips === skippedCount) throw new NotFound();
        incomplete = true;
      } else {
        const r = detail.run;
        if (
          r.runId !== id ||
          !r.conversationId ||
          (q.conversationId && r.conversationId !== q.conversationId) ||
          (q.sessionId && r.sessionId !== q.sessionId)
        ) {
          if (q.runId) throw new NotFound();
        } else {
          if (q.runId && !(await read<boolean>({ op: 'view', id: r.conversationId }))) {
            throw new NotFound();
          }
          seenSession = true;
          const same = pos.run === id;
          for (let i = same ? pos.message : 0; i < r.messages.length; i++) {
            const m = r.messages[i]!;
            for (let b = same && i === pos.message ? pos.block : 0; b < m.content.length; b++) {
              if (!budget()) return;
              const c = m.content[b]!;
              const k =
                c.type === 'text' && m.role === 'user'
                  ? (m.origin?.kind ?? 'unknown_human')
                  : c.type;
              inspect(
                {
                  conversationId: r.conversationId,
                  sessionId: r.sessionId,
                  runId: id,
                  messageId: m.id,
                  seq: m.seq,
                  block: b,
                  role: m.role,
                  createdAt: m.createdAt,
                  content: c,
                } as ExecutionItem,
                k,
                b,
              );
              scannedRecords++;
              pos = { ...pos, run: id, message: i, block: b + 1, seq: -1, done: false };
              changed = true;
            }
          }
        }
      }
      advance();
    }
    if (q.runId) {
      if (!pos.done) await run(q.runId);
      return;
    }
    const inclusive = !!pos.run && !pos.done;
    const ids = await read<{ id: string }[]>({
      op: 'runs',
      conversation: q.conversationId!,
      run: pos.run,
      inclusive,
      limit: runLimit,
    });
    for (const { id } of ids) {
      if (!budget()) return;
      await run(id);
      if (more) return;
    }
    if (ids.length === runLimit) {
      reason = 'run_limit';
      more = true;
    } else if (!seenSession && !q.cursor && !incomplete) {
      throw new NotFound();
    }
  }

  let latestCount = 0;
  let timedOut = false;
  try {
    await scan();
  } catch (e) {
    if (!(e instanceof Deadline)) throw e;
    timedOut = true;
    if (
      !q.sessionId &&
      !q.runId &&
      performance.now() < start + 7000 &&
      scannedRecords < recordLimit &&
      scannedBytes < byteLimit
    ) {
      latest = true;
      end = start + 7000;
      try {
        await scan();
      } catch (error) {
        if (!(error instanceof Deadline)) throw error;
      }
    }
  }
  if (timedOut) reason = 'timeout';
  if (!reason && incomplete) reason = 'incomplete_coverage';
  const cursor =
    changed && (more || timedOut)
      ? simple
        ? String(pos.seq)
        : Buffer.from(JSON.stringify([signature, pos])).toString('base64url')
      : undefined;
  return historyPage(hits, {
    scannedRecords,
    scannedBytes,
    scannedRuns,
    ...(cursor ? { nextCursor: cursor } : {}),
    ...(firstAt ? { checked: { firstAt, lastAt } } : {}),
    ...(latestFirst ? { latestChecked: { firstAt: latestLast, lastAt: latestFirst } } : {}),
    ...(skippedCount ? { skippedCount, skipped } : {}),
    ...(reason
      ? {
          partial: true,
          reason,
          message: timedOut
            ? timeoutHint
            : incomplete && !more
              ? 'Some source records could not be checked. The results cover only the records examined.'
              : 'Search limit reached. Continue with nextCursor or narrow the scope.',
        }
      : {}),
  });
}

try {
  if (q.match === 'regex') {
    const { RRegex } = await import('rregex');
    try {
      regex = new RRegex(query!);
    } catch {
      port.postMessage({
        error: 'invalid_request',
        message: 'invalid_pattern: use Rust regex syntax.',
      });
      port.close();
    }
  }
  if (q.match !== 'regex' || regex) port.postMessage({ result: await search() });
} catch (e) {
  if (e instanceof BadCursor) {
    port.postMessage({ error: 'invalid_request', message: 'Invalid cursor for these filters.' });
  } else if (e instanceof NotFound) {
    port.postMessage({ error: 'not_found', message: 'History scope not found.' });
  } else {
    throw e;
  }
} finally {
  port.close();
}
