import { spawn } from 'node:child_process';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { ChannelError } from '@hi-harness/contracts';
import { prepareAgentWorkspace } from '@hi-harness/fs';

export interface FeishuIdentity {
  appId: string;
  tenantKey: string;
  openId: string;
  name: string;
}

export class FeishuAppSecretMissing extends ChannelError {
  constructor() {
    super('unauthorized');
  }
}

function failure(output: string) {
  // The CLI can prefix its structured error with human-oriented progress. Never surface either.
  const start = output.lastIndexOf('{\n  "ok": false');
  let problem: { type?: string; subtype?: string; code?: number; message?: string } | undefined;
  try {
    problem = JSON.parse(output.slice(start < 0 ? 0 : start)).error;
  } catch {
    return new ChannelError('unavailable');
  }
  if (problem?.subtype === 'refresh_server_error') return new ChannelError('unavailable');
  if (
    problem?.type === 'authentication' &&
    typeof problem.message === 'string' &&
    problem.message.includes('The request is missing a required parameter: client_secret')
  )
    return new FeishuAppSecretMissing();
  if (
    problem?.subtype === 'not_configured' ||
    problem?.type === 'authentication' ||
    problem?.subtype === 'user_unauthorized'
  )
    return new ChannelError('unauthorized');
  // Raw Docx/Drive/Wiki APIs do not consistently attach the CLI's normalized subtype.
  const code = problem?.code ?? 0;
  if (
    problem?.subtype === 'not_found' ||
    [1770002, 1770003, 1061003, 1061007, 1069304, 1069305, 1069307, 131005].includes(code)
  )
    return new ChannelError('not_found');
  if (
    problem?.type === 'authorization' ||
    problem?.subtype === 'permission_denied' ||
    [1770032, 1061004, 1069303, 131006].includes(code)
  ) {
    return new ChannelError('insufficient_scope');
  }
  return new ChannelError('unavailable');
}

/** Launch the pinned executable directly. Only this account's CLI directory is visible to the CLI. */
export async function runCli(
  binary: string,
  directory: string,
  args: readonly string[],
  signal: AbortSignal,
  options: {
    diagnosticLine?(line: string): void;
    eventLine?(event: unknown): Promise<void>;
  } = {},
): Promise<string> {
  await prepareAgentWorkspace(directory);
  signal.throwIfAborted();
  // On macOS the pinned CLI keeps encrypted entries under HOME, or under cwd if HOME is absent.
  // Keep the personal CLI and other hi harness accounts out of this profile's credential storage.
  const env: NodeJS.ProcessEnv = {};
  for (const key of ['PATH', 'TMPDIR', 'LANG', 'LC_ALL', 'HTTPS_PROXY', 'HTTP_PROXY', 'NO_PROXY'])
    if (process.env[key]) env[key] = process.env[key];
  if (process.platform === 'win32') {
    if (process.env.SystemRoot) env.SystemRoot = process.env.SystemRoot;
    env.USERPROFILE = directory;
    env.APPDATA = join(directory, 'AppData/Roaming');
    env.LOCALAPPDATA = join(directory, 'AppData/Local');
    env.TEMP = env.TMP = join(directory, 'Temp');
    await prepareAgentWorkspace(env.TEMP);
  }
  signal.throwIfAborted();
  const child = spawn(binary, args, {
    env: {
      ...env,
      // The event bus appends its Unix socket name here. Long absolute paths exceed macOS's limit.
      LARKSUITE_CLI_CONFIG_DIR: '.',
      LARKSUITE_CLI_DATA_DIR: directory,
      LARKSUITE_CLI_NO_UPDATE_NOTIFIER: '1',
      LARKSUITE_CLI_NO_SKILLS_NOTIFIER: '1',
    },
    cwd: directory,
    stdio: ['pipe', 'pipe', 'pipe'],
  });
  const stop = () => {
    child.kill('SIGKILL');
  };
  signal.addEventListener('abort', stop, { once: true });
  // The event CLI uses an open stdin to identify a live subscriber.
  if (!options.eventLine) child.stdin.end();
  let diagnostic = '';
  let output = '';
  const exit = new Promise<number | null>((resolve, reject) => {
    child.once('error', () => reject(new ChannelError('unavailable')));
    child.once('close', resolve);
  });
  const stderr = async () => {
    for await (const line of createInterface({ input: child.stderr, crlfDelay: Infinity })) {
      diagnostic = (diagnostic + line + '\n').slice(-32_768);
      options.diagnosticLine?.(line);
    }
  };
  const stdout = async () => {
    if (options.eventLine) {
      for await (const line of createInterface({ input: child.stdout, crlfDelay: Infinity })) {
        signal.throwIfAborted();
        if (line.trim()) await options.eventLine(JSON.parse(line));
      }
    } else {
      child.stdout.setEncoding('utf8');
      for await (const chunk of child.stdout) output += chunk;
    }
  };
  try {
    const [code] = await Promise.all([exit, stderr(), stdout()]);
    signal.throwIfAborted();
    if (code !== 0) throw failure(diagnostic || output);
    return output;
  } finally {
    signal.removeEventListener('abort', stop);
    if (child.exitCode === null && child.signalCode === null) stop();
    await exit.catch(() => {});
  }
}

export const noticeKey = 'drive.notice.comment_add_v1';

/** Only installed collectors call this interface. No renderer or model supplies CLI arguments. */
export function readArguments(args: readonly string[]) {
  const [family, command, path] = args;
  if (
    family === 'event' &&
    command === 'consume' &&
    path === noticeKey &&
    args.length === 4 &&
    args[3] === '--dry-run'
  )
    return [...args, '--as', 'user'];
  if (
    family === 'api' &&
    command === 'GET' &&
    path &&
    /^\/open-apis\/(im\/v1|docx\/v1|drive\/v1|wiki\/v2)\/[a-zA-Z0-9_/-]+$/.test(path) &&
    (args.length === 3 || (args.length === 5 && args[3] === '--params'))
  ) {
    return [...args, '--as', 'user'];
  }
  if (
    family === 'drive' &&
    command === '+batch-query-comments' &&
    args.length === 8 &&
    args[2] === '--token' &&
    /^[A-Za-z0-9]+$/.test(args[3]!) &&
    args[4] === '--type' &&
    args[5] === 'docx' &&
    args[6] === '--comment-ids' &&
    /^[A-Za-z0-9]+$/.test(args[7]!)
  )
    return [...args, '--as', 'user'];
  if (family === 'im' && command === '+chat-list') {
    for (let i = 2; i < args.length; i++) {
      if (
        !['--types', '--page-size', '--page-token'].includes(args[i]!) ||
        !args[++i] ||
        args[i]!.startsWith('-')
      )
        throw new ChannelError('invalid_input');
    }
    return [...args, '--as', 'user'];
  }
  throw new ChannelError('invalid_input');
}
