import { homedir, userInfo } from 'node:os';
import { dirname, isAbsolute, join } from 'node:path';
import { randomBytes, createHash } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { z } from 'zod';
import {
  canonicalWorkspaceRoot,
  ensurePrivateDirectory,
  isLocalExecutableFile,
  isLocalRegularFile,
  listRegularFiles,
  readLocalConfigText,
  removePrivateFile,
  updatePrivateTextFile,
  writePrivateExecutable,
  writePrivateTextFile,
} from '@hi-harness/fs';
import { extensionOrigin, hostName } from './identity.js';
export const hash = (value: string) => createHash('sha256').update(value).digest('hex');
const win = process.platform === 'win32';
export const browserHome = () =>
  process.env.HH_BROWSER_HOME ||
  join(
    homedir(),
    process.platform === 'darwin'
      ? 'Library/Application Support'
      : win
        ? 'AppData/Local'
        : '.local/share',
    'hi-harness',
    'browser',
  );
const registry = () => join(browserHome(), 'instances');
export function socketPath(launch: string) {
  if (!/^[0-9a-f]{24}$/.test(launch)) throw Error('invalid_instance');
  return win
    ? '\\\\.\\pipe\\hh-browser-' + hash(userInfo().username).slice(0, 12) + '-' + launch
    : join('/tmp', 'hh-browser-' + process.getuid!(), launch + '.sock');
}
export async function publishInstance(root: string) {
  const id = hash(await canonicalWorkspaceRoot(root)).slice(0, 32),
    launch = randomBytes(12).toString('hex');
  const socket = socketPath(launch);
  if (!win) await ensurePrivateDirectory(dirname(socket));
  await ensurePrivateDirectory(registry());
  const filename = join(registry(), id + '-' + launch + '.json');
  return {
    id,
    launch,
    socket,
    publish: () => writePrivateTextFile(filename, JSON.stringify({ id, launch })),
    async remove() {
      await removePrivateFile(filename);
      if (!win) await removePrivateFile(socket);
    },
  };
}
export async function instances() {
  try {
    await ensurePrivateDirectory(registry());
    return (await listRegularFiles(registry())).flatMap((name) => {
      const match = /^([0-9a-f]{32})-([0-9a-f]{24})\.json$/.exec(name);
      return match ? [{ id: match[1]!, launch: match[2]! }] : [];
    });
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === 'ENOENT') return [];
    throw e;
  }
}
export async function forgetStopped(entry: { id: string; launch: string }) {
  await removePrivateFile(join(registry(), entry.id + '-' + entry.launch + '.json'));
  if (process.platform !== 'win32') await removePrivateFile(socketPath(entry.launch));
}
const quote = (str: string) => "'" + str.replaceAll("'", "'\\''") + "'";
const installPath = z
  .string()
  .refine((path) => isAbsolute(path) && !(win && /[%"\r\n]/.test(path)));
const installation = z.object({ node: installPath, script: installPath });
type Installation = z.infer<typeof installation>;

function nativeLauncher(hosts: Installation[]) {
  if (win) {
    return [
      '@echo off',
      'setlocal DisableDelayedExpansion',
      ...hosts.map(
        ({ node, script }, i) => `if exist "${node}" if exist "${script}" goto host${i}`,
      ),
      'exit /b 1',
      ...hosts.flatMap(({ node, script }, i) => [
        `:host${i}`,
        `"${node}" "${script}" %*`,
        'exit /b %errorlevel%',
      ]),
      '',
    ].join('\r\n');
  }
  return [
    '#!/bin/sh',
    ...hosts.map(({ node, script }) => {
      const exe = quote(node),
        entry = quote(script);
      return `if [ -x ${exe} ] && [ -f ${entry} ] && [ -r ${entry} ]; then exec ${exe} ${entry} "$@"; fi`;
    }),
    'exit 1',
    '',
  ].join('\n');
}

export async function installChromeHost(signal?: AbortSignal) {
  signal?.throwIfAborted();
  const root = browserHome();
  await ensurePrivateDirectory(root);
  const current = installation.parse({
    node: process.execPath,
    script: fileURLToPath(new URL('./native-host.js', import.meta.url)),
  });
  if (!(await isLocalRegularFile(current.script))) throw Error('native_host_entry_missing');
  const launcher = join(root, win ? 'chrome-host.cmd' : 'chrome-host.sh');
  // Chrome shares this launcher across installations. Keep the first usable pair
  // and register the others as fallbacks for application updates or removal.
  signal?.throwIfAborted();
  await updatePrivateTextFile(join(root, 'host-installations.json'), async (previous) => {
    signal?.throwIfAborted();
    const registered =
      previous === undefined ? [] : z.array(installation).parse(JSON.parse(previous));
    const hosts: Installation[] = [];
    for (const host of registered) {
      if ((await isLocalExecutableFile(host.node)) && (await isLocalRegularFile(host.script)))
        hosts.push(host);
    }
    if (!hosts.some((h) => h.node === current.node && h.script === current.script))
      hosts.push(current);
    const source = nativeLauncher(hosts);
    if (
      (await readLocalConfigText(launcher, { optional: true })) !== source ||
      !(await isLocalExecutableFile(launcher))
    ) {
      signal?.throwIfAborted();
      await writePrivateExecutable(launcher, source);
    }
    signal?.throwIfAborted();
    return JSON.stringify(hosts);
  });
  const profile =
    process.env.HH_CHROME_NATIVE_HOSTS_DIR ||
    (win
      ? root
      : process.platform === 'darwin'
        ? join(homedir(), 'Library/Application Support/Google/Chrome/NativeMessagingHosts')
        : join(homedir(), '.config/google-chrome/NativeMessagingHosts'));
  const path = join(profile, hostName + '.json');
  const manifest = JSON.stringify(
    {
      name: hostName,
      description: 'hi harness browser connection',
      path: launcher,
      type: 'stdio',
      allowed_origins: [extensionOrigin],
    },
    null,
    2,
  );
  if ((await readLocalConfigText(path, { optional: true })) !== manifest) {
    signal?.throwIfAborted();
    await writePrivateTextFile(path, manifest);
  }
  signal?.throwIfAborted();
  if (win && !process.env.HH_CHROME_NATIVE_HOSTS_DIR)
    await promisify(execFile)(
      'reg.exe',
      [
        'add',
        'HKCU\\Software\\Google\\Chrome\\NativeMessagingHosts\\' + hostName,
        '/ve',
        '/t',
        'REG_SZ',
        '/d',
        path,
        '/f',
      ],
      { windowsHide: true },
    );
}
