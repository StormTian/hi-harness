import { createHash } from 'node:crypto';
import type { AccountRequestContext, RequestContext } from '@hi-harness/contracts';
import type { SecretStore } from './ports.js';

/** Protocol-specific credentials use the same owner boundary as OAuth credentials. */
export function createScopedSecretStore(
  store: SecretStore,
  context: RequestContext,
  provider: string,
  connectionId: string,
): SecretStore {
  const prefix = [
    context.scope.tenantId,
    context.scope.accountId,
    context.scope.agentId,
    context.principalId,
    provider,
    connectionId,
  ];
  return scopedStore(store, prefix);
}

/** Login credentials belong to the account before any PA/channel is selected. */
export function createAccountSecretStore(
  store: SecretStore,
  context: AccountRequestContext,
  provider: string,
): SecretStore {
  return scopedStore(store, [
    'account-login',
    context.scope.tenantId,
    context.scope.accountId,
    context.principalId,
    provider,
  ]);
}

function scopedStore(store: SecretStore, prefix: string[]): SecretStore {
  const key = (name: string) =>
    createHash('sha256')
      .update(JSON.stringify([...prefix, name]))
      .digest('hex');
  return {
    read: (name) => store.read(key(name)),
    write: (name, value) => store.write(key(name), value),
    delete: (name) => store.delete(key(name)),
  };
}
