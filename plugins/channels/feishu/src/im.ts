import { ChannelError, type Event } from '@hi-harness/contracts';
import type { ChannelWorkerContext } from '@hi-harness/plugin-sdk';
import { z } from 'zod';
import type { FeishuIdentity } from './cli.js';
import { decisionPreview, inaccessibleResource, messageLane, openImBatches } from './im-batch.js';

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
const detailPage = z.object({ data: z.object({ items: z.array(message) }) });
// Bound how many upstream calls one sync spends on background group history.
// Large groups resume from the saved checkpoint on later syncs instead of
// delaying new messages or failing the whole collection run.
const DISCOVERY_REQUEST_BUDGET = 20;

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

function messageEvent(
  owner: string,
  identity: FeishuIdentity,
  room: z.infer<typeof chat>,
  m: Message,
  display: Map<string, Message>,
  content: string,
  mentioned: string[],
): Event {
  const when = new Date(Number(m.create_time)).toISOString();
  const name = (item: Message) => {
    const sender = item.sender;
    if (item.msg_type === 'system' && !sender?.sender_name) return '飞书系统';
    if (sender?.sender_name) return sender.sender_name;
    if (sender?.id === identity.openId) return identity.name;
    if (sender?.id && room.chat_mode === 'p2p' && room.name) return room.name;
    return sender?.id || sender?.sender_type || '未知发言人';
  };
  const author = name(m);
  const speaker = m.sender?.id === identity.openId ? `${author}（本人）` : author;
  const mentions = m.mentions?.map((mention) =>
    mention.id === identity.openId ? '本人' : mention.name || mention.id,
  );
  const roomName = room.name || room.chat_id;
  const body = `飞书${room.chat_mode === 'p2p' ? '单聊' : '群聊'} · ${roomName} · ${when}\n${speaker}${mentions?.length ? `（提及 ${mentions.join('、')}）` : ''}：${content}`;
  const context = [...new Set([m.parent_id, m.root_id])]
    .filter((ref) => ref && ref !== m.message_id)
    .map((ref) => {
      const parent = display.get(ref!);
      return parent && !parent.deleted
        ? `引用 · ${name(parent)}：${messageText(parent)}`
        : `引用消息 ${ref}（原文不可见）`;
    })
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
  const { checkpoint, seen, read } = batch;
  const { chats: cursors, rootCursors, discoveries, threadRetries, connectedAt } = checkpoint;
  const until = Math.floor(Date.now() / 1000) * 1000;
  const retryAttempts = new Map<string, number>();
  const retryBudget = { remaining: Math.min(4, DISCOVERY_REQUEST_BUDGET) };
  type Room = z.infer<typeof chat>;
  type Outcome =
    | 'progress'
    | 'paused'
    | 'complete'
    | 'restricted'
    | 'failed'
    | 'reset'
    | 'deferred';
  type PreparedPage = {
    accepted: { m: Message; content: string; mentioned: string[] }[];
    pageIds: Record<string, number>;
    display: Map<string, Message>;
    references: Set<string>;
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

  function discoveryNext(
    data: z.infer<typeof page>,
    current?: string,
  ): { token?: string; reset?: boolean } {
    if (!data.has_more) return {};
    if (!data.page_token || data.page_token === current) return { reset: true };
    return { token: data.page_token };
  }

  function queueThreadRetry(
    chatId: string,
    thread: string,
    since: number,
    until: number,
    token?: string,
  ) {
    const list = (threadRetries[chatId] ??= []);
    const existing = list.find((item) => item.thread === thread);
    if (existing) {
      existing.since = Math.min(existing.since, since);
      existing.until = Math.max(existing.until, until);
      delete existing.token;
      return;
    }
    list.push({ thread, since, until, ...(token ? { token } : {}) });
  }

  function cleanupRetries(chatId: string) {
    if (!threadRetries[chatId]?.length) delete threadRetries[chatId];
  }

  async function preparePage(
    room: Room,
    recorded: Record<string, number>,
    items: Message[],
    since: number,
    upper: number,
  ): Promise<PreparedPage | undefined> {
    const current = items
      .filter((m) => {
        const when = Number(m.create_time);
        return (
          !m.deleted && when >= since && when <= upper && !Object.hasOwn(recorded, m.message_id)
        );
      })
      .sort(
        (a, b) =>
          Number(a.create_time) - Number(b.create_time) || a.message_id.localeCompare(b.message_id),
      );
    if (!current.length) return undefined;
    const collectedAt = Date.now();
    const policy = await batch.policy();
    const accepted: PreparedPage['accepted'] = [];
    const pageIds: Record<string, number> = {};
    for (const m of current) {
      if (Object.hasOwn(pageIds, m.message_id)) continue;
      const mentions = new Set((m.mentions ?? []).map((item) => item.id));
      const content = messageText(m, mentions);
      const mentioned = [...mentions];
      if (messageLane(policy, room.chat_id, m.sender?.id, mentioned, identity.openId) !== 'muted')
        accepted.push({ m, content, mentioned });
      pageIds[m.message_id] = Number(m.create_time);
    }
    const display = new Map(items.map((m) => [m.message_id, m]));
    const references = new Set(
      accepted.flatMap(({ m }) =>
        [m.parent_id, m.root_id].filter((key): key is string => Boolean(key && !display.has(key))),
      ),
    );
    return { accepted, pageIds, display, references, collectedAt };
  }

  async function deliverPage(
    room: Room,
    prepared: PreparedPage,
    detailRead: (args: string[], individualResource: boolean) => Promise<unknown> = read,
  ) {
    for (const ref of prepared.references) {
      const response = await detailRead(
        [
          'api',
          'GET',
          '/open-apis/im/v1/messages/' + encodeURIComponent(ref),
          '--params',
          JSON.stringify({ with_sender_name: true }),
        ],
        true,
      );
      if (response === inaccessibleResource) continue;
      for (const parent of detailPage.parse(response).data.items)
        prepared.display.set(parent.message_id, parent);
    }
    const events = prepared.accepted.map(({ m, content, mentioned }) =>
      messageEvent(owner, identity, room, m, prepared.display, content, mentioned),
    );
    await batch.accept(room.chat_id, events, prepared.pageIds, prepared.collectedAt);
  }

  async function deliverDiscovery(
    room: Room,
    prepared: PreparedPage,
    budget: { remaining: number },
  ): Promise<'delivered' | 'deferred'> {
    // Do not commit a reply whose quoted message could not be read within this
    // sync. Leave its pagination progress untouched so the next sync retries it.
    if (
      prepared.references.size > budget.remaining &&
      prepared.references.size <= DISCOVERY_REQUEST_BUDGET - 1
    )
      return 'deferred';
    await deliverPage(room, prepared, (args, individualResource) => {
      budget.remaining--;
      return read(args, individualResource);
    });
    return 'delivered';
  }

  // New roots, direct messages and replies to new threads arrive within the
  // time window. Replies to old roots are discovered separately, so a group's
  // full root history never blocks this incremental pass.
  async function scanIncremental(
    room: Room,
    recorded: Record<string, number>,
    kind: 'chat' | 'thread',
    container: string,
    since: number,
    threads?: Set<string>,
  ) {
    let token: string | undefined;
    do {
      const params = {
        container_id_type: kind,
        container_id: container,
        with_sender_name: true,
        ...(kind === 'chat'
          ? {
              start_time: String(Math.max(0, Math.floor(since / 1000) - 1)),
              end_time: String(until / 1000 + 1),
            }
          : {}),
        sort_type: kind === 'thread' ? 'ByCreateTimeDesc' : 'ByCreateTimeAsc',
        page_size: 50,
        ...(token ? { page_token: token } : {}),
      };
      const response = await read(historyArgs(params), true);
      if (response === inaccessibleResource) return false;
      const { data } = historyPage.parse(response);
      if (threads) for (const m of data.items) if (m.thread_id) threads.add(m.thread_id);
      recordPeople(data.items, room);
      const prepared = await preparePage(room, recorded, data.items, since, until);
      if (prepared) await deliverPage(room, prepared);
      // Thread lists don't accept time bounds. Descending pages have no new replies past this point.
      if (kind === 'thread' && data.items.some((m) => Number(m.create_time) < since)) break;
      token = next(data, token);
    } while (token);
    return true;
  }

  async function collectChat(room: Room) {
    const recorded = (seen[room.chat_id] ??= {});
    if (room.chat_mode === 'group') checkpoint.groups[room.chat_id] = room.name || room.chat_id;
    const since = Math.max(connectedAt, (cursors[room.chat_id] ?? connectedAt) - 1000);
    const threads = new Set<string>();
    if (!(await scanIncremental(room, recorded, 'chat', room.chat_id, since, threads)))
      return false;
    for (const thread of threads)
      if (!(await scanIncremental(room, recorded, 'thread', thread, since))) return false;
    cursors[room.chat_id] = until;
    // Keep seen ids for every range that may be read again: the incremental
    // overlap, the next discovery overlap, in-flight discovery and retries.
    const bounds = [until - 1000];
    if (room.chat_mode !== 'p2p') {
      bounds.push(Math.max(connectedAt, (rootCursors[room.chat_id] ?? connectedAt) - 1000));
      const discovery = discoveries[room.chat_id];
      if (discovery) bounds.push(discovery.since);
      for (const retry of threadRetries[room.chat_id] ?? []) bounds.push(retry.since);
    }
    const retainFrom = bounds.reduce((a, b) => Math.min(a, b));
    for (const [id, at] of Object.entries(recorded)) if (at < retainFrom) delete recorded[id];
    await batch.save();
    return true;
  }

  async function discoveryStep(room: Room, budget: { remaining: number }): Promise<Outcome> {
    const recorded = (seen[room.chat_id] ??= {});
    const retries = threadRetries[room.chat_id];
    if (
      retries?.length &&
      retryBudget.remaining > 0 &&
      (retryAttempts.get(room.chat_id) ?? 0) < 1
    ) {
      retryAttempts.set(room.chat_id, 1);
      if (budget.remaining <= 0) return 'paused';
      budget.remaining--;
      retryBudget.remaining--;
      const entry = retries.shift()!;
      let data: z.infer<typeof historyPage>['data'];
      let pageNext: { token?: string; reset?: boolean };
      try {
        const response = await read(
          historyArgs({
            container_id_type: 'thread',
            container_id: entry.thread,
            with_sender_name: true,
            sort_type: 'ByCreateTimeDesc',
            page_size: 50,
            ...(entry.token ? { page_token: entry.token } : {}),
          }),
          true,
        );
        if (response === inaccessibleResource) {
          retries.push(entry);
          await batch.save();
          return 'progress';
        }
        data = historyPage.parse(response).data;
        recordPeople(data.items, room);
        const stopped = data.items.some((m) => Number(m.create_time) < entry.since);
        pageNext = stopped ? {} : discoveryNext(data, entry.token);
      } catch (error) {
        if (run.signal.aborted) throw error;
        delete entry.token;
        retries.push(entry);
        await batch.save();
        return 'failed';
      }
      const prepared = await preparePage(room, recorded, data.items, entry.since, entry.until);
      if (prepared) {
        if ((await deliverDiscovery(room, prepared, budget)) === 'deferred') {
          retries.push(entry);
          await batch.save();
          return 'deferred';
        }
      }
      if (pageNext.reset) {
        delete entry.token;
        retries.push(entry);
        await batch.save();
        return 'reset';
      }
      if (pageNext.token) {
        entry.token = pageNext.token;
        retries.push(entry);
      }
      cleanupRetries(room.chat_id);
      await batch.save();
      return 'progress';
    }
    let state = discoveries[room.chat_id];
    if (!state) {
      state = discoveries[room.chat_id] = {
        since: Math.max(connectedAt, (rootCursors[room.chat_id] ?? connectedAt) - 1000),
        until,
        rootDone: false,
        threads: [],
      };
    }
    if (!state.thread && state.threads.length) {
      state.thread = state.threads.shift()!;
      delete state.threadToken;
    }
    if (state.thread) {
      if (budget.remaining <= 0) return 'paused';
      budget.remaining--;
      const thread = state.thread;
      const threadToken = state.threadToken;
      let data: z.infer<typeof historyPage>['data'];
      let pageNext: { token?: string; reset?: boolean };
      try {
        const response = await read(
          historyArgs({
            container_id_type: 'thread',
            container_id: thread,
            with_sender_name: true,
            sort_type: 'ByCreateTimeDesc',
            page_size: 50,
            ...(threadToken ? { page_token: threadToken } : {}),
          }),
          true,
        );
        if (response === inaccessibleResource) {
          queueThreadRetry(room.chat_id, thread, state.since, state.until, threadToken);
          delete state.thread;
          delete state.threadToken;
          retryAttempts.set(room.chat_id, 1);
          await batch.save();
          return 'progress';
        }
        data = historyPage.parse(response).data;
        recordPeople(data.items, room);
        const stopped = data.items.some((m) => Number(m.create_time) < state.since);
        pageNext = stopped ? {} : discoveryNext(data, threadToken);
      } catch (error) {
        if (run.signal.aborted) throw error;
        queueThreadRetry(room.chat_id, thread, state.since, state.until);
        delete state.thread;
        delete state.threadToken;
        await batch.save();
        return 'failed';
      }
      const prepared = await preparePage(room, recorded, data.items, state.since, state.until);
      if (prepared) {
        if ((await deliverDiscovery(room, prepared, budget)) === 'deferred') {
          await batch.save();
          return 'deferred';
        }
      }
      if (pageNext.reset) {
        queueThreadRetry(room.chat_id, thread, state.since, state.until);
        delete state.thread;
        delete state.threadToken;
        await batch.save();
        return 'reset';
      }
      if (pageNext.token) state.threadToken = pageNext.token;
      else {
        delete state.thread;
        delete state.threadToken;
      }
      await batch.save();
      return 'progress';
    }
    if (!state.rootDone) {
      if (budget.remaining <= 0) return 'paused';
      budget.remaining--;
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
        if (run.signal.aborted) throw error;
        delete state.rootToken;
        state.rootDone = false;
        await batch.save();
        return 'failed';
      }
      recordPeople(data.items, room);
      const known = new Set(state.threads);
      for (const m of data.items)
        if (m.thread_id && !known.has(m.thread_id)) {
          known.add(m.thread_id);
          state.threads.push(m.thread_id);
        }
      const pageNext = discoveryNext(data, state.rootToken);
      if (pageNext.reset) {
        delete state.rootToken;
        state.rootDone = false;
        await batch.save();
        return 'reset';
      }
      if (pageNext.token) state.rootToken = pageNext.token;
      else {
        state.rootDone = true;
        delete state.rootToken;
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
  const rooms: Room[] = [];
  do {
    const { data } = chatPage.parse(await read(chatListArgs(100, token)));
    rooms.push(...data.chats);
    token = next(data, token);
  } while (token);
  const restrictedChats = new Set<string>();
  for (const room of rooms) {
    if (!(await collectChat(room))) {
      restrictedChats.add(room.chat_id);
      run.progress('im.chat_restricted', { restricted: ++restricted });
    }
  }
  const groupRooms = rooms
    .filter((room) => room.chat_mode !== 'p2p' && !restrictedChats.has(room.chat_id))
    .sort((a, b) => a.chat_id.localeCompare(b.chat_id));
  if (groupRooms.length) {
    const budget = { remaining: DISCOVERY_REQUEST_BUDGET };
    const finished = new Set<string>();
    let index = checkpoint.discoveryTurn % groupRooms.length;
    let idle = 0;
    while (budget.remaining > 0 && idle < groupRooms.length) {
      const room = groupRooms[index]!;
      index = (index + 1) % groupRooms.length;
      if (finished.has(room.chat_id)) {
        idle++;
        continue;
      }
      const outcome = await discoveryStep(room, budget);
      if (outcome === 'progress') idle = 0;
      else {
        if (outcome !== 'paused') finished.add(room.chat_id);
        idle++;
      }
    }
    checkpoint.discoveryTurn = index;
    await batch.save();
  }
  await batch.finish();
}
