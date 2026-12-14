import { createHash } from 'node:crypto';
import { z } from 'zod';
import {
  ChannelError,
  type ChannelAdapter,
  type ChannelConnection,
  type JsonValue,
  type PluginHttpRequest,
} from '@hi-harness/contracts';
import type { ChannelPluginContext } from '@hi-harness/plugin-sdk';
import { accountAdapter, runDws, type DingTalkAccount } from './account-adapter.js';
import { dwsProfiles } from './desktop-accounts.js';

import { sendInput } from './tools.js';

function object(value: JsonValue | undefined): value is Record<string, JsonValue> {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}
function digest(value: string) {
  return createHash('sha256').update(value).digest('hex');
}
type Entry = { account: DingTalkAccount; adapter: ReturnType<typeof accountAdapter> };

export function multiAccountAdapter(
  host: ChannelPluginContext,
  env: NodeJS.ProcessEnv,
  executable: () => Promise<string>,
): ChannelAdapter {
  const entries = new Map<string, Entry>();
  const stop = new AbortController();
  const signal = AbortSignal.any([host.signal, stop.signal]);
  let cli: string;
  let connection: ChannelConnection;
  let pending = Promise.resolve();
  let authorized = new Set<string>();
  function scope(account: DingTalkAccount): ChannelPluginContext {
    const key = (group: string | undefined) =>
      group === 'messages' ||
      group === 'mail' ||
      group === 'calendar' ||
      group === 'oa' ||
      group === 'todo'
        ? group + '_' + digest(account.profile)
        : group;
    return {
      ...host,
      signal,
      reportSyncStatus(status, kind) {
        // 宿主会在轮询返回 unauthorized 时中止整个连接；局部失效只影响该组织。
        const localFailure =
          kind === 'poll' &&
          status.error === 'unauthorized' &&
          (authorized.size > 1 || !authorized.has(account.profile));
        host.reportSyncStatus?.(
          localFailure ? { ...status, error: 'not_connected' } : status,
          kind,
        );
      },
      async loadCheckpoint(id, group) {
        const saved = await host.loadCheckpoint(id, key(group));
        if (saved !== null || key(group) === group || (group !== 'messages' && group !== 'mail'))
          return saved;
        // 旧版本只有一个采集游标，仅原账号可以继承它。
        const old = await host.loadCheckpoint(id, group);
        return object(old) && old.profile === account.profile ? old : null;
      },
      saveCheckpoint: (id, value, group, lifetime) =>
        host.saveCheckpoint(id, value, key(group), lifetime),
      publish(event) {
        const detail = { ...event.client.detail };
        const conversation = detail.source_conversation;
        if (object(conversation) && typeof conversation.id === 'string') {
          detail.dingtalk_conversation_id = conversation.id;
          const id = JSON.stringify([account.profile, conversation.id]);
          detail.source_conversation_id = id;
          detail.source_conversation = { ...conversation, id };
        }
        const identity = {
          accountId: account.profile,
          organization: account.corpName || account.corpId,
          name: account.userName || account.userId,
        };
        return host.publish({
          ...event,
          client: { ...event.client, detail: { ...detail, dingtalk_account: identity } },
          body: object(event.body) ? { ...event.body, dingtalk_account: identity } : event.body,
        });
      },
    };
  }
  function refresh() {
    const work = pending.then(async () => {
      const snapshot = dwsProfiles.parse(await runDws(cli, env, ['profile', 'list'], signal));
      const active = new Map(
        snapshot.profiles
          .filter((p) => {
            if (p.status !== 'active' && p.status !== 'expired') return false;
            // DWS 的 expired 可能仅表示访问凭据过期，刷新凭据有效时仍可按账号续期。
            const expiry = Date.parse(p.refreshExpAt ?? '');
            return Number.isFinite(expiry) ? expiry > Date.now() : p.status === 'active';
          })
          .map((v) => {
            const profile = v.corpId + ':' + v.userId;
            return [profile, { ...v, profile }];
          }),
      );
      authorized = new Set(active.keys());
      for (const [profile, entry] of entries) {
        if (!active.has(profile)) {
          entries.delete(profile);
          await entry.adapter.stop(connection.connectionId);
        }
      }
      for (const [profile, account] of active) {
        signal.throwIfAborted();
        const previous = entries.get(profile);
        if (previous) {
          Object.assign(previous.account, account);
          continue;
        }
        const adapter = accountAdapter(scope(account), cli, env, account);
        try {
          await adapter.start(connection);
          signal.throwIfAborted();
          entries.set(profile, { account, adapter });
        } catch (error) {
          await adapter.stop(connection.connectionId);
          throw error;
        }
      }
    });
    pending = work.catch(() => {});
    return work;
  }
  const choices = () =>
    Array.from(entries.values(), ({ account: a }) => ({
      accountId: a.profile,
      organization: a.corpName || a.corpId,
      name: a.userName || a.userId,
    }));
  function select(id: JsonValue | undefined) {
    if (id !== undefined) {
      if (typeof id !== 'string' || !entries.has(id)) throw new ChannelError('invalid_input');
      return entries.get(id)!;
    }
    if (!entries.size) throw new ChannelError('not_connected');
    return entries.size === 1 ? entries.values().next().value : undefined;
  }
  async function isolated<T>(account: DingTalkAccount, operation: Promise<T>): Promise<T> {
    try {
      return await operation;
    } catch (error) {
      // 单个账号失效时避免宿主把其他已登录组织一并标记为需要授权。
      if (
        (authorized.size > 1 || !authorized.has(account.profile)) &&
        error instanceof ChannelError &&
        error.code === 'unauthorized'
      )
        throw new ChannelError('not_connected');
      throw error;
    }
  }
  async function readForRouting<T>(query: Promise<T>, multiple: boolean) {
    try {
      return await query;
    } catch (error) {
      // 某份授权暂时查不到时仍保留为候选，不能把其他账号误判为唯一匹配。
      if (
        multiple &&
        !signal.aborted &&
        error instanceof ChannelError &&
        ['insufficient_scope', 'unauthorized', 'not_connected', 'unavailable'].includes(error.code)
      )
        return undefined;
      throw error;
    }
  }
  let namedSends = Promise.resolve();
  async function sendByName(
    args: Record<string, JsonValue>,
    requested: JsonValue | undefined,
  ): Promise<JsonValue> {
    const value = sendInput(args);
    const key = 'send_route_' + digest(value.idempotencyKey);
    const fingerprint = digest(JSON.stringify([value.targetType, value.target, value.text]));
    const saved = await host.loadCheckpoint(connection.connectionId, key);
    if (saved !== null) {
      const route = z
        .object({ profile: z.string(), flag: z.string(), fingerprint: z.string() })
        .parse(saved);
      if (
        route.fingerprint !== fingerprint ||
        (requested !== undefined && route.profile !== requested)
      )
        throw new ChannelError('invalid_input');
      const entry = entries.get(route.profile);
      if (!entry) throw new ChannelError('not_connected');
      return isolated(entry.account, entry.adapter.sendResolved(value, route.flag));
    }
    const eligible =
      requested !== undefined
        ? [select(requested)!]
        : [...entries.values()].filter((e) => e.adapter.canSend());
    if (!eligible.length)
      throw new ChannelError(entries.size ? 'insufficient_scope' : 'not_connected');
    const found = await Promise.all(
      eligible.map(async (entry) => ({
        entry,
        recipient: await readForRouting(
          entry.adapter.findRecipient(value.target, value.targetType === 'friend'),
          eligible.length > 1,
        ),
      })),
    );
    const possible = found.filter(
      ({ recipient }) =>
        !recipient || !('state' in recipient) || recipient.reason !== 'no_exact_match',
    );
    const chooseAccount = () => ({
      state: 'account_selection_required',
      accounts: choices().filter((a) =>
        possible.some(({ entry }) => entry.account.profile === a.accountId),
      ),
    });
    const matches: { entry: Entry; flag: string }[] = [];
    for (const { entry, recipient } of found) {
      if (
        !recipient ||
        (possible.length > 1 && 'state' in recipient && recipient.reason === 'incomplete')
      )
        return chooseAccount();
      if ('flag' in recipient) matches.push({ entry, flag: recipient.flag });
      else if (recipient.reason !== 'no_exact_match')
        return { ...recipient, accountId: entry.account.profile };
    }
    if (!matches.length) {
      if (found.length === 1 && found[0]!.recipient && 'state' in found[0]!.recipient)
        return found[0]!.recipient;
      return { state: 'recipient_unresolved', reason: 'no_exact_match', candidates: [] };
    }
    const first = matches[0]!;
    if (matches.length > 1) {
      // 组织内 userId 不能跨组织比较，同时核对发送人和好友的开放钉钉号。
      const samePeer =
        first.flag.startsWith('--open-dingtalk-id=') && matches.every((m) => m.flag === first.flag);
      const senders = samePeer
        ? await Promise.all(
            matches.map((m) => readForRouting(m.entry.adapter.senderOpenId(), true)),
          )
        : [];
      if (!senders[0] || !senders.every((id) => id === senders[0])) return chooseAccount();
    }
    // 同一发送意图重试时沿用首次选定的账号和收件人，避免账号增减导致重复发送。
    await host.saveCheckpoint(
      connection.connectionId,
      { profile: first.entry.account.profile, flag: first.flag, fingerprint },
      key,
      signal,
    );
    return isolated(first.entry.account, first.entry.adapter.sendResolved(value, first.flag));
  }
  async function settings(path: string, request: PluginHttpRequest) {
    if (!entries.size) return { body: { connected: false } };
    const views = await Promise.all(
      Array.from(entries.values(), async ({ account, adapter }) => {
        const { body } = await adapter.handleHttp!('GET', path, request);
        if (!object(body)) throw new ChannelError('unavailable');
        return {
          ...body,
          profile: account.profile,
          name: account.userName || account.userId,
          organization: account.corpName?.trim() || '',
        };
      }),
    );
    return { body: { ...views[0], accounts: views } };
  }
  async function update(path: string, request: PluginHttpRequest) {
    await pending;
    const key = object(request.body) ? request.body.account : undefined;
    const entry = Array.from(entries.values()).find(
      ({ account }) => 'prefs_' + digest(account.profile) === key,
    );
    if (!entry) throw new ChannelError('invalid_input');
    return entry.adapter.updateHttp!(path, request);
  }
  return {
    capabilities: () => ({ ingress: ['stream', 'poll'], outbound: true, resumable: true }),
    account: () =>
      choices()
        .map((a) => a.name + ' · ' + a.organization)
        .join('、'),
    async settings() {
      return {
        listener: 'idle',
        subscriptions: [...entries.values()].flatMap(({ account, adapter }) =>
          adapter.enabledSubscriptions().map((s) => ({
            id: account.profile + '/' + s.id,
            label: s.label,
            scope: [account.userName || account.userId, account.corpName]
              .filter(Boolean)
              .join(' / '),
          })),
        ),
      };
    },
    refreshAccounts: refresh,
    async start(value) {
      connection = value;
      cli = await executable();
      await refresh();
      if (!entries.size) throw new ChannelError('not_connected');
    },
    async stop() {
      stop.abort();
      await pending;
      await Promise.all(
        Array.from(entries.values(), (v) => v.adapter.stop(connection.connectionId)),
      );
      entries.clear();
    },
    async sync(ctx) {
      await pending;
      await Promise.all(
        Array.from(entries.values(), (v) => isolated(v.account, v.adapter.sync!(ctx))),
      );
    },
    async invokeTool(name, input) {
      if (!object(input)) throw new ChannelError('invalid_input');
      await pending;
      const { accountId, ...args } = input;
      if (
        name === 'dingtalk_chat_send' &&
        (args.targetType === 'user' || args.targetType === 'friend')
      ) {
        const task = namedSends.then(() => sendByName(args, accountId));
        namedSends = task.then(
          () => {},
          () => {},
        );
        return task;
      }
      const entry = select(accountId);
      if (!entry) return { state: 'account_selection_required', accounts: choices() };
      return isolated(entry.account, entry.adapter.invokeTool!(name, args));
    },
    async deliver(input) {
      await pending;
      if (!object(input.body)) throw new ChannelError('invalid_input');
      const { accountId, ...body } = input.body;
      const entry = select(accountId);
      if (!entry) throw new ChannelError('invalid_input');
      return entry.adapter.deliver({ ...input, body });
    },
    async handleHttp(method, path, request) {
      if (method === 'POST') return update(path, request);
      await pending;
      return settings(path, request);
    },
    updateHttp: update,
  };
}
