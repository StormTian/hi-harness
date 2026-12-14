import { createHash } from 'node:crypto';
import { ChannelError, type Event } from '@hi-harness/contracts';
import type { ChannelWorkerContext } from '@hi-harness/plugin-sdk';
import { z } from 'zod';
import type { FeishuIdentity } from './cli.js';

const page = z.object({
  messages: z.array(
    z.object({
      message_id: z.string().min(1),
      date: z.string().default(''),
      error: z.string().nullable().default(null),
      from: z.string().default(''),
      subject: z.string().default(''),
    }),
  ),
  has_more: z.boolean(),
  page_token: z.string().nullish(),
});
export async function listMail(
  run: (args: string[]) => Promise<unknown>,
  limit: number,
  cursor?: string,
  query?: string,
  range?: { start: number; end: number },
) {
  const args = ['mail', '+triage', '--format', 'json', '--max', String(limit)];
  if (cursor) args.push('--page-token=' + cursor);
  if (query) args.push('--query=' + query);
  if (range)
    args.push(
      '--filter',
      JSON.stringify({
        folder: 'INBOX',
        time_range: {
          start_time: new Date(range.start).toISOString(),
          end_time: new Date(range.end).toISOString(),
        },
      }),
    );
  // Unlike other shortcuts, +triage prints the page directly.
  const data = page.parse(await run(args));
  if (data.has_more && (!data.page_token || data.page_token === cursor))
    throw new ChannelError('unavailable');
  return { messages: data.messages, ...(data.has_more ? { nextCursor: data.page_token! } : {}) };
}

const checkpoint = z.object({ owner: z.string(), since: z.number(), through: z.number() });
export async function collectMail(
  identity: FeishuIdentity,
  since: number,
  run: ChannelWorkerContext,
) {
  const owner = JSON.stringify([identity.appId, identity.tenantKey, identity.openId]);
  const saved = checkpoint.nullable().parse(await run.request('checkpoint'));
  const through = saved?.owner === owner && saved.since === since ? saved.through : since;
  const end = Date.now();
  if (end <= through) return;
  const start = Math.max(since, through - 60_000);
  const seen = new Set<string>();
  let cursor: string | undefined;
  do {
    const result = (await run.request('mail', { start, end, cursor })) as Awaited<
      ReturnType<typeof listMail>
    >;
    for (const item of result.messages) {
      if (!item.date) throw new ChannelError('unavailable');
      const at = /^\d+$/.test(item.date)
        ? Number(item.date) * (item.date.length <= 10 ? 1000 : 1)
        : Date.parse(item.date);
      if (!Number.isFinite(at)) throw new ChannelError('unavailable');
      if (at < start || at > end) continue;
      const event: Event = {
        request_id: createHash('sha256')
          .update(JSON.stringify(['feishu.mail', owner, item.message_id]))
          .digest('hex'),
        timestamp: new Date(at).toISOString(),
        client: { os: 'cloud', app: 'feishu.mail', detail: { message_id: item.message_id } },
        body: { subject: item.subject, from: item.from },
      };
      await run.commit({ event });
    }
    cursor = result.nextCursor;
    if (cursor && seen.has(cursor)) throw new ChannelError('unavailable');
    if (cursor) seen.add(cursor);
    run.progress('mail.page');
  } while (cursor);
  await run.commit({ checkpoint: { owner, since, through: end } });
}
