import { spawn } from 'node:child_process';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { readLocalConfigText, writePrivateTextFile } from '../../packages/fs/dist/index.js';
import { resolveCommand, resolveConfigPath } from '@hi-harness/runtime-service/config-paths';

// Local development only: copy a current access token into the selected native
// home, without giving the child the desktop login's refresh token.
export async function launchCodex(configurationPath) {
  const directory = dirname(resolve(configurationPath));
  const settings = JSON.parse(await readLocalConfigText(configurationPath));
  const nativeHome = resolveConfigPath(
    process.env.CODEX_HOME ?? join(directory, 'codex-home'),
    process.cwd(),
    'CODEX_HOME',
  );
  try {
    const sourceHome = process.env.HH_LOCAL_CODEX_AUTH_HOME ?? join(homedir(), '.codex');
    if (resolve(sourceHome) === nativeHome) throw new Error('source_must_be_desktop_login');
    const source = JSON.parse(await readLocalConfigText(join(sourceHome, 'auth.json')));
    if (source.auth_mode !== 'chatgpt' || !source.tokens?.access_token)
      throw new Error('desktop_chatgpt_login_required');
    const claims = JSON.parse(Buffer.from(source.tokens.access_token.split('.')[1], 'base64url'));
    if (!claims.exp || claims.exp * 1000 < Date.now() + 60_000)
      throw new Error('desktop_access_token_expired');
    source.tokens.refresh_token = '';
    await writePrivateTextFile(join(nativeHome, 'auth.json'), JSON.stringify(source));
  } catch {
    throw new Error(
      'Local Codex auth unavailable: refresh the desktop login and select a separate CODEX_HOME.',
    );
  }
  const child = spawn(
    resolveCommand(settings.codexCommand, directory),
    ['--no-daemon', ...process.argv.slice(2)],
    {
      stdio: 'inherit',
      env: { ...process.env, CODEX_HOME: nativeHome },
    },
  );
  const interrupt = () => child.kill('SIGINT');
  const terminate = () => child.kill('SIGTERM');
  process.on('SIGINT', interrupt);
  process.on('SIGTERM', terminate);
  const cleanup = () => {
    process.off('SIGINT', interrupt);
    process.off('SIGTERM', terminate);
  };
  child.once('error', () => {
    cleanup();
    console.error('Cannot start the configured Codex executable');
    process.exitCode = 1;
  });
  child.once('exit', (code) => {
    cleanup();
    process.exitCode = code ?? 1;
  });
}
