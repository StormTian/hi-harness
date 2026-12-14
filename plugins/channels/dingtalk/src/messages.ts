import { createHash } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { ChannelError, type Event, type JsonValue } from '@hi-harness/contracts';
import type { ChannelWorkerContext } from '@hi-harness/plugin-sdk';
import { z } from 'zod';

const message = z.object({
  messageId: z.string().min(1),
  openMessageId: z.string().optional(),
  createTime: z.string(),
  senderId: z.string(),
  senderOpenDingTalkId: z.string().optional(),
  sender: z.string().optional(),
  text: z.string().optional(),
  content: z.string().optional(),
});
const page = z.object({
  success: z.literal(true),
  result: z.object({
    conversationMessagesList: z.array(
      z.object({
        openConversationId: z.string().min(1),
        singleChat: z.boolean(),
        title: z.string().optional(),
        messages: z.array(message),
      }),
    ),
    hasMore: z.boolean(),
    nextCursor: z.string().optional(),
  }),
});
export const watermark = z.object({
  profile: z.string(),
  startedAt: z.number().int(),
  through: z.number().int(),
});
export type Window = z.infer<typeof watermark>;
export type CollectionCommit = { event: Event } | { checkpoint: Window };

export function dwsTime(ms: number) {
  // DWS 的查询边界和返回的无时区消息时间均使用上海时间，精确到秒。
  return new Date(ms + 8 * 3600_000).toISOString().slice(0, 19).replace('T', ' ');
}

function messageEvent(m: {
  profile: string;
  conversationId: string;
  messageId: string;
  singleChat: boolean;
  at: number;
  title?: string | undefined;
  sender: string;
  senderId?: string | undefined;
  senderOpenId?: string | undefined;
  text: string;
}): Event {
  const id = m.conversationId;
  return {
    request_id: createHash('sha256')
      .update(JSON.stringify([m.profile, id, m.messageId]))
      .digest('hex'),
    timestamp: new Date(m.at).toISOString(),
    client: {
      os: 'service',
      app: 'dingtalk.im',
      detail: {
        source_conversation_id: id,
        source_conversation: {
          app: 'dingtalk.im',
          id,
          kind: m.singleChat ? 'direct' : 'group',
          ...(m.title ? { title: m.title } : {}),
          messages: [{ id: m.messageId }],
        },
        ...(m.senderId ? { sender_id: m.senderId } : {}),
        ...(m.senderOpenId ? { sender_open_dingtalk_id: m.senderOpenId } : {}),
      },
    },
    body: { ...(m.title ? { title: m.title } : {}), from: m.sender, text: m.text },
  };
}

export const directKey = 'user_im_message_receive_o2o_all';
export const groupKey = 'user_im_message_receive_group_all';
const pushed = z.object({
  type: z.enum([directKey, groupKey]),
  conversation_id: z.string().min(1),
  message_id: z.string().min(1),
  sender: z.string().optional(),
  sender_open_dingtalk_id: z.string().optional(),
  content: z.string(),
  event_time: z.number().int().positive().optional(),
  timestamp: z.number().int().positive(),
});
export function pushedMessage(profile: string, value: unknown): Event {
  const m = pushed.parse(value);
  return messageEvent({
    profile,
    conversationId: m.conversation_id,
    messageId: m.message_id,
    singleChat: m.type === directKey,
    at: m.event_time ?? m.timestamp,
    sender: m.sender || m.sender_open_dingtalk_id || '',
    senderOpenId: m.sender_open_dingtalk_id,
    text: m.content,
  });
}

export async function collectMessages(
  input: { userId: string; profile: string; until?: number },
  run: ChannelWorkerContext,
) {
  const checkpoint = watermark.parse(await run.request('checkpoint'));
  if (checkpoint.profile !== input.profile) throw new ChannelError('unauthorized');
  // 查询边界精确到秒，覆盖到恢复瞬间的下一整秒，避免漏掉同一秒内的离线消息。
  const now = Math.ceil((input.until ?? Date.now()) / 1000) * 1000;
  const wait = now - Date.now();
  if (wait > 0) await delay(wait, undefined, { signal: run.signal });
  let through = checkpoint.through;
  if (now < through || now <= checkpoint.startedAt) return;
  do {
    const end = Math.min(now, through + 3600_000);
    const start = Math.max(checkpoint.startedAt, through - 60_000);
    const seenCursors = new Set<string>();
    let cursor = '0';
    for (;;) {
      run.signal.throwIfAborted();
      seenCursors.add(cursor);
      run.progress('messages.page');
      const { result } = page.parse(await run.request('page', { start, end, cursor }));
      for (const conversation of result.conversationMessagesList) {
        const { openConversationId: id, title, singleChat } = conversation;
        for (const m of conversation.messages) {
          if (m.senderId === input.userId) continue;
          const at = Date.parse(m.createTime.replace(' ', 'T') + '+08:00');
          if (!Number.isFinite(at)) throw new ChannelError('unavailable');
          if (at < start || at > end) continue;
          await run.commit({
            event: messageEvent({
              profile: input.profile,
              conversationId: id,
              messageId: m.openMessageId || m.messageId,
              singleChat,
              title,
              at,
              sender: m.sender || m.senderId,
              senderId: m.senderId,
              senderOpenId: m.senderOpenDingTalkId,
              text: m.text || m.content || '',
            }),
          } satisfies CollectionCommit);
        }
      }
      if (!result.hasMore) break;
      if (!result.nextCursor || seenCursors.has(result.nextCursor))
        throw new ChannelError('unavailable');
      cursor = result.nextCursor;
    }
    through = end;
    await run.commit({ checkpoint: { ...checkpoint, through } } satisfies CollectionCommit);
  } while (through < now);
}

const receipt = z.object({
  deliveryStatus: z.literal('delivered'),
  openMessageId: z.string().min(1),
  idempotencyKey: z.string(),
});
export function deliveredId(value: JsonValue, key: string) {
  const result = receipt.safeParse(value);
  return result.success && result.data.idempotencyKey === key
    ? result.data.openMessageId
    : undefined;
}
