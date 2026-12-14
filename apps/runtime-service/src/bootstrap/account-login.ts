import { createHash, randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';
import { ApplicationError } from '@hi-harness/contracts';
import type { AccountAuthentication } from '@hi-harness/identity';
import type { ExternalAccountLogin } from '@hi-harness/gateway';
import type { AccountLoginProvider } from '@hi-harness/plugin-sdk';

const digest = (value: string) => createHash('sha256').update(value).digest();
type Flow = {
  providerId: string;
  binding?: Awaited<ReturnType<AccountLoginProvider['begin']>>;
  proof: Buffer;
  expires: number;
  busy: boolean;
};

export function createExternalAccountLogin(
  accounts: AccountAuthentication,
  providers: readonly AccountLoginProvider[],
) {
  const flows = new Map<string, Flow>();
  const stop = new AbortController();
  const login: ExternalAccountLogin = {
    providers: providers.map(({ id, label, defaultLocale, labels, exclusive }) => ({
      id,
      label,
      ...(exclusive ? { exclusive } : {}),
      ...(defaultLocale ? { defaultLocale } : {}),
      ...(labels ? { labels } : {}),
    })),
    async begin(providerId) {
      const provider = providers.find((item) => item.id === providerId);
      if (!provider) throw new ApplicationError('not_found', 'Login provider not found');
      for (const [id, flow] of flows) if (flow.expires <= Date.now()) flows.delete(id);
      if (flows.size >= 20) throw new ApplicationError('rate_limited', 'Too many pending logins');
      const flowId = randomUUID();
      const secret = randomBytes(32).toString('base64url');
      const flow: Flow = {
        providerId,
        proof: digest(secret),
        expires: Date.now() + 300_000,
        busy: false,
      };
      // Reserve before the network request so concurrent anonymous requests share the bound.
      flows.set(flowId, flow);
      try {
        const binding = await provider.begin(
          AbortSignal.any([stop.signal, AbortSignal.timeout(30_000)]),
        );
        flow.binding = binding;
        return {
          flowId,
          secret,
          authorizationUrl: binding.authorizationUrl,
          expiresAt: new Date(flow.expires).toISOString(),
        };
      } catch (error) {
        flows.delete(flowId);
        throw error;
      }
    },
    async complete(flowId, secret) {
      const flow = flows.get(flowId);
      if (!flow || flow.expires <= Date.now() || !timingSafeEqual(flow.proof, digest(secret)))
        throw new ApplicationError('unauthenticated', 'Login expired or unavailable');
      if (flow.busy) throw new ApplicationError('conflict', 'Login is being completed');
      flow.busy = true;
      try {
        const session = await flow.binding!.complete(
          AbortSignal.any([stop.signal, AbortSignal.timeout(30_000)]),
        );
        if (!session) return { status: 'pending' };
        // Consume once. The native transport owns the proof, which never appears in the browser URL.
        flows.delete(flowId);
        const result = await accounts.loginExternal({
          provider: flow.providerId,
          subject: session.subject,
          displayName: session.displayName,
          ...(session.email ? { email: session.email } : {}),
        });
        try {
          await session.save(await accounts.authenticate(result.token));
        } catch (error) {
          await accounts.logout(result.token);
          throw error;
        }
        return { status: 'ready', login: result };
      } finally {
        flow.busy = false;
      }
    },
  };
  return {
    ...login,
    close() {
      stop.abort();
      flows.clear();
    },
  };
}
