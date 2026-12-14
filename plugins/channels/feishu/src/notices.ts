import { ChannelError } from '@hi-harness/contracts';
import type { ChannelPluginContext, ChannelWorkerContext } from '@hi-harness/plugin-sdk';
import { z } from 'zod';
import type { FeishuIdentity } from './cli.js';
import { normalizeNotice } from './docs.js';

const id = z.string().min(1);
const noticeSchema = z
  .object({
    type: z.literal('drive.notice.comment_add_v1'),
    event_id: id,
    app_id: id,
    tenant_key: id,
    to_open_id: id,
    file_type: id,
    file_token: id,
    comment_id: id,
    reply_id: id.nullable().default(null),
    notice_type: z.enum(['add_comment', 'add_reply']),
    is_mentioned: z.boolean(),
  })
  .refine((n) => n.notice_type === 'add_comment' || n.reply_id !== null, {
    path: ['reply_id'],
  });
type Notice = z.infer<typeof noticeSchema>;
const preflight = z.object({
  data: z.object({
    decision: z.object({
      status: z.string(),
      preconditions: z.array(z.object({ name: id, status: id, hint: z.string().optional() })),
    }),
  }),
});
type NoticeState = {
  status: 'checking' | 'blocked' | 'ready' | 'unavailable';
  message: string;
  configurationUrl?: string;
  consoleUrl?: string;
};
type Shared = {
  receivers: Set<(event: Notice) => Promise<void>>;
  abort: AbortController;
  task?: Promise<void>;
  state: NoticeState;
};
const listeners = new Map<string, Shared>();

export function attachNotices(options: {
  host: ChannelPluginContext;
  identity: FeishuIdentity;
  connectionId: string;
  listen(
    signal: AbortSignal,
    onNotice: (value: unknown) => Promise<void>,
    onReady: () => void,
  ): Promise<void>;
  probe(signal: AbortSignal): Promise<unknown>;
}) {
  const { host, identity, connectionId } = options;
  const key = [identity.appId, identity.tenantKey, identity.openId].join(':');
  const active = listeners.get(key);
  const shared: Shared = (active?.abort.signal.aborted ? undefined : active) ?? {
    receivers: new Set(),
    abort: new AbortController(),
    state: { status: 'checking', message: '正在检查个人评论通知' },
  };
  listeners.set(key, shared);

  async function pending(): Promise<Notice[]> {
    const value = await host.loadCheckpoint(connectionId, 'notices');
    if (value === null) return [];
    const saved = z.object({ owner: id, pending: z.array(noticeSchema) }).parse(value);
    return saved.owner === key ? saved.pending : [];
  }
  // App notifications can arrive while the docs worker is acknowledging an earlier notice.
  let writing = Promise.resolve();
  function update(change: (current: Notice[]) => Notice[], signal: AbortSignal) {
    const task = writing.then(async () => {
      signal.throwIfAborted();
      const current = await pending();
      const next = change(current);
      if (next !== current)
        await host.saveCheckpoint(connectionId, { owner: key, pending: next }, 'notices', signal);
    });
    writing = task.catch(() => {});
    return task;
  }
  const receive = (event: Notice) =>
    update(
      (current) =>
        current.some((v) => v.event_id === event.event_id) ? current : [...current, event],
      host.signal,
    );
  shared.receivers.add(receive);
  function refresh() {
    if (shared.task || shared.abort.signal.aborted || !shared.receivers.has(receive)) return;
    const signal = shared.abort.signal;
    shared.task = (async () => {
      const {
        data: { decision },
      } = preflight.parse(await options.probe(signal));
      if (decision.status === 'blocked') {
        const needsConsole = decision.preconditions.find(
          (p) => p.name === 'console_event_published' && p.status === 'blocked',
        );
        const address = needsConsole?.hint?.match(
          /https:\/\/open\.feishu\.cn\/page\/launcher\?[^\s"'<>]+/,
        )?.[0];
        const launcher = address && URL.canParse(address) ? new URL(address) : undefined;
        const matchesApp =
          launcher?.searchParams.get('clientID') === identity.appId &&
          launcher.searchParams.has('addons');
        shared.state = needsConsole
          ? {
              status: 'blocked',
              message:
                '只需以用户身份订阅文档评论通知。若向导还列出机器人进退群或卡片回调，请核对后再确认，也可手动配置。',
              ...(matchesApp ? { configurationUrl: launcher.href } : {}),
              consoleUrl: `https://open.feishu.cn/app/${encodeURIComponent(identity.appId)}/event`,
            }
          : { status: 'blocked', message: '飞书个人评论通知权限尚未就绪，请检查应用与用户授权。' };
        return;
      }
      await options.listen(
        signal,
        async (value) => {
          const event = noticeSchema.parse(value);
          if (
            event.app_id !== identity.appId ||
            event.tenant_key !== identity.tenantKey ||
            event.to_open_id !== identity.openId ||
            event.file_type !== 'docx'
          )
            return;
          const outcomes = await Promise.allSettled(
            [...shared.receivers].map(async (receiver) => {
              try {
                await receiver(event);
              } catch (error) {
                if (shared.receivers.has(receiver)) throw error;
              }
            }),
          );
          for (const outcome of outcomes) if (outcome.status === 'rejected') throw outcome.reason;
        },
        () => {
          shared.state = { status: 'ready', message: '正在接收飞书发给本人的文档评论与回复' };
        },
      );
      if (!signal.aborted) throw new ChannelError('unavailable');
    })()
      .catch(() => {
        if (!signal.aborted)
          shared.state = { status: 'unavailable', message: '个人评论通知中断，将在下次同步时重试' };
      })
      .finally(() => {
        delete shared.task;
      });
  }
  return {
    refresh,
    state: () => shared.state,
    pending,
    ack: (eventId: string, signal: AbortSignal) =>
      update((current) => current.filter((n) => n.event_id !== eventId), signal),
    async close() {
      shared.receivers.delete(receive);
      if (!shared.receivers.size) {
        shared.abort.abort();
        await shared.task;
        if (listeners.get(key) === shared) listeners.delete(key);
      }
      await writing;
    },
  };
}

export async function collectNotices(
  identity: FeishuIdentity,
  run: ChannelWorkerContext,
): Promise<void> {
  const pending = z.array(noticeSchema).parse(await run.request('pendingNotices'));
  let restricted = 0;
  for (const n of pending) {
    run.signal.throwIfAborted();
    run.progress('docs.read_notice');
    if (
      n.app_id !== identity.appId ||
      n.tenant_key !== identity.tenantKey ||
      n.to_open_id !== identity.openId ||
      n.file_type !== 'docx'
    )
      throw new ChannelError('invalid_input');
    try {
      const event = await normalizeNotice(
        {
          identity,
          fileToken: n.file_token,
          commentId: n.comment_id,
          replyId: n.reply_id,
          isReply: n.notice_type === 'add_reply',
          isMentioned: n.is_mentioned,
        },
        (args) => run.request('cli', args),
      );
      // Notifications can arrive before the referenced reply is visible through the read API.
      if (!event) continue;
      await run.commit({ event });
    } catch (error) {
      if (error instanceof ChannelError && error.code === 'insufficient_scope') {
        run.progress('docs.notice_restricted', { restricted: ++restricted });
        continue;
      }
      if (!(error instanceof ChannelError && error.code === 'not_found')) throw error;
    }
    await run.commit({ noticeId: n.event_id });
  }
}
