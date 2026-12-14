import { randomUUID } from 'node:crypto';
import { ApplicationError } from '@hi-harness/contracts';
import type { AccountStore, StoredAccount, StoredLoginSession } from '../api.js';
import type { LogicalMutation, LogicalMutationBatch } from '../core/mutations.js';
import type { MultiWriteExecutor } from '../core/multi-write-executor.js';
import type { PrimaryReadGateway } from '../core/read-gateway.js';
import { sharedStreamKey } from '../core/stream-key.js';
import type { StreamLockManager } from '../core/stream-lock.js';
import type { TopologyCoordinator } from '../core/topology.js';

export interface AccountsPlannerDeps {
  readonly readGateway: PrimaryReadGateway;
  readonly locks: StreamLockManager;
  readonly multiWrite: MultiWriteExecutor;
  readonly topology?: TopologyCoordinator;
  readonly now?: () => string;
}

const SHARED_STREAM = sharedStreamKey();

function toAccountState(account: StoredAccount): Readonly<Record<string, unknown>> {
  return {
    tenantId: account.tenantId,
    accountId: account.accountId,
    username: account.username,
    passwordHash: account.passwordHash,
    externalProvider: account.externalProvider ?? null,
    externalSubject: account.externalSubject ?? null,
    createdAt: account.createdAt,
  };
}

/**
 * Pure-TS deterministic command planner for `AccountStore` on `StreamLock('shared')`.
 * Emits final-state `entity.put` / `entity.delete` mutations for:
 * `account`, `account_profile`, `account_avatar`, `account_session`, `guest_space`.
 */
export function createAccountsPlanner(deps: AccountsPlannerDeps): AccountStore {
  const { readGateway, locks, multiWrite, topology } = deps;
  const nowIso = deps.now ?? (() => new Date().toISOString());

  async function commitShared(
    mutations: readonly LogicalMutation[],
    options: { readonly topologyPauseHeld?: boolean } = {},
  ): Promise<void> {
    if (mutations.length === 0) return;
    const batch: LogicalMutationBatch = {
      batchId: randomUUID(),
      streamKey: SHARED_STREAM,
      committedAt: nowIso(),
      mutations,
    };
    await multiWrite.commit(batch, {
      lockHeld: true,
      ...(options.topologyPauseHeld ? { topologyPauseHeld: true } : {}),
    });
  }

  return {
    currentGuestId(tenantId: string): Promise<string> {
      return readGateway.reader.accounts.currentGuestId(tenantId);
    },

    find(username: string): Promise<StoredAccount | null> {
      return readGateway.reader.accounts.find(username);
    },

    findExternal(provider: string, subject: string): Promise<StoredAccount | null> {
      return readGateway.reader.accounts.findExternal(provider, subject);
    },

    get(tenantId: string, accountId: string): Promise<StoredAccount | null> {
      return readGateway.reader.accounts.get(tenantId, accountId);
    },

    list(): Promise<StoredAccount[]> {
      return readGateway.reader.accounts.list();
    },

    displayName(tenantId: string, accountId: string): Promise<string | null> {
      return readGateway.reader.accounts.displayName(tenantId, accountId);
    },

    avatarDataUrl(tenantId: string, accountId: string): Promise<string | null> {
      return readGateway.reader.accounts.avatarDataUrl(tenantId, accountId);
    },

    session(tokenHash: string, now: string): Promise<StoredAccount | null> {
      return readGateway.reader.accounts.session(tokenHash, now);
    },

    async claimGuest(
      account: StoredAccount,
      guest: { tenantId: string; accountId: string },
      registration: boolean,
    ): Promise<StoredAccount> {
      return locks.runExclusive(SHARED_STREAM, async () => {
        const executeClaim = async (topologyPauseHeld: boolean): Promise<StoredAccount> => {
          const reader = readGateway.reader.accounts;
          const localConflict = () =>
            new ApplicationError('local_data_conflict', 'Guest or email data changed');

          if ((await reader.currentGuestId(guest.tenantId)) !== guest.accountId) {
            throw localConflict();
          }

          const owner: StoredAccount = {
            ...account,
            tenantId: guest.tenantId,
            accountId: guest.accountId,
          };
          const mutations: LogicalMutation[] = [];

          if (!registration) {
            if (
              account.tenantId !== 'local' ||
              account.accountId === 'local-user' ||
              account.accountId.startsWith('guest-') ||
              account.passwordHash === null
            ) {
              throw localConflict();
            }
            const existingEmailAccount = await reader.get(account.tenantId, account.accountId);
            if (
              !existingEmailAccount ||
              existingEmailAccount.passwordHash === null ||
              existingEmailAccount.passwordHash !== account.passwordHash
            ) {
              throw localConflict();
            }
            if (await reader.hasLocalData(account.tenantId, account.accountId)) {
              throw localConflict();
            }

            const existingDisplayName = await reader.displayName(
              account.tenantId,
              account.accountId,
            );
            mutations.push({
              op: 'entity.delete',
              entityType: 'account_session',
              scope: { tenantId: account.tenantId, accountId: account.accountId },
              target: { kind: 'parent', parentKey: [account.tenantId, account.accountId] },
            });
            mutations.push({
              op: 'entity.delete',
              entityType: 'account',
              scope: { tenantId: account.tenantId, accountId: account.accountId },
              target: { kind: 'key', key: [account.tenantId, account.accountId] },
            });
            if (existingDisplayName !== null) {
              mutations.push({
                op: 'entity.put',
                entityType: 'account_profile',
                scope: { tenantId: owner.tenantId, accountId: owner.accountId },
                key: [owner.tenantId, owner.accountId],
                state: {
                  tenantId: owner.tenantId,
                  accountId: owner.accountId,
                  displayName: existingDisplayName,
                },
              });
            }
          }

          // Enforce uniqueness of (tenantId, accountId) and username before emitting final state.
          const existingOwner = await reader.get(owner.tenantId, owner.accountId);
          if (existingOwner) {
            throw new ApplicationError('conflict', 'Username or guest is already registered');
          }
          const existingByUsername = await reader.find(owner.username);
          if (
            existingByUsername &&
            (registration ||
              existingByUsername.tenantId !== account.tenantId ||
              existingByUsername.accountId !== account.accountId)
          ) {
            throw new ApplicationError('conflict', 'Username or guest is already registered');
          }

          mutations.push({
            op: 'entity.put',
            entityType: 'account',
            scope: { tenantId: owner.tenantId, accountId: owner.accountId },
            key: [owner.tenantId, owner.accountId],
            state: toAccountState({
              tenantId: owner.tenantId,
              accountId: owner.accountId,
              username: owner.username,
              passwordHash: owner.passwordHash,
              externalProvider: null,
              externalSubject: null,
              createdAt: owner.createdAt,
            }),
          });

          const nextGuestId = `guest-${randomUUID()}`;
          mutations.push({
            op: 'entity.put',
            entityType: 'guest_space',
            scope: { tenantId: guest.tenantId },
            key: guest.tenantId,
            state: {
              tenantId: guest.tenantId,
              accountId: nextGuestId,
            },
          });

          await commitShared(mutations, { topologyPauseHeld });
          return owner;
        };

        if (topology) {
          return topology.runLifecycle(() => topology.runPaused(() => executeClaim(true)));
        }
        return executeClaim(false);
      });
    },

    async create(account: StoredAccount): Promise<boolean> {
      return locks.runExclusive(SHARED_STREAM, async () => {
        const reader = readGateway.reader.accounts;
        if (await reader.get(account.tenantId, account.accountId)) return false;
        if (await reader.find(account.username)) return false;
        if (account.externalProvider != null && account.externalSubject != null) {
          if (await reader.findExternal(account.externalProvider, account.externalSubject)) {
            return false;
          }
        }

        await commitShared([
          {
            op: 'entity.put',
            entityType: 'account',
            scope: { tenantId: account.tenantId, accountId: account.accountId },
            key: [account.tenantId, account.accountId],
            state: toAccountState(account),
          },
        ]);
        return true;
      });
    },

    async setAvatar(tenantId: string, accountId: string, dataUrl: string): Promise<void> {
      await locks.runExclusive(SHARED_STREAM, async () => {
        await commitShared([
          {
            op: 'entity.put',
            entityType: 'account_avatar',
            scope: { tenantId, accountId },
            key: [tenantId, accountId],
            state: { tenantId, accountId, dataUrl },
          },
        ]);
      });
    },

    async setDisplayName(
      tenantId: string,
      accountId: string,
      displayName: string,
      expected?: string,
    ): Promise<void> {
      await locks.runExclusive(SHARED_STREAM, async () => {
        if (expected !== undefined) {
          const current = await readGateway.reader.accounts.displayName(tenantId, accountId);
          if (current !== expected) return;
        }
        await commitShared([
          {
            op: 'entity.put',
            entityType: 'account_profile',
            scope: { tenantId, accountId },
            key: [tenantId, accountId],
            state: { tenantId, accountId, displayName },
          },
        ]);
      });
    },

    async createSession(
      session: StoredLoginSession,
      now: string,
      passwordHash: string | null,
    ): Promise<boolean> {
      return locks.runExclusive(SHARED_STREAM, async () => {
        const account = await readGateway.reader.accounts.get(session.tenantId, session.accountId);
        if (!account || account.passwordHash !== passwordHash) {
          return false;
        }
        await commitShared([
          {
            op: 'entity.delete',
            entityType: 'account_session',
            scope: {},
            target: { kind: 'before', field: 'expiresAt', cutoff: now },
          },
          {
            op: 'entity.put',
            entityType: 'account_session',
            scope: { tenantId: session.tenantId, accountId: session.accountId },
            key: session.tokenHash,
            state: {
              tokenHash: session.tokenHash,
              tenantId: session.tenantId,
              accountId: session.accountId,
              expiresAt: session.expiresAt,
            },
          },
        ]);
        return true;
      });
    },

    async changePassword(input: {
      expectedPasswordHash: string;
      passwordHash: string;
      session: StoredLoginSession;
      now: string;
    }): Promise<boolean> {
      return locks.runExclusive(SHARED_STREAM, async () => {
        const { expectedPasswordHash, passwordHash, session, now } = input;
        const existing = await readGateway.reader.accounts.get(session.tenantId, session.accountId);
        if (
          !existing ||
          existing.passwordHash === null ||
          existing.passwordHash !== expectedPasswordHash
        ) {
          return false;
        }

        const updatedAccount: StoredAccount = {
          ...existing,
          passwordHash,
        };
        await commitShared([
          {
            op: 'entity.put',
            entityType: 'account',
            scope: { tenantId: existing.tenantId, accountId: existing.accountId },
            key: [existing.tenantId, existing.accountId],
            state: toAccountState(updatedAccount),
          },
          {
            op: 'entity.delete',
            entityType: 'account_session',
            scope: { tenantId: session.tenantId, accountId: session.accountId },
            target: { kind: 'parent', parentKey: [session.tenantId, session.accountId] },
          },
          {
            op: 'entity.delete',
            entityType: 'account_session',
            scope: {},
            target: { kind: 'before', field: 'expiresAt', cutoff: now },
          },
          {
            op: 'entity.put',
            entityType: 'account_session',
            scope: { tenantId: session.tenantId, accountId: session.accountId },
            key: session.tokenHash,
            state: {
              tokenHash: session.tokenHash,
              tenantId: session.tenantId,
              accountId: session.accountId,
              expiresAt: session.expiresAt,
            },
          },
        ]);
        return true;
      });
    },

    async revokeSession(tokenHash: string): Promise<void> {
      await locks.runExclusive(SHARED_STREAM, async () => {
        await commitShared([
          {
            op: 'entity.delete',
            entityType: 'account_session',
            scope: {},
            target: { kind: 'key', key: tokenHash },
          },
        ]);
      });
    },
  };
}
