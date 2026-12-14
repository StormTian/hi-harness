import { createHash } from 'node:crypto';
import { ChannelError, type Event } from '@hi-harness/contracts';
import { serveChannelWorker } from '@hi-harness/plugin-sdk/channel-worker';
import { mailCheckpoint, type searchMail } from './mail.js';

serveChannelWorker(async (input, run) => {
  const { profile, until } = input as { profile: string; until: number };
  const checkpoint = mailCheckpoint.parse(await run.request('checkpoint'));
  if (checkpoint.profile !== profile) throw new ChannelError('unauthorized');
  const mailboxes = (await run.request('mailboxes')) as string[];
  if (!mailboxes.length) throw new ChannelError('not_connected');
  // 每个邮箱独立推进。一个邮箱的授权过期不会阻塞其他邮箱的后续收件。
  let failure: unknown;
  for (const email of mailboxes) {
    try {
      let through = checkpoint.mailboxes[email] ?? checkpoint.through;
      while (through < until) {
        const start = Math.max(checkpoint.startedAt, through - 60_000);
        const end = Math.min(through + 86_400_000, until);
        const query =
          'folderId:2 AND date>=' +
          new Date(start).toISOString() +
          ' AND date<=' +
          new Date(end).toISOString();
        let cursor: string | null = null;
        const seen = new Set<string>();
        do {
          const page = (await run.request('page', { email, query, cursor })) as Awaited<
            ReturnType<typeof searchMail>
          >;
          for (const mail of page.messages) {
            const at = Date.parse(mail.receivedAt);
            if (at < start || at > end) continue;
            const event: Event = {
              request_id: createHash('sha256')
                .update(JSON.stringify(['dingtalk.mail', profile, email, mail.messageId]))
                .digest('hex'),
              timestamp: new Date(at).toISOString(),
              client: {
                os: 'service',
                app: 'dingtalk.mail',
                detail: { account: email, message_id: mail.messageId },
              },
              body: { subject: mail.subject, from: mail.from, text: mail.snippet },
            };
            await run.commit({ event });
          }
          cursor = page.nextCursor;
          if (cursor && seen.has(cursor)) throw new ChannelError('unavailable');
          if (cursor) seen.add(cursor);
          run.progress('mail.page');
        } while (cursor);
        checkpoint.mailboxes[email] = end;
        await run.commit({ checkpoint });
        through = end;
      }
    } catch (error) {
      run.signal.throwIfAborted();
      failure = error;
    }
  }
  if (failure) throw failure;
});
