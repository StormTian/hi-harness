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
  const { chats: cursors, connectedAt } = checkpoint;
  const until = Math.floor(Date.now() / 1000) * 1000;
  async function collectChat(room: z.infer<typeof chat>) {
    const recorded = (seen[room.chat_id] ??= {});
    if (room.chat_mode === 'group') checkpoint.groups[room.chat_id] = room.name || room.chat_id;
    const since = Math.max(connectedAt, (cursors[room.chat_id] ?? connectedAt) - 1000);
    const threads = new Set<string>();
    async function scan(kind: 'chat' | 'thread', container: string) {
      let token: string | undefined;
      do {
        // A reply can turn an old ordinary message into a thread after connection.
        // The chat history API orders roots by creation, not by last reply.
        const discoverRoots = kind === 'chat' && room.chat_mode !== 'p2p';
        const params = {
          container_id_type: kind,
          container_id: container,
          with_sender_name: true,
          ...(kind === 'chat' && !discoverRoots
            ? { start_time: String(Math.max(0, Math.floor(since / 1000) - 1)) }
            : {}),
          ...(kind === 'chat' ? { end_time: String(until / 1000 + 1) } : {}),
          sort_type: kind === 'thread' ? 'ByCreateTimeDesc' : 'ByCreateTimeAsc',
          page_size: 50,
          ...(token ? { page_token: token } : {}),
        };
        const response = await read(historyArgs(params), true);
        if (response === inaccessibleResource) return false;
        const { data } = historyPage.parse(response);
        for (const m of data.items) {
          if (m.thread_id && kind === 'chat') threads.add(m.thread_id);
          const person = m.sender;
          if (
            person?.id?.startsWith('ou_') &&
            (!person.sender_type || person.sender_type === 'user')
          ) {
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
        const current = data.items
          .filter((m) => {
            const when = Number(m.create_time);
            return (
              !m.deleted && when >= since && when <= until && !Object.hasOwn(recorded, m.message_id)
            );
          })
          .sort(
            (a, b) =>
              Number(a.create_time) - Number(b.create_time) ||
              a.message_id.localeCompare(b.message_id),
          );
        if (current.length) {
          const collectedAt = Date.now();
          const policy = await batch.policy();
          const accepted = [];
          const pageIds: Record<string, number> = {};
          for (const m of current) {
            if (Object.hasOwn(pageIds, m.message_id)) continue;
            const mentions = new Set((m.mentions ?? []).map((item) => item.id));
            const content = messageText(m, mentions);
            const mentioned = [...mentions];
            if (
              messageLane(policy, room.chat_id, m.sender?.id, mentioned, identity.openId) !==
              'muted'
            )
              accepted.push({ m, content, mentioned });
            pageIds[m.message_id] = Number(m.create_time);
          }
          const display = new Map(data.items.map((m) => [m.message_id, m]));
          const references = new Set(
            accepted.flatMap(({ m }) =>
              [m.parent_id, m.root_id].filter((key): key is string =>
                Boolean(key && !display.has(key)),
              ),
            ),
          );
          for (const ref of references) {
            const response = await read(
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
              display.set(parent.message_id, parent);
          }
          const events = accepted.map(({ m, content, mentioned }) =>
            messageEvent(owner, identity, room, m, display, content, mentioned),
          );
          await batch.accept(room.chat_id, events, pageIds, collectedAt);
        }
        // Thread lists don't accept time bounds. Descending pages have no new replies past this point.
        if (kind === 'thread' && data.items.some((m) => Number(m.create_time) < since)) break;
        token = next(data, token);
      } while (token);
      return true;
    }
    if (!(await scan('chat', room.chat_id))) return false;
    for (const thread of threads) if (!(await scan('thread', thread))) return false;
    cursors[room.chat_id] = until;
    for (const [id, at] of Object.entries(recorded)) if (at < until - 1000) delete recorded[id];
    await batch.save();
    return true;
  }
  let token: string | undefined;
  let restricted = 0;
  do {
    const { data } = chatPage.parse(await read(chatListArgs(100, token)));
    for (const room of data.chats) {
      if (!(await collectChat(room)))
        run.progress('im.chat_restricted', { restricted: ++restricted });
    }
    token = next(data, token);
  } while (token);
  await batch.finish();
}
