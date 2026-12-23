import { z } from 'zod';
import { checkPluginRuntimeApi } from '@hi-harness/plugin-sdk';
import { readLocalCodexLogin } from '@hi-harness/credentials';
import {
  installableHarnessKinds,
  pluginPackageSpec,
  isInstallableHarnessKind,
  type CodexInstallationStatus,
  type HarnessInstallationStatus,
  type InstallableHarnessKind,
} from '@hi-harness/contracts';
import { execFile, spawn } from 'node:child_process';
import { once } from 'node:events';
import { setTimeout as delay } from 'node:timers/promises';
import { promisify } from 'node:util';
import { devNull, homedir } from 'node:os';
import { delimiter, dirname, isAbsolute, join } from 'node:path';
import {
  hashLocalFile,
  localFileRevision,
  prepareFilePath,
  readLocalConfigText,
  updatePrivateTextFile,
  withPrivateTempDirectory,
  installPrivateDirectory,
  isLocalExecutableFile,
  resolveLocalExecutableFile,
  isLocalRegularFile,
  isPrivateTempDirectoryError,
  listDirectories,
} from '@hi-harness/fs';
import { createHarness, selectedHarnesses } from '@hi-harness/harness-adapter';
import {
  managedCodexEntries,
  releaseForStatus,
  codexLoginStatus,
  needsUpdate,
  validateCodexUpdate,
  distributionCodex,
  distributionPolicy,
  findWindowsCodex,
  usableCodexVersion,
  versionForStatus,
  selectCodexRelease,
  supported,
  systemTool,
} from './codex.js';
import { antigravityRelease, antigravityCliVersion } from './antigravity.js';
import {
  installEnvironment,
  npmMetadataTimeoutMs,
  shellArgument,
  windowsShimCommand,
} from './environment.js';
import { createNpmBootstrap } from './npm-bootstrap.js';
import {
  estimatedBytes,
  InstallProgress,
  installWithProgress,
  observeArchive,
} from './install-progress.js';
import type { RuntimeLaunchInput } from '../launch/control.js';

const exec = promisify(execFile);
const windows = process.platform === 'win32';
const platform = (windows ? 'windows' : process.platform) + '-' + process.arch;
/** Identify both the executable and the installed script behind a Node launcher. */
export async function acpEntryIdentity(
  entry: { command: string; args: readonly string[]; version: string } | undefined,
) {
  if (!entry) return null;
  const files = [entry.command, ...entry.args.filter(isAbsolute)];
  const revisions = await Promise.all(files.map(localFileRevision));
  return JSON.stringify([entry.command, entry.args, entry.version, revisions]);
}

export type InstallKind = InstallableHarnessKind;
// Keep the original four installable statuses while including optional drivers selected by the distribution.
export const harnessKinds = installableHarnessKinds.filter(
  (kind) =>
    (kind !== 'dsh' && kind !== 'antigravity' && kind !== 'claude-code' && kind !== 'gemini') ||
    selectedHarnesses().includes(kind),
);
type ManagedInstallKind = Exclude<InstallKind, 'codex'>;
type Entry = { command: string; args: string[] };
export function claudeCodeLoginCommand(entry: Entry) {
  const command = [entry.command, ...entry.args].map(shellArgument).join(' ');
  return (windows ? '& ' : '') + command + ' auth login';
}

const direct = (command: string): Entry => ({ command, args: [] });
const executableNames = (kind: InstallKind): readonly string[] =>
  kind === 'antigravity'
    ? ['agy', 'antigravity']
    : kind === 'claude-code'
      ? ['claude']
      : kind === 'opencode'
        ? ['opencode', 'opencode2']
        : [kind];
const versions: Record<ManagedInstallKind, string> = {
  dsh: '0.2.2-rc.5',
  pi: '1.5.2',
  // Resolve the newest stable 2.x release only when an installation is requested.
  opencode: '2.x',
  'claude-code': '2.1.348',
  openclaw: '2026.10.9',
  antigravity: antigravityCliVersion,
  gemini: '0.73.0',
};
const piHashes: Record<string, string> = {
  'darwin-arm64': '56b5e194d485ced555667b8ba3276157a8272e9ecde9e001e428af80985bdd9b',
  'darwin-x64': 'f997a088613514ac97d913aeea7642094d84fe6d46854ff7e64e2c12e536dc50',
  'linux-arm64': '42805cd5615952fcbbfc9c56b04f8feb84395134952e169a6cdc8d7676975666',
  'linux-x64': '811c6f2c9e7aaee252b5404252e556fb713aa209c1f7f924226aa77d4ef70cb5',
  'windows-arm64': 'e83404bc5a6003ac950683edd9b6cf499dac91ec890d8439a8c32528de534a77',
  'windows-x64': 'e6adb8cb8c84eca14391ad24b363de9d2be98a89ca3ba3fdee1fa4de32b7f2e8',
};

const openCodePackage = '@opencode/cli';
const claudeCodePackage = '@anthropic-ai/claude-code';
// The npm package links its platform binary at bin/claude.exe on Unix as well as Windows.
function claudeCodeEntry(root: string) {
  return direct(join(root, 'node_modules', claudeCodePackage, 'bin', 'claude.exe'));
}

function openCodeEntry(root: string, name = openCodePackage) {
  return direct(join(root, 'node_modules', name, 'bin', 'opencode.exe'));
}

function* executableEntries(dir: string, name: string) {
  yield direct(join(dir, windows ? name + '.exe' : name));
  if (windows && name === 'claude') yield claudeCodeEntry(dir);
  if (windows && name === 'opencode') {
    // npm may only expose a .cmd shim. Probe its native executable directly.
    yield openCodeEntry(dir);
    yield openCodeEntry(dir, 'opencode-ai');
  }
}

/**
 * The DeepSeek Harness desktop app bundles its CLI as `resources/runtime/cli/bin/dsh.cmd`.
 * The installer publishes it under Programs (default) and a `deepseek-harness/bin` shim.
 */
export function dshDesktopCommands(localAppData: string, installDirs: readonly string[] = []) {
  return [
    ...new Set([
      join(localAppData, 'Programs/DeepSeek Harness/resources/runtime/cli/bin/dsh.cmd'),
      join(localAppData, 'deepseek-harness/bin/dsh.cmd'),
      ...installDirs.map((dir) => join(dir, 'resources/runtime/cli/bin/dsh.cmd')),
    ]),
  ];
}

async function isHarnessExecutableFile(command: string) {
  // Batch launchers are plain files; Windows starts them through cmd.exe.
  return windows && /\.(cmd|bat)$/i.test(command)
    ? isLocalRegularFile(command)
    : isLocalExecutableFile(command);
}

function managedEntry(kind: ManagedInstallKind, root: string): Entry {
  if (kind === 'antigravity') return direct(join(root, windows ? 'agy.exe' : 'antigravity'));
  if (kind === 'pi') return direct(join(root, 'pi', windows ? 'pi.exe' : 'pi'));
  if (kind === 'opencode') return openCodeEntry(root);
  if (kind === 'claude-code') return claudeCodeEntry(root);
  const script =
    kind === 'dsh'
      ? '@deepseek-ai/dsh/lib/bin.js'
      : kind === 'gemini'
        ? '@google/gemini-cli/bundle/gemini.js'
        : 'openclaw/openclaw.mjs';
  return {
    command: join(root, 'runtime', 'node_modules', 'node', 'bin', windows ? 'node.exe' : 'node'),
    args: [join(root, 'node_modules', script)],
  };
}

const curlDownload = [
  '--disable',
  '--fail',
  '--silent',
  '--show-error',
  '--location',
  '--proto',
  '=https',
  '--proto-redir',
  '=https',
  '--connect-timeout',
  '15',
  '--retry',
  '2',
];

async function fetchArchive(
  progress: InstallProgress,
  url: string,
  archive: string,
  hash: string,
  algorithm: 'sha256' | 'sha512',
  encoding: 'hex' | 'base64' = algorithm === 'sha256' ? 'hex' : 'base64',
) {
  progress.phase('downloading', 'package');
  const child = spawn(
    systemTool('curl'),
    [...curlDownload, '--max-time', '600', '--output', archive, '--dump-header', '-', url],
    {
      env: installEnvironment(dirname(archive)),
      timeout: 900000,
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'ignore'],
    },
  );
  progress.watch(child);
  const stop = observeArchive(progress, child.stdout, archive);
  try {
    const [status] = await once(child, 'close');
    if (status === 28 || child.killed) throw new Error('harness_install_timeout');
    if (status !== 0) throw new Error('harness_download_failed');
  } finally {
    await stop();
  }
  progress.phase('installing', 'verifying');
  if ((await hashLocalFile(archive, algorithm, encoding)) !== hash)
    throw new Error('harness_install_integrity');
}

const bootstrapNpm = createNpmBootstrap(
  'BBZoU926FCypj4b7V7ElinxsWcy4Kss88UG3ejFYmKyq7Uc5XnT34Me2nEhgCOaL5qY4HvGu5aI92C4OYd7NaA==',
  async (scratch, report) => {
    const task = exec(
      systemTool('curl'),
      [...curlDownload, '--max-time', '60', 'https://registry.npmjs.org/npm/-/npm-11.9.0.tgz'],
      {
        encoding: 'buffer',
        maxBuffer: 8 * 1024 * 1024,
        env: installEnvironment(scratch),
        timeout: 90_000,
        windowsHide: true,
      },
    );
    let received = 0;
    let last = performance.now();
    report(0);
    task.child.stdout?.on('data', (chunk: Buffer) => {
      received += chunk.byteLength;
      if (performance.now() - last >= 250) {
        last = performance.now();
        report(received);
      }
    });
    const { stdout } = await task;
    report(stdout.byteLength);
    return stdout;
  },
);

async function npmInstaller(scratch: string, local?: string, progress?: InstallProgress) {
  const npm =
    local ??
    (await bootstrapNpm(
      scratch,
      progress &&
        ((received) => {
          // npm is pinned by SHA-512 and this is the size of that exact archive.
          const exact = 2_413_625;
          if (received === exact) progress.phase('preparing', 'npm');
          else progress.download('npm', received, { exact });
        }),
    ));
  async function installWith(node: string, prefix: string, packages: string[], runtime = false) {
    const args = [npm, 'install', '--no-audit', '--no-fund', '--prefix', prefix, ...packages];
    const options = {
      cwd: scratch,
      env: {
        ...installEnvironment(scratch),
        PATH: dirname(node) + delimiter + (process.env.PATH ?? ''),
        npm_config_userconfig: devNull,
        npm_config_globalconfig: join(scratch, 'npm-global-config'),
        npm_config_cache: join(scratch, 'npm-cache'),
      },
      timeout: 900000,
      windowsHide: true,
      maxBuffer: 4000000,
    };
    if (progress) {
      progress.phase('preparing', runtime ? 'node' : 'dependencies');
      if (await installWithProgress(node, args, options, progress, runtime)) return;
    }
    await exec(node, args, options);
  }
  return installWith;
}

async function readRelease(url: URL) {
  const signal = AbortSignal.timeout(npmMetadataTimeoutMs);
  for (let attempt = 0; ; attempt++) {
    try {
      const response = await fetch(url, {
        headers: { accept: 'application/json' },
        redirect: 'error',
        signal,
      });
      if (response.ok) return await response.json();
      await response.body?.cancel();
      if (
        attempt ||
        ![408, 500, 502, 503, 504].includes(response.status) ||
        response.headers.has('retry-after')
      )
        throw new Error('Could not read npm plugin release');
    } catch (error) {
      const code = ((error as Error).cause as NodeJS.ErrnoException | undefined)?.code;
      if (
        attempt ||
        !code ||
        ![
          'EAI_AGAIN',
          'ECONNRESET',
          'ETIMEDOUT',
          'UND_ERR_SOCKET',
          'UND_ERR_CONNECT_TIMEOUT',
        ].includes(code)
      )
        throw error;
    }
    await delay(250, undefined, { signal });
  }
}

async function pluginRelease(name: string, version: string | undefined, registry: string) {
  if (pluginPackageSpec(name)?.name !== name) throw new Error('Invalid registry package name');
  const response = await readRelease(new URL(name + '/' + (version ?? 'latest'), registry));
  const metadata = z
    .object({
      name: z.literal(name),
      version: z.string(),
      hhPlugin: z.object({ runtimeApi: z.string().optional() }).optional(),
    })
    .parse(response);
  if (
    pluginPackageSpec(name + '@' + metadata.version)?.version !== metadata.version ||
    (version && version !== metadata.version)
  )
    throw new Error('Invalid npm plugin version');
  return { version: metadata.version, runtimeApi: metadata.hhPlugin?.runtimeApi };
}

export function latestPluginRelease(name: string, registry = 'https://registry.npmjs.org/') {
  return pluginRelease(name, undefined, registry);
}

export async function installPluginPackage(
  spec: string,
  target: string,
  registry = 'https://registry.npmjs.org/',
) {
  const parsed = pluginPackageSpec(spec);
  if (!parsed) throw new Error('Invalid registry package name');
  const release = await pluginRelease(parsed.name, parsed.version, registry);
  checkPluginRuntimeApi(release.runtimeApi);
  await installPrivateDirectory(target, async (stage, scratch) => {
    const local = join(
      dirname(process.execPath),
      windows ? '' : '../lib',
      'node_modules/npm/bin/npm-cli.js',
    );
    const install = await npmInstaller(
      scratch,
      (await isLocalRegularFile(local)) ? local : undefined,
    );
    await install(process.execPath, stage, [
      '--registry',
      registry,
      '--ignore-scripts',
      '--no-bin-links',
      '--omit=dev',
      '--save-exact',
      '--',
      parsed.name + '@' + release.version,
    ]);
  });
}

function usesPrivateNode(kind: InstallKind) {
  return kind === 'dsh' || kind === 'gemini' || kind === 'openclaw';
}

async function installPackage(
  kind: ManagedInstallKind,
  stage: string,
  scratch: string,
  progress: InstallProgress,
) {
  if (kind === 'antigravity') {
    const release = await antigravityRelease(platform);
    // Windows ships a single executable; Unix tarballs extract the `antigravity` binary.
    const payload = windows ? managedEntry(kind, stage).command : join(scratch, 'agy.tar.gz');
    if (windows) await prepareFilePath(payload);
    await fetchArchive(progress, release.url, payload, release.sha512, 'sha512', 'hex');
    if (!windows) {
      progress.phase('installing', 'extracting');
      await exec(systemTool('tar'), ['-xf', payload, '-C', stage, 'antigravity'], {
        env: installEnvironment(scratch),
      });
    }
    return;
  }
  if (kind === 'pi') {
    const hash = piHashes[platform];
    if (!hash) throw new Error('harness_install_unsupported');
    const archive = join(scratch, windows ? 'pi.zip' : 'pi.tar.gz');
    await fetchArchive(
      progress,
      'https://github.com/earendil-works/pi/releases/download/v' +
        versions.pi +
        '/pi-' +
        platform +
        (windows ? '.zip' : '.tar.gz'),
      archive,
      hash,
      'sha256',
    );
    // The Windows ZIP has pi.exe at its root; the Unix archives include the pi directory.
    const executable = managedEntry('pi', stage).command;
    if (windows) await prepareFilePath(executable);
    const destination = windows ? dirname(executable) : stage;
    progress.phase('installing', 'extracting');
    await exec(systemTool('tar'), ['-xf', archive, '-C', destination], {
      env: installEnvironment(scratch),
      windowsHide: true,
    });
    return;
  }
  progress.phase('preparing', 'npm');
  const installWith = await npmInstaller(scratch, undefined, progress);
  if (!usesPrivateNode(kind)) {
    const name = kind === 'opencode' ? openCodePackage : claudeCodePackage;
    await installWith(process.execPath, stage, [name + '@' + versions[kind]]);
  } else {
    // npm can replace binaries in its target tree during lifecycle scripts. Keep Node outside it.
    // The generic node package shells out to a global npm. Install its native payload directly.
    const nodePackage =
      platform === 'darwin-arm64'
        ? 'node-bin-darwin-arm64'
        : 'node-' + (windows ? 'win' : process.platform) + '-' + process.arch;
    await installWith(
      process.execPath,
      join(stage, 'runtime'),
      ['node@npm:' + nodePackage + '@24.22.1'],
      true,
    );
    const packageName =
      kind === 'dsh' ? '@deepseek-ai/dsh' : kind === 'gemini' ? '@google/gemini-cli' : 'openclaw';
    await installWith(managedEntry(kind, stage).command, stage, [
      packageName + '@' + versions[kind],
    ]);
  }
}

// CLIs print a bare or prefixed version, such as `1.19.5`, `codex-cli 0.172.0` or `opencode v2.4.6`.
function parseCliVersion(output: string) {
  return /\bv?(\d+\.\d+\.\d+(?:-[\w.-]+)?(?:\+[\w.-]+)?)\b/.exec(output)?.[1];
}

// The version chooses the protocol to probe. Only a successful probe makes a CLI usable.
export function openCodeTransport(version: string) {
  return /^[01]\./.test(version) ? 'http' : 'acp';
}

// This lightweight probe only reads a CLI version.
async function cliVersion(entry: Entry, cwd: string, env: NodeJS.ProcessEnv) {
  const shim = windowsShimCommand(entry.command);
  const { stdout } = await exec(shim.command, [...entry.args, '--version'], {
    timeout: 5000,
    windowsHide: true,
    maxBuffer: 65536,
    cwd,
    env,
    ...(shim.shell ? { shell: true } : {}),
  });
  return parseCliVersion(stdout);
}

export async function probeHarnessVersion(entry: Entry) {
  try {
    return await withPrivateTempDirectory((cwd) => cliVersion(entry, cwd, installEnvironment(cwd)));
  } catch (error) {
    if (isPrivateTempDirectoryError(error)) throw error;
    return undefined;
  }
}

export async function probeHarness(kind: InstallKind, entry: Entry, signal?: AbortSignal) {
  const result = await inspectHarness(kind, entry, signal);
  return typeof result === 'string' ? result : undefined;
}

async function inspectHarness(kind: InstallKind, entry: Entry, signal?: AbortSignal) {
  try {
    if (signal?.aborted) return;
    if (kind === 'claude-code') {
      return await withPrivateTempDirectory(async (cwd) => {
        const env = installEnvironment(cwd);
        const harness = createHarness('claude-code', {
          cwd,
          command: entry.command,
          commandArgs: entry.args,
          env,
        });
        try {
          const info = await harness.describe();
          return info.availability === 'ready' ? (info.version ?? undefined) : undefined;
        } finally {
          await harness.dispose();
        }
      });
    }
    if (kind === 'pi' || kind === 'dsh' || kind === 'antigravity' || kind === 'gemini') {
      return await withPrivateTempDirectory(async (cwd) => {
        const env = installEnvironment(cwd);
        if (kind === 'dsh') {
          env.DSH_HOME = join(cwd, '.dsh');
          env.DSH_TELEMETRY_DISABLED = '1';
        }
        const harness = createHarness(kind, {
          cwd,
          command: entry.command,
          commandArgs: entry.args,
          env,
        });
        try {
          const info = await harness.describe();
          if (info.availability !== 'ready') return;
          // The dsh ACP agent reports its plugin version independently of the installed CLI.
          return kind === 'dsh' ? await cliVersion(entry, cwd, env) : info.version;
        } finally {
          await harness.dispose();
        }
      });
    }
    if (kind === 'codex') return await usableCodexVersion(entry.command);
    return await withPrivateTempDirectory(async (home) => {
      if (signal?.aborted) return;
      const options = {
        env: installEnvironment(home),
        cwd: home,
        timeout: 15000,
        windowsHide: true,
        ...(signal ? { signal } : {}),
      };
      const result = await exec(entry.command, [...entry.args, '--version'], {
        ...options,
        maxBuffer: 65536,
      });
      if (signal?.aborted) return;
      const version = parseCliVersion(result.stdout);
      if (!version) return;
      // Probing serve --help on an ACP CLI can hang. Verify the live ACP peer instead.
      if (kind === 'opencode' && openCodeTransport(version) === 'acp') {
        const harness = createHarness('opencode', {
          transport: 'acp',
          directory: home,
          command: entry.command,
          commandArgs: entry.args,
          env: options.env,
        });
        const stop = () => {
          void harness.dispose().catch(() => {});
        };
        signal?.addEventListener('abort', stop, { once: true });
        try {
          const info = await harness.describe();
          if (signal?.aborted) return;
          if (info.availability === 'ready' && info.version === version && info.capabilities.tools)
            return version;
          return { version, managedVersion: versions.opencode };
        } finally {
          signal?.removeEventListener('abort', stop);
          await harness.dispose();
        }
      }
      {
        const command = kind === 'opencode' ? 'serve' : 'gateway';
        const help = await exec(entry.command, [...entry.args, command, '--help'], {
          ...options,
          maxBuffer: 512000,
        });
        if (!(help.stdout + help.stderr).includes(command)) return;
      }
      return version;
    });
  } catch (error) {
    if (isPrivateTempDirectoryError(error)) throw error;
    return;
  }
}

export function createHarnessInstallations(
  directory: string,
  resources: string,
  login: RuntimeLaunchInput['codexLogin'] = {},
  options: {
    now?: () => number;
    probeCacheTtlMs?: number;
    darwinLoginPathDirs?: () => Promise<string[]>;
  } = {},
) {
  const now = options.now ?? Date.now;
  const selectionFile = join(directory, 'harnesses', 'codex-entry.json');
  async function selection() {
    let stored = await readLocalConfigText(selectionFile, { optional: true });
    if (stored === undefined) {
      await updatePrivateTextFile(selectionFile, async (current) => {
        if (current !== undefined) return current;
        const legacy = await readLocalConfigText(join(directory, 'desktop-settings.json'), {
          optional: true,
        });
        const old = z
          .object({ chosenCodexPath: z.string().optional(), codexPath: z.string().optional() })
          .parse(JSON.parse(legacy ?? '{}'));
        return JSON.stringify({ selected: old.chosenCodexPath, fallback: old.codexPath });
      });
      stored = await readLocalConfigText(selectionFile);
    }
    return parseSelection(stored);
  }
  function parseSelection(stored: string | undefined) {
    const value: unknown = JSON.parse(stored ?? '{}');
    return typeof value === 'string'
      ? { selected: value, fallback: undefined, lastVerified: undefined }
      : z
          .object({
            selected: z.string().optional(),
            fallback: z.string().optional(),
            lastVerified: z.string().optional(),
          })
          .parse(value);
  }
  async function saveSelection(path: string) {
    await selection();
    let changed = false;
    await updatePrivateTextFile(selectionFile, (current) => {
      const previous = parseSelection(current);
      changed = previous.selected !== path;
      return JSON.stringify({ ...previous, selected: path });
    });
    return changed;
  }
  const tools = join(directory, 'harnesses', 'tools');
  const root = (kind: ManagedInstallKind) => join(tools, kind + '-' + versions[kind] + '-managed');
  const darwinShellPathTtlMs = 30 * 60_000;
  let darwinShellPathCache: { dirs: string[]; expiresAt: number } | undefined;
  let darwinShellPathPending: Promise<string[]> | undefined;
  const dshDesktopInstallTtlMs = 30 * 60_000;
  let dshDesktopInstallCache: { dirs: string[]; expiresAt: number } | undefined;
  let dshDesktopInstallPending: Promise<string[]> | undefined;
  // Custom DeepSeek Harness install locations are recorded by the installer's uninstall entry.
  function refreshDshDesktopInstallDirs(): Promise<string[]> {
    if (!dshDesktopInstallPending) {
      const systemRoot = process.env.SystemRoot;
      const pending = (
        systemRoot
          ? exec(
              join(systemRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe'),
              [
                '-NoProfile',
                '-NonInteractive',
                '-Command',
                [
                  "$ErrorActionPreference = 'SilentlyContinue'",
                  "$keys = @('HKCU:\\Software\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\*', 'HKLM:\\Software\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\*', 'HKLM:\\Software\\WOW6432Node\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\*')",
                  "Get-ItemProperty -Path $keys | Where-Object { $_.DisplayName -like 'DeepSeek Harness*' -and $_.InstallLocation } | ForEach-Object { $_.InstallLocation }",
                ].join('\n'),
              ],
              { timeout: 10_000, windowsHide: true, maxBuffer: 65536 },
            ).then(({ stdout }) =>
              stdout
                .split(/\r?\n/)
                .map((line) => line.trim().replace(/^"(.*)"$/, '$1'))
                .filter(isAbsolute),
            )
          : Promise.resolve<string[]>([])
      )
        .catch(() => [])
        .then((dirs) => {
          dshDesktopInstallCache = { dirs, expiresAt: now() + dshDesktopInstallTtlMs };
          return dirs;
        })
        .finally(() => {
          dshDesktopInstallPending = undefined;
        });
      dshDesktopInstallPending = pending;
    }
    return dshDesktopInstallPending;
  }
  async function dshDesktopInstallDirs(signal?: AbortSignal): Promise<string[]> {
    if (dshDesktopInstallCache) {
      if (now() >= dshDesktopInstallCache.expiresAt) void refreshDshDesktopInstallDirs();
      return dshDesktopInstallCache.dirs;
    }
    const pending = refreshDshDesktopInstallDirs();
    if (!signal) return pending;
    if (signal.aborted) return [];
    return Promise.race([
      pending,
      new Promise<string[]>((resolve) => {
        signal.addEventListener('abort', () => resolve([]), { once: true });
      }),
    ]);
  }
  function refreshDarwinLoginPath(home: string): Promise<string[]> {
    if (!darwinShellPathPending) {
      const shellEnv = { ...installEnvironment(home) };
      delete shellEnv.TMPDIR;
      delete shellEnv.TEMP;
      delete shellEnv.TMP;
      const readDirs = options.darwinLoginPathDirs
        ? options.darwinLoginPathDirs()
        : exec('/bin/zsh', ['-lic', 'printf "%s\\n" "$PATH"'], {
            cwd: home,
            env: shellEnv,
            timeout: 2500,
            maxBuffer: 16384,
          }).then((shell) => {
            const line = shell.stdout.trim().split('\n').at(-1) ?? '';
            return line.split(delimiter).filter(isAbsolute);
          });
      darwinShellPathPending = readDirs
        .then((dirs) => {
          const valid = dirs.filter(isAbsolute);
          darwinShellPathCache = { dirs: valid, expiresAt: now() + darwinShellPathTtlMs };
          return valid;
        })
        .catch(() => {
          darwinShellPathCache = {
            dirs: darwinShellPathCache?.dirs ?? [],
            expiresAt: now() + 60_000,
          };
          return darwinShellPathCache.dirs;
        })
        .finally(() => {
          darwinShellPathPending = undefined;
        });
    }
    return darwinShellPathPending;
  }
  async function darwinLoginPathDirs(home: string, signal?: AbortSignal): Promise<string[]> {
    if (darwinShellPathCache) {
      if (now() >= darwinShellPathCache.expiresAt) void refreshDarwinLoginPath(home);
      return darwinShellPathCache.dirs;
    }
    const pending = refreshDarwinLoginPath(home);
    if (!signal) return pending;
    if (signal.aborted) return [];
    return Promise.race([
      pending,
      new Promise<string[]>((resolve) => {
        signal.addEventListener('abort', () => resolve([]), { once: true });
      }),
    ]);
  }
  async function* candidates(kind: InstallKind, signal?: AbortSignal): AsyncGenerator<Entry> {
    if (kind === 'opencode' || kind === 'claude-code') {
      // Prefer the host's unqualified command, even when an earlier directory has only opencode2.
      const path = (process.env.PATH ?? '').split(delimiter).filter(isAbsolute);
      for (const name of executableNames(kind))
        for (const dir of path) yield* executableEntries(dir, name);
    }
    if (kind === 'codex') {
      const saved = await selection();
      if (saved.selected && isAbsolute(saved.selected)) yield direct(saved.selected);
      for (const entry of await managedCodexEntries(directory, resources))
        yield direct(entry.command);
      if (saved.lastVerified && isAbsolute(saved.lastVerified)) yield direct(saved.lastVerified);
      if (saved.fallback && isAbsolute(saved.fallback)) yield direct(saved.fallback);
    } else {
      yield managedEntry(kind, root(kind));
      const otherVersions = (await listDirectories(tools))
        .filter((name) => {
          const match = /^([\w-]+?)-(\d+\.\d+\.\d+(?:-[\w.]+)?)-managed$/.exec(name);
          return match?.[1] === kind && match[2] !== versions[kind];
        })
        .sort((a, b) => b.localeCompare(a, 'en', { numeric: true }));
      for (const name of otherVersions) {
        const previous = join(tools, name);
        yield managedEntry(kind, previous);
        if (kind === 'opencode') yield openCodeEntry(previous, 'opencode-ai');
      }
      // Entries installed by releases preceding the Runtime-managed layout.
      if (kind === 'opencode') yield direct(join(tools, 'opencode-1.19.5/bin/opencode'));
      if (kind === 'openclaw' && platform === 'darwin-arm64')
        yield {
          command: join(tools, 'openclaw-2026.10.9/node-v24.22.1-darwin-arm64/bin/node'),
          args: [join(tools, 'openclaw-2026.10.9/node_modules/openclaw/openclaw.mjs')],
        };
    }
    const home = homedir();
    const binaryNames = executableNames(kind);
    const dirs = [
      ...(kind === 'opencode' ? [] : (process.env.PATH ?? '').split(delimiter)),
      ...(kind === 'opencode' ? [join(home, '.opencode/bin')] : []),
      join(home, '.local/bin'),
      join(home, 'Library/pnpm'),
      join(home, '.bun/bin'),
      '/opt/homebrew/bin',
      '/usr/local/bin',
    ];
    const directories = new Set(dirs.filter(isAbsolute));
    for (const dir of directories) {
      for (const binaryName of binaryNames) yield* executableEntries(dir, binaryName);
      if (windows && kind === 'openclaw')
        yield {
          command: process.execPath,
          args: [join(dir, 'node_modules/openclaw/openclaw.mjs')],
        };
      if (windows && kind === 'dsh') {
        // A global npm install publishes a .cmd shim. Invoke its script with a host Node.
        const script = join(dir, 'node_modules/@deepseek-ai/dsh/lib/bin.js');
        if (await isLocalRegularFile(script))
          for (const nodeDir of directories)
            yield { command: join(nodeDir, 'node.exe'), args: [script] };
      }
      if (windows && kind === 'claude-code') {
        const script = join(dir, 'node_modules/@anthropic-ai/claude-code/cli.js');
        if (await isLocalRegularFile(script))
          for (const nodeDir of directories)
            yield { command: join(nodeDir, 'node.exe'), args: [script] };
      }
      if (windows && kind === 'gemini') {
        const script = join(dir, 'node_modules/@google/gemini-cli/bundle/gemini.js');
        if (await isLocalRegularFile(script))
          for (const nodeDir of directories)
            yield { command: join(nodeDir, 'node.exe'), args: [script] };
      }
      if (windows && kind === 'pi')
        yield {
          command: process.execPath,
          args: [join(dir, 'node_modules/@earendil-works/pi-coding-agent/dist/bundle/cli.js')],
        };
    }
    if (kind === 'codex' && windows) {
      const command = await findWindowsCodex('');
      if (command) yield direct(command);
    }
    if (process.platform === 'darwin') {
      const shellDirs = await darwinLoginPathDirs(home, signal);
      for (const binaryName of binaryNames) {
        for (const dir of shellDirs) {
          if (signal?.aborted) return;
          if (directories.has(dir)) continue;
          yield* executableEntries(dir, binaryName);
        }
      }
      for (const apps of ['/Applications', join(home, 'Applications')]) {
        if (kind === 'dsh')
          yield direct(join(apps, 'DeepSeek Harness.app/Contents/Resources/runtime/cli/bin/dsh'));
        if (kind === 'codex')
          for (const app of ['Codex.app', 'ChatGPT.app'])
            yield direct(
              join(apps, app, 'Contents/Resources/codex-cli/CodexCLI.app/Contents/MacOS/codex'),
            );
      }
    }
    if (windows && kind === 'dsh') {
      // The desktop app's bundled dsh.cmd is not found by the .exe-only PATH scan above.
      const configured = process.env.LOCALAPPDATA?.trim();
      const localAppData =
        configured && isAbsolute(configured) ? configured : join(home, 'AppData/Local');
      const commands = new Set<string>();
      if (isAbsolute(localAppData)) {
        for (const command of dshDesktopCommands(localAppData)) {
          commands.add(command);
          if (await isLocalRegularFile(command)) yield direct(command);
        }
      }
      for (const dir of await dshDesktopInstallDirs(signal)) {
        const command = join(dir, 'resources/runtime/cli/bin/dsh.cmd');
        if (!commands.has(command) && (await isLocalRegularFile(command))) {
          commands.add(command);
          yield direct(command);
        }
      }
    }
  }
  // Discovery and the Codex detail request can overlap. Share each live CLI probe and cache
  // positive probes keyed by executable/script file revision so repeat status checks stay fast.
  const probes = new Map<string, ReturnType<typeof inspectHarness>>();
  const verifiedProbeTtlMs = options.probeCacheTtlMs ?? 30 * 60_000;
  let probeGeneration = 0;
  const verifiedProbes = new Map<
    string,
    {
      revision: string | null;
      value: Awaited<ReturnType<typeof inspectHarness>>;
      expiresAt: number;
    }
  >();
  const refreshingProbes = new Map<string, Promise<unknown>>();
  function clearProbeCache() {
    probeGeneration += 1;
    verifiedProbes.clear();
    refreshingProbes.clear();
  }
  function runFreshProbe(
    kind: InstallKind,
    entry: Entry,
    versionOnly: boolean,
    cacheKey: string,
    revision: string | null,
    signal?: AbortSignal,
  ) {
    const generation = probeGeneration;
    const task =
      versionOnly &&
      kind !== 'opencode' &&
      kind !== 'antigravity' &&
      kind !== 'gemini' &&
      kind !== 'dsh' &&
      kind !== 'claude-code'
        ? kind === 'codex'
          ? versionForStatus(entry.command)
          : probeHarnessVersion(entry)
        : probe(kind, entry, signal);
    return task.then(
      (result) => {
        if (generation !== probeGeneration) return result;
        if (result) {
          verifiedProbes.set(cacheKey, {
            revision,
            value: result,
            expiresAt: now() + verifiedProbeTtlMs,
          });
        } else if (!signal?.aborted && verifiedProbes.get(cacheKey)?.revision === revision) {
          verifiedProbes.delete(cacheKey);
        }
        return result;
      },
      (error) => {
        if (
          generation === probeGeneration &&
          !signal?.aborted &&
          verifiedProbes.get(cacheKey)?.revision === revision
        ) {
          verifiedProbes.delete(cacheKey);
        }
        throw error;
      },
    );
  }
  async function cachedProbe(
    kind: InstallKind,
    entry: Entry,
    versionOnly: boolean,
    signal?: AbortSignal,
  ) {
    const cacheKey = JSON.stringify([kind, versionOnly, entry.command, entry.args]);
    const revision = await acpEntryIdentity({ ...entry, version: '' });
    const cached = verifiedProbes.get(cacheKey);
    if (cached && cached.revision === revision) {
      if (now() >= cached.expiresAt && !refreshingProbes.has(cacheKey)) {
        const refresh = runFreshProbe(kind, entry, versionOnly, cacheKey, revision)
          .catch(() => undefined)
          .finally(() => {
            if (refreshingProbes.get(cacheKey) === refresh) refreshingProbes.delete(cacheKey);
          });
        refreshingProbes.set(cacheKey, refresh);
      }
      return cached.value;
    }
    return runFreshProbe(kind, entry, versionOnly, cacheKey, revision, signal);
  }
  function probe(kind: InstallKind, entry: Entry, signal?: AbortSignal) {
    if (signal) return inspectHarness(kind, entry, signal);
    const key = JSON.stringify([kind, entry.command, entry.args]);
    const existing = probes.get(key);
    if (existing) return existing;
    const result = inspectHarness(kind, entry).finally(() => probes.delete(key));
    probes.set(key, result);
    return result;
  }
  type Found = Entry & {
    version: string;
    unsupportedOpenCode?: HarnessInstallationStatus['unsupportedOpenCode'];
  };
  let findingCodex: Promise<Found | undefined> | undefined;
  let inspectingCodex: Promise<Found | undefined> | undefined;
  function discover(
    kind: InstallKind,
    versionOnly = false,
    signal?: AbortSignal,
    transport?: 'http' | 'acp',
  ) {
    if (kind !== 'codex') return find(kind, versionOnly, signal, transport);
    if (signal) return find(kind, versionOnly, signal);
    if (versionOnly)
      return (inspectingCodex ??= find(kind, true).finally(() => {
        inspectingCodex = undefined;
      }));
    return (findingCodex ??= find(kind).finally(() => {
      findingCodex = undefined;
    }));
  }
  async function* installedEntries(kind: InstallKind, signal?: AbortSignal) {
    if (!selectedHarnesses().includes(kind) || signal?.aborted) return;
    const seen = new Set<string>();
    for await (const entry of candidates(kind, signal)) {
      if (signal?.aborted) return;
      const key = JSON.stringify(entry);
      if (seen.has(key)) continue;
      seen.add(key);
      if (kind === 'opencode') {
        const path = await resolveLocalExecutableFile(entry.command);
        if (!path || seen.has(path)) continue;
        seen.add(path);
      } else if (
        !(await isHarnessExecutableFile(entry.command)) ||
        (entry.args[0] && !(await isLocalRegularFile(entry.args[0])))
      )
        continue;
      if (signal?.aborted) return;
      yield entry;
    }
  }
  async function find(
    kind: InstallKind,
    versionOnly = false,
    signal?: AbortSignal,
    transport?: 'http' | 'acp',
  ): Promise<Found | undefined> {
    let unsupported: Found | undefined;
    for await (const entry of installedEntries(kind, signal)) {
      const result = await cachedProbe(kind, entry, versionOnly, signal);
      if (signal?.aborted) return;
      if (result) {
        if (typeof result !== 'string') {
          if (!transport)
            unsupported ??= { ...entry, version: result.version, unsupportedOpenCode: result };
          continue;
        }
        const version = result;
        if (transport && openCodeTransport(version) !== transport) continue;
        if (kind === 'codex' && (await selection()).lastVerified !== entry.command) {
          await updatePrivateTextFile(selectionFile, (current) =>
            JSON.stringify({ ...parseSelection(current), lastVerified: entry.command }),
          );
        }
        return { ...entry, version };
      }
    }
    return signal?.aborted ? undefined : unsupported;
  }
  const pending = new Map<
    InstallKind,
    Promise<NonNullable<Awaited<ReturnType<typeof discover>>>>
  >();
  const attempts = new Map<InstallKind, InstallProgress>();
  async function track<T>(kind: InstallKind, action: (progress: InstallProgress) => Promise<T>) {
    if (attempts.get(kind)?.active) throw new Error('harness_install_in_progress');
    const progress = new InstallProgress(kind, options.now ?? (() => performance.now()));
    attempts.set(kind, progress);
    return progress.run(action);
  }
  async function install(kind: InstallKind, progress: InstallProgress) {
    darwinShellPathCache = undefined;
    clearProbeCache();
    if (!selectedHarnesses().includes(kind)) throw new Error('harness_unavailable');
    if (!isInstallableHarnessKind(kind)) throw new Error('harness_install_unsupported');
    const current = await discover(kind);
    if (current && !current.unsupportedOpenCode) return current;
    if (kind === 'codex') {
      const command = await distributionCodex(directory, resources, progress.codex);
      if (!command) {
        if (!supported) throw new Error('harness_install_unsupported');
        await selectCodexRelease(directory, null, progress.codex);
      }
    } else {
      await installPrivateDirectory(root(kind), async (stage, scratch) => {
        await installPackage(kind, stage, scratch, progress);
        progress.phase('checking');
        const version = await probeHarness(kind, managedEntry(kind, stage));
        if (
          !version ||
          typeof version !== 'string' ||
          (kind === 'opencode' && !/^2\.\d+\.\d+$/.test(version))
        )
          throw new Error('harness_install_probe_failed');
      });
    }
    progress.phase('checking');
    const result = await discover(kind);
    if (!result || result.unsupportedOpenCode) throw new Error('harness_install_probe_failed');
    return result;
  }
  async function codexCandidates() {
    const seen = new Set<string>();
    const entries: Entry[] = [];
    for await (const entry of candidates('codex')) {
      if (
        !seen.has(entry.command) &&
        !entry.args.length &&
        (await isLocalExecutableFile(entry.command))
      ) {
        seen.add(entry.command);
        entries.push(entry);
      }
    }
    const results = await Promise.allSettled(
      entries.map(async (entry) => {
        const version = await probe('codex', entry);
        return typeof version === 'string' ? { command: entry.command, version } : undefined;
      }),
    );
    const failure = results.find((result) => result.status === 'rejected');
    if (failure?.status === 'rejected') throw failure.reason;
    return results.flatMap((result) =>
      result.status === 'fulfilled' && result.value ? [result.value] : [],
    );
  }
  return {
    async codexStatus(selectedOnly = false): Promise<CodexInstallationStatus> {
      const abort = new AbortController();
      const allTask = selectedOnly
        ? discover('codex', true).then((entry) => (entry ? [entry] : []))
        : codexCandidates();
      const releaseTask = selectedOnly
        ? Promise.resolve(undefined)
        : releaseForStatus(directory, abort.signal);
      const policyTask = distributionPolicy(resources);
      void allTask.catch(() => abort.abort());
      void releaseTask.catch(() => abort.abort());
      void policyTask.catch(() => abort.abort());
      const [allResult, releaseResult, policyResult] = await Promise.allSettled([
        allTask,
        releaseTask,
        policyTask,
      ]);
      if (allResult.status === 'rejected') throw allResult.reason;
      if (releaseResult.status === 'rejected') throw releaseResult.reason;
      if (policyResult.status === 'rejected') throw policyResult.reason;
      const all = allResult.value;
      const release = releaseResult.value;
      const policy = policyResult.value;
      const selected = selectedHarnesses().includes('codex') ? all[0] : undefined;
      const local = login.isolatedCodexHome ? await readLocalCodexLogin() : undefined;
      const loginStatus =
        login.reuseLocalCodexLogin && login.isolatedCodexHome
          ? local &&
            (!login.localCodexAccountKey || login.localCodexAccountKey === local.accountKey)
            ? 'localChatgpt'
            : 'signedOut'
          : selected
            ? await codexLoginStatus(
                selected.command,
                login.isolatedCodexHome ? join(directory, 'codex-home') : undefined,
              )
            : 'unknown';
      return {
        requiresLocalLogin: !policy,
        installOnFirstLogin: policy?.mode === 'download',
        canApplyCodex: true,
        runningPath: selected?.command ?? '',
        candidates: all.map((entry) => entry.command),
        currentVersion: selected?.version ?? null,
        cliAvailability: selected ? 'available' : 'unavailable',
        loginStatus,
        accountManageable: login.isolatedCodexHome === true,
        preferLocalAccount: login.reuseLocalCodexLogin === undefined,
        ...(local ? { localAccountKey: local.accountKey } : {}),
        recommendedVersion: release?.recommendedVersion ?? null,
        latestVersionIsCached: release?.latestVersionIsCached ?? false,
        canRepair: supported && !selected,
        canUpdate:
          !!selected &&
          !!release?.release &&
          needsUpdate(selected.version, release.release.version),
        helperFailures: [],
        restartRequired: false,
      };
    },
    async selectCodex(path: string) {
      if (attempts.get('codex')?.active) throw new Error('harness_install_in_progress');
      if (!(await codexCandidates()).some((entry) => entry.command === path))
        throw new Error('harness_unknown_entry');
      clearProbeCache();
      return saveSelection(path);
    },
    async updateCodex(version: string) {
      validateCodexUpdate(version);
      return track('codex', async (progress) => {
        const path = await selectCodexRelease(directory, version, progress.codex);
        clearProbeCache();
        return saveSelection(path);
      });
    },
    installPlans(): NonNullable<HarnessInstallationStatus['installPlans']> {
      return Object.fromEntries(
        harnessKinds.map((kind) => [
          kind,
          {
            ...(kind !== 'codex' && { version: versions[kind] }),
            estimatedBytes: estimatedBytes[kind],
            privateNode: usesPrivateNode(kind),
          },
        ]),
      );
    },
    async cancelInstall(kind: InstallKind, attemptId: string) {
      const attempt = attempts.get(kind);
      if (!attempt || !(await attempt.cancel(attemptId))) return false;
      // The install request retains its own cancellation result.
      await pending.get(kind)?.catch(() => undefined);
      return true;
    },
    progress() {
      const entries = [];
      for (const [kind, attempt] of attempts) {
        const snapshot = attempt.snapshot();
        if (snapshot) entries.push(snapshot);
        else attempts.delete(kind);
      }
      return entries;
    },
    discover,
    // Source pickers only need a candidate. Probing a CLI stays on the execution path.
    async hasEntry(kind: InstallKind) {
      for await (const _ of installedEntries(kind)) return true;
      return false;
    },
    geminiDataRoot: directory,
    install(kind: InstallKind) {
      let task = pending.get(kind);
      if (!task) {
        task = track(kind, (progress) => install(kind, progress)).finally(() =>
          pending.delete(kind),
        );
        pending.set(kind, task);
      }
      return task;
    },
  };
}
