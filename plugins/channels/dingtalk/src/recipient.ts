import { ChannelError, type JsonValue } from '@hi-harness/contracts';
import { z } from 'zod';

const field = z.string().nullable().default(null);
const contact = z.object({
  name: field,
  nick: field,
  flowerName: field,
  userId: field,
  openDingTalkId: field,
});
const search = z.object({
  success: z.literal(true),
  result: z.array(contact),
  hasMore: z.boolean().optional(),
  nextCursor: z.union([z.string(), z.number()]).nullish(),
});

export type UnresolvedRecipient = {
  state: 'recipient_unresolved';
  reason: 'no_exact_match' | 'ambiguous' | 'incomplete' | 'missing_id';
  candidates: z.infer<typeof contact>[];
};

export type Recipient = { flag: string } | UnresolvedRecipient;
const friendPage = z.object({
  ok: z.literal(true),
  data: z.object({
    friends: z.array(
      z.object({
        openDingTalkId: z.string().min(1),
        nick: field,
        alias: field,
        remark: field,
      }),
    ),
    hasMore: z.boolean(),
    cursor: z.number().int().nonnegative(),
  }),
});

export async function resolveRecipient(
  run: (args: string[]) => Promise<JsonValue>,
  name: string,
  friendsOnly: boolean,
): Promise<Recipient> {
  const matches = (alias: string | null) => alias?.trim().toLowerCase() === name.toLowerCase();
  const exact: z.infer<typeof contact>[] = [];
  let nextCursor: number | undefined;
  let result: z.infer<typeof contact>[] = [];
  if (!friendsOnly) {
    const parsed = search.safeParse(await run(['contact', 'user', 'search', '--query=' + name]));
    if (!parsed.success) throw new ChannelError('unavailable');
    result = parsed.data.result;
    exact.push(
      ...result.filter((p) => p.userId === name || [p.name, p.nick, p.flowerName].some(matches)),
    );
    // 通讯录默认最多返回 20 人，未确认已读完整时不能依据这一页判断姓名唯一。
    if (parsed.data.hasMore ?? (Boolean(parsed.data.nextCursor) || result.length >= 20))
      return { state: 'recipient_unresolved', reason: 'incomplete', candidates: exact };
  }
  const visited = new Set<number>();
  for (;;) {
    const page = friendPage.safeParse(
      await run([
        'contact',
        '+friend-list',
        '--size=100',
        ...(nextCursor === undefined ? [] : ['--cursor=' + nextCursor]),
      ]),
    );
    if (!page.success) throw new ChannelError('unavailable');
    const { friends, hasMore, cursor } = page.data.data;
    for (const friend of friends) {
      if (![friend.nick, friend.alias, friend.remark].some(matches)) continue;
      if (!exact.some((p) => p.openDingTalkId === friend.openDingTalkId))
        exact.push({
          name: friend.alias,
          nick: friend.nick,
          flowerName: friend.remark,
          userId: null,
          openDingTalkId: friend.openDingTalkId,
        });
    }
    if (!hasMore) break;
    nextCursor = cursor;
    if (visited.has(nextCursor))
      return { state: 'recipient_unresolved', reason: 'incomplete', candidates: exact };
    visited.add(nextCursor);
  }
  if (exact.length !== 1)
    return {
      state: 'recipient_unresolved',
      reason: exact.length ? 'ambiguous' : 'no_exact_match',
      candidates: exact.length ? exact : result,
    };
  const person = exact[0]!;
  if (person.openDingTalkId) return { flag: '--open-dingtalk-id=' + person.openDingTalkId };
  if (person.userId) return { flag: '--user=' + person.userId };
  return { state: 'recipient_unresolved', reason: 'missing_id', candidates: exact };
}

export function withSendTargets(page: JsonValue): JsonValue {
  if (!page || typeof page !== 'object' || !('chats' in page) || !Array.isArray(page.chats))
    return page;
  return {
    ...page,
    chats: page.chats.map((chat: JsonValue) => {
      if (
        !chat ||
        typeof chat !== 'object' ||
        !('conversationType' in chat) ||
        chat.conversationType !== 'direct' ||
        typeof chat.name !== 'string' ||
        !chat.name.trim()
      )
        return chat;
      return { ...chat, sendTarget: { targetType: 'user', target: chat.name } };
    }),
  };
}
