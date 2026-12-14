import { createHash, randomBytes, randomUUID, scrypt, timingSafeEqual } from 'node:crypto';
import { z } from 'zod';
import {
  ApplicationError,
  type AccountCredentials,
  type AccountView,
  type AccountRequestContext,
} from '@hi-harness/contracts';
import type { AccountStore, StoredAccount } from '@hi-harness/storage';
import type { AccountAuthentication } from './api.js';

const hash = (value: string) => createHash('sha256').update(value).digest('hex');
const context = (account: StoredAccount): AccountRequestContext => ({
  scope: { tenantId: account.tenantId, accountId: account.accountId },
  principalId: account.accountId,
  requestId: randomUUID(),
  traceId: randomUUID(),
});
const email = z.email().max(254);
function credentials(input: AccountCredentials, requireEmail = false) {
  const username = typeof input.username === 'string' ? input.username.trim().toLowerCase() : '';
  // Old local accounts retain their original login name and password-change flow.
  const validUsername =
    email.safeParse(username).success ||
    (!requireEmail && /^[a-z0-9][a-z0-9_.-]{2,63}$/.test(username));
  if (
    !validUsername ||
    typeof input.password !== 'string' ||
    input.password.length < 10 ||
    Buffer.byteLength(input.password) > 256
  )
    throw new ApplicationError(
      'invalid_request',
      'Use a valid email and a password of at least 10 characters (at most 256 bytes)',
    );
  return { username, password: input.password };
}
function derive(password: string, salt: string): Promise<Buffer> {
  return new Promise((resolve, reject) =>
    scrypt(
      password,
      salt,
      32,
      { N: 131072, r: 8, p: 1, maxmem: 256 * 1024 * 1024 },
      (error, key) => (error ? reject(error) : resolve(key)),
    ),
  );
}

/** Local service accounts. Passwords use salted scrypt; only token hashes are persisted. */
export function createAccountAuthentication(
  store: AccountStore,
  checkTransferWorkspace?: (owner: AccountRequestContext) => Promise<void>,
): AccountAuthentication {
  async function publicAccount(account: StoredAccount): Promise<AccountView> {
    const avatarDataUrl = await store.avatarDataUrl(account.tenantId, account.accountId);
    return {
      tenantId: account.tenantId,
      accountId: account.accountId,
      username: account.username,
      displayName:
        (await store.displayName(account.tenantId, account.accountId)) ?? account.username,
      kind: account.externalProvider ? 'external' : 'registered',
      ...(avatarDataUrl ? { avatarDataUrl } : {}),
      ...(account.externalProvider ? { providerId: account.externalProvider } : {}),
    };
  }
  let inFlight = 0;
  let windowStart = Date.now();
  let attempts = 0;
  const failed = new Map<string, { count: number; until: number }>();
  async function verify<T>(username: string, operation: () => Promise<T>): Promise<T> {
    const now = Date.now();
    if (now - windowStart >= 60_000) {
      windowStart = now;
      attempts = 0;
    }
    for (const [key, value] of failed) if (value.until <= now) failed.delete(key);
    if (inFlight >= 2 || ++attempts > 30 || (failed.get(username)?.count ?? 0) >= 8)
      throw new ApplicationError(
        'rate_limited',
        'Too many authentication attempts; try again later',
      );
    inFlight++;
    try {
      return await operation();
    } finally {
      inFlight--;
    }
  }
  async function issue(account: StoredAccount, passwordHash?: string) {
    const token = randomBytes(32).toString('base64url');
    const expiresAt = new Date(Date.now() + 30 * 24 * 60 * 60 * 1000).toISOString();
    const session = {
      tokenHash: hash(token),
      tenantId: account.tenantId,
      accountId: account.accountId,
      expiresAt,
    };
    const now = new Date().toISOString();
    const created =
      passwordHash === undefined
        ? await store.createSession(session, now, account.passwordHash)
        : await store.changePassword({
            expectedPasswordHash: account.passwordHash!,
            passwordHash,
            session,
            now,
          });
    if (!created) throw new ApplicationError('conflict', 'Credentials changed; sign in again');
    return { account: await publicAccount(account), token, expiresAt };
  }
  return {
    async loginExternal(identity) {
      const {
        provider,
        subject,
        displayName,
        email: verifiedEmail,
      } = z
        .object({
          provider: z.string().regex(/^[a-z][a-z0-9-]{0,63}$/),
          subject: z.string().min(1).max(254),
          // Provider names can include both a full name and an email address.
          displayName: z
            .string()
            .min(1)
            .max(512)
            .regex(/^[^\u0000-\u001f\u007f]+$/),
          email: email.optional(),
        })
        .parse(identity);
      let account = await store.findExternal(provider, subject);
      if (!account) {
        const created: StoredAccount = {
          tenantId: 'local',
          accountId: randomUUID(),
          username: `${provider}:${subject}`,
          passwordHash: null,
          externalProvider: provider,
          externalSubject: subject,
          createdAt: new Date().toISOString(),
        };
        if (await store.create(created)) {
          await store.setDisplayName(created.tenantId, created.accountId, displayName);
          account = created;
        } else {
          account = await store.findExternal(provider, subject);
          if (!account)
            throw new ApplicationError('conflict', 'External account could not be created');
        }
      }
      if (verifiedEmail && displayName !== verifiedEmail) {
        // Upgrade the old email-only default without overwriting a user-edited nickname.
        await store.setDisplayName(account.tenantId, account.accountId, displayName, verifiedEmail);
      }
      return issue(account);
    },
    async register(input, guest) {
      const { username, password } = credentials(input, true);
      return verify(username, async () => {
        const salt = randomBytes(16).toString('hex');
        const key = await derive(password, salt);
        const account: StoredAccount = {
          tenantId: 'local',
          accountId: randomUUID(),
          username,
          passwordHash: `scrypt$${salt}$${key.toString('hex')}`,
          createdAt: new Date().toISOString(),
        };
        if (guest) return issue(await store.claimGuest(account, guest, true));
        if (!(await store.create(account)))
          throw new ApplicationError('conflict', 'Username is already registered');
        return issue(account);
      });
    },
    async login(input, guest) {
      const { username, password } = credentials(input, Boolean(guest));
      return verify(username, async () => {
        const account = await store.find(username);
        const [, salt, stored] = account?.passwordHash?.split('$') ?? [];
        const key = await derive(password, salt ?? '00000000000000000000000000000000');
        const expected = Buffer.from(stored ?? '00'.repeat(32), 'hex');
        if (
          !account?.passwordHash ||
          expected.length !== key.length ||
          !timingSafeEqual(key, expected)
        ) {
          const previous = failed.get(username);
          failed.set(username, {
            count: (previous?.count ?? 0) + 1,
            until: previous?.until ?? Date.now() + 300_000,
          });
          throw new ApplicationError('unauthenticated', 'Incorrect username or password');
        }
        failed.delete(username);
        if (guest) await checkTransferWorkspace?.(context(account));
        return issue(guest ? await store.claimGuest(account, guest, false) : account);
      });
    },
    async authenticate(token) {
      if (!/^[A-Za-z0-9_-]{43}$/.test(token))
        throw new ApplicationError('unauthenticated', 'Invalid or expired session');
      const account = await store.session(hash(token), new Date().toISOString());
      if (!account) throw new ApplicationError('unauthenticated', 'Invalid or expired session');
      return context(account);
    },
    async logout(token) {
      await store.revokeSession(hash(token));
    },
    async account(owner) {
      if (owner.principalId !== owner.scope.accountId) return null;
      const account = await store.get(owner.scope.tenantId, owner.scope.accountId);
      return account ? publicAccount(account) : null;
    },
    async setDisplayName(owner, displayName) {
      if (owner.principalId !== owner.scope.accountId)
        throw new ApplicationError('forbidden', 'Account owner required');
      if (
        typeof displayName !== 'string' ||
        !displayName.trim() ||
        displayName.trim().length > 80 ||
        /[\u0000-\u001f\u007f]/.test(displayName)
      )
        throw new ApplicationError(
          'invalid_request',
          'Display name must contain 1–80 characters without control characters',
        );
      await store.setDisplayName(owner.scope.tenantId, owner.scope.accountId, displayName.trim());
    },
    async setAvatar(owner, dataUrl) {
      if (owner.principalId !== owner.scope.accountId)
        throw new ApplicationError('forbidden', 'Account owner required');
      const prefix = 'data:image/jpeg;base64,';
      if (typeof dataUrl !== 'string' || !dataUrl.startsWith(prefix) || dataUrl.length > 88_000)
        throw new ApplicationError('invalid_request', 'Avatar must be a JPEG of at most 64 KiB');
      const encoded = dataUrl.slice(prefix.length);
      const bytes = Buffer.from(encoded, 'base64');
      if (
        bytes.length < 4 ||
        bytes.length > 64 * 1024 ||
        bytes.toString('base64') !== encoded ||
        bytes[0] !== 0xff ||
        bytes[1] !== 0xd8 ||
        bytes.at(-2) !== 0xff ||
        bytes.at(-1) !== 0xd9
      )
        throw new ApplicationError('invalid_request', 'Invalid JPEG avatar');
      await store.setAvatar(owner.scope.tenantId, owner.scope.accountId, dataUrl);
    },
    async changePassword(owner, input) {
      if (owner.principalId !== owner.scope.accountId)
        throw new ApplicationError('forbidden', 'Account owner required');
      const account = await store.get(owner.scope.tenantId, owner.scope.accountId);
      if (!account?.passwordHash)
        throw new ApplicationError(
          'invalid_request',
          'Configured local accounts do not have a login password',
        );
      const { password } = credentials({ username: account.username, password: input.newPassword });
      if (
        typeof input.currentPassword !== 'string' ||
        Buffer.byteLength(input.currentPassword) > 256
      )
        throw new ApplicationError('invalid_request', 'Current password is required');
      const passwordHash = account.passwordHash;
      return verify(account.username, async () => {
        const [, salt, stored] = passwordHash.split('$');
        const key = await derive(input.currentPassword, salt!);
        const expected = Buffer.from(stored!, 'hex');
        if (expected.length !== key.length || !timingSafeEqual(key, expected)) {
          const previous = failed.get(account.username);
          failed.set(account.username, {
            count: (previous?.count ?? 0) + 1,
            until: previous?.until ?? Date.now() + 300_000,
          });
          throw new ApplicationError('forbidden', 'Current password is incorrect');
        }
        const nextSalt = randomBytes(16).toString('hex');
        const nextKey = await derive(password, nextSalt);
        const result = await issue(account, `scrypt$${nextSalt}$${nextKey.toString('hex')}`);
        failed.delete(account.username);
        return result;
      });
    },
    async list() {
      return (await store.list()).map(context);
    },
  };
}
