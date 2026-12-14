import { execFile } from 'node:child_process';
import { createInterface } from 'node:readline';
import { promisify } from 'node:util';
import { dirname, join } from 'node:path';
import { z } from 'zod';
import { randomUUID } from 'node:crypto';
import {
  ChannelError,
  type AuthorizationFlow,
  type ChannelPreparationProgress,
} from '@hi-harness/contracts';
import {
  hashLocalFile,
  installPrivateDirectory,
  isLocalExecutableFile,
  readOptionalTextFile,
  updatePrivateTextFile,
  removePrivateFile,
} from '@hi-harness/fs';

const exec = promisify(execFile);
const release = '0.6.4';
const windows = process.platform === 'win32';
const checksums: Record<string, string> = {
  'darwin-aarch64': 'fd8f52d1a7d3476ef896e954d0055cd0102c3ca9375e6f52b4508d6a91c6566c',
  'darwin-x64': '455bc38c945d858997a1a46ffc2228c17fd9f370091696bbf155189f86ef9b54',
  'linux-aarch64': 'e3fa85a16353843dc627adc9a7296819c650deb97cfd3d608a5ba5cb35f07691',
  'linux-x64': '722e5a6954f002177556afeea234715790b61c567f7165771673e0f1dca45b3b',
  'win32-x64': '38bcefcde9e35afa2bf086683fd54a98a1ff0ed1a9d3a7db9b5011e9585b9d62',
};
const api = 'https://backend.composio.dev';
const project = z.object({ id: z.string(), org_id: z.string(), name: z.string() });
const projectBinding = z.object({ id: z.string(), org: z.string(), userKey: z.string().min(1) });
type Project = z.infer<typeof project>;
type ReportProgress = (progress: ChannelPreparationProgress) => void;
const installations = new Map<
  string,
  { done: Promise<void>; progress: ChannelPreparationProgress; listeners: Set<ReportProgress> }
>();
async function binary(root: string, signal: AbortSignal, report?: ReportProgress) {
  const platform = process.platform + '-' + (process.arch === 'arm64' ? 'aarch64' : process.arch);
  const checksum = checksums[platform];
  if (!checksum) throw new ChannelError('unsupported');
  const folder = join(root, 'tools', 'composio', release, platform);
  const executable = windows ? 'composio.exe' : 'composio';
  const path = join(folder, executable);
  if (await isLocalExecutableFile(path)) return path;
  let installation = installations.get(path);
  if (!installation) {
    const listeners = new Set<ReportProgress>();
    const done = installPrivateDirectory(folder, async (target, scratch) => {
      signal.throwIfAborted();
      function update(progress: ChannelPreparationProgress) {
        installation!.progress = progress;
        for (const listener of listeners) listener(progress);
      }
      if (windows && !process.env.SystemRoot) throw new ChannelError('cli_install_failed');
      const systemBin = windows ? join(process.env.SystemRoot!, 'System32') : '';
      const name = windows ? 'composio-windows-x64' : 'composio-' + platform;
      const archive = join(scratch, name + '.zip');
      const url =
        'https://github.com/ComposioHQ/composio/releases/download/%40composio%2Fcli%40' +
        release +
        '/' +
        name +
        '.zip';
      const transfer = exec(
        windows ? join(systemBin, 'curl.exe') : 'curl',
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
          '180',
          '--output',
          archive,
          url,
        ],
        { signal, windowsHide: true },
      );
      createInterface({ input: transfer.child.stderr! }).on('line', (line) => {
        const match = line.match(/(\d+(?:\.\d+)?)%/);
        if (match) update({ phase: 'downloading', percent: Math.floor(Number(match[1])) });
      });
      await transfer;
      update({ phase: 'installing' });
      if ((await hashLocalFile(archive, 'sha256', 'hex')) !== checksum)
        throw new ChannelError('cli_install_failed');
      const member = name + '/' + executable;
      if (windows) {
        await exec(
          join(systemBin, 'tar.exe'),
          ['-xf', archive, '-C', target, '--strip-components', '1', member],
          { signal, windowsHide: true },
        );
      } else {
        await exec('unzip', ['-q', '-j', archive, member, '-d', target], { signal });
      }
      if (!(await isLocalExecutableFile(join(target, executable))))
        throw new ChannelError('cli_install_failed');
    }).finally(() => installations.delete(path));
    installation = { done, progress: { phase: 'downloading' }, listeners };
    installations.set(path, installation);
  }
  if (report) {
    installation.listeners.add(report);
    report(installation.progress);
  }
  try {
    await installation.done;
    signal.throwIfAborted();
    return path;
  } finally {
    if (report) installation.listeners.delete(report);
  }
}

async function platformRequest(path: string, headers: Record<string, string>) {
  const reply = await fetch(api + path, {
    headers,
    signal: AbortSignal.timeout(30000),
    redirect: 'error',
  });
  if (!reply.ok)
    throw new ChannelError(
      reply.status === 401
        ? 'unauthorized'
        : reply.status === 403
          ? 'insufficient_scope'
          : 'unavailable',
    );
  return reply.json() as Promise<unknown>;
}
type ProjectBinding = z.infer<typeof projectBinding>;
export async function readProject(directory: string) {
  const file = await readOptionalTextFile(join(directory, 'project.json'));
  return file ? projectBinding.parse(JSON.parse(file)) : undefined;
}
export async function projectRequest(directory: string, project: ProjectBinding, path: string) {
  try {
    return await platformRequest(path, {
      'x-user-api-key': project.userKey,
      'x-org-id': project.org,
      'x-project-id': project.id,
    });
  } catch (error) {
    if (error instanceof ChannelError && error.code === 'unauthorized') {
      await updatePrivateTextFile(join(directory, 'project.json'), (current) => {
        if (!current) return '';
        return projectBinding.parse(JSON.parse(current)).userKey === project.userKey ? '' : current;
      });
    }
    throw error;
  }
}
export function projectAccess(root: string, directory: string, connectionId: string) {
  const binding = join(directory, 'project.json');
  const cache = join(directory, 'login', connectionId);
  async function userKey() {
    const file = await readOptionalTextFile(join(cache, 'user_data.json'));
    if (!file) return undefined;
    return z.object({ api_key: z.string().nullish() }).parse(JSON.parse(file)).api_key ?? undefined;
  }
  async function prepareConnection(signal: AbortSignal, report: ReportProgress) {
    if (!(await readProject(directory)) && !(await userKey())) await binary(root, signal, report);
  }
  async function projects() {
    const file = await readOptionalTextFile(join(cache, 'user_data.json'));
    if (!file) return [];
    const credentials = z
      .object({ api_key: z.string().nullish(), org_id: z.string().nullish() })
      .parse(JSON.parse(file));
    if (!credentials.api_key || !credentials.org_id) return [];
    const result: Project[] = [];
    let cursor: string | null | undefined;
    do {
      const query = new URLSearchParams({ limit: '50', list_all_org_projects: 'true' });
      if (cursor) query.set('cursor', cursor);
      const page = z.object({ data: z.array(project), next_cursor: z.string().nullish() }).parse(
        await platformRequest('/api/v3.1/org/project/list?' + query, {
          'x-user-api-key': credentials.api_key,
          'x-org-id': credentials.org_id,
        }),
      );
      result.push(...page.data);
      cursor = page.next_cursor;
    } while (cursor);
    return result;
  }
  async function select(selected: Project) {
    await updatePrivateTextFile(binding, async (current) => {
      if (current) {
        if (projectBinding.parse(JSON.parse(current)).id !== selected.id)
          throw new ChannelError('invalid_input');
        return current;
      }
      const key = await userKey();
      if (!key) throw new ChannelError('unauthorized');
      const headers = {
        'x-user-api-key': key,
        'x-org-id': selected.org_id,
        'x-project-id': selected.id,
      };
      const session = z
        .object({ project: z.object({ nano_id: z.string(), org: z.object({ id: z.string() }) }) })
        .parse(await platformRequest('/api/v3.1/auth/session/info', headers));
      if (session.project.nano_id !== selected.id || session.project.org.id !== selected.org_id)
        throw new ChannelError('unauthorized');
      return JSON.stringify({ id: selected.id, org: selected.org_id, userKey: key });
    });
    await removePrivateFile(join(cache, 'user_data.json'));
  }
  async function cli(args: string[], signal: AbortSignal) {
    const path = await binary(root, signal);
    const env = {
      PATH: process.env.PATH,
      HOME: process.env.HOME,
      COMPOSIO_CACHE_DIR: cache,
      NO_COLOR: '1',
      COMPOSIO_TELEMETRY_DISABLE: '1',
    };
    return exec(path, args, {
      env,
      cwd: dirname(path),
      windowsHide: true,
      signal,
      timeout: 620000,
      maxBuffer: 262144,
    });
  }
  async function login(
    signal: AbortSignal,
  ): Promise<{ flow: AuthorizationFlow; complete: Promise<'continue' | 'expired' | 'failed'> }> {
    const { stdout, stderr } = await cli(
      ['login', '--no-wait', '--no-browser', '--no-skill-install'],
      signal,
    );
    const address = (stdout + '\n' + stderr).match(
      /https:\/\/dashboard\.composio\.dev\/[^\s]+/,
    )?.[0];
    if (!address) throw new ChannelError('unavailable');
    return {
      flow: {
        flowId: randomUUID(),
        authorizationUrl: address,
        expiresAt: new Date(Date.now() + 600000).toISOString(),
      },
      complete: cli(['login', '--poll', '--no-skill-install'], signal).then(
        async () => {
          const list = await projects();
          if (list.length === 1) await select(list[0]!);
          return 'continue' as const;
        },
        () => (signal.aborted ? ('expired' as const) : ('failed' as const)),
      ),
    };
  }
  return { projects, select, login, userKey, prepareConnection };
}
