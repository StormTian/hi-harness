import { execFile, spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { homedir } from 'node:os';
import { basename, delimiter, dirname, isAbsolute, join } from 'node:path';
import { promisify } from 'node:util';
import {
  preparePrivateFile,
  isLocalExecutableFile,
  listDirectories,
  installPrivateDirectory,
  hashLocalFile,
} from '@hi-harness/fs';
import type { DataScope, PluginHttpRequest, PluginHttpResponse } from '@hi-harness/contracts';
import { z } from 'zod';

const statusTimeout = 40_000;
const loginTimeout = 360_000;
const downloadTimeout = 75_000;
const windowsRelease = '1.0.68';
const windowsArchive = {
  x64: ['amd64', '70c1bbea9986820ae8cee492f95d5af8c3875b62efdbeb0afa92a0ca23cdafbb'],
  arm64: ['arm64', 'f3912fe2b163c88881d351ca296cece4855a145af34d46440920078887906265'],
} as const;
const managedCli = (directory: string) =>
  join(directory, 'tools', 'dws', windowsRelease, 'dws.exe');
const exec = promisify(execFile);
const profileSchema = z.object({
  corpId: z.string().min(1),
  userId: z.string().min(1),
  corpName: z.string().optional(),
  userName: z.string().optional(),
  status: z.string(),
  refreshExpAt: z.string().optional(),
});
export const dwsProfiles = z.object({ success: z.literal(true), profiles: z.array(profileSchema) });

export async function findDws(directory: string, env: NodeJS.ProcessEnv, signal: AbortSignal) {
  const executable = process.platform === 'win32' ? 'dws.exe' : 'dws';
  const dirs = [
    ...(process.platform === 'win32' ? [dirname(managedCli(directory))] : []),
    join(directory, 'bin'),
    join(homedir(), '.local/bin'),
    ...(process.env.PATH ?? '').split(delimiter),
  ];
  let incompatible = false;
  for (const dir of dirs) {
    if (!isAbsolute(dir)) continue;
    const path = join(dir, executable);
    if (!(await isLocalExecutableFile(path))) continue;
    if (process.platform !== 'win32') return path;
    const version = await readVersion(path, env, signal);
    const match = version?.match(/^v?(\d+)\.(\d+)\.(\d+)(-.*)?$/);
    if (match) {
      const major = Number(match[1]);
      const minor = Number(match[2]);
      const patch = Number(match[3]);
      // 1.0.68 才为 Windows 的 DWS_KEYCHAIN_DIR 提供独立凭据命名空间。
      if (major > 1 || (major === 1 && (minor > 0 || patch > 68 || (patch === 68 && !match[4]))))
        return path;
    }
    incompatible = true;
  }
  if (incompatible) throw new Error('dingtalk_windows_cli_version');
  return undefined;
}

export function dwsSession(directory: string, { tenantId, accountId, agentId }: DataScope) {
  // 沿用 macOS JSONEncoder 的斜杠转义，已有授权继续使用原目录。
  const identity = JSON.stringify([tenantId, accountId, agentId]).replaceAll('/', '\\/');
  const session = join(directory, 'accounts', createHash('sha256').update(identity).digest('hex'));
  const env: NodeJS.ProcessEnv = {};
  for (const key of [
    'HOME',
    'PATH',
    'USER',
    'LOGNAME',
    'TMPDIR',
    'LANG',
    'LC_ALL',
    'USERPROFILE',
    'SYSTEMROOT',
    'WINDIR',
    'COMSPEC',
    'TEMP',
    'TMP',
    'APPDATA',
    'LOCALAPPDATA',
    'HTTPS_PROXY',
    'HTTP_PROXY',
    'NO_PROXY',
    'ALL_PROXY',
    'https_proxy',
    'http_proxy',
    'no_proxy',
    'all_proxy',
    'SSL_CERT_DIR',
    'SSL_CERT_FILE',
  ]) {
    if (process.env[key] !== undefined) env[key] = process.env[key];
  }
  env.DWS_CONFIG_DIR = join(session, 'config');
  env.DWS_KEYCHAIN_DIR = join(session, 'credentials');
  return { session, env };
}

const operation = z.strictObject({
  action: z.enum(['status', 'connect', 'add', 'refresh', 'logout', 'cancel', 'poll']),
  profile: z.string().min(1).max(512).optional(),
  attemptId: z.uuid().optional(),
});
const receipt = z.object({ success: z.literal(true), corp_id: z.string(), user_id: z.string() });
const versionSchema = z.object({ version: z.string().min(1) });

async function command(
  cli: string,
  env: NodeJS.ProcessEnv,
  args: string[],
  signal: AbortSignal,
  timeout: number,
  failure: string,
  timedOut = failure,
) {
  const deadline = AbortSignal.timeout(timeout);
  const stop = AbortSignal.any([signal, deadline]);
  if (stop.aborted) throw new Error(failure);
  const processGroup = process.platform !== 'win32';
  const child = spawn(cli, args, {
    env,
    detached: processGroup,
    windowsHide: true,
    stdio: ['ignore', 'pipe', 'ignore'],
  });
  const chunks: Buffer[] = [];
  let bytes = 0;
  let failed = false;
  let forceStop: NodeJS.Timeout | undefined;
  function kill(kind: NodeJS.Signals) {
    if (child.pid === undefined) return;
    try {
      if (processGroup) process.kill(-child.pid, kind);
      else child.kill(kind);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ESRCH') failed = true;
    }
  }
  function terminate() {
    if (forceStop) return;
    kill('SIGTERM');
    forceStop = setTimeout(() => kill('SIGKILL'), 1000);
    forceStop.unref();
  }
  const exit = new Promise<number | null>((resolve) => {
    child.on('error', () => {
      failed = true;
    });
    child.once('close', resolve);
  });
  child.stdout.on('data', (chunk: Buffer) => {
    if (failed || stop.aborted) return;
    bytes += chunk.length;
    if (bytes > 2 * 1024 * 1024) {
      failed = true;
      terminate();
    } else chunks.push(chunk);
  });
  stop.addEventListener('abort', terminate, { once: true });
  // 等自有 CLI 和输出管道关闭，再由调用方核对授权状态。
  const code = await exit;
  stop.removeEventListener('abort', terminate);
  clearTimeout(forceStop);
  if (failed || stop.aborted || code !== 0) throw new Error(deadline.aborted ? timedOut : failure);
  return Buffer.concat(chunks, bytes).toString('utf8');
}

async function readVersion(cli: string, env: NodeJS.ProcessEnv, signal: AbortSignal) {
  try {
    const output = await command(
      cli,
      env,
      ['version', '--format', 'json'],
      signal,
      5000,
      'dingtalk_status_failed',
    );
    return versionSchema.parse(JSON.parse(output)).version;
  } catch {
    return undefined;
  }
}

async function installWindowsDws(
  directory: string,
  env: NodeJS.ProcessEnv,
  signal: AbortSignal,
  report: (phase: string, timeout: number, percent?: number) => void,
) {
  const arch = process.arch;
  const systemRoot = process.env.SystemRoot;
  if (!systemRoot || (arch !== 'x64' && arch !== 'arm64'))
    throw new Error('dingtalk_install_failed');
  const [assetArch, checksum] = windowsArchive[arch];
  const archive = `dws-windows-${assetArch}.zip`;
  const systemBin = join(systemRoot, 'System32');
  await installPrivateDirectory(dirname(managedCli(directory)), async (target, scratch) => {
    const download = join(scratch, archive);
    report('downloading', downloadTimeout);
    const transfer = exec(
      join(systemBin, 'curl.exe'),
      [
        '--fail',
        '--progress-bar',
        '--show-error',
        '--location',
        '--proto',
        '=https',
        '--proto-redir',
        '=https',
        '--max-time',
        String(downloadTimeout / 1000),
        '--output',
        download,
        `https://github.com/DingTalk-Real-AI/dingtalk-workspace-cli/releases/download/v${windowsRelease}/${archive}`,
      ],
      { signal, windowsHide: true },
    );
    let line = '';
    transfer.child.stderr?.on('data', (chunk: Buffer) => {
      const updates = (line + chunk.toString()).split(/[\r\n]/);
      line = updates.pop() ?? '';
      for (const update of updates) {
        const match = update.match(/(\d+(?:\.\d+)?)%/);
        if (match) report('downloading', downloadTimeout, Math.floor(Number(match[1])));
      }
    });
    try {
      await transfer;
    } catch (error) {
      if ((error as { code?: number }).code === 28) throw new Error('dingtalk_download_timeout');
      throw error;
    }
    signal.throwIfAborted();
    report('installing', 0);
    if ((await hashLocalFile(download, 'sha256', 'hex')) !== checksum)
      throw new Error('dingtalk_install_failed');
    await exec(
      join(systemBin, 'tar.exe'),
      ['-xf', download, '-C', target, 'dws.exe', 'LICENSE', 'NOTICE'],
      {
        signal,
        timeout: 30_000,
        windowsHide: true,
      },
    );
    const binary = join(target, 'dws.exe');
    if (
      !(await isLocalExecutableFile(binary)) ||
      (await readVersion(binary, env, signal))?.replace(/^v/, '') !== windowsRelease
    )
      throw new Error('dingtalk_install_failed');
    signal.throwIfAborted();
  });
}

async function snapshot(cli: string, env: NodeJS.ProcessEnv, session: string, signal: AbortSignal) {
  let profiles: z.infer<typeof profileSchema>[] = [];
  if ((await listDirectories(session)).includes('config')) {
    const output = await command(
      cli,
      env,
      ['profile', 'list', '--format', 'json'],
      signal,
      statusTimeout,
      'dingtalk_status_failed',
      'dingtalk_status_timeout',
    );
    try {
      profiles = dwsProfiles.parse(JSON.parse(output)).profiles;
    } catch {
      throw new Error('dingtalk_status_failed');
    }
  }
  const accounts = profiles
    .filter((p) => p.status === 'active' || p.status === 'expired')
    .map((p) => {
      const expiry = Date.parse(p.refreshExpAt ?? '');
      return {
        id: p.corpId + ':' + p.userId,
        userId: p.userId,
        organizationId: p.corpId,
        ...(p.corpName?.trim() ? { organizationName: p.corpName.trim() } : {}),
        ...(p.userName?.trim() ? { accountName: p.userName.trim() } : {}),
        ...(Number.isFinite(expiry) ? { authorizationExpiresAt: expiry } : {}),
        authorizationExpired: Number.isFinite(expiry)
          ? expiry <= Date.now()
          : p.status === 'expired',
      };
    });
  const cliVersion = await readVersion(cli, env, signal);
  return {
    accounts,
    authenticated: accounts.some((a) => !a.authorizationExpired),
    cliName: basename(cli),
    ...(cliVersion ? { cliVersion } : {}),
  };
}

export function desktopDingTalkAccounts(directory: string) {
  const closing = new AbortController();
  let installation: Promise<void> | undefined;
  const attempts = new Map<
    string,
    {
      id: string;
      cancel: AbortController;
      task: Promise<void>;
      response: PluginHttpResponse | undefined;
      pending(): PluginHttpResponse;
      canCancel(): boolean;
    }
  >();
  return {
    async handle({ body, context }: PluginHttpRequest): Promise<PluginHttpResponse> {
      const parsed = operation.safeParse(body);
      if (!parsed.success) return { body: { error: 'dingtalk_invalid_action' } };
      const { action, profile, attemptId } = parsed.data;
      const { session, env } = dwsSession(directory, context.scope);
      const active = attempts.get(session);
      if (action === 'poll') {
        if (!active || active.id !== attemptId)
          return { body: { error: 'dingtalk_status_failed' } };
        return active.response ?? active.pending();
      }
      if (action === 'cancel') {
        if (active && active.id === attemptId && !active.response && active.canCancel())
          active.cancel.abort();
        return { body: { ok: true } };
      }
      if (active && !active.response)
        return action === 'status' ? active.pending() : { body: { error: 'dingtalk_busy' } };
      if (action !== 'status' && !attemptId) return { body: { error: 'dingtalk_invalid_action' } };
      const cancel = new AbortController();
      const signal = AbortSignal.any([cancel.signal, closing.signal]);
      let progress: { phase: string; startedAt: number; limit: number; percent?: number } = {
        phase: 'checkingCLI',
        startedAt: Date.now(),
        limit: 0,
      };
      const report = (phase: string, timeout: number, percent?: number) => {
        progress = {
          phase,
          startedAt: progress.phase === phase ? progress.startedAt : Date.now(),
          limit: timeout / 1000,
          ...(percent === undefined ? {} : { percent }),
        };
      };
      const result = (async (): Promise<PluginHttpResponse> => {
        let cli: string | undefined;
        const canInstall =
          process.platform === 'win32' && (action === 'connect' || action === 'add');
        try {
          cli = await findDws(directory, env, signal);
        } catch (error) {
          const incompatible =
            error instanceof Error && error.message === 'dingtalk_windows_cli_version';
          if (incompatible && action === 'status')
            return { body: { accounts: [], authenticated: false } };
          if (!canInstall || !incompatible)
            return { body: { error: incompatible ? error.message : 'dingtalk_status_failed' } };
        }
        if (!cli && canInstall) {
          const previous = installation;
          const current = (previous ?? Promise.resolve())
            .catch(() => {})
            .then(async () => {
              signal.throwIfAborted();
              if (!(await findDws(directory, env, signal).catch(() => undefined)))
                await installWindowsDws(directory, env, signal, report);
            });
          installation = current;
          try {
            await current;
            cli = await findDws(directory, env, signal);
            if (!cli) throw new Error('dingtalk_install_failed');
          } catch (error) {
            const timeout = error instanceof Error && error.message === 'dingtalk_download_timeout';
            return { body: { error: timeout ? error.message : 'dingtalk_install_failed' } };
          } finally {
            if (installation === current) installation = undefined;
          }
        }
        if (!cli) return { body: { accounts: [], authenticated: false } };
        try {
          report('checkingLogin', statusTimeout);
          const before = await snapshot(cli, env, session, signal);
          signal.throwIfAborted();
          if (action === 'status' || (action === 'connect' && before.authenticated))
            return { body: before };
          if (action === 'refresh' || action === 'logout') {
            if (!profile || !before.accounts.some((a) => a.id === profile))
              throw new Error(
                action === 'refresh' ? 'dingtalk_refresh_failed' : 'dingtalk_logout_failed',
              );
          }
          if (action === 'logout') {
            report('signingOut', statusTimeout);
            await command(
              cli,
              env,
              ['auth', 'logout', '--profile=' + profile],
              signal,
              statusTimeout,
              'dingtalk_logout_failed',
            );
            const after = await snapshot(cli, env, session, signal);
            if (after.accounts.some((a) => a.id === profile))
              throw new Error('dingtalk_logout_failed');
            return { body: after };
          }
          await preparePrivateFile(join(session, '.hh-dws'));
          signal.throwIfAborted();
          const args = ['auth', 'login'];
          if (action === 'refresh') args.push('--profile=' + profile, '--format', 'json');
          report('authorizing', loginTimeout);
          const output = await command(
            cli,
            env,
            args,
            signal,
            loginTimeout,
            action === 'refresh' ? 'dingtalk_refresh_failed' : 'dingtalk_login_failed',
            'dingtalk_login_timeout',
          );
          report('verifyingLogin', statusTimeout);
          if (action === 'refresh') {
            try {
              const value = receipt.parse(JSON.parse(output));
              if (value.corp_id + ':' + value.user_id !== profile) throw new Error();
            } catch {
              throw new Error('dingtalk_refresh_failed');
            }
          }
          const after = await snapshot(cli, env, session, signal);
          if (
            action === 'refresh' &&
            !after.accounts.some((a) => a.id === profile && !a.authorizationExpired)
          )
            throw new Error('dingtalk_refresh_failed');
          if (!after.authenticated) throw new Error('dingtalk_login_failed');
          return { body: after };
        } catch (error) {
          const message = error instanceof Error ? error.message : '';
          return {
            body: {
              error: /^dingtalk_[a-z_]+$/.test(message) ? message : 'dingtalk_status_failed',
            },
          };
        }
      })();
      if (action === 'status') return result;
      const canCancel = () => action !== 'logout' && progress.phase !== 'verifyingLogin';
      const attempt = {
        id: attemptId!,
        cancel,
        task: Promise.resolve(),
        response: undefined as PluginHttpResponse | undefined,
        canCancel,
        pending: (): PluginHttpResponse => ({
          body: {
            pending: attemptId!,
            progress: {
              phase: progress.phase,
              startedAt: progress.startedAt,
              ...(progress.limit ? { limit: progress.limit } : {}),
              ...(progress.percent === undefined ? {} : { percent: progress.percent }),
              ...(canCancel() ? { cancelId: attemptId! } : {}),
            },
          },
        }),
      };
      attempts.set(session, attempt);
      attempt.task = result
        .catch((): PluginHttpResponse => ({ body: { error: 'dingtalk_status_failed' } }))
        .then((response) => {
          attempt.response = cancel.signal.aborted ? { body: { cancelled: true } } : response;
        })
        .finally(() => {
          setTimeout(() => {
            if (attempts.get(session) === attempt) attempts.delete(session);
          }, 60_000).unref();
        });
      return attempt.pending();
    },
    async close() {
      closing.abort();
      await Promise.allSettled([...attempts.values()].map((attempt) => attempt.task));
    },
  };
}
