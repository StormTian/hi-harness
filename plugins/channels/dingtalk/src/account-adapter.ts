import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';

import { promisify } from 'node:util';
import {
  ChannelError,
  type JsonValue,
  type ChannelAdapter,
  type Event,
  type PluginHttpRequest,
} from '@hi-harness/contracts';

import { createChannelWorker, type ChannelPluginContext } from '@hi-harness/plugin-sdk';
import { z } from 'zod';

import { calendarDetail, identifyCalendarChange } from './calendar.js';
import { listenEvents } from './stream.js';
import {
  subscriptions,
  permissions,
  preferenceSchema,
  enabledSince,
  optionsFor,
  editSchema,
  businessEvent,
  type Group,
  type Preferences,
  type Section,
} from './preferences.js';
import { directKey, groupKey, pushedMessage } from './messages.js';
import { dwsTime, watermark, deliveredId, type CollectionCommit, type Window } from './messages.js';
import { resolveRecipient, withSendTargets, type Recipient } from './recipient.js';
import { mailCheckpoint, mailboxes, searchMail, selectMailbox, sendMail } from './mail.js';
import { command, sendInput, mailListSchema, mailReadSchema, parse } from './tools.js';

const execute = promisify(execFile);
const reconcileIntervalMs = 5 * 60_000;
// DWS 将未命中文档表示为校验错误，其他校验错误仍须报告给调用方。
function emptyDocumentSearch(stderr: string) {
  try {
    const error = JSON.parse(stderr)?.error;
    return error?.message === '没搜到文档';
  } catch {
    return false;
  }
}

const auth = z.object({
  authenticated: z.boolean(),
  corp_id: z.string().min(1).optional(),
  user_id: z.string().min(1).optional(),
  user_name: z.string().optional(),
});
export async function runDws(
  cli: string,
  env: NodeJS.ProcessEnv,
  args: string[],
  lifetime: AbortSignal,
  body?: string,
): Promise<JsonValue> {
  let stdout: string;
  try {
    const task = execute(cli, [...args, '--format=json'], {
      env,
      signal: lifetime,
      timeout: 45_000,
      killSignal: 'SIGKILL',
      maxBuffer: 2 * 1024 * 1024,
      encoding: 'utf8',
    });
    if (body !== undefined) {
      // 子进程提前退出时写端可能关闭，命令退出状态和送达回执决定结果。
      task.child.stdin?.on('error', () => {});
      task.child.stdin?.end(body);
    }
    ({ stdout } = await task);
  } catch (error) {
    if (lifetime.aborted) throw new ChannelError('not_connected');
    const { code, stderr } = error as { code?: number; stderr?: string };
    if (code === 3 && args[1] === '+find-doc' && stderr && emptyDocumentSearch(stderr))
      return { documents: [], count: 0 };
    if (code === 2) throw new ChannelError('unauthorized');
    if (code === 3) throw new ChannelError('invalid_input');
    if (code === 4) throw new ChannelError('insufficient_scope');
    throw new ChannelError('unavailable');
  }
  try {
    return JSON.parse(stdout) as JsonValue;
  } catch {
    throw new ChannelError('unavailable');
  }
}

export interface DingTalkAccount {
  profile: string;
  corpId: string;
  userId: string;
  corpName?: string | undefined;
  userName?: string | undefined;
}
export function accountAdapter(
  host: ChannelPluginContext,
  cli: string,
  env: NodeJS.ProcessEnv,
  identity: DingTalkAccount,
): ChannelAdapter & {
  enabledSubscriptions(): { id: string; label: string }[];
  canSend(): boolean;
  findRecipient(name: string, friendsOnly: boolean): Promise<Recipient>;
  senderOpenId(): Promise<string | undefined>;
  sendResolved(value: ReturnType<typeof sendInput>, flag: string): Promise<JsonValue>;
} {
  const stop = new AbortController();
  const signal = AbortSignal.any([host.signal, stop.signal]);
  const { profile, userId } = identity;
  let connectionId: string;

  const run = (args: string[], lifetime = signal, body?: string) =>
    runDws(cli, env, args, lifetime, body);
  async function checkAccount(lifetime = signal) {
    const result = auth.safeParse(
      await run(['auth', 'status', '--readonly', '--profile=' + profile], lifetime),
    );
    if (!result.success) throw new ChannelError('unavailable');
    if (
      !result.data.authenticated ||
      result.data.corp_id !== identity.corpId ||
      result.data.user_id !== userId
    )
      throw new ChannelError('unauthorized');
  }
  let prefs: Preferences = { subscriptions: {}, permissions: {} };
  let prefsKey: string;
  let updates = Promise.resolve();
  const streams = new Map<Group, { abort: AbortController; done: Promise<void> }>();
  const activeKeys = (group: Group) =>
    Object.keys(subscriptions[group]).filter((key) => enabledSince(prefs, key) !== null);
  function allowedAt(id: string, timestamp: string) {
    const since = enabledSince(prefs, id);
    return since !== null && Date.parse(timestamp) >= since;
  }
  function publish(event: Event, via: 'event' | 'backfill') {
    return host.publish({
      ...event,
      client: { ...event.client, detail: { ...event.client.detail, received_via: via } },
    });
  }
  function requirePermission(id: string) {
    if (prefs.permissions[id] === false) throw new ChannelError('insufficient_scope');
  }
  function imEventKey(event: Event) {
    const conversation = event.client.detail?.source_conversation as { kind?: string } | undefined;
    return conversation?.kind === 'direct' ? directKey : groupKey;
  }
  const runForProfile = (args: string[], lifetime = signal) =>
    run([...args, '--profile=' + profile], lifetime);
  let mailStartedAt: number;
  let mailWorker: ReturnType<typeof createChannelWorker> | undefined;
  const createMailWorker = () =>
    createChannelWorker({
      url: new URL('./mail-worker.js', import.meta.url),
      reportSyncStatus: (status, kind) => host.reportSyncStatus?.(status, kind),
      async request(operation, input, ctx) {
        const lifetime = AbortSignal.any([signal, ctx.signal]);
        if (operation === 'checkpoint') {
          await checkAccount(lifetime);
          const saved = await host.loadCheckpoint(connectionId, 'mail');
          if (saved !== null) {
            const checkpoint = mailCheckpoint.parse(saved);
            if (
              checkpoint.profile === profile &&
              checkpoint.startedAt >=
                Math.max(progress.startedAt, enabledSince(prefs, 'inbox') ?? Infinity)
            )
              return checkpoint;
          }
          const checkpoint = {
            profile,
            startedAt: mailStartedAt,
            through: mailStartedAt,
          };
          await host.saveCheckpoint(connectionId, checkpoint, 'mail', lifetime);
          return checkpoint;
        }
        if (operation === 'mailboxes') return mailboxes(runForProfile, lifetime);
        if (operation !== 'page') throw new ChannelError('unsupported');
        const { email, query, cursor } = input as {
          email: string;
          query: string;
          cursor?: string;
        };
        return searchMail(runForProfile, email, query, 100, cursor, lifetime);
      },
      async commit(input, ctx) {
        ctx.signal.throwIfAborted();
        const value = input as CollectionCommit;
        if ('event' in value) {
          if (allowedAt('inbox', value.event.timestamp)) await publish(value.event, 'backfill');
        } else await host.saveCheckpoint(connectionId, value.checkpoint, 'mail', ctx.signal);
      },
    });
  type ReconcileGroup = 'calendar' | 'oa' | 'todo';
  const reconcilers = new Map<ReconcileGroup, ReturnType<typeof createChannelWorker>>();
  function startReconciler(group: ReconcileGroup, lifetime: AbortSignal) {
    const activatedAt = Date.now();
    const instance = createChannelWorker({
      url: new URL(
        group === 'calendar' ? './calendar-worker.js' : './work-item-worker.js',
        import.meta.url,
      ),
      reportSyncStatus: (status, kind) => host.reportSyncStatus?.(status, kind),
      async request(operation, input, ctx) {
        const active = AbortSignal.any([lifetime, ctx.signal]);
        if (operation === 'checkpoint') {
          let checkpoint = await host.loadCheckpoint(connectionId, group);
          // 已有安装没有审批和待办的历史收取标记，首次启用时先持久化边界，避免重复提醒旧活动。
          if (checkpoint === null && group !== 'calendar') {
            checkpoint = { startedAt: activatedAt, through: activatedAt };
            await host.saveCheckpoint(connectionId, checkpoint, group, active);
          }
          await checkAccount(active);
          return checkpoint;
        }
        if (operation !== 'query') throw new ChannelError('unsupported');
        return runForProfile(input as string[], active);
      },
      async commit(input, ctx) {
        const active = AbortSignal.any([lifetime, ctx.signal]);
        active.throwIfAborted();
        const value = input as { event: Event } | { checkpoint: JsonValue };
        if ('checkpoint' in value)
          return host.saveCheckpoint(connectionId, value.checkpoint, group, active);
        const kind = value.event.client.detail.event_type;
        if (typeof kind === 'string' && allowedAt(kind, value.event.timestamp))
          await publish(value.event, 'backfill');
      },
    });
    instance.start(
      {
        intervalMs: reconcileIntervalMs,
        timing: 'after-completion',
        input: () => ({
          profile,
          group,
          userId,
          selected: activeKeys(group),
          corpId: identity.corpId,
          until: Date.now(),
          startedAt: progress.startedAt,
        }),
      },
      { groupId: group, signal: lifetime, progress() {} },
    );
    return instance;
  }
  let progress: Window;
  let writes = Promise.resolve();
  function advance(next: Window, lifetime: AbortSignal) {
    const write = writes.then(async () => {
      lifetime.throwIfAborted();
      if (next.through <= progress.through) return;
      await host.saveCheckpoint(connectionId, next, 'messages', lifetime);
      progress = next;
    });
    writes = write.catch(() => {});
    return write;
  }
  const worker = createChannelWorker({
    url: new URL('./collection-worker.js', import.meta.url),
    reportSyncStatus: (status) => host.reportSyncStatus?.(status, 'poll'),
    async request(operation, input, ctx) {
      const lifetime = AbortSignal.any([signal, ctx.signal]);
      if (operation === 'checkpoint') {
        await checkAccount(lifetime);
        return progress;
      }
      if (operation !== 'page') throw new ChannelError('unsupported');
      const { start, end, cursor } = input as {
        start: number;
        end: number;
        cursor: string;
      };
      return run(
        [
          'chat',
          'message',
          'list-all',
          '--start=' + dwsTime(start),
          '--end=' + dwsTime(end),
          '--cursor=' + cursor,
          '--limit=50',
          '--no-reactions',
          '--profile=' + profile,
        ],
        lifetime,
      );
    },
    async commit(input, ctx) {
      ctx.signal.throwIfAborted();
      const value = input as CollectionCommit;
      if ('event' in value) {
        if (allowedAt(imEventKey(value.event), value.event.timestamp))
          await publish(value.event, 'backfill');
      } else await advance(value.checkpoint, ctx.signal);
    },
  });

  let history: Promise<void> | undefined;
  let pendingUntil = 0;
  function syncHistory() {
    if (!activeKeys('im').length || signal.aborted) return Promise.resolve();

    pendingUntil = Math.max(pendingUntil, Date.now());
    if (!history)
      history = (async () => {
        while (pendingUntil) {
          const until = pendingUntil;
          pendingUntil = 0;
          await worker.run(
            { profile, userId, until },
            { groupId: 'messages', signal, progress() {} },
          );
        }
      })().finally(() => {
        history = undefined;
      });
    return history;
  }

  let messageTimer: ReturnType<typeof setTimeout> | undefined;
  let repairGeneration = 0;
  let messagesOnline = false;
  function cancelMessageTimer() {
    repairGeneration++;
    clearTimeout(messageTimer);
  }
  function repair() {
    cancelMessageTimer();
    const generation = repairGeneration;
    const schedule = (wait: number) => {
      if (generation !== repairGeneration || signal.aborted) return;
      messageTimer = setTimeout(attempt, wait);
      messageTimer.unref();
    };
    const attempt = () => {
      if (generation !== repairGeneration || signal.aborted) return;
      void syncHistory().then(
        () => {
          if (messagesOnline) schedule(reconcileIntervalMs);
        },
        (error: unknown) => {
          if (
            error instanceof ChannelError &&
            ['unauthorized', 'insufficient_scope'].includes(error.code)
          )
            return;
          schedule(30_000);
        },
      );
    };
    attempt();
  }

  const lookup = (name: string, friendsOnly: boolean) =>
    resolveRecipient((args) => run([...args, '--profile=' + profile]), name, friendsOnly);

  async function sendOnce(
    value: ReturnType<typeof sendInput>,
    recipientFlag: string,
  ): Promise<{ state: 'sent'; messageId: string } | { state: 'unknown_outcome' }> {
    requirePermission('dingtalk_chat_send');
    const { targetType, target, text, idempotencyKey } = value;
    await checkAccount();
    const key =
      'send_' +
      createHash('sha256')
        .update(JSON.stringify([profile, idempotencyKey]))
        .digest('hex');
    const fingerprint = createHash('sha256')
      .update(JSON.stringify([profile, targetType, target, text]))
      .digest('hex');
    const legacyKey = 'send_' + createHash('sha256').update(idempotencyKey).digest('hex');
    const saved =
      (await host.loadCheckpoint(connectionId, key)) ??
      (await host.loadCheckpoint(connectionId, legacyKey));
    if (saved !== null) {
      const previous = z
        .object({ fingerprint: z.string(), messageId: z.string().optional() })
        .parse(saved);
      if (previous.fingerprint !== fingerprint) throw new ChannelError('invalid_input');
      return previous.messageId
        ? { state: 'sent', messageId: previous.messageId }
        : { state: 'unknown_outcome' };
    }
    requirePermission('dingtalk_chat_send');
    // 先记下发送意图，进程中断后同一操作也不会再次调用发送接口。
    await host.saveCheckpoint(connectionId, { fingerprint }, key, signal);
    try {
      const result = await run(
        [
          'chat',
          '+messages-send',
          '--as=user',
          recipientFlag,
          '--text=-',
          '--body-stdin',
          '--wait-delivery',
          '--idempotency-key=' + idempotencyKey,
          '--yes',
          '--profile=' + profile,
        ],
        signal,
        text,
      );
      const messageId = deliveredId(result, idempotencyKey);
      if (messageId)
        await host.saveCheckpoint(connectionId, { fingerprint, messageId }, key, signal);
      return messageId ? { state: 'sent', messageId } : { state: 'unknown_outcome' };
    } catch {
      // 发起调用后的错误可能发生在回执查询阶段，保留待确认的记录。
      return { state: 'unknown_outcome' };
    }
  }
  let sending = Promise.resolve();
  function queueSend<T>(operation: () => Promise<T>) {
    const result = sending.then(operation);
    sending = result.then(
      () => {},
      () => {},
    );
    return result;
  }
  function send(input: JsonValue) {
    const value = sendInput(input);
    return queueSend(() => sendOnce(value, '--' + value.targetType + '=' + value.target));
  }
  async function publishIM(event: Event) {
    const at = Date.parse(event.timestamp);
    if (at < progress.startedAt || !allowedAt(imEventKey(event), event.timestamp)) return;
    // 单条推送只能证明本条已收到；消息检查点只由完整历史查询推进。
    await publish(event, 'event');
  }
  async function restart(group: Group) {
    if (group === 'mail') {
      await mailWorker?.close();
      mailWorker = undefined;
      if (!signal.aborted && activeKeys(group).length) {
        mailStartedAt = enabledSince(prefs, 'inbox') || Date.now();
        mailWorker = createMailWorker();
        mailWorker.start(
          {
            intervalMs: reconcileIntervalMs,
            timing: 'after-completion',
            input: () => ({ profile, until: Date.now() }),
          },
          { groupId: 'mail', signal, progress() {} },
        );
      }
      return;
    }
    if (group === 'im') {
      messagesOnline = false;
      cancelMessageTimer();
    }
    const previous = streams.get(group);
    if (previous) {
      previous.abort.abort();
      await previous.done;
      streams.delete(group);
    }
    if (group !== 'im') {
      await reconcilers.get(group)?.close();
      reconcilers.delete(group);
    }
    const selected = activeKeys(group);
    if (signal.aborted || !selected.length) return;
    const abort = new AbortController();
    const calendar = group === 'calendar';
    const lifetime = AbortSignal.any([signal, abort.signal]);
    const pushOnly =
      group === 'im' ||
      (group === 'todo' && selected.every((key) => key === 'user_todo_task_delete'));
    const reconciler = pushOnly ? undefined : startReconciler(group, lifetime);
    if (group !== 'im' && reconciler) reconcilers.set(group, reconciler);
    const reconcile = () => {
      void reconciler?.sync().catch(() => {});
    };
    const done = listenEvents({
      cli,
      env,
      profile,
      signal: lifetime,
      checkAccount,
      groupId: group === 'im' ? 'messages-stream' : group + '-stream',
      keys: calendar ? ['user_calendar_event_changed'] : selected,
      filters: calendar ? ['--calendar-ids=primary', '--change-types=' + selected.join(',')] : [],
      decode: (raw) =>
        group === 'im' ? pushedMessage(profile, raw) : businessEvent(group, profile, raw),
      report: (status) => host.reportSyncStatus?.(status, 'background'),
      online: (connected) => {
        if (connected) reconcile();
        if (group === 'im') {
          messagesOnline = connected;
          if (connected) repair();
          else cancelMessageTimer();
        }
      },
      repair: () => {
        reconcile();
        if (group === 'im') repair();
      },
      async publish(event) {
        if (group === 'im') return publishIM(event);
        const kind = event.client.detail.event_type;
        if (typeof kind !== 'string' || !allowedAt(kind, event.timestamp)) return;
        if (calendar) {
          const id = event.client.detail.calendar_event_id;
          let revision = Date.parse(event.timestamp);
          if (kind === 'eventUpdated' && typeof id === 'string') {
            try {
              const current = await calendarDetail((args) => runForProfile(args, lifetime), id);
              if (current.updateTime <= revision + 999) revision = current.updateTime;
            } catch (error) {
              // 上游仅推送变更时间，详情已删除或临时不可读时仍保留原始通知。
              lifetime.throwIfAborted();
              if (!(error instanceof ChannelError || error instanceof z.ZodError)) throw error;
            }
          }
          event = identifyCalendarChange(profile, event, revision);
        }
        lifetime.throwIfAborted();
        if (allowedAt(kind, event.timestamp)) await publish(event, 'event');
      },
    });
    streams.set(group, { abort, done });
  }
  function sectionFor(path: string): Section {
    if (path === '/subscriptions') return 'subscriptions';
    if (path === '/permissions') return 'permissions';
    throw new ChannelError('not_found');
  }
  function view(section: Section) {
    return {
      body: { connected: true, account: prefsKey, groups: optionsFor(section, prefs) },
    };
  }
  function updateHttp(path: string, request: PluginHttpRequest) {
    const section = sectionFor(path);
    const parsed = editSchema.safeParse(request.body);
    if (!parsed.success || parsed.data.account !== prefsKey)
      throw new ChannelError('invalid_input');
    const { id, enabled } = parsed.data;
    const definitions = section === 'subscriptions' ? subscriptions : permissions;
    const group = Object.entries(definitions).find(([, entries]) =>
      Object.hasOwn(entries, id),
    )?.[0];
    if (!group) throw new ChannelError('invalid_input');
    const change = updates.then(async () => {
      signal.throwIfAborted();
      const current =
        section === 'subscriptions'
          ? enabledSince(prefs, id) !== null
          : prefs.permissions[id] !== false;
      if (current !== enabled) {
        const next = structuredClone(prefs);
        if (section === 'subscriptions') next.subscriptions[id] = enabled ? Date.now() : null;
        else next.permissions[id] = enabled;
        await host.saveCheckpoint(connectionId, next, prefsKey, signal);
        signal.throwIfAborted();
        prefs = next;
        if (section === 'subscriptions') await restart(group as Group);
      }
      return view(section);
    });
    updates = change.then(
      () => {},
      () => {},
    );
    return change;
  }
  return {
    enabledSubscriptions: () =>
      optionsFor('subscriptions', prefs).flatMap((group) =>
        group.options.filter((o) => o.enabled).map((o) => ({ id: o.id, label: o.label[0]! })),
      ),
    canSend: () => prefs.permissions.dingtalk_chat_send !== false,
    async findRecipient(name, friendsOnly) {
      requirePermission('dingtalk_chat_send');
      await checkAccount();
      return lookup(name, friendsOnly);
    },
    async senderOpenId() {
      const self = z
        .object({
          success: z.literal(true),
          result: z.array(
            z.object({
              orgEmployeeModel: z.object({
                corpId: z.string(),
                userId: z.string(),
                openDingTalkId: z.string().optional(),
              }),
            }),
          ),
        })
        .safeParse(await run(['contact', 'user', 'get-self', '--profile=' + profile]));
      return self.success
        ? self.data.result.find(
            (p) =>
              p.orgEmployeeModel.corpId === identity.corpId && p.orgEmployeeModel.userId === userId,
          )?.orgEmployeeModel.openDingTalkId
        : undefined;
    },
    async sendResolved(value, flag) {
      const result = await queueSend(() => sendOnce(value, flag));
      if (result.state === 'unknown_outcome') throw new ChannelError('unknown_outcome');
      return result;
    },
    capabilities: () => ({
      ingress: ['stream', 'poll'],
      outbound: true,
      resumable: true,
    }),

    async start(connection) {
      connectionId = connection.connectionId;
      const previous = await host.loadCheckpoint(connectionId, 'messages');
      const saved = previous === null ? null : watermark.parse(previous);
      if (saved?.profile === profile) progress = saved;
      else {
        const now = Math.floor(Date.now() / 1000) * 1000;
        progress = { profile, startedAt: now, through: now };
        await host.saveCheckpoint(connectionId, progress, 'messages', signal);
      }
      prefsKey = 'prefs_' + createHash('sha256').update(profile).digest('hex');
      const preferences = await host.loadCheckpoint(connectionId, prefsKey);
      if (preferences !== null) prefs = preferenceSchema.parse(preferences);
      for (const group of Object.keys(subscriptions) as Group[]) await restart(group);
    },
    async stop() {
      stop.abort();
      cancelMessageTimer();
      await updates;
      await Promise.all([...streams.values()].map((entry) => entry.done));
      await Promise.all([
        worker.close(),
        mailWorker?.close(),
        ...Array.from(reconcilers.values(), (worker) => worker.close()),
        history?.catch(() => {}),
        writes,
        sending,
      ]);
    },
    handleHttp(method, path, request) {
      if (method === 'POST') return updateHttp(path, request);
      return Promise.resolve(view(sectionFor(path)));
    },
    updateHttp,
    sync: (ctx) =>
      ctx?.groupId === 'calendar' || ctx?.groupId === 'oa' || ctx?.groupId === 'todo'
        ? (reconcilers.get(ctx.groupId)?.sync() ?? Promise.resolve())
        : ctx?.groupId === 'mail'
          ? (mailWorker?.sync() ?? Promise.resolve())
          : syncHistory(),
    async deliver(input) {
      const body = z
        .strictObject({
          targetType: z.enum(['group', 'user', 'open-dingtalk-id']),
          text: z.string(),
        })
        .safeParse(input.body);
      if (!body.success || input.connectionId !== connectionId)
        throw new ChannelError('invalid_input');
      const result = await send({
        ...body.data,
        target: input.recipientRef,
        idempotencyKey: input.idempotencyKey,
      });
      return result.state === 'sent'
        ? {
            deliveryId: input.deliveryId,
            state: 'sent',
            sourceReceiptId: result.messageId,
          }
        : { deliveryId: input.deliveryId, state: 'unknown_outcome' };
    },
    async invokeTool(name, input) {
      requirePermission(name);
      if (name === 'dingtalk_mail_send') {
        return queueSend(async () => {
          await checkAccount();
          requirePermission(name);
          return sendMail(host, connectionId, profile, runForProfile, signal, input);
        });
      }
      if (name === 'dingtalk_mail_list' || name === 'dingtalk_mail_read') {
        const params =
          name === 'dingtalk_mail_list'
            ? parse(mailListSchema, input)
            : parse(mailReadSchema, input);
        await checkAccount();
        const email = selectMailbox(await mailboxes(runForProfile), params.mailbox);
        if (typeof email !== 'string') return email;
        if ('messageId' in params)
          return runForProfile([
            'mail',
            '+message',
            '--email=' + email,
            '--id=' + params.messageId,
          ]);
        return {
          mailbox: email,
          ...(await searchMail(
            runForProfile,
            email,
            params.query ?? 'folderId:2',
            params.limit,
            params.cursor,
          )),
        };
      }
      if (name === 'dingtalk_chat_send') {
        const result = await send(input);
        if (result.state === 'unknown_outcome') throw new ChannelError('unknown_outcome');
        return result;
      }
      const args = command(name, input);
      await checkAccount();
      const result = await run([...args, '--profile=' + profile]);
      signal.throwIfAborted();
      return name === 'dingtalk_chat_list' ? withSendTargets(result) : result;
    },
  };
}
