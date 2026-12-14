import type {
  AccountRequestContext,
  AgentView,
  AgentDefinition,
  CreateAgentInput,
  RequestContext,
  AccountView,
  AccountCredentials,
  AccountPasswordChange,
} from '@hi-harness/contracts';
export interface AccountAuthentication {
  /** Trusted server-side provider result; never accept this identity from a client request. */
  loginExternal(identity: {
    provider: string;
    subject: string;
    displayName: string;
    email?: string;
  }): Promise<{
    account: AccountView;
    token: string;
    expiresAt: string;
  }>;
  register(
    input: AccountCredentials,
    guest?: AccountRequestContext['scope'],
  ): Promise<{ account: AccountView; token: string; expiresAt: string }>;
  login(
    input: AccountCredentials,
    guest?: AccountRequestContext['scope'],
  ): Promise<{ account: AccountView; token: string; expiresAt: string }>;
  authenticate(token: string): Promise<AccountRequestContext>;
  logout(token: string): Promise<void>;
  account(context: AccountRequestContext): Promise<AccountView | null>;
  setDisplayName(context: AccountRequestContext, displayName: string): Promise<void>;
  setAvatar(context: AccountRequestContext, dataUrl: string): Promise<void>;
  changePassword(
    context: AccountRequestContext,
    input: AccountPasswordChange,
  ): Promise<{ account: AccountView; token: string; expiresAt: string }>;
  list(): Promise<AccountRequestContext[]>;
}
export interface DeviceIdentity {
  deviceId: string;
  accountId: string;
  principalId: string;
  platform: 'desktop' | 'ios' | 'android';
}
export interface IdentityService {
  authenticate(input: { bearerToken: string }): Promise<AccountRequestContext>;
  pair(
    context: AccountRequestContext,
    input: { pairingCode: string; deviceId: string },
  ): Promise<DeviceIdentity>;
  revokeDevice(context: AccountRequestContext, deviceId: string): Promise<void>;
}

export interface AgentDirectory {
  readReplyStyle(
    context: RequestContext,
    signal?: AbortSignal,
  ): Promise<import('@hi-harness/contracts').ReplyStyle>;
  changeReplyStyle(
    context: RequestContext,
    change: import('@hi-harness/contracts').ReplyStyleChange,
  ): Promise<import('@hi-harness/contracts').ReplyStyle>;
  ensureDefault(context: AccountRequestContext): Promise<AgentView>;
  list(context: AccountRequestContext): Promise<readonly AgentView[]>;
  create(context: AccountRequestContext, input: CreateAgentInput): Promise<AgentView>;
  rename(context: AccountRequestContext, agentId: string, name: string): Promise<AgentView>;
  resolve(context: AccountRequestContext, agentId?: string): Promise<RequestContext>;
  /** Backend only; checks membership before calling the configured provider. */
  getDefinition(context: RequestContext): Promise<AgentDefinition>;
}
