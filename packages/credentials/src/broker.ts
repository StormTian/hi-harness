import { createServer, type Server } from 'node:http';
import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import { ChannelError, type RequestContext } from '@hi-harness/contracts';
import type { OAuthTokens } from '@hi-harness/plugin-sdk';
import type { CredentialBroker, CredentialRef } from './api.js';
import type { CredentialDependencies } from './ports.js';

type Flow = {
  key: string;
  state: 'pending' | 'ready' | 'failed' | 'expired';
  server: Server;
  abort: AbortController;
  timer: ReturnType<typeof setTimeout>;
};
const hash = (value: string) => createHash('sha256').update(value).digest('hex');

function oauthKey(context: RequestContext, provider: string, id: string) {
  return hash(
    JSON.stringify([
      context.scope.tenantId,
      context.scope.accountId,
      context.scope.agentId,
      context.principalId,
      provider,
      id,
    ]),
  );
}

async function readGrant(
  secrets: CredentialDependencies['secrets'],
  key: string,
): Promise<OAuthTokens | null> {
  const text = await secrets.read(key);
  try {
    return text === null ? null : (JSON.parse(text) as OAuthTokens);
  } catch {
    throw new ChannelError('unauthorized');
  }
}

/** Read-only connection tests must not rotate refresh tokens or create authorization flows. */
export async function cachedOAuthAccessToken(
  secrets: CredentialDependencies['secrets'],
  context: RequestContext,
  provider: string,
  connectionId: string,
): Promise<string> {
  const grant = await readGrant(secrets, oauthKey(context, provider, connectionId));
  if (!grant || !grant.accessToken || !(grant.expiresAt > Date.now()))
    throw new ChannelError('unauthorized');
  return grant.accessToken;
}

/** Forget a persisted local grant after the owning broker has been closed, even when offline. */
export async function deleteStoredOAuthGrant(
  secrets: CredentialDependencies['secrets'],
  context: RequestContext,
  provider: string,
  connectionId: string,
): Promise<void> {
  await secrets.delete(oauthKey(context, provider, connectionId));
}

export function createCredentialBroker(deps: CredentialDependencies): CredentialBroker {
  const providers = new Map(deps.providers.map((provider) => [provider.id, provider]));
  const flows = new Map<string, Flow>();
  const pending = new Map<string, Promise<unknown>>();
  let closed = false;
  function secretKey(context: RequestContext, ref: CredentialRef) {
    if (ref.principalId !== context.principalId || !providers.has(ref.provider))
      throw new ChannelError('unauthorized');
    return oauthKey(context, ref.provider, ref.id);
  }
  function serial<T>(key: string, operation: () => Promise<T>) {
    if (closed) return Promise.reject(new ChannelError('unauthorized'));
    const work = (pending.get(key) ?? Promise.resolve()).catch(() => {}).then(operation);
    pending.set(key, work);
    void work
      .finally(() => {
        if (pending.get(key) === work) pending.delete(key);
      })
      .catch(() => {});
    return work;
  }
  const read = (key: string) => readGrant(deps.secrets, key);
  function expire(flow: Flow) {
    if (flow.state !== 'pending') return;
    flow.state = 'expired';
    flow.abort.abort();
    clearTimeout(flow.timer);
    flow.server.close();
  }
  function cancel(key: string) {
    for (const flow of flows.values()) if (flow.key === key) expire(flow);
  }
  const broker: CredentialBroker = {
    reference: (context, provider, connectionId) => ({
      id: connectionId,
      provider,
      principalId: context.principalId,
    }),
    async beginAuthorization(context, input, signal) {
      if (closed) throw new ChannelError('unavailable');
      // The broker selects the loopback redirect; a caller cannot redirect authorization codes.
      const ref = broker.reference(context, input.provider, input.connectionId);
      const key = secretKey(context, ref),
        provider = providers.get(ref.provider)!;
      return serial(key, async () => {
        signal?.throwIfAborted();
        cancel(key);
        const state = randomBytes(32).toString('base64url'),
          verifier = randomBytes(32).toString('base64url');
        const challenge = createHash('sha256').update(verifier).digest('base64url');
        const flowId = randomBytes(16).toString('hex');
        const expiresAt = new Date(Date.now() + 300_000).toISOString();
        let redirectUri = '';
        let consumed = false;
        const server = createServer((request, response) => {
          const finish = (status: number, text: string) => {
            response.writeHead(status, {
              'content-type': 'text/plain; charset=utf-8',
              'cache-control': 'no-store',
            });
            response.end(text);
          };
          let url: URL;
          try {
            url = new URL(request.url ?? '/', redirectUri);
          } catch {
            finish(400, 'Invalid authorization callback');
            return;
          }
          const received = url.searchParams.get('state') ?? '';
          if (
            request.method !== 'GET' ||
            url.pathname !== '/oauth/callback' ||
            !timingSafeEqual(Buffer.from(hash(state)), Buffer.from(hash(received)))
          ) {
            finish(400, 'Invalid authorization callback');
            return;
          }
          const flow = flows.get(flowId)!;
          if (consumed || flow.state !== 'pending') {
            finish(409, 'Authorization already completed');
            return;
          }
          consumed = true;
          const work = serial(key, async () => {
            try {
              const code = url.searchParams.get('code');
              if (!code || url.searchParams.has('error')) throw new ChannelError('unauthorized');
              const tokens = await provider.exchange({
                code,
                redirectUri,
                codeVerifier: verifier,
                signal: flow.abort.signal,
              });
              flow.abort.signal.throwIfAborted();
              const previous = await read(key);
              flow.abort.signal.throwIfAborted();
              const refreshToken = tokens.refreshToken ?? previous?.refreshToken;
              if (!refreshToken) throw new ChannelError('unauthorized');
              await deps.secrets.write(key, JSON.stringify({ ...tokens, refreshToken }));
              if (flow.abort.signal.aborted) {
                if (previous) await deps.secrets.write(key, JSON.stringify(previous));
                else await deps.secrets.delete(key);
                flow.abort.signal.throwIfAborted();
              }
              flow.state = 'ready';
              finish(200, 'Authorization complete. You may close this window.');
            } catch {
              flow.state = flow.abort.signal.aborted ? 'expired' : 'failed';
              finish(400, 'Authorization failed. Start authorization again.');
            } finally {
              clearTimeout(flow.timer);
              server.close();
            }
          });
          void work.catch(() => finish(503, 'Authorization unavailable'));
        });
        server.requestTimeout = 10_000;
        server.headersTimeout = 10_000;
        await new Promise<void>((resolve, reject) => {
          server.once('error', reject);
          server.listen(0, '127.0.0.1', () => {
            server.removeListener('error', reject);
            resolve();
          });
        });
        const address = server.address();
        if (!address || typeof address === 'string') throw new ChannelError('unavailable');
        redirectUri = `http://127.0.0.1:${address.port}/oauth/callback`;
        const abort = new AbortController();
        const stop = () => expire(flow);
        const timer = setTimeout(stop, 300_000);
        timer.unref();
        const flow: Flow = { key, state: 'pending', server, abort, timer };
        flows.set(flowId, flow);
        if (signal) {
          if (signal.aborted) {
            stop();
            signal.throwIfAborted();
          }
          signal.addEventListener('abort', stop, { once: true });
          server.once('close', () => signal.removeEventListener('abort', stop));
        }
        // Finished flow statuses are only for the current local session.
        for (const [id, flow] of flows)
          if (flows.size > 100 && flow.state !== 'pending') flows.delete(id);
        return {
          flowId,
          authorizationUrl: provider.authorizationUrl({
            state,
            redirectUri,
            codeChallenge: challenge,
          }),
          expiresAt,
        };
      });
    },
    async accessToken(context, ref, forceRefresh = false, requiredScopes = []) {
      const key = secretKey(context, ref);
      return serial(key, async () => {
        const current = await read(key);
        if (!current) throw new ChannelError('unauthorized');
        if (requiredScopes.some((scope) => !current.scopes.includes(scope)))
          throw new ChannelError('insufficient_scope');
        if (!forceRefresh && current.expiresAt > Date.now() + 60_000) return current.accessToken;
        if (!current.refreshToken) throw new ChannelError('unauthorized');
        let updated: OAuthTokens;
        try {
          updated = await providers
            .get(ref.provider)!
            .refresh(current.refreshToken, AbortSignal.timeout(30_000), current.scopes);
        } catch (error) {
          if (error instanceof ChannelError && error.code === 'unauthorized')
            await deps.secrets.delete(key);
          throw error;
        }
        await deps.secrets.write(
          key,
          JSON.stringify({
            ...updated,
            refreshToken: updated.refreshToken ?? current.refreshToken,
          }),
        );
        if (requiredScopes.some((scope) => !updated.scopes.includes(scope)))
          throw new ChannelError('insufficient_scope');
        return updated.accessToken;
      });
    },
    async revoke(context, ref) {
      const key = secretKey(context, ref);
      cancel(key);
      await serial(key, async () => {
        const tokens = await read(key);
        // Local access is revoked even if the upstream service is unreachable.
        await deps.secrets.delete(key);
        if (tokens)
          await providers
            .get(ref.provider)!
            .revoke(tokens.refreshToken ?? tokens.accessToken, AbortSignal.timeout(30_000));
      });
    },
    async status(context, ref) {
      const tokens = await read(secretKey(context, ref));
      return tokens === null ? 'missing' : tokens.expiresAt <= Date.now() ? 'expired' : 'ready';
    },
    flowStatus: (id) => flows.get(id)?.state ?? 'expired',
    async close() {
      closed = true;
      for (const flow of flows.values()) {
        flow.abort.abort();
        clearTimeout(flow.timer);
        flow.server.close();
      }
      await Promise.allSettled([...pending.values()]);
    },
  };
  return broker;
}
