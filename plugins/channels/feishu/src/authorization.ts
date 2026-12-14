import { createHash, randomUUID } from 'node:crypto';
import { join } from 'node:path';
import { z } from 'zod';
import {
  ChannelError,
  type AuthorizationFlow,
  type AuthorizationStatus,
  type RequestContext,
} from '@hi-harness/contracts';
import { createAccountSecretStore, createFileSecretStore } from '@hi-harness/credentials';
import type { ChannelAuthorization } from '@hi-harness/plugin-sdk';
import {
  FeishuAppSecretMissing,
  noticeKey,
  readArguments,
  runCli,
  type FeishuIdentity,
} from './cli.js';

const imScopes = [
  'im:chat:read',
  'im:message:readonly',
  'im:message.p2p_msg:get_as_user',
  'im:message.group_msg:get_as_user',
];
const docsScopes = [
  'space:document:retrieve',
  'drive:drive.metadata:readonly',
  'docx:document:readonly',
  'wiki:node:read',
  'wiki:node:retrieve',
  'docs:document.comment:read',
];
const scope = [...imScopes, ...docsScopes, 'docs:event:subscribe', 'offline_access'].join(' ');
const userInfo = z.object({
  data: z.object({
    tenant_key: z.string().min(1),
    open_id: z.string().min(1),
    name: z.string().min(1),
  }),
});
const appInfo = z.object({ brand: z.literal('feishu'), appId: z.string().min(1) });

function owner(context: RequestContext) {
  return createHash('sha256')
    .update(JSON.stringify([context.scope.tenantId, context.scope.accountId, context.principalId]))
    .digest('hex');
}

function verificationLink(line: string, create: boolean) {
  const link = line.trim();
  if (!link.startsWith('https://')) return;
  const url = new URL(link);
  const expected = create
    ? 'https://open.feishu.cn/page/cli'
    : 'https://accounts.feishu.cn/oauth/v1/device/verify';
  if (url.origin + url.pathname !== expected || url.username || url.password || !url.search) {
    throw new ChannelError('unavailable');
  }
  return link;
}

export function createFeishuAccess(binary: string, baseDirectory: string) {
  const root = join(baseDirectory, 'feishu');
  // Application secrets and rotating tokens stay in the CLI's keychain. hi harness stores only the verified identity.
  const bindings = createFileSecretStore(join(root, 'bindings.json'));
  const binding = (context: RequestContext) =>
    createAccountSecretStore(bindings, context, 'feishu');
  const lifetime = new AbortController();
  const generations = new Map<string, AbortController>();
  const sessions = new WeakMap<RequestContext, AbortController>();
  const queues = new Map<string, Promise<unknown>>();
  const flows = new Map<
    string,
    { id: string; status: AuthorizationStatus; cancel: AbortController; signal: AbortSignal }
  >();

  function invalidate(key: string) {
    generations.get(key)?.abort(new ChannelError('unauthorized'));
    generations.delete(key);
  }
  function sessionSignal(context: RequestContext, signal: AbortSignal) {
    const session = sessions.get(context);
    if (!session || session.signal.aborted) throw new ChannelError('unauthorized');
    return AbortSignal.any([signal, session.signal, lifetime.signal]);
  }
  function serial<T>(key: string, work: () => Promise<T>): Promise<T> {
    const current = (queues.get(key) ?? Promise.resolve()).catch(() => {}).then(work);
    queues.set(key, current);
    void current
      .finally(() => {
        if (queues.get(key) === current) queues.delete(key);
      })
      .catch(() => {});
    return current;
  }
  const invoke = (
    key: string,
    args: string[],
    signal: AbortSignal,
    options?: Parameters<typeof runCli>[4],
  ) => runCli(binary, join(root, key), args, AbortSignal.any([lifetime.signal, signal]), options);
  const json = async (key: string, args: string[], signal: AbortSignal) =>
    JSON.parse(await invoke(key, ['--profile', 'hh', ...args], signal)) as unknown;
  async function app(key: string, signal: AbortSignal) {
    return appInfo.parse(await json(key, ['whoami'], signal)).appId;
  }
  async function remoteIdentity(key: string, signal: AbortSignal): Promise<FeishuIdentity> {
    const appId = await app(key, signal);
    const { data } = userInfo.parse(
      await json(key, ['api', 'GET', '/open-apis/authen/v1/user_info', '--as', 'user'], signal),
    );
    return { appId, tenantKey: data.tenant_key, openId: data.open_id, name: data.name };
  }
  const identityKey = (identity: FeishuIdentity) =>
    JSON.stringify([identity.appId, identity.tenantKey, identity.openId]);

  async function scopes(key: string, signal: AbortSignal, identity: FeishuIdentity) {
    const {
      appId,
      identities: { user },
    } = z
      .object({
        appId: z.string(),
        identities: z.object({ user: z.object({ openId: z.string(), scope: z.string() }) }),
      })
      .parse(await json(key, ['auth', 'status', '--json'], signal));
    if (appId !== identity.appId || user.openId !== identity.openId) {
      invalidate(key);
      throw new ChannelError('unauthorized');
    }
    return new Set(user.scope.split(/\s+/));
  }

  async function begin(
    context: RequestContext,
    hostSignal: AbortSignal,
    upgrade?: { identity: FeishuIdentity; scopes: string[]; apply: () => Promise<void> },
  ) {
    const key = owner(context);
    const previous = flows.get(key);
    if (previous?.status === 'pending' && !previous.signal.aborted)
      throw new ChannelError('unavailable');
    const cancel = new AbortController();
    const maxWait = 600_000; // CLI application-registration flow defaults to ten minutes.
    const signal = AbortSignal.any([
      hostSignal,
      lifetime.signal,
      cancel.signal,
      AbortSignal.timeout(maxWait),
    ]);
    const id = randomUUID();
    const flow = {
      id,
      status: 'pending' as AuthorizationStatus,
      cancel,
      signal,
    };
    flows.set(key, flow);
    let show!: (flow: AuthorizationFlow) => void;
    let fail!: (error: unknown) => void;
    const link = new Promise<AuthorizationFlow>((resolve, reject) => {
      show = resolve;
      fail = reject;
    });
    const login = async () => {
      let create = false;
      try {
        await app(key, signal);
      } catch (error) {
        if (upgrade || !(error instanceof ChannelError) || error.code !== 'unauthorized')
          throw error;
        create = true;
      }
      let shown = false;
      // Both commands print the user-facing URL, then poll in the same process. No device code crosses the process boundary.
      const authorize = (creating: boolean) =>
        invoke(
          key,
          creating
            ? ['config', 'init', '--new', '--brand', 'feishu', '--name', 'hh']
            : [
                '--profile',
                'hh',
                'auth',
                'login',
                '--scope',
                upgrade ? upgrade.scopes.join(' ') : scope,
              ],
          signal,
          {
            diagnosticLine(line) {
              if (shown) return;
              const authorizationUrl = verificationLink(line, creating);
              if (!authorizationUrl) return;
              shown = true;
              show({
                flowId: id,
                authorizationUrl,
                expiresAt: new Date(Date.now() + maxWait).toISOString(),
              });
            },
          },
        );
      try {
        await authorize(create);
      } catch (error) {
        if (upgrade || create || shown || !(error instanceof FeishuAppSecretMissing)) throw error;
        create = true;
        await authorize(create);
      }
      if (!shown) throw new ChannelError('unavailable');
      signal.throwIfAborted();
      if (create) {
        flow.status = 'continue';
        return;
      }
      const identity = await remoteIdentity(key, signal);
      signal.throwIfAborted();
      const next = identityKey(identity);
      if (upgrade) {
        if (next !== identityKey(upgrade.identity)) {
          invalidate(key);
          throw new ChannelError('unauthorized');
        }
        const granted = await scopes(key, signal, identity);
        if (!upgrade.scopes.every((s) => granted.has(s)))
          throw new ChannelError('insufficient_scope');
        signal.throwIfAborted();
        await upgrade.apply();
      } else if ((await binding(context).read('identity')) !== next) {
        await binding(context).write('identity', next);
        invalidate(key);
      }
      flow.status = 'ready';
    };
    // Login rewrites the shared CLI profile. Do not run a read or send while its identity can change.
    void serial(key, async () => {
      try {
        await login();
      } catch (error) {
        // The CLI may have switched users even if login later failed.
        if (upgrade) {
          // Closing one assistant must not cancel another assistant's identity check.
          await scopes(key, AbortSignal.timeout(10_000), upgrade.identity).catch(() =>
            invalidate(key),
          );
        }
        flow.status = signal.aborted ? 'expired' : 'failed';
        fail(error);
      }
    });
    return { link: await link, flow };
  }

  const authorization: ChannelAuthorization = {
    async begin(context, signal) {
      return (await begin(context, signal)).link;
    },
    async status(context, id) {
      const key = owner(context);
      const flow = flows.get(key);
      if (!flow || flow.id !== id) throw new ChannelError('unauthorized');
      if (flow.status !== 'pending') flows.delete(key);
      return flow.status;
    },
    async revoke(context) {
      const key = owner(context);
      flows.get(key)?.cancel.abort();
      invalidate(key);
      await serial(key, async () => {
        invalidate(key);
        // config remove clears every profile. This directory is private to exactly one hi harness owner.
        try {
          await invoke(key, ['config', 'remove'], lifetime.signal);
        } catch (error) {
          if (!(error instanceof ChannelError) || error.code !== 'unauthorized') throw error;
        }
        await binding(context).delete('identity');
      });
    },
  };
  return {
    authorization,
    async extend(
      context: RequestContext,
      identity: FeishuIdentity,
      required: readonly string[],
      signal: AbortSignal,
      onGranted: (run: (args: string[]) => Promise<unknown>) => Promise<void>,
    ) {
      const live = sessionSignal(context, signal);
      const key = owner(context);
      const apply = () => onGranted((args) => json(key, [...args, '--as', 'user'], live));
      const missing = await serial(key, async () => {
        const granted = await scopes(key, live, identity);
        if (!required.every((s) => granted.has(s))) return [...new Set([...granted, ...required])];
        await apply();
      });
      if (missing) return begin(context, live, { identity, scopes: missing, apply });
    },
    async asUser<T>(
      context: RequestContext,
      identity: FeishuIdentity,
      signal: AbortSignal,
      work: (granted: Set<string>, run: (args: string[]) => Promise<unknown>) => Promise<T>,
    ) {
      const key = owner(context);
      const live = sessionSignal(context, signal);
      return serial(key, async () => {
        const granted = await scopes(key, live, identity);
        return work(granted, (args) => json(key, [...args, '--as', 'user'], live));
      });
    },
    async identity(context: RequestContext, connectionSignal: AbortSignal) {
      // Initial permission probes run before there is a collector watchdog.
      const signal = AbortSignal.any([connectionSignal, AbortSignal.timeout(60_000)]);
      const key = owner(context);
      // A repeated Connect must reach the host's cancel/restart path while the old browser prompt is open.
      if (flows.get(key)?.status === 'pending') throw new ChannelError('unauthorized');
      return serial(key, async () => {
        const expected = await binding(context).read('identity');
        if (!expected) throw new ChannelError('unauthorized');
        const identity = await remoteIdentity(key, signal);
        if (expected !== identityKey(identity)) throw new ChannelError('unauthorized');
        const granted = await scopes(key, signal, identity);
        const missingSources: string[] = [];
        async function probe(id: string, required: string[], check: () => Promise<void>) {
          if (
            !granted.has('offline_access') ||
            required.some((requiredScope) => !granted.has(requiredScope))
          ) {
            missingSources.push(id);
            return;
          }
          try {
            await check();
          } catch (error) {
            if (!(error instanceof ChannelError) || error.code !== 'insufficient_scope')
              throw error;
            missingSources.push(id);
          }
        }
        await probe('im', imScopes, async () => {
          const chats = await json(
            key,
            readArguments(['im', '+chat-list', '--types', 'p2p,group', '--page-size', '1']),
            signal,
          );
          z.object({ ok: z.literal(true), data: z.object({ chats: z.array(z.unknown()) }) }).parse(
            chats,
          );
        });
        await probe('docs', docsScopes, async () => {
          const files = await json(
            key,
            readArguments([
              'api',
              'GET',
              '/open-apis/drive/v1/files',
              '--params',
              '{"page_size":1}',
            ]),
            signal,
          );
          z.object({ ok: z.literal(true), data: z.object({ files: z.array(z.unknown()) }) }).parse(
            files,
          );
        });
        if (missingSources.length) throw new ChannelError('insufficient_scope', missingSources);
        const current = generations.get(key) ?? new AbortController();
        generations.set(key, current);
        sessions.set(context, current);
        return { identity, granted };
      });
    },
    async read(context: RequestContext, args: string[], signal: AbortSignal): Promise<unknown> {
      const checked = readArguments(args);
      const key = owner(context);
      const live = sessionSignal(context, signal);
      return serial(key, () => json(key, checked, live));
    },
    async listen(
      context: RequestContext,
      signal: AbortSignal,
      onNotice: (value: unknown) => Promise<void>,
      onReady?: () => void,
    ) {
      await invoke(
        owner(context),
        ['--profile', 'hh', 'event', 'consume', noticeKey, '--as', 'user'],
        sessionSignal(context, signal),
        {
          eventLine: onNotice,
          diagnosticLine(line) {
            if (line === '[event] ready event_key=' + noticeKey) onReady?.();
          },
        },
      );
    },
    async close() {
      lifetime.abort();
      await Promise.allSettled([...queues.values()]);
      flows.clear();
      generations.clear();
    },
  };
}
