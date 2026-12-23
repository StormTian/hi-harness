import { z } from 'zod';
import { ChannelError } from '@hi-harness/contracts';
import type { OAuthProvider, OAuthTokens } from '@hi-harness/plugin-sdk';

export interface McpOAuthEndpoints {
  readonly authorizeUrl: string;
  readonly tokenUrl: string;
  readonly registrationUrl?: string;
}

const protectedResourceSchema = z.object({
  authorization_servers: z.array(z.string().url()).min(1),
});

const authServerMetadataSchema = z.object({
  issuer: z.string().url(),
  authorization_endpoint: z.string().url(),
  token_endpoint: z.string().url(),
  registration_endpoint: z.string().url().optional(),
});

const tokenResponseSchema = z.object({
  access_token: z.string().min(1),
  refresh_token: z.string().min(1).optional(),
  expires_in: z.number().positive().optional(),
  scope: z.string().optional(),
});

function validateOAuthUrl(raw: string): string {
  const parsed = new URL(raw);
  if (
    (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') ||
    parsed.username ||
    parsed.password
  ) {
    throw new ChannelError('unavailable');
  }
  return parsed.toString();
}

function trimTrailingSlash(path: string): string {
  return path.length > 1 && path.endsWith('/') ? path.slice(0, -1) : path;
}

/**
 * RFC 8414 §3.1: the well-known segment goes between the host and the issuer path,
 * and any terminating slash is removed first. A path-scoped issuer therefore keeps
 * its tenant segment instead of collapsing to the origin.
 */
function authorizationServerMetadataUrl(issuer: string): string {
  const parsed = new URL(issuer);
  if (parsed.search || parsed.hash) throw new ChannelError('unavailable');
  const path = parsed.pathname === '/' ? '' : trimTrailingSlash(parsed.pathname);
  return `${parsed.origin}/.well-known/oauth-authorization-server${path}`;
}

/** RFC 8414 §3.3: metadata may only be used when it declares the requested issuer. */
function matchesRequestedIssuer(requested: string, returned: string): boolean {
  const expected = new URL(requested);
  const actual = new URL(returned);
  return (
    expected.origin === actual.origin &&
    trimTrailingSlash(expected.pathname) === trimTrailingSlash(actual.pathname) &&
    !actual.search &&
    !actual.hash
  );
}

/**
 * Discovers MCP OAuth 2.1 endpoints via RFC 9728 (protected resource metadata)
 * and RFC 8414 (authorization server metadata), falling back to origin well-known metadata.
 */
export async function discoverMcpOAuthEndpoints(
  serverUrl: string,
  signal: AbortSignal,
  fetchImpl: typeof globalThis.fetch = globalThis.fetch,
): Promise<McpOAuthEndpoints> {
  const origin = new URL(serverUrl).origin;
  let authServerIssuer = origin;

  try {
    const resourceRes = await fetchImpl(`${origin}/.well-known/oauth-protected-resource`, {
      method: 'GET',
      headers: { Accept: 'application/json' },
      signal,
    });
    if (resourceRes.ok) {
      const parsed = protectedResourceSchema.safeParse(await resourceRes.json());
      if (parsed.success) {
        // Keep the issuer path: a path-scoped issuer addresses its own metadata.
        authServerIssuer = validateOAuthUrl(parsed.data.authorization_servers[0]!);
      }
    }
  } catch {
    // Fall back to the server origin directly.
  }

  let metadataRes: Response;
  try {
    metadataRes = await fetchImpl(authorizationServerMetadataUrl(authServerIssuer), {
      method: 'GET',
      headers: { Accept: 'application/json' },
      signal,
    });
  } catch {
    throw new ChannelError('unavailable');
  }
  if (!metadataRes.ok) throw new ChannelError('unavailable');
  const parsed = authServerMetadataSchema.safeParse(await metadataRes.json());
  if (!parsed.success) throw new ChannelError('unavailable');
  if (!matchesRequestedIssuer(authServerIssuer, parsed.data.issuer)) {
    throw new ChannelError('unavailable');
  }

  return {
    authorizeUrl: validateOAuthUrl(parsed.data.authorization_endpoint),
    tokenUrl: validateOAuthUrl(parsed.data.token_endpoint),
    ...(parsed.data.registration_endpoint
      ? { registrationUrl: validateOAuthUrl(parsed.data.registration_endpoint) }
      : {}),
  };
}

export interface CreateMcpOAuthProviderInput {
  readonly id: string;
  readonly clientId: string;
  readonly clientSecret?: string;
  readonly authorizeUrl: string;
  readonly tokenUrl: string;
  readonly scopes?: readonly string[];
  readonly resource?: string;
  readonly fetch?: typeof globalThis.fetch;
}

/** Creates an OAuthProvider compatible with @hi-harness/credentials createCredentialBroker. */
export function createMcpOAuthProvider(input: CreateMcpOAuthProviderInput): OAuthProvider {
  const fetchImpl = input.fetch ?? globalThis.fetch;
  const authorizeUrl = validateOAuthUrl(input.authorizeUrl);
  const tokenUrl = validateOAuthUrl(input.tokenUrl);

  async function requestTokens(
    body: URLSearchParams,
    signal: AbortSignal,
    fallbackScopes?: readonly string[],
  ): Promise<OAuthTokens> {
    let response: Response;
    try {
      response = await fetchImpl(tokenUrl, {
        method: 'POST',
        redirect: 'error',
        headers: {
          'Content-Type': 'application/x-www-form-urlencoded',
          Accept: 'application/json',
        },
        body: body.toString(),
        signal: AbortSignal.any([signal, AbortSignal.timeout(15_000)]),
      });
    } catch {
      throw new ChannelError('unavailable');
    }
    if (response.status === 400 || response.status === 401) {
      throw new ChannelError('unauthorized');
    }
    if (!response.ok) throw new ChannelError('unavailable');

    const parsed = tokenResponseSchema.safeParse(await response.json());
    if (!parsed.success) throw new ChannelError('unavailable');
    const expiresInSeconds = parsed.data.expires_in ?? 3600;
    return {
      accessToken: parsed.data.access_token,
      ...(parsed.data.refresh_token ? { refreshToken: parsed.data.refresh_token } : {}),
      expiresAt: Date.now() + expiresInSeconds * 1000,
      scopes: parsed.data.scope
        ? parsed.data.scope.split(/\s+/).filter(Boolean)
        : [...(fallbackScopes ?? input.scopes ?? [])],
    };
  }

  return {
    id: input.id,
    authorizationUrl({ state, codeChallenge, redirectUri }) {
      const url = new URL(authorizeUrl);
      url.searchParams.set('response_type', 'code');
      url.searchParams.set('client_id', input.clientId);
      url.searchParams.set('redirect_uri', redirectUri);
      url.searchParams.set('state', state);
      url.searchParams.set('code_challenge', codeChallenge);
      url.searchParams.set('code_challenge_method', 'S256');
      if (input.scopes?.length) url.searchParams.set('scope', input.scopes.join(' '));
      if (input.resource) url.searchParams.set('resource', input.resource);
      return url.toString();
    },
    exchange({ code, codeVerifier, redirectUri, signal }) {
      const body = new URLSearchParams({
        grant_type: 'authorization_code',
        code,
        code_verifier: codeVerifier,
        redirect_uri: redirectUri,
        client_id: input.clientId,
      });
      if (input.clientSecret) body.set('client_secret', input.clientSecret);
      if (input.resource) body.set('resource', input.resource);
      return requestTokens(body, signal);
    },
    refresh(refreshToken, signal, previousScopes) {
      const body = new URLSearchParams({
        grant_type: 'refresh_token',
        refresh_token: refreshToken,
        client_id: input.clientId,
      });
      if (input.clientSecret) body.set('client_secret', input.clientSecret);
      if (input.resource) body.set('resource', input.resource);
      return requestTokens(body, signal, previousScopes);
    },
    async revoke() {
      // Token removal is handled locally by the credential broker when no revocation endpoint is declared.
    },
  };
}
