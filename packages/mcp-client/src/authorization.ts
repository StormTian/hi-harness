import { isDeepStrictEqual } from 'node:util';
import { ChannelError, type RequestContext } from '@hi-harness/contracts';
import {
  cachedOAuthAccessToken,
  createCredentialBroker,
  deleteStoredOAuthGrant,
  type CredentialBroker,
  type SecretStore,
} from '@hi-harness/credentials';
import { createMcpOAuthProvider, discoverMcpOAuthEndpoints } from './oauth.js';
import type { McpAuthConfig, McpTransportConfig } from './types.js';

interface Target {
  transport: McpTransportConfig;
  auth: McpAuthConfig;
  userKey?: string | undefined;
}

/** Only settings unrelated to authentication or routing can reuse the saved credentials. */
export function sameMcpTarget(saved: Target | null, next: Target): boolean {
  return (
    !!saved &&
    saved.userKey === next.userKey &&
    isDeepStrictEqual(saved.transport, next.transport) &&
    isDeepStrictEqual(saved.auth, next.auth)
  );
}

export function createMcpAuthorizationStore(secrets: SecretStore) {
  const brokers = new Map<string, Promise<CredentialBroker>>();

  async function open(
    providerId: string,
    target: Target,
    clientSecret: string | undefined,
    signal: AbortSignal,
  ) {
    const { auth, transport } = target;
    if (auth.mode !== 'oauth' || transport.type === 'stdio') throw new ChannelError('unsupported');
    const endpoints =
      auth.authorizeUrl && auth.tokenUrl
        ? { authorizeUrl: auth.authorizeUrl, tokenUrl: auth.tokenUrl }
        : await discoverMcpOAuthEndpoints(transport.url, signal);
    signal.throwIfAborted();
    const provider = createMcpOAuthProvider({
      id: providerId,
      clientId: auth.clientId ?? 'hi-harness',
      ...(clientSecret ? { clientSecret } : {}),
      ...endpoints,
      ...(auth.scopes ? { scopes: auth.scopes } : {}),
      ...(auth.resource ? { resource: auth.resource } : {}),
    });
    return createCredentialBroker({ secrets, providers: [provider] });
  }

  async function reset(key: string) {
    const current = brokers.get(key);
    brokers.delete(key);
    const broker = await current?.catch(() => undefined);
    await broker?.close();
  }

  return {
    async probe(context: RequestContext, provider: string, connectionId: string) {
      const bearerToken = await cachedOAuthAccessToken(secrets, context, provider, connectionId);
      return { bearerToken };
    },
    resolve(
      key: string,
      providerId: string,
      target: Target,
      clientSecret: string | undefined,
      signal: AbortSignal,
    ) {
      const existing = brokers.get(key);
      if (existing) return existing;
      const pending = open(providerId, target, clientSecret, signal);
      brokers.set(key, pending);
      void pending.catch(() => {
        if (brokers.get(key) === pending) brokers.delete(key);
      });
      return pending;
    },
    async status(key: string, flowId: string) {
      const broker = await brokers.get(key);
      return broker?.flowStatus(flowId) ?? 'expired';
    },
    reset,
    async revoke(key: string, context: RequestContext, provider: string, connectionId: string) {
      await reset(key);
      await deleteStoredOAuthGrant(secrets, context, provider, connectionId);
    },
    async close() {
      await Promise.all([...brokers.keys()].map(reset));
    },
  };
}
