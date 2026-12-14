import { createHash } from 'node:crypto';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import { readLocalConfigText, removePrivateFile, writePrivateTextFile } from '@hi-harness/fs';

/** Borrow only a current access token. The original Codex remains responsible for renewal. */
export async function readLocalCodexLogin() {
  try {
    const file = await readLocalConfigText(join(homedir(), '.codex', 'auth.json'), {
      optional: true,
      maxBytes: 64 * 1024,
    });
    if (!file) return undefined;
    const auth = JSON.parse(file);
    const accessToken = auth?.tokens?.access_token;
    const chatgptAccountId = auth?.tokens?.account_id;
    if (
      auth?.auth_mode !== 'chatgpt' ||
      typeof accessToken !== 'string' ||
      typeof chatgptAccountId !== 'string' ||
      !chatgptAccountId
    )
      return undefined;
    const payload = accessToken.split('.')[1];
    if (!payload) return undefined;
    const claims = JSON.parse(Buffer.from(payload, 'base64url').toString('utf8'));
    const plan = claims['https://api.openai.com/auth']?.chatgpt_plan_type;
    if (!Number.isFinite(claims.exp) || claims.exp * 1000 <= Date.now() + 60_000) return undefined;
    return {
      accessToken,
      chatgptAccountId,
      accountKey: createHash('sha256').update(chatgptAccountId).digest('hex'),
      ...(typeof plan === 'string' ? { chatgptPlanType: plan } : {}),
    };
  } catch {
    // A missing, unreadable or invalid login cache leaves the normal sign-in available.
    return undefined;
  }
}

/** Share a current access token with child CLIs in the host-owned isolated home. */
export async function prepareLocalCodexLogin(codexHome: string, accountKey?: string) {
  const login = await readLocalCodexLogin();
  const isolated = resolve(codexHome) !== join(homedir(), '.codex');
  if (accountKey && login?.accountKey !== accountKey) {
    // This private home belongs to the opted-in account. Drop its expired snapshot.
    if (isolated) await removePrivateFile(join(codexHome, 'auth.json'));
    return undefined;
  }
  if (!login) return undefined;
  const { accessToken, chatgptAccountId, chatgptPlanType } = login;
  if (isolated)
    await writePrivateTextFile(
      join(codexHome, 'auth.json'),
      JSON.stringify({
        auth_mode: 'chatgpt',
        OPENAI_API_KEY: null,
        tokens: {
          // Codex parses identity claims from this JWT, as with external-token login.
          id_token: accessToken,
          access_token: accessToken,
          refresh_token: '',
          account_id: chatgptAccountId,
        },
        last_refresh: new Date().toISOString(),
      }),
    );
  return { accessToken, chatgptAccountId, ...(chatgptPlanType ? { chatgptPlanType } : {}) };
}

/** Copy only the login needed by an isolated worker. The primary client owns token renewal. */
export async function prepareIsolatedCodexLogin(
  directory: string,
  source = join(homedir(), '.codex'),
) {
  const file = await readLocalConfigText(join(source, 'auth.json'), {
    optional: true,
    maxBytes: 64 * 1024,
  });
  if (!file) return;
  const auth = JSON.parse(file);
  if (auth.auth_mode === 'apikey' && typeof auth.OPENAI_API_KEY === 'string') {
    await writePrivateTextFile(
      join(directory, 'auth.json'),
      JSON.stringify({
        auth_mode: 'apikey',
        OPENAI_API_KEY: auth.OPENAI_API_KEY,
      }),
    );
  } else if (
    auth.auth_mode === 'chatgpt' &&
    typeof auth.tokens?.access_token === 'string' &&
    typeof auth.tokens?.account_id === 'string'
  ) {
    await writePrivateTextFile(
      join(directory, 'auth.json'),
      JSON.stringify({
        auth_mode: 'chatgpt',
        tokens: { ...auth.tokens, refresh_token: '' },
      }),
    );
  }
}
