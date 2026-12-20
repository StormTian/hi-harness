import { ChannelError, type Event } from '@hi-harness/contracts';
import type { ChannelWorkerContext } from '@hi-harness/plugin-sdk';
import { z } from 'zod';
import type { FeishuIdentity } from './cli.js';
import {
  decisionPreview,
  inaccessibleResource,
  isRecoverableRead,
  messageLane,
  openImBatches,
} from './im-batch.js';

const id = z.string().min(1);
const chat = z.object({ chat_id: id, chat_mode: z.string(), name: z.string().default('') });
const page = z.object({ has_more: z.boolean(), page_token: z.string().optional() });
const chatPage = z.object({ data: page.extend({ chats: z.array(chat) }) });
const message = z.object({
  message_id: id,
  create_time: z.string().regex(/^\d+$/),
  msg_type: id,
  thread_id: z.string().optional(),
  parent_id: z.string().optional(),
  root_id: z.string().optional(),
  sender: z
    .object({
      id: z.string().optional(),
      sender_name: z.string().optional(),
      sender_type: z.string().optional(),
    })
    .nullish(),
  body: z.object({ content: z.string() }),
  deleted: z.boolean().optional(),
  mentions: z
    .array(
      z.object({
        id: z.union([id, z.object({ open_id: id }).transform((v) => v.open_id)]),
        key: z.string().optional(),
        name: z.string().optional(),
      }),
    )
    .optional(),
});
const historyPage = z.object({ data: page.extend({ items: z.array(message).default([]) }) });
type Message = z.infer<typeof message>;
type Room = z.infer<typeof chat>;
const detailPage = z.object({ data: z.object({ items: z.array(message) }) });
// Bound how many upstream calls one sync spends on background group history.
// Large groups resume from the saved checkpoint on later syncs instead of
// delaying new messages or failing the whole collection run.
const DISCOVERY_REQUEST_BUDGET = 20;
const DISCOVERY_CHAT_BUDGET = 16;
type Budget = { global: { remaining: number }; chat: { remaining: number } };
function spend(budget: Budget) {
  if (budget.global.remaining <= 0 || budget.chat.remaining <= 0) return false;
  budget.global.remaining--;
  budget.chat.remaining--;
  return true;
}

function next(data: z.infer<typeof page>, current?: string) {
  if (!data.has_more) return undefined;
  if (!data.page_token || data.page_token === current) throw new ChannelError('unavailable');
  return data.page_token;
}

// Read only user-visible content from the raw Feishu payload. Card callback values
// and other provider metadata are not message text.
function visibleContent(value: unknown, tagged?: Set<string>): string {
  if (typeof value === 'string') return value;
  if (Array.isArray(value))
    return value
      .map((item) => visibleContent(item, tagged))
      .filter(Boolean)
      .join(' ');
  if (value === null || typeof value !== 'object') return '';
  const node = value as Record<string, unknown>;
  const language =
    node.zh_cn ??
    node.en_us ??
    Object.entries(node).find(([key]) => /^[a-z]{2}_[a-z]{2}$/.test(key))?.[1];
  if (language) return visibleContent(language, tagged);
  if (node.tag === 'at') {
    if (typeof node.user_id === 'string') tagged?.add(node.user_id);
    return (
      '@' + String(node.user_name || (node.user_id === 'all' ? '全体' : node.user_id) || '成员')
    );
  }
  return [
    'header',
    'title',
    'body',
    'elements',
    'columns',
    'fields',
    'text',
    'content',
    'alt',
    'file_name',
    'image_key',
    'img_key',
    'file_key',
    'href',
  ]
    .map((key) => visibleContent(node[key], tagged))
    .filter(Boolean)
    .join(' ');
}

function messageText(m: Message, tagged?: Set<string>) {
  let value: unknown;
  try {
    value = JSON.parse(m.body.content);
  } catch {
    value = m.body.content;
  } // Feishu returns some merge_forward and system messages as plain text.
  let content = visibleContent(value, tagged);
  // Feishu returns @everyone as a reserved text token without a mentions entry.
  if (m.msg_type === 'text') {
    content = content.replace(/@_all(?![a-zA-Z0-9_])/g, () => {
      tagged?.add('all');
      return '@全体';
    });
  }
  if (m.msg_type === 'system' && typeof value === 'object' && value !== null) {
    const system = value as Record<string, unknown>;
    content = visibleContent(system.divider_text) || visibleContent(system.template) || content;
  }
  const mentions = new Map(
    (m.mentions ?? [])
      .filter((mention) => mention.key)
      .map((mention) => [mention.key, '@' + (mention.name || mention.id)]),
  );
  return content.replace(/@_user_\d+/g, (key) => mentions.get(key) ?? key) || `[${m.msg_type}]`;
}

type Cli = (args: string[]) => Promise<unknown>;

function chatListArgs(limit: number, token?: string) {
  return [
    'im',
    '+chat-list',
    '--types',
    'p2p,group',
    '--page-size',
    String(limit),
    ...(token ? ['--page-token', token] : []),
  ];
}
function historyArgs(params: Record<string, unknown>) {
  return ['api', 'GET', '/open-apis/im/v1/messages', '--params', JSON.stringify(params)];
}
function detailArgs(ref: string) {
  return [
    'api',
    'GET',
    '/open-apis/im/v1/messages/' + encodeURIComponent(ref),
    '--params',
    JSON.stringify({ with_sender_name: true }),
  ];
}
export async function listChats(cli: Cli, limit: number, cursor?: string) {
  const { data } = chatPage.parse(await cli(chatListArgs(limit, cursor)));
  const token = next(data, cursor);
  return { chats: data.chats, ...(token ? { nextCursor: token } : {}) };
}
export async function readMessages(cli: Cli, chatId: string, limit: number, cursor?: string) {
  const { data } = historyPage.parse(
    await cli(
      historyArgs({
        container_id_type: 'chat',
        container_id: chatId,
        with_sender_name: true,
        sort_type: 'ByCreateTimeDesc',
        page_size: limit,
        page_token: cursor,
      }),
    ),
  );
  const token = next(data, cursor);
  return {
    messages: data.items
      .filter((m) => !m.deleted)
      .map((m) => ({
        messageId: m.message_id,
        createdAt: m.create_time,
        sender: m.sender?.sender_name ?? m.sender?.id ?? '',
        text: messageText(m),
      })),
    ...(token ? { nextCursor: token } : {}),
  };
}

function senderName(identity: FeishuIdentity, room: Room, item: Message) {
  const sender = item.sender;
  if (item.msg_type === 'system' && !sender?.sender_name) return '飞书系统';
  if (sender?.sender_name) return sender.sender_name;
  if (sender?.id === identity.openId) return identity.name;
  if (sender?.id && room.chat_mode === 'p2p' && room.name) return room.name;
  return sender?.id || sender?.sender_type || '未知发言人';
}

function referenceLine(identity: FeishuIdentity, room: Room, ref: string, parent?: Message) {
  return parent && !parent.deleted
    ? `引用 · ${senderName(identity, room, parent)}：${messageText(parent)}`
    : `引用消息 ${ref}（原文不可见）`;
}

function messageEvent(
  owner: string,
  identity: FeishuIdentity,
  room: Room,
  m: Message,
  refLines: Record<string, string>,
  content: string,
  mentioned: string[],
): Event {
  const when = new Date(Number(m.create_time)).toISOString();
  const author = senderName(identity, room, m);
  const speaker = m.sender?.id === identity.openId ? `${author}（本人）` : author;
  const mentions = m.mentions?.map((mention) =>
    mention.id === identity.openId ? '本人' : mention.name || mention.id,
  );
  const roomName = room.name || room.chat_id;
  const body = `飞书${room.chat_mode === 'p2p' ? '单聊' : '群聊'} · ${roomName} · ${when}\n${speaker}${mentions?.length ? `（提及 ${mentions.join('、')}）` : ''}：${content}`;
  const context = [...new Set([m.parent_id, m.root_id])]
    .filter((ref): ref is string => Boolean(ref && ref !== m.message_id))
    .map((ref) => refLines[ref] ?? referenceLine(identity, room, ref))
    .join('\n');
  return {
    request_id: `im:${owner}:${m.message_id}`,
    timestamp: when,
    client: {
      os: 'service',
      app: 'feishu.im',
      detail: {
        event_type: 'message',
        source_conversation_id: room.chat_id,
        source_conversation: {
          app: 'feishu.im',
          id: room.chat_id,
          title: roomName,
          kind: room.chat_mode === 'p2p' ? 'direct' : 'group',
          messages: [
            {
              id: m.message_id,
              ...(m.thread_id ? { threadId: m.thread_id } : {}),
              ...(m.root_id ? { rootMessageId: m.root_id } : {}),
            },
          ],
        },
        message_id: m.message_id,
        ...(m.thread_id ? { thread_id: m.thread_id } : {}),
        ...(m.root_id ? { root_message_id: m.root_id } : {}),
        ...(m.parent_id ? { parent_message_id: m.parent_id } : {}),
        ...(m.sender?.id ? { sender_id: m.sender.id } : {}),
        mentioned_user_ids: mentioned,
      },
    },
    body,
    ...(context ? { context } : {}),
    ...decisionPreview(body, context),
  };
}

export async function collectIm(
  input: { identity: FeishuIdentity; connectedAt: number },
  run: ChannelWorkerContext,
): Promise<void> {
  const { identity } = input;
  const owner = [identity.tenantKey, identity.appId, identity.openId].join(':');
  const batch = await openImBatches(owner, identity.openId, input.connectedAt, run);
  const { checkpoint, seen, topicSeen, read } = batch;
  const { chats: cursors, rootCursors, discoveries, threadRetries, connectedAt } = checkpoint;
  const until = Math.floor(Date.now() / 1000) * 1000;
  const retryAttempts = new Set<string>();
  const failedLiveThreads = new Map<string, Set<string>>();
  type Recorded = Record<string, number>;
  type Outcome = 'progress' | 'paused' | 'complete' | 'restricted' | 'failed' | 'reset';
  type CycleState = { tortoise: string; power: number; lam: number };
  type ThreadTask = {
    thread: string;
    token?: string | undefined;
    cycle?: CycleState | undefined;
    refs: Record<string, string>;
    seen: Record<string, number>;
  };
  type ThreadStep = 'done' | 'next' | 'reset' | 'paused' | 'failed' | 'inaccessible';
  type PreparedMessage = {
    m: Message;
    content: string;
    mentioned: string[];
    refs: string[];
  };
  type PreparedPage = {
    accepted: PreparedMessage[];
    mutedIds: Recorded;
    topics: Record<string, string>;
    refLines: Record<string, string>;
    references: string[];
    collectedAt: number;
  };

  function recordPeople(items: Message[], room: Room) {
    for (const m of items) {
      const person = m.sender;
      if (person?.id?.startsWith('ou_') && (!person.sender_type || person.sender_type === 'user')) {
        checkpoint.people[person.id] =
          person.sender_name ||
          (person.id === identity.openId
            ? identity.name
            : room.chat_mode === 'p2p'
              ? room.name
              : undefined) ||
          checkpoint.people[person.id] ||
          person.id;
      }
    }
  }

  function transientReadFailure(error: unknown) {
    return isRecoverableRead(error) || error instanceof z.ZodError;
  }

  const NO_TOKEN = '\u0000';
  function startCycle(token?: string): CycleState {
    return { tortoise: token ?? NO_TOKEN, power: 1, lam: 0 };
  }
  // Brent's cycle detector needs constant space and finds any page-token loop,
  // including loops longer than a fixed visited-token list could keep.
  function stepCycle(cycle: CycleState, next: string) {
    cycle.lam += 1;
    if (cycle.tortoise === next) return true;
    if (cycle.power === cycle.lam) {
      cycle.tortoise = next;
      cycle.power *= 2;
      cycle.lam = 0;
    }
    return false;
  }

  function discoveryNext(
    data: z.infer<typeof page>,
    current?: string,
  ): { token?: string; reset?: boolean } {
    if (!data.has_more) return {};
    if (!data.page_token || data.page_token === current) return { reset: true };
    return { token: data.page_token };
  }

  function retainWindowSeen(target: Recorded, source: Recorded, since: number, until: number) {
    for (const [id, at] of Object.entries(source))
      if (at >= since && at <= until && !Object.hasOwn(target, id)) target[id] = at;
  }

  function queueThreadRetry(chatId: string, source: ThreadTask, since: number, until: number) {
    const { thread } = source;
    const list = (threadRetries[chatId] ??= []);
    const topics = checkpoint.topicSeen[chatId]?.[thread] ?? {};
    // Only merge overlapping windows. A separate window across a gap that was
    // already scanned successfully must not widen the retry range over it.
    const existing = list.find(
      (item) => item.thread === thread && since <= item.until && until >= item.since,
    );
    if (existing) {
      existing.since = Math.min(existing.since, since);
      // Pages are newest first. Expanding the lower bound does not invalidate
      // progress. A newer upper bound needs the newer scan's continuation.
      if (until > existing.until) {
        existing.until = until;
        existing.token = source.token;
        existing.cycle = source.cycle;
        existing.refs = source.refs;
      }
      Object.assign(existing.seen, source.seen);
      retainWindowSeen(existing.seen, topics, existing.since, existing.until);
      return;
    }
    retainWindowSeen(source.seen, topics, since, until);
    list.push({ ...source, since, until });
  }

  function cleanupRetries(chatId: string) {
    if (!threadRetries[chatId]?.length) delete threadRetries[chatId];
  }

  async function preparePage(
    room: Room,
    recorded: Recorded[],
    items: Message[],
    since: number,
    upper: number,
    cached: Record<string, string>,
    defaultThread?: string,
  ): Promise<PreparedPage | undefined> {
    const legacy = checkpoint.legacySeen[room.chat_id];
    const current = items
      .filter((m) => {
        const when = Number(m.create_time);
        return (
          !m.deleted &&
          when >= since &&
          when <= upper &&
          !(legacy && Object.hasOwn(legacy, m.message_id)) &&
          !recorded.some((map) => Object.hasOwn(map, m.message_id))
        );
      })
      .sort(
        (a, b) =>
          Number(a.create_time) - Number(b.create_time) || a.message_id.localeCompare(b.message_id),
      );
    if (!current.length) return undefined;
    const collectedAt = Date.now();
    const policy = await batch.policy();
    const display = new Map(items.map((m) => [m.message_id, m]));
    const accepted: PreparedMessage[] = [];
    const mutedIds: Recorded = {};
    const topics: Record<string, string> = {};
    const refLines: Record<string, string> = {};
    const references = new Set<string>();
    const visited = new Set<string>();
    for (const m of current) {
      if (visited.has(m.message_id)) continue;
      visited.add(m.message_id);
      const thread = m.thread_id ?? defaultThread;
      if (thread) topics[m.message_id] = thread;
      const mentions = new Set((m.mentions ?? []).map((item) => item.id));
      const content = messageText(m, mentions);
      const mentioned = [...mentions];
      if (messageLane(policy, room.chat_id, m.sender?.id, mentioned, identity.openId) === 'muted') {
        mutedIds[m.message_id] = Number(m.create_time);
        continue;
      }
      const refs = [
        ...new Set(
          [m.parent_id, m.root_id].filter((ref): ref is string =>
            Boolean(ref && ref !== m.message_id),
          ),
        ),
      ];
      for (const ref of refs) {
        if (Object.hasOwn(refLines, ref)) continue;
        if (display.has(ref)) {
          refLines[ref] = referenceLine(identity, room, ref, display.get(ref));
        } else if (Object.hasOwn(cached, ref)) {
          refLines[ref] = cached[ref]!;
        } else {
          references.add(ref);
        }
      }
      accepted.push({ m, content, mentioned, refs });
    }
    return {
      accepted,
      mutedIds,
      topics,
      refLines,
      references: [...references],
      collectedAt,
    };
  }

  function referenceFromResponse(room: Room, ref: string, response: unknown): string {
    if (response === inaccessibleResource) return referenceLine(identity, room, ref);
    const items = detailPage.parse(response).data.items;
    return referenceLine(
      identity,
      room,
      ref,
      items.find((item) => item.message_id === ref),
    );
  }

  async function deliverPage(
    room: Room,
    prepared: PreparedPage,
    recorded: Recorded[],
    task?: ThreadTask,
    budget?: Budget,
  ): Promise<'complete' | 'paused' | 'failed'> {
    // Fetch quotes within this sync's remaining budget, caching each resolved
    // line on the task so later syncs continue instead of re-fetching.
    let failed = false;
    for (const ref of prepared.references) {
      if (budget && !spend(budget)) break;
      try {
        const response = await read(detailArgs(ref), true);
        const line = referenceFromResponse(room, ref, response);
        prepared.refLines[ref] = line;
        if (task) task.refs[ref] = line;
      } catch (error) {
        if (run.signal.aborted || !transientReadFailure(error)) throw error;
        // A failed chat page is read again before advancing its cursor.
        // A thread can deliver ready messages and retry just the remainder.
        if (!task) return 'failed';
        failed = true;
        break;
      }
    }
    const ready = prepared.accepted.filter((item) =>
      item.refs.every((ref) => Object.hasOwn(prepared.refLines, ref)),
    );
    const pending = prepared.accepted.length - ready.length;
    const pageIds: Recorded = { ...prepared.mutedIds };
    const events = ready.map((item) => {
      pageIds[item.m.message_id] = Number(item.m.create_time);
      return messageEvent(
        owner,
        identity,
        room,
        item.m,
        prepared.refLines,
        item.content,
        item.mentioned,
      );
    });
    if (events.length || Object.keys(pageIds).length) {
      await batch.accept(
        room.chat_id,
        events,
        pageIds,
        prepared.collectedAt,
        recorded,
        prepared.topics,
      );
    }
    if (pending > 0) return failed ? 'failed' : 'paused';
    return 'complete';
  }

  // Live and historical reads share the same continuation. Only background
  // discovery and retries draw from the per-chat and global budgets.
  async function advanceThreadTask(
    room: Room,
    task: ThreadTask,
    since: number,
    until: number,
    recorded: Recorded[],
    budget?: Budget,
  ): Promise<ThreadStep> {
    // Keep one request for a possible quote lookup after reading the page.
    if (budget) {
      if (budget.global.remaining < 2 || budget.chat.remaining < 2) return 'paused';
      spend(budget);
    }
    const cycle = (task.cycle ??= startCycle(task.token));
    let data: z.infer<typeof historyPage>['data'];
    try {
      const response = await read(
        historyArgs({
          container_id_type: 'thread',
          container_id: task.thread,
          with_sender_name: true,
          sort_type: 'ByCreateTimeDesc',
          page_size: 50,
          ...(task.token ? { page_token: task.token } : {}),
        }),
        true,
      );
      if (response === inaccessibleResource) return 'inaccessible';
      data = historyPage.parse(response).data;
    } catch (error) {
      if (run.signal.aborted || !transientReadFailure(error)) throw error;
      return 'failed';
    }
    recordPeople(data.items, room);
    const stopped = data.items.some((m) => Number(m.create_time) < since);
    const pageNext = stopped ? {} : discoveryNext(data, task.token);
    const prepared = await preparePage(
      room,
      recorded,
      data.items,
      since,
      until,
      task.refs,
      task.thread,
    );
    if (prepared) {
      const delivered = await deliverPage(room, prepared, recorded, task, budget);
      if (delivered !== 'complete') return delivered;
    }
    if (pageNext.reset || (pageNext.token !== undefined && stepCycle(cycle, pageNext.token))) {
      delete task.token;
      delete task.cycle;
      task.refs = {};
      return 'reset';
    }
    task.refs = {};
    if (pageNext.token) {
      task.token = pageNext.token;
      task.cycle = cycle;
      return 'next';
    }
    delete task.token;
    delete task.cycle;
    return 'done';
  }

  // New roots, direct messages and replies to new threads arrive within the
  // time window. Replies to old roots are discovered separately, so a group's
  // full root history never blocks this incremental pass.
  async function collectChat(room: Room): Promise<'complete' | 'restricted' | 'failed'> {
    const recorded = (seen[room.chat_id] ??= {});
    if (room.chat_mode === 'group') checkpoint.groups[room.chat_id] = room.name || room.chat_id;
    const since = Math.max(connectedAt, (cursors[room.chat_id] ?? connectedAt) - 1000);
    const threads = new Set<string>();
    let token: string | undefined;
    const cycle = startCycle();
    do {
      const params = {
        container_id_type: 'chat',
        container_id: room.chat_id,
        with_sender_name: true,
        start_time: String(Math.max(0, Math.floor(since / 1000) - 1)),
        end_time: String(until / 1000 + 1),
        sort_type: 'ByCreateTimeAsc',
        page_size: 50,
        ...(token ? { page_token: token } : {}),
      };
      let data: z.infer<typeof historyPage>['data'];
      try {
        const response = await read(historyArgs(params), true);
        if (response === inaccessibleResource) return 'restricted';
        data = historyPage.parse(response).data;
      } catch (error) {
        if (run.signal.aborted || !transientReadFailure(error)) throw error;
        return 'failed';
      }
      for (const m of data.items) if (m.thread_id) threads.add(m.thread_id);
      recordPeople(data.items, room);
      const prepared = await preparePage(room, [recorded], data.items, since, until, {});
      if (prepared && (await deliverPage(room, prepared, [recorded])) !== 'complete')
        return 'failed';
      const pageNext = discoveryNext(data, token);
      if (pageNext.reset || (pageNext.token !== undefined && stepCycle(cycle, pageNext.token)))
        return 'failed';
      token = pageNext.token;
    } while (token);

    const failedThreads = new Set<string>();
    for (const thread of threads) {
      const task: ThreadTask = { thread, refs: {}, seen: {} };
      let result: ThreadStep;
      do {
        result = await advanceThreadTask(room, task, since, until, [recorded]);
      } while (result === 'next');
      if (result !== 'done') {
        queueThreadRetry(room.chat_id, task, since, until);
        failedThreads.add(thread);
      }
    }
    if (failedThreads.size) failedLiveThreads.set(room.chat_id, failedThreads);
    cursors[room.chat_id] = until;
    // Retried threads keep their own seen map so a failed topic cannot hold
    // this map. Copy topic deliveries into it before trimming the shared maps.
    const topicMaps = checkpoint.topicSeen[room.chat_id] ?? {};
    for (const entry of threadRetries[room.chat_id] ?? [])
      retainWindowSeen(entry.seen, topicMaps[entry.thread] ?? {}, entry.since, entry.until);
    // Group seen only has to cover the next incremental overlap. Topic tasks
    // and retries use topic-seen maps, so a stalled root scan cannot hold every
    // ordinary group message forever.
    const incrementalFrom = until - 1000;
    for (const [id, at] of Object.entries(recorded)) if (at < incrementalFrom) delete recorded[id];
    const bounds = [incrementalFrom];
    if (room.chat_mode !== 'p2p') {
      bounds.push(Math.max(connectedAt, (rootCursors[room.chat_id] ?? connectedAt) - 1000));
      const discovery = discoveries[room.chat_id];
      if (discovery) bounds.push(discovery.since);
    }
    const retainFrom = bounds.reduce((a, b) => Math.min(a, b));
    const legacy = checkpoint.legacySeen[room.chat_id];
    if (legacy) {
      // Old IDs have no thread association. Keep one copy until both discovery
      // and any outstanding retry windows have passed them.
      let legacyFrom = retainFrom;
      for (const retry of threadRetries[room.chat_id] ?? [])
        legacyFrom = Math.min(legacyFrom, retry.since);
      for (const [id, at] of Object.entries(legacy)) if (at < legacyFrom) delete legacy[id];
      if (!Object.keys(legacy).length) delete checkpoint.legacySeen[room.chat_id];
    }
    for (const [thread, map] of Object.entries(topicMaps)) {
      for (const [id, at] of Object.entries(map)) if (at < retainFrom) delete map[id];
      if (!Object.keys(map).length) delete topicMaps[thread];
    }
    if (!Object.keys(topicMaps).length) delete checkpoint.topicSeen[room.chat_id];
    await batch.save();
    return 'complete';
  }

  async function discoveryStep(room: Room, budget: Budget): Promise<Outcome> {
    const recorded = (seen[room.chat_id] ??= {});
    const retries = threadRetries[room.chat_id];
    const deferred = failedLiveThreads.get(room.chat_id);
    // Spend at most one retry turn per chat. Skip this poll's failed live
    // topics without taking the turn away from a different pending topic.
    let retryIndex = -1;
    if (retries && !retryAttempts.has(room.chat_id)) {
      retryAttempts.add(room.chat_id);
      retryIndex = retries.findIndex((entry) => !deferred?.has(entry.thread));
    }
    if (retries && retryIndex >= 0) {
      const entry = retries[retryIndex]!;
      const topicMap = checkpoint.topicSeen[room.chat_id]?.[entry.thread];
      const result = await advanceThreadTask(
        room,
        entry,
        entry.since,
        entry.until,
        [entry.seen, ...(topicMap ? [topicMap] : []), recorded],
        budget,
      );
      retries.splice(retryIndex, 1);
      if (result === 'done') {
        cleanupRetries(room.chat_id);
        await batch.save();
        return 'progress';
      }
      retries.push(entry);
      await batch.save();
      if (
        result === 'inaccessible' ||
        result === 'next' ||
        result === 'failed' ||
        result === 'reset'
      )
        return 'progress';
      return result;
    }
    let state = discoveries[room.chat_id];
    if (!state) {
      state = discoveries[room.chat_id] = {
        since: Math.max(connectedAt, (rootCursors[room.chat_id] ?? connectedAt) - 1000),
        until,
        rootCycle: startCycle(),
        rootDone: false,
        threads: [],
      };
    }
    if (state.threads.length) {
      const task = state.threads[0]!;
      const topicMap = checkpoint.topicSeen[room.chat_id]?.[task.thread];
      const result = deferred?.has(task.thread)
        ? 'failed'
        : await advanceThreadTask(
            room,
            task,
            state.since,
            state.until,
            [task.seen, ...(topicMap ? [topicMap] : []), recorded],
            budget,
          );
      if (result === 'done') {
        state.threads.shift();
        await batch.save();
        return 'progress';
      }
      if (result === 'inaccessible' || result === 'failed' || result === 'reset') {
        state.threads.shift();
        queueThreadRetry(room.chat_id, task, state.since, state.until);
        retryAttempts.add(room.chat_id);
        await batch.save();
        return 'progress';
      }
      await batch.save();
      return result === 'next' ? 'progress' : result;
    }
    if (!state.rootDone) {
      if (!spend(budget)) return 'paused';
      let data: z.infer<typeof historyPage>['data'];
      try {
        const response = await read(
          historyArgs({
            container_id_type: 'chat',
            container_id: room.chat_id,
            with_sender_name: true,
            end_time: String(state.until / 1000 + 1),
            sort_type: 'ByCreateTimeDesc',
            page_size: 50,
            ...(state.rootToken ? { page_token: state.rootToken } : {}),
          }),
          true,
        );
        if (response === inaccessibleResource) {
          delete discoveries[room.chat_id];
          await batch.save();
          return 'restricted';
        }
        data = historyPage.parse(response).data;
      } catch (error) {
        if (run.signal.aborted || !transientReadFailure(error)) throw error;
        // Keep the saved page token; transient failures retry this page later.
        return 'failed';
      }
      recordPeople(data.items, room);
      const known = new Set(state.threads.map((item) => item.thread));
      for (const m of data.items) {
        if (!m.thread_id) continue;
        // Keep dedup for roots synced earlier as ordinary messages that only
        // later appear as a topic root, even after the group window is trimmed.
        const created = Number(m.create_time);
        if (created >= state.since && created <= state.until)
          topicSeen(room.chat_id, m.thread_id)[m.message_id] = created;
        if (!known.has(m.thread_id)) {
          known.add(m.thread_id);
          state.threads.push({ thread: m.thread_id, refs: {}, seen: {} });
        }
      }
      const pageNext = discoveryNext(data, state.rootToken);
      const rootCycle = (state.rootCycle ??= startCycle(state.rootToken));
      if (
        pageNext.reset ||
        (pageNext.token !== undefined && stepCycle(rootCycle, pageNext.token))
      ) {
        delete state.rootToken;
        delete state.rootCycle;
        state.rootDone = false;
        await batch.save();
        return 'reset';
      }
      if (pageNext.token) {
        state.rootToken = pageNext.token;
        state.rootCycle = rootCycle;
      } else {
        state.rootDone = true;
        delete state.rootToken;
        delete state.rootCycle;
      }
      await batch.save();
      return 'progress';
    }
    rootCursors[room.chat_id] = state.until;
    delete discoveries[room.chat_id];
    await batch.save();
    return 'complete';
  }

  let token: string | undefined;
  let restricted = 0;
  let failed = 0;
  const rooms: Room[] = [];
  const roomIds = new Set<string>();
  const listCycle = startCycle();
  let listFailure: unknown;
  for (;;) {
    let data: z.infer<typeof chatPage>['data'];
    try {
      data = chatPage.parse(await read(chatListArgs(100, token))).data;
    } catch (error) {
      if (run.signal.aborted || !transientReadFailure(error)) throw error;
      // Earlier pages are usable. Finish their collection before reporting
      // the incomplete list so it cannot look like a successful poll.
      listFailure = error;
      break;
    }
    for (const room of data.chats)
      if (!roomIds.has(room.chat_id)) {
        roomIds.add(room.chat_id);
        rooms.push(room);
      }
    const pageNext = discoveryNext(data, token);
    if (pageNext.reset || !pageNext.token || stepCycle(listCycle, pageNext.token)) break;
    token = pageNext.token;
  }
  const skippedChats = new Set<string>();
  for (const room of rooms) {
    const outcome = await collectChat(room);
    if (outcome === 'complete') continue;
    skippedChats.add(room.chat_id);
    if (outcome === 'restricted') run.progress('im.chat_restricted', { restricted: ++restricted });
    else run.progress('im.chat_failed', { failed: ++failed });
  }
  const groupRooms = rooms
    .filter((room) => room.chat_mode !== 'p2p' && !skippedChats.has(room.chat_id))
    .sort((a, b) => a.chat_id.localeCompare(b.chat_id));
  if (groupRooms.length) {
    const global = { remaining: DISCOVERY_REQUEST_BUDGET };
    const chatBudgets = new Map(
      groupRooms.map((room) => [room.chat_id, { remaining: DISCOVERY_CHAT_BUDGET }]),
    );
    const finished = new Set<string>();
    let index = checkpoint.discoveryTurn % groupRooms.length;
    let stalled = 0;
    while (global.remaining > 0 && stalled < groupRooms.length) {
      const room = groupRooms[index]!;
      index = (index + 1) % groupRooms.length;
      if (finished.has(room.chat_id)) {
        stalled++;
        continue;
      }
      const chat = chatBudgets.get(room.chat_id)!;
      if (chat.remaining <= 0) {
        stalled++;
        continue;
      }
      const outcome = await discoveryStep(room, { global, chat });
      if (outcome === 'progress') stalled = 0;
      else {
        if (outcome !== 'paused') finished.add(room.chat_id);
        stalled++;
      }
    }
    checkpoint.discoveryTurn = index;
    await batch.save();
  }
  await batch.finish();
  if (listFailure) throw listFailure;
  // A local failure must not block healthy chats, but an outage must not
  // advance the host's last-success timestamp.
  if (failed > 0 && skippedChats.size === rooms.length) throw new ChannelError('unavailable');
}
