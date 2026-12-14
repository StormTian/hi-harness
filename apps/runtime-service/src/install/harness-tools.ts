import { z } from 'zod';
import { readLocalCodexLogin } from '@hi-harness/credentials';
import {
  installableHarnessKinds,
  pluginPackageSpec,
  isInstallableHarnessKind,
  type CodexInstallationStatus,
  type InstallableHarnessKind,
} from '@hi-harness/contracts';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { devNull, homedir } from 'node:os';
import { delimiter, dirname, isAbsolute, join, basename } from 'node:path';
import {
  hashLocalFile,
  localFileRevision,
  prepareFilePath,
  readLocalConfigText,
  updatePrivateTextFile,
  withPrivateTempDirectory,
  installPrivateDirectory,
  isLocalExecutableFile,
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
import { installEnvironment } from './environment.js';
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
    (kind !== 'dsh' && kind !== 'antigravity' && kind !== 'claude-code') ||
    selectedHarnesses().includes(kind),
);
type ManagedInstallKind = 'pi' | 'opencode' | 'openclaw' | 'dsh' | 'antigravity';
type Entry = { command: string; args: string[] };
const direct = (command: string): Entry => ({ command, args: [] });
const executableNames = (kind: InstallKind): readonly string[] =>
  kind === 'antigravity' ? ['agy', 'antigravity'] : kind === 'claude-code' ? ['claude'] : [kind];
const versions: Record<ManagedInstallKind, string> = {
  dsh: '0.2.2-rc.5',
  pi: '1.5.2',
  opencode: '1.19.5',
  openclaw: '2026.10.9',
  antigravity: antigravityCliVersion,
};
const piHashes: Record<string, string> = {
  'darwin-arm64': '56b5e194d485ced555667b8ba3276157a8272e9ecde9e001e428af80985bdd9b',
  'darwin-x64': 'f997a088613514ac97d913aeea7642094d84fe6d46854ff7e64e2c12e536dc50',
  'linux-arm64': '42805cd5615952fcbbfc9c56b04f8feb84395134952e169a6cdc8d7676975666',
  'linux-x64': '811c6f2c9e7aaee252b5404252e556fb713aa209c1f7f924226aa77d4ef70cb5',
  'windows-arm64': 'e83404bc5a6003ac950683edd9b6cf499dac91ec890d8439a8c32528de534a77',
  'windows-x64': 'e6adb8cb8c84eca14391ad24b363de9d2be98a89ca3ba3fdee1fa4de32b7f2e8',
};

function managedEntry(kind: ManagedInstallKind, root: string): Entry {
  if (kind === 'antigravity') return direct(join(root, windows ? 'agy.exe' : 'antigravity'));
  if (kind === 'pi') return direct(join(root, 'pi', windows ? 'pi.exe' : 'pi'));
  if (kind === 'opencode')
    return direct(join(root, 'node_modules', 'opencode-ai', 'bin', 'opencode.exe'));
  const script = kind === 'dsh' ? '@deepseek-ai/dsh/lib/bin.js' : 'openclaw/openclaw.mjs';
  return {
    command: join(root, 'runtime', 'node_modules', 'node', 'bin', windows ? 'node.exe' : 'node'),
    args: [join(root, 'node_modules', script)],
  };
}

async function fetchArchive(
  url: string,
  archive: string,
  hash: string,
  algorithm: 'sha256' | 'sha512',
  encoding: 'hex' | 'base64' = algorithm === 'sha256' ? 'hex' : 'base64',
) {
  await exec(
    systemTool('curl'),
    [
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
      '--max-time',
      '600',
      '--output',
      archive,
      url,
    ],
    { env: installEnvironment(dirname(archive)), timeout: 900000, windowsHide: true },
  );
  if ((await hashLocalFile(archive, algorithm, encoding)) !== hash)
    throw new Error('harness_install_integrity');
}

async function downloadNpm(scratch: string) {
  // A packaged Runtime can supply Node without npm. Bootstrap the official installer in scratch.
  const archive = join(scratch, 'npm.tgz');
  await fetchArchive(
    'https://registry.npmjs.org/npm/-/npm-11.9.0.tgz',
    archive,
    'BBZoU926FCypj4b7V7ElinxsWcy4Kss88UG3ejFYmKyq7Uc5XnT34Me2nEhgCOaL5qY4HvGu5aI92C4OYd7NaA==',
    'sha512',
  );
  await exec(systemTool('tar'), ['-xf', archive, '-C', scratch], {
    env: installEnvironment(scratch),
    windowsHide: true,
  });
  return join(scratch, 'package/bin/npm-cli.js');
}

async function npmInstaller(scratch: string, local?: string) {
  const npm = local ?? (await downloadNpm(scratch));
  async function installWith(node: string, prefix: string, packages: string[]) {
    await exec(node, [npm, 'install', '--no-audit', '--no-fund', '--prefix', prefix, ...packages], {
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
    });
  }
  return installWith;
}

export async function latestPluginVersion(name: string, registry = 'https://registry.npmjs.org/') {
  if (pluginPackageSpec(name)?.name !== name) throw new Error('Invalid registry package name');
  const response = await fetch(new URL(name + '/latest', registry), {
    headers: { accept: 'application/json' },
    redirect: 'error',
    signal: AbortSignal.timeout(15_000),
  });
  if (!response.ok) throw new Error('Could not read npm latest version');
  const metadata = z
    .object({ name: z.literal(name), version: z.string() })
    .parse(await response.json());
  return metadata.version;
}

export async function installPluginPackage(
  spec: string,
  target: string,
  registry = 'https://registry.npmjs.org/',
) {
  const parsed = pluginPackageSpec(spec);
  if (!parsed) throw new Error('Invalid registry package name');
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
      parsed.name + '@' + (parsed.version ?? 'latest'),
    ]);
  });
}

async function installPackage(kind: ManagedInstallKind, stage: string, scratch: string) {
  if (kind === 'antigravity') {
    const release = await antigravityRelease(platform);
    // Windows ships a single executable; Unix tarballs extract the `antigravity` binary.
    const payload = windows ? managedEntry(kind, stage).command : join(scratch, 'agy.tar.gz');
    if (windows) await prepareFilePath(payload);
    await fetchArchive(release.url, payload, release.sha512, 'sha512', 'hex');
    if (!windows)
      await exec(systemTool('tar'), ['-xf', payload, '-C', stage, 'antigravity'], {
        env: installEnvironment(scratch),
      });
    return;
  }
  if (kind === 'pi') {
    const hash = piHashes[platform];
    if (!hash) throw new Error('harness_install_unsupported');
    const archive = join(scratch, windows ? 'pi.zip' : 'pi.tar.gz');
    await fetchArchive(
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
    await exec(systemTool('tar'), ['-xf', archive, '-C', destination], {
      env: installEnvironment(scratch),
      windowsHide: true,
    });
    return;
  }
  const installWith = await npmInstaller(scratch);
  if (kind === 'opencode')
    await installWith(process.execPath, stage, ['opencode-ai@' + versions.opencode]);
  else {
    // npm can replace binaries in its target tree during lifecycle scripts. Keep Node outside it.
    // The generic node package shells out to a global npm. Install its native payload directly.
    const nodePackage =
      platform === 'darwin-arm64'
        ? 'node-bin-darwin-arm64'
        : 'node-' + (windows ? 'win' : process.platform) + '-' + process.arch;
    await installWith(process.execPath, join(stage, 'runtime'), [
      'node@npm:' + nodePackage + '@24.22.1',
    ]);
    const packageName = kind === 'dsh' ? '@deepseek-ai/dsh' : 'openclaw';
    await installWith(managedEntry(kind, stage).command, stage, [
      packageName + '@' + versions[kind],
    ]);
  }
}

// This lightweight probe only reads a CLI version.
async function cliVersion(entry: Entry, cwd: string, env: NodeJS.ProcessEnv) {
  const { stdout } = await exec(entry.command, [...entry.args, '--version'], {
    timeout: 5000,
    windowsHide: true,
    maxBuffer: 65536,
    cwd,
    env,
  });
  return /\b\d+\.\d+\.\d+(?:[-+][\w.-]+)?\b/.exec(stdout)?.[0];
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
    if (kind === 'pi' || kind === 'dsh' || kind === 'antigravity') {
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
      const version = /\b\d+\.\d+\.\d+(?:[-+][\w.-]+)?\b/.exec(result.stdout)?.[0];
      if (!version) return;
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
) {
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
  async function* candidates(kind: InstallKind, signal?: AbortSignal): AsyncGenerator<Entry> {
    if (kind === 'codex') {
      const saved = await selection();
      if (saved.selected && isAbsolute(saved.selected)) yield direct(saved.selected);
      for (const entry of await managedCodexEntries(directory, resources))
        yield direct(entry.command);
      if (saved.lastVerified && isAbsolute(saved.lastVerified)) yield direct(saved.lastVerified);
      if (saved.fallback && isAbsolute(saved.fallback)) yield direct(saved.fallback);
    } else if (kind !== 'claude-code') {
      yield managedEntry(kind, root(kind));
      const otherVersions = (await listDirectories(tools))
        .filter((name) => {
          const match = /^(\w+)-(\d+\.\d+\.\d+(?:-[\w.]+)?)-managed$/.exec(name);
          return match?.[1] === kind && match[2] !== versions[kind];
        })
        .sort((a, b) => b.localeCompare(a, 'en', { numeric: true }));
      for (const name of otherVersions) yield managedEntry(kind, join(tools, name));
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
      ...(process.env.PATH ?? '').split(delimiter),
      join(home, '.local/bin'),
      join(home, 'Library/pnpm'),
      join(home, '.bun/bin'),
      '/opt/homebrew/bin',
      '/usr/local/bin',
    ];
    const directories = new Set(dirs.filter(isAbsolute));
    for (const dir of directories) {
      for (const binaryName of binaryNames) {
        yield direct(join(dir, windows ? binaryName + '.exe' : binaryName));
      }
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
      for (const binaryName of binaryNames) {
        if (signal?.aborted) return;
        const shell = await exec('/bin/zsh', ['-lic', 'command -v ' + binaryName], {
          env: installEnvironment(home),
          timeout: 5000,
          maxBuffer: 16384,
          ...(signal ? { signal } : {}),
        }).catch(() => undefined);
        const path = shell?.stdout.trim().split('\n').at(-1);
        if (path && isAbsolute(path) && basename(path) === binaryName) yield direct(path);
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
  }
  // Discovery and the Codex detail request can overlap. Share each live CLI probe.
  const probes = new Map<string, Promise<string | null | undefined>>();
  function probe(kind: InstallKind, entry: Entry, signal?: AbortSignal) {
    if (signal) return probeHarness(kind, entry, signal);
    const key = JSON.stringify([kind, entry.command, entry.args]);
    const existing = probes.get(key);
    if (existing) return existing;
    const result = probeHarness(kind, entry).finally(() => probes.delete(key));
    probes.set(key, result);
    return result;
  }
  type Found = Entry & { version: string };
  let findingCodex: Promise<Found | undefined> | undefined;
  let inspectingCodex: Promise<Found | undefined> | undefined;
  function discover(kind: InstallKind, versionOnly = false, signal?: AbortSignal) {
    if (kind !== 'codex') return find(kind, versionOnly, signal);
    if (signal) return find(kind, versionOnly, signal);
    if (versionOnly)
      return (inspectingCodex ??= find(kind, true).finally(() => {
        inspectingCodex = undefined;
      }));
    return (findingCodex ??= find(kind).finally(() => {
      findingCodex = undefined;
    }));
  }
  async function find(kind: InstallKind, versionOnly = false, signal?: AbortSignal) {
    if (!selectedHarnesses().includes(kind) || signal?.aborted) return;
    const seen = new Set<string>();
    for await (const entry of candidates(kind, signal)) {
      if (signal?.aborted) return;
      const key = JSON.stringify(entry);
      if (seen.has(key)) continue;
      seen.add(key);
      if (
        !(await isLocalExecutableFile(entry.command)) ||
        (entry.args[0] && !(await isLocalRegularFile(entry.args[0])))
      )
        continue;
      if (signal?.aborted) return;
      const version =
        versionOnly && kind !== 'antigravity' && kind !== 'dsh' && kind !== 'claude-code'
          ? kind === 'codex'
            ? await versionForStatus(entry.command)
            : await probeHarnessVersion(entry)
          : await probe(kind, entry, signal);
      if (signal?.aborted) return;
      if (version) {
        if (kind === 'codex' && (await selection()).lastVerified !== entry.command) {
          await updatePrivateTextFile(selectionFile, (current) =>
            JSON.stringify({ ...parseSelection(current), lastVerified: entry.command }),
          );
        }
        return { ...entry, version };
      }
    }
  }
  const pending = new Map<
    InstallKind,
    Promise<NonNullable<Awaited<ReturnType<typeof discover>>>>
  >();
  async function install(kind: InstallKind) {
    if (!selectedHarnesses().includes(kind)) throw new Error('harness_unavailable');
    if (!isInstallableHarnessKind(kind)) throw new Error('harness_install_unsupported');
    const current = await discover(kind);
    if (current) return current;
    if (kind === 'codex') {
      const command = await distributionCodex(directory, resources);
      if (!command) {
        if (!supported) throw new Error('harness_install_unsupported');
        await selectCodexRelease(directory, null);
      }
    } else if (kind === 'claude-code') {
      throw new Error('harness_install_unsupported');
    } else {
      await installPrivateDirectory(root(kind), async (stage, scratch) => {
        await installPackage(kind, stage, scratch);
        if (!(await probeHarness(kind, managedEntry(kind, stage))))
          throw new Error('harness_install_probe_failed');
      });
    }
    const result = await discover(kind);
    if (!result) throw new Error('harness_install_probe_failed');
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
        return version ? { command: entry.command, version } : undefined;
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
      if (!(await codexCandidates()).some((entry) => entry.command === path))
        throw new Error('harness_unknown_entry');
      return saveSelection(path);
    },
    async updateCodex(version: string) {
      validateCodexUpdate(version);
      const path = await selectCodexRelease(directory, version);
      return saveSelection(path);
    },
    discover,
    install(kind: InstallKind) {
      let task = pending.get(kind);
      if (!task) {
        task = install(kind).finally(() => pending.delete(kind));
        pending.set(kind, task);
      }
      return task;
    },
  };
}
