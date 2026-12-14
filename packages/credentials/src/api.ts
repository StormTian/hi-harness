import type { RequestContext } from '@hi-harness/contracts';
export interface CredentialRef {
  id: string;
  provider: string;
  principalId: string;
}
export interface CredentialService {
  beginAuthorization(
    context: RequestContext,
    input: { provider: string; connectionId: string },
    signal?: AbortSignal,
  ): Promise<{ flowId: string; authorizationUrl: string; expiresAt: string }>;
  revoke(context: RequestContext, credential: CredentialRef): Promise<void>;
  status(
    context: RequestContext,
    credential: CredentialRef,
  ): Promise<'ready' | 'expired' | 'revoked' | 'missing'>;
}

export interface CredentialBroker extends CredentialService {
  reference(context: RequestContext, provider: string, connectionId: string): CredentialRef;
  accessToken(
    context: RequestContext,
    credential: CredentialRef,
    forceRefresh?: boolean,
    requiredScopes?: readonly string[],
  ): Promise<string>;
  flowStatus(flowId: string): 'pending' | 'ready' | 'failed' | 'expired';
  close(): Promise<void>;
}
