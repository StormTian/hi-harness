import { createHash } from 'node:crypto';
import { ChannelError, type JsonValue } from '@hi-harness/contracts';
import type { ChannelPluginContext } from '@hi-harness/plugin-sdk';
import { z } from 'zod';
import { watermark } from './messages.js';

export const mailCheckpoint = watermark.extend({
  mailboxes: z.record(z.string(), z.number().int()).default({}),
});

export const mailbox = z.email().max(254);
const accepted = z.union([z.literal(true), z.literal('true')]);
const addresses = z.object({
  success: accepted,
  emailAccounts: z.array(
    z.union([mailbox, z.object({ email: mailbox }).transform((v) => v.email)]),
  ),
});

export type MailRun = (args: string[], signal?: AbortSignal) => Promise<JsonValue>;
export async function mailboxes(run: MailRun, signal?: AbortSignal) {
  const result = addresses.safeParse(await run(['mail', 'mailbox', 'list'], signal));
  if (!result.success) throw new ChannelError('unavailable');
  return [...new Set(result.data.emailAccounts)];
}

export function selectMailbox(list: string[], requested?: string) {
  if (requested) {
    const match = list.find((email) => email.toLowerCase() === requested.toLowerCase());
    if (!match) throw new ChannelError('invalid_input');
    return match;
  }
  if (list.length === 1) return list[0]!;
  return { state: list.length ? 'mailbox_selection_required' : 'no_mailbox', mailboxes: list };
}

const summary = z.object({
  id: z.string().min(1),
  subject: z.string().nullish(),
  from: z.object({ email: z.string(), name: z.string().nullish() }),
  receivedDateTime: z.iso.datetime({ offset: true }),
  summary: z.string().nullish(),
});
const emptyRow = z.strictObject({
  toRecipients: z.null().optional(),
  ccRecipients: z.null().optional(),
  bccRecipients: z.null().optional(),
  replyTo: z.null().optional(),
  tags: z.null().optional(),
});
export async function searchMail(
  run: MailRun,
  email: string,
  query: string,
  limit: number,
  cursor?: string,
  signal?: AbortSignal,
) {
  const value = await run(
    [
      'mail',
      'message',
      'search',
      '--email=' + email,
      '--query=' + query,
      '--limit=' + limit,
      ...(cursor ? ['--cursor=' + cursor] : []),
    ],
    signal,
  );
  const page = z
    .object({
      success: accepted,
      messages: z.array(z.unknown()),
      nextCursor: z.string(),
      total: z.union([z.string().regex(/^\d+$/), z.number().int().nonnegative()]),
    })
    .safeParse(value);
  if (!page.success) throw new ChannelError('unavailable');
  const { messages, total, nextCursor } = page.data;
  const next = nextCursor === '$' ? '' : nextCursor;
  // 钉钉的零命中响应可能包含一条仅有空收件人字段的占位记录。
  if (Number(total) === 0) {
    if (
      next ||
      (messages.length && !(messages.length === 1 && emptyRow.safeParse(messages[0]).success))
    )
      throw new ChannelError('unavailable');
    return { messages: [], nextCursor: null };
  }
  const rows = z.array(summary).safeParse(messages);
  if (!rows.success || (next && next === cursor)) throw new ChannelError('unavailable');
  return {
    messages: rows.data.map((row) => ({
      messageId: row.id,
      subject: row.subject ?? '',
      from: row.from.email || row.from.name || '',
      receivedAt: row.receivedDateTime,
      snippet: row.summary ?? '',
    })),
    nextCursor: next || null,
  };
}

export const mailSendSchema = z.strictObject({
  mailbox: mailbox.optional(),
  to: z.array(mailbox).min(1).max(100),
  cc: z.array(mailbox).min(1).max(100).optional(),
  subject: z
    .string()
    .trim()
    .min(1)
    .max(998)
    .regex(/^[^\u0000-\u001f\u007f]+$/u),
  text: z.string().min(1).max(64000),
  idempotencyKey: z
    .string()
    .min(1)
    .max(128)
    .regex(/^[A-Za-z0-9_-]+$/),
});

export async function sendMail(
  host: ChannelPluginContext,
  connectionId: string,
  profile: string,
  run: MailRun,
  signal: AbortSignal,
  input: JsonValue,
) {
  const parsed = mailSendSchema.safeParse(input);
  if (!parsed.success) throw new ChannelError('invalid_input');
  const { to, cc, subject, text, idempotencyKey } = parsed.data;
  if (!text.trim() || text.includes('\0') || Buffer.byteLength(text) > 64000)
    throw new ChannelError('invalid_input');
  const from = selectMailbox(await mailboxes(run, signal), parsed.data.mailbox);
  if (typeof from !== 'string') return from;
  const key =
    'mail_send_' +
    createHash('sha256')
      .update(JSON.stringify([profile, idempotencyKey]))
      .digest('hex');
  const fingerprint = createHash('sha256')
    .update(JSON.stringify([from, to, cc, subject, text]))
    .digest('hex');
  const saved = await host.loadCheckpoint(connectionId, key);
  const receipt = z.object({
    internetMessageId: z.string().min(1).optional(),
    messageId: z.string().min(1).optional(),
  });
  let ids: z.infer<typeof receipt>;
  if (saved !== null) {
    const previous = receipt.extend({ fingerprint: z.string() }).parse(saved);
    if (previous.fingerprint !== fingerprint) throw new ChannelError('invalid_input');
    ids = previous;
  } else {
    await host.saveCheckpoint(connectionId, { fingerprint }, key, signal);
    try {
      const result = await run(
        [
          'mail',
          'message',
          'send',
          '--from=' + from,
          '--to=' + to.join(','),
          ...(cc ? ['--cc=' + cc.join(',')] : []),
          '--subject=' + subject,
          '--content=' + text,
          '--yes',
        ],
        signal,
      );
      const sent = receipt.extend({ success: accepted }).parse(result);
      ids = sent;
      if (sent.internetMessageId || sent.messageId)
        await host.saveCheckpoint(
          connectionId,
          {
            fingerprint,
            ...(sent.internetMessageId ? { internetMessageId: sent.internetMessageId } : {}),
            ...(sent.messageId ? { messageId: sent.messageId } : {}),
          },
          key,
          signal,
        );
    } catch {
      // 发送命令可能已提交邮件，保留意图并禁止重复投递。
      throw new ChannelError('unknown_outcome');
    }
  }
  if (!ids.internetMessageId && !ids.messageId) throw new ChannelError('unknown_outcome');
  const result = {
    mailbox: from,
    ...(ids.messageId ? { messageId: ids.messageId } : {}),
    ...(ids.internetMessageId ? { internetMessageId: ids.internetMessageId } : {}),
  };
  if (ids.internetMessageId) {
    try {
      const check = z
        .object({
          success: accepted,
          sendStatus: z.enum([
            'success',
            'failed',
            'partial_success',
            'posting',
            'none',
            'unknown',
          ]),
        })
        .safeParse(
          await run(
            [
              'mail',
              'message',
              'verify',
              '--email=' + from,
              '--internet-message-id=' + ids.internetMessageId,
            ],
            signal,
          ),
        );
      if (check.success) return { ...result, state: check.data.sendStatus };
    } catch {
      // 查询投递状态失败时仍返回已保存的提交回执。
    }
  }
  return { ...result, state: 'accepted' };
}
