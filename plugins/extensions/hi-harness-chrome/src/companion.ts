import { createScopedSecretStore } from '@hi-harness/credentials';
import { createServer, type Socket, type Server } from 'node:net';

import { basename, join } from 'node:path';
import { once } from 'node:events';
import { z } from 'zod';
import { ApplicationError, type RequestContext } from '@hi-harness/contracts';
import { GatewayClientError } from '@hi-harness/client-sdk';
import { writePrivateTextFile, removePrivateFile } from '@hi-harness/fs';
import { parsePairingFile, readPairingFile, type Peer } from './pairing-file.js';
import { hash, installChromeHost, publishInstance } from './discovery.js';
import { browserOperation, withCommandReminder, type BrowserOperations } from './operations.js';
import { disconnectBrowserActivity } from './activity.js';
import { browserIdentity } from './browser-state.js';
import { createLiveBrowserState } from './live-state.js';
import { day, pruneBrowserSnapshots } from './snapshots.js';
import { frames, writeFrame } from './wire.js';

const key = (ctx: RequestContext) =>
  hash(
    JSON.stringify([ctx.scope.tenantId, ctx.scope.accountId, ctx.scope.agentId, ctx.principalId]),
  ).slice(0, 32);
const invalid = () => new ApplicationError('forbidden', 'Pairing required');
const message = z.object({
  id: z.string().max(100),
  instance: z.string(),
  op: z.string(),
  grant: z.string().max(200).optional(),
  browser: browserIdentity.optional(),
  data: z.unknown().optional(),
});
const publicPeer = (p: Peer) => ({
  scope: p.scope,
  account: p.account,
  agent: p.agent,
  label: p.label,
  language: p.language,
});
export function createBrowserCompanion(
  root: string,
  ops: BrowserOperations,
  file = join(root, 'browser', 'hi-harness-chrome.json'),
) {
  let peers: Peer[] = [];
  const suspended = new Set<string>();
  const usable = (peer: Peer) => !suspended.has(peer.scope);
  function contextFor(p: Peer): RequestContext {
    return {
      scope: { tenantId: p.tenant, accountId: p.account, agentId: p.agent },
      principalId: p.principal,
      requestId: 'browser-companion',
      traceId: 'browser-companion',
    };
  }
  const bearerCache = new Map<string, string>();
  const secrets = (p: Peer) =>
    createScopedSecretStore(ops.secrets, contextFor(p), 'hi-harness-chrome', p.scope);
  async function credential(p: Peer, digest: string) {
    const cacheKey = p.scope + '/' + digest;
    const cached = bearerCache.get(cacheKey);
    if (cached) return cached;
    const bearer = await secrets(p).read(digest);
    if (!bearer) throw invalid();
    bearerCache.set(cacheKey, bearer);
    return bearer;
  }
  const live = createLiveBrowserState(
    key,
    ops.workspace,
    (ctx) => peers.some((p) => p.scope === key(ctx) && usable(p) && p.grants.length > 0),
    async (ctx, id) => {
      const view = await ops.conversation(ctx, id);
      return view.purpose !== 'history' || view.sidechatOrigin === 'hh';
    },
    async (ctx, origin) => {
      const messages = await ops.humanInputsForRun(ctx, origin.conversationId, origin.runId);
      const message = messages.at(-1);
      const action = message ? await ops.actions.fromMessage(ctx, message) : undefined;
      if (
        !message ||
        !action ||
        action.command !== 'send' ||
        action.conversationId !== origin.conversationId ||
        !action.note.trim()
      )
        return { status: 'browser_message_required' };
      const mainId = (await ops.mainConversation(ctx)).conversationId;
      if (origin.conversationId === mainId)
        return {
          status: 'already_in_main',
          hint: 'Use the regular task tools in this conversation.',
        };
      const peer = peers.find((p) => p.scope === key(ctx) && usable(p) && p.grants.length);
      if (!peer) return { status: 'browser_not_connected' };
      // A browser send ID is UUIDv4. A UUIDv8 in the same scope identifies its single follow-up,
      // independently of model call IDs and retries.
      const id = action.id.slice(0, 14) + '8' + action.id.slice(15);
      const prior = await ops.actions.get(ctx, id);
      if (prior?.taskId) return { status: 'already_created', taskId: prior.taskId };
      if (
        prior?.command === 'todo' &&
        prior.conversationId === mainId &&
        !('pendingTextHash' in prior)
      )
        return { status: 'sent_to_main' };
      const label = action.language === 'zh-CN' ? '创建任务' : 'Create task';
      const text = await withCommandReminder(message.text, 'todo');
      const displayText = [label, message.displayText ?? action.note].filter(Boolean).join(' · ');
      const forwarded = {
        id,
        at: action.at,
        command: 'todo' as const,
        conversationId: mainId,
        destination: 'main' as const,
        note: action.note,
        ...(action.source ? { source: action.source } : {}),
        ...(action.language ? { language: action.language } : {}),
      };
      await ops.actions.prepareSend(ctx, forwarded, text);
      await ops.appendToolMessage(ctx, {
        conversationId: mainId,
        clientMessageId: id,
        text,
        displayText,
      });
      await ops.actions.record(ctx, forwarded);
      return { status: 'sent_to_main' };
    },
  );
  const tracked = new Map<string, RequestContext>();
  let maintenance: ReturnType<typeof setInterval> | undefined;
  const cleaning = new Map<string, Promise<void>>();
  async function clean(ctx: RequestContext) {
    try {
      const signal = shutdown.signal;
      await ops.actions.indexPreviousTasks(ctx, signal);
      if (signal.aborted) return;
      await pruneBrowserSnapshots(
        await ops.workspace(ctx),
        () => ops.hasPendingWork(ctx),
        Date.now(),
        signal,
      );
    } catch (e) {
      ops.maintenanceError?.(e);
    }
  }
  function track(ctx: RequestContext) {
    const id = key(ctx);
    if (shutdown.signal.aborted || tracked.has(id)) return;
    tracked.set(id, ctx);
    if (!maintenance) {
      maintenance = setInterval(() => {
        for (const c of tracked.values()) runCleanup(c);
      }, day);
      maintenance.unref();
    }
    runCleanup(ctx);
  }
  function untrack(scope: string) {
    tracked.delete(scope);
    if (!tracked.size) {
      clearInterval(maintenance);
      maintenance = undefined;
    }
  }
  async function stopWhenIdle() {
    if (peers.some((p) => usable(p) && p.grants.length) || approvals.size || !server) return;
    server.close();
    server = undefined;
    const stopped = entry;
    entry = undefined;
    await stopped?.remove();
  }
  let server: Server | undefined, entry: Awaited<ReturnType<typeof publishInstance>> | undefined;
  let pending: { digest: string; scope: string; expires: number } | undefined;
  function runCleanup(ctx: RequestContext) {
    const scope = key(ctx);
    if (shutdown.signal.aborted || cleaning.has(scope)) return;
    const job = clean(ctx).finally(() => cleaning.delete(scope));
    cleaning.set(scope, job);
  }
  const approvals = new Map<string, { expires: number; bearer: string }>();
  let approvalTimer: ReturnType<typeof setTimeout> | undefined;
  function scheduleExpiry() {
    clearTimeout(approvalTimer);
    if (!approvals.size) return;
    const expires = Math.min(...Array.from(approvals.values(), (v) => v.expires));
    approvalTimer = setTimeout(
      () => {
        void serial(async () => {
          const now = Date.now();
          for (const [scope, approval] of approvals)
            if (approval.expires <= now) approvals.delete(scope);
          peers = peers.filter((p) => p.grants.length || approvals.has(p.scope));
          scheduleExpiry();
          await stopWhenIdle();
        }).catch((e) => ops.maintenanceError?.(e));
      },
      Math.max(0, expires - Date.now()),
    );
    approvalTimer.unref();
  }
  const sockets = new Map<Socket, { scope: string; digest: string } | undefined>();
  let writes = Promise.resolve();
  const serial = <T>(fn: () => Promise<T>) => {
    const next = writes.then(fn);
    writes = next.then(
      () => {},
      () => {},
    );
    return next;
  };
  async function save(next: Peer[]) {
    const authorized = next.filter((p) => p.grants.length);
    if (authorized.length) await writePrivateTextFile(file, JSON.stringify(authorized));
    else await removePrivateFile(file);
    peers = next;
  }
  async function listen() {
    if (server || shutdown.signal.aborted) return;
    const info = await publishInstance(root);
    if (shutdown.signal.aborted) return;
    const s = createServer((socket) => {
      sockets.set(socket, undefined);
      socket.on('error', () => {});
      socket.once('close', () => sockets.delete(socket));
      void serve(socket).catch(() => socket.destroy());
    });
    // Own the socket and unique launch entry before publication. Closing must be able to
    // release them even when the filesystem has not acknowledged the publication yet.
    server = s;
    entry = info;
    try {
      s.listen({ path: info.socket, signal: shutdown.signal });
      await once(s, 'listening', { signal: shutdown.signal });
      shutdown.signal.throwIfAborted();
      await info.publish();
    } catch (e) {
      if (!shutdown.signal.aborted) {
        server = undefined;
        entry = undefined;
        s.close();
        await info.remove();
        throw e;
      }
    } finally {
      // An already-submitted atomic rename may finish after close removed the entry.
      if (shutdown.signal.aborted) await info.remove();
    }
  }
  async function serve(socket: Socket) {
    const abort = new AbortController();
    socket.once('close', () => abort.abort());
    socket.setTimeout(15000, () => socket.destroy());
    const stream = frames(socket, true);
    const hello = await stream.next();
    if (
      !entry ||
      !z.object({ op: z.literal('hello'), launch: z.literal(entry.launch) }).safeParse(hello.value)
        .success
    )
      throw invalid();
    const discoverable = peers.filter(usable);
    await writeFrame(socket, {
      id: entry.id,
      launch: entry.launch,
      peers: discoverable.length
        ? discoverable.map(publicPeer)
        : [{ scope: '', account: '', agent: '', label: basename(root), language: 'en' }],
    });
    const next = await stream.next();
    if (next.done || shutdown.signal.aborted) return;
    const req = message.parse(next.value);
    try {
      if (req.instance !== entry.id) throw invalid();
      let data: unknown;
      if (req.op === 'pair') {
        const input = z
          .object({
            scope: z.string().regex(/^(?:[a-f0-9]{32})?$/),
            ticket: z.string().regex(/^[a-f0-9]{64}$/),
          })
          .parse(req.data);
        data = await serial(async () => {
          const digest = hash(input.ticket),
            now = Date.now();
          const existing = peers.find((p) => usable(p) && p.grants.some((g) => g.hash === digest));
          if (existing) {
            if (input.scope && input.scope !== existing.scope) throw invalid();
            return {
              state: 'connected',
              ...publicPeer(existing),
              instance: entry!.id,
              grant: input.ticket,
            };
          }
          const p = input.scope
              ? peers.find((p) => usable(p) && p.scope === input.scope)
              : discoverable.length === 1
                ? peers.find((peer) => usable(peer) && peer.scope === discoverable[0]!.scope)
                : undefined,
            approval = p && approvals.get(p.scope);
          if (approval && approval.expires > now) {
            await ops.enableBrowserPlugin(await ops.authenticate(approval.bearer, p.agent));
            await secrets(p).write(digest, approval.bearer);
            await save(
              peers.map((peer) =>
                peer !== p
                  ? peer
                  : {
                      ...p,
                      toolPluginInitialized: true,
                      grants: [...p.grants, { hash: digest }],
                    },
              ),
            );
            track(contextFor(p));
            approvals.delete(p.scope);
            return {
              state: 'connected',
              ...publicPeer(p),
              instance: entry!.id,
              grant: input.ticket,
            };
          }
          if (pending && pending.expires > now && pending.digest !== digest)
            throw new ApplicationError('conflict', 'Another pairing is pending');
          if (!pending || pending.expires <= now)
            pending = { digest, scope: input.scope, expires: now + 120000 };
          if (pending.scope !== input.scope) throw invalid();
          return { state: 'waiting', expiresAt: new Date(pending.expires).toISOString() };
        });
      } else {
        const digest = hash(req.grant ?? '');
        const p = peers.find((p) => usable(p) && p.grants.some((g) => g.hash === digest));
        const grant = p?.grants.find((g) => g.hash === digest);
        if (!p || !grant) throw invalid();
        sockets.set(socket, { scope: p.scope, digest });
        if (req.op === 'revoke') {
          await serial(async () => {
            await save(
              peers
                .map((current) =>
                  current.scope === p.scope
                    ? { ...current, grants: current.grants.filter((g) => g.hash !== digest) }
                    : current,
                )
                .filter((current) => current.grants.length || approvals.has(current.scope)),
            );
            for (const [other, scope] of sockets)
              if (scope?.digest === digest && other !== socket) other.destroy();
            bearerCache.delete(p.scope + '/' + digest);
            const hasRemainingGrants = peers.some(
              (current) => current.scope === p.scope && current.grants.length,
            );
            if (!hasRemainingGrants) {
              untrack(p.scope);
              await disconnectBrowserActivity(ops.channels(), contextFor(p)).catch((error) =>
                ops.maintenanceError?.(error),
              );
            }
            await stopWhenIdle();
            await secrets(p).delete(digest);
          });
          data = { revoked: true };
        } else if (req.op === 'stateChannel' || req.op === 'stateResult') {
          const ctx = await ops.authenticate(await credential(p, grant.hash), p.agent);
          if (key(ctx) !== p.scope) throw invalid();
          const id = hash('browser-state/' + digest).slice(0, 16);
          if (req.op === 'stateResult') data = live.reply(p.scope, id, req.data);
          else {
            socket.setTimeout(0);
            const browser = req.browser ?? { name: 'Unknown browser' };
            const ask = (value: unknown) =>
              writeFrame(socket, { id: req.id, ok: true, update: true, data: value });
            const listening = live.attach(id, { scope: p.scope, browser, ask }, abort.signal);
            await ask({ ready: true, browserId: id });
            await listening;
            return;
          }
        } else {
          if (req.op === 'watch') socket.setTimeout(0);
          else if (req.op === 'send') socket.setTimeout(35_000);
          data = await browserOperation(
            ops,
            { ...p, bearer: await credential(p, grant.hash) },
            req.op,
            req.data,
            (v) => writeFrame(socket, { id: req.id, ok: true, update: true, data: v }),
            abort.signal,
            hash('browser-state/' + digest).slice(0, 16),
          );
        }
      }
      if (!abort.signal.aborted) await writeFrame(socket, { id: req.id, ok: true, data });
    } catch (error) {
      const code =
        error instanceof GatewayClientError
          ? error.status === 401
            ? 'unauthenticated'
            : error.code
          : error instanceof ApplicationError
            ? error.message === 'temporary_unavailable'
              ? 'temporary_unavailable'
              : error.code
            : error instanceof z.ZodError
              ? 'invalid_request'
              : 'unavailable';
      if (!socket.destroyed) await writeFrame(socket, { id: req.id, ok: false, code });
    } finally {
      socket.end();
    }
  }
  const shutdown = new AbortController();
  let restoring: Promise<void> | undefined;
  // Platform calls can outlive their owner. Stop waiting without retrying an unknown result.
  async function recoverStep(operation: Promise<void>) {
    let finish!: () => void;
    const stopped = new Promise<void>((resolve) => {
      finish = resolve;
    });
    const signal = shutdown.signal;
    if (signal.aborted) finish();
    else signal.addEventListener('abort', finish, { once: true });
    try {
      await Promise.race([operation, stopped]);
    } finally {
      signal.removeEventListener('abort', finish);
    }
  }
  function cancelRestore() {
    shutdown.abort();
    for (const socket of sockets.keys()) socket.destroy();
  }
  async function restorePeers(saved?: Uint8Array | string) {
    const contents = saved ?? (await readPairingFile(file));
    if (shutdown.signal.aborted) return;
    if (contents !== undefined) peers = parsePairingFile(contents);
    const authorized = peers.filter((p) => p.grants.length);
    let migrated = false;
    for (const peer of authorized) suspended.add(peer.scope);
    for (const peer of authorized) {
      try {
        for (const grant of peer.grants) {
          if (!grant.bearer) continue;
          await recoverStep(secrets(peer).write(grant.hash, grant.bearer));
          if (shutdown.signal.aborted) return;
          delete grant.bearer;
          migrated = true;
        }
        if (!peer.toolPluginInitialized) {
          await recoverStep(ops.enableBrowserPlugin(contextFor(peer)));
          if (shutdown.signal.aborted) return;
          peer.toolPluginInitialized = true;
          migrated = true;
        }
        suspended.delete(peer.scope);
      } catch (error) {
        if (shutdown.signal.aborted) return;
        suspended.add(peer.scope);
        ops.maintenanceError?.(error);
      }
    }
    if (migrated) await recoverStep(save(peers));
    if (shutdown.signal.aborted) return;
    if (authorized.some(usable)) {
      try {
        await recoverStep(installChromeHost(shutdown.signal));
        if (shutdown.signal.aborted) return;
        await recoverStep(listen());
      } catch (error) {
        // A valid grant can still be revoked when the native host cannot start.
        if (shutdown.signal.aborted) return;
        ops.maintenanceError?.(error);
      }
    }
    if (shutdown.signal.aborted) return;
    for (const p of authorized.filter(usable)) track(contextFor(p));
  }
  return {
    live: { definition: live.definition, paired: live.paired, tools: live.tools },
    track,
    cancelRestore,
    restore(saved?: Uint8Array | string) {
      if (shutdown.signal.aborted) return Promise.resolve();
      return (restoring ??= restorePeers(saved).finally(() => {
        restoring = undefined;
      }));
    },
    state(ctx: RequestContext) {
      const scope = key(ctx),
        authorized = peers.some((p) => p.scope === scope && p.grants.length > 0);
      return {
        ready: (approvals.get(scope)?.expires ?? 0) > Date.now(),
        waiting:
          !!pending && pending.expires > Date.now() && (!pending.scope || pending.scope === scope),
        authorized,
        connected: authorized && !suspended.has(scope) && !!server,
      };
    },
    issue(ctx: RequestContext, bearer: string, language: 'en' | 'zh-CN') {
      return serial(async () => {
        if (shutdown.signal.aborted) throw Error('browser_closed');
        const scope = key(ctx),
          previous = peers.find((p) => p.scope === scope);
        if (previous && !usable(previous))
          throw new ApplicationError(
            'unavailable',
            'Revoke the previous browser connection before connecting again',
          );
        await recoverStep(installChromeHost(shutdown.signal));
        if (shutdown.signal.aborted) throw Error('browser_closed');
        await recoverStep(listen());
        shutdown.signal.throwIfAborted();
        const p: Peer = {
          scope,
          tenant: ctx.scope.tenantId,
          account: ctx.scope.accountId,
          agent: ctx.scope.agentId,
          principal: ctx.principalId,
          label: basename(root),
          language,
          grants: previous?.grants ?? [],
          ...(previous?.toolPluginInitialized ? { toolPluginInitialized: true as const } : {}),
        };
        const now = Date.now();
        if (pending && pending.expires > now) {
          if (pending.scope && pending.scope !== scope) throw invalid();
          await ops.enableBrowserPlugin(ctx);
          p.toolPluginInitialized = true;
          await secrets(p).write(pending.digest, bearer);
          p.grants = [...p.grants, { hash: pending.digest }];
          await save([...peers.filter((peer) => peer.scope !== scope), p]);
          pending = undefined;
          track(ctx);
          approvals.delete(scope);
          return { state: 'connected' as const };
        }
        peers = [...peers.filter((peer) => peer.scope !== scope), p];
        approvals.set(scope, { bearer, expires: now + 120000 });
        scheduleExpiry();
        return { state: 'ready' as const };
      });
    },
    revoke(ctx: RequestContext) {
      return serial(async () => {
        const scope = key(ctx);
        approvals.delete(scope);
        if (pending && (!pending.scope || pending.scope === scope)) pending = undefined;
        const peer = peers.find((p) => p.scope === scope);
        await save(peers.filter((p) => p.scope !== scope));
        suspended.delete(scope);
        untrack(scope);
        await disconnectBrowserActivity(ops.channels(), ctx).catch((error) =>
          ops.maintenanceError?.(error),
        );
        scheduleExpiry();
        await stopWhenIdle();
        for (const [socket, identity] of sockets) if (identity?.scope === scope) socket.destroy();
        if (peer)
          for (const grant of peer.grants) {
            bearerCache.delete(scope + '/' + grant.hash);
            await secrets(peer).delete(grant.hash);
          }
      });
    },
    async close() {
      cancelRestore();
      await restoring?.catch(() => {});
      await writes;
      clearTimeout(approvalTimer);
      clearInterval(maintenance);
      await Promise.all(cleaning.values());
      approvals.clear();
      bearerCache.clear();
      pending = undefined;
      if (server) await new Promise<void>((done) => server!.close(() => done()));
      server = undefined;
      await entry?.remove();
      entry = undefined;
    },
  };
}
