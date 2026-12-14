import type { CodexLoginStatus } from '@hi-harness/contracts';
import { execFile, spawn } from 'node:child_process';
import { createRequire } from 'node:module';
import { basename, dirname, isAbsolute, join } from 'node:path';
import { once } from 'node:events';
import { promisify } from 'node:util';
import {
  copyInstallPayload,
  cleanupInterruptedArchiveInstalls,
  withInstallDownloadDirectory,
  createPrivateFile,
  hashLocalFile,
  installPrivateDirectory,
  isLocalExecutableFile,
  isLocalRegularFile,
  listDirectories,
  resolveLocalExecutableFile,
  resolveContainedLocalPath,
  withPrivateTempDirectory,
  localFileSize,
  readLocalConfigText,
  writePrivateTextFile,
} from '@hi-harness/fs';
import { z } from 'zod';
import { installEnvironment } from './environment.js';
const exec = promisify(execFile);
const windows = process.platform === 'win32';
const executableName = (name: string) => (windows ? name + '.exe' : name);
const binaryName = executableName('codex');
const arch = process.arch === 'arm64' ? 'aarch64' : 'x86_64';
const packageTarget =
  arch +
  (windows
    ? '-pc-windows-msvc'
    : process.platform === 'linux'
      ? '-unknown-linux-musl'
      : '-apple-darwin');
const artifact = 'codex-package-' + packageTarget + '.tar.gz';
export const systemTool = (name: 'curl' | 'tar') =>
  windows ? join(process.env.SystemRoot!, 'System32', name + '.exe') : '/usr/bin/' + name;
const helpers = ['codex-code-mode-host'];
export const supported =
  ['darwin', 'linux', 'win32'].includes(process.platform) &&
  ['x64', 'arm64'].includes(process.arch);
const probeTimeout = 5_000;
// Rosetta may spend more than 30 seconds translating a newly installed Intel CLI.
const intelMacRuntime = process.platform === 'darwin' && process.arch === 'x64';
const installProbeTimeout = intelMacRuntime ? 120_000 : 30_000;
const versionPattern = /^(\d+)\.(\d+)\.(\d+)(-[\w.-]+)?$/;
const stableVersion = /^(0|[1-9][0-9]{0,8})\.(0|[1-9][0-9]{0,8})\.(0|[1-9][0-9]{0,8})$/;
const targetScoped = process.platform === 'darwin';
const installRoot = (directory: string) =>
  join(directory, 'codex-cli', targetScoped ? packageTarget : '');
const codexDirectory = (directory: string, version: string) =>
  join(installRoot(directory), version);
const releaseCache = (directory: string) =>
  join(
    directory,
    targetScoped ? 'codex-cli-release-' + packageTarget + '.json' : 'codex-cli-release.json',
  );
const sources = ['openai', 'github'] as const;
type ReleaseSource = (typeof sources)[number];
const openaiReleases = 'https://releases.openai.com/codex';
const githubReleases = 'https://api.github.com/repos/openai/codex/releases';
const releaseUrl = (source: ReleaseSource, version: string) =>
  source === 'openai'
    ? `${openaiReleases}/releases/${version}/${artifact}`
    : `https://github.com/openai/codex/releases/download/rust-v${version}/${artifact}`;
const releaseSchema = z.object({
  tag_name: z.string(),
  draft: z.literal(false).optional(),
  prerelease: z.literal(false).optional(),
  assets: z.array(z.object({ name: z.string() }).passthrough()),
});
const releaseSize = z.number().int().positive().max(300_000_000);
const assetSchema = z.object({
  browser_download_url: z.string(),
  digest: z.string().regex(/^sha256:[a-f0-9]{64}$/),
  size: releaseSize.optional(),
});
const cachedReleaseSchema = z
  .object({
    source: z.enum(sources).default('github'),
    version: z.string().regex(stableVersion),
    size: releaseSize.optional(),
    sha256: z.string().regex(/^[a-f0-9]{64}$/),
  })
  .refine(({ source, size }) => source === 'openai' || size !== undefined);
type Release = z.infer<typeof cachedReleaseSchema>;
class CodexReleaseInstallError extends Error {}

type CodexUpdateProgress =
  | { phase: 'checking' | 'verifying' | 'installing' }
  | { phase: 'downloading'; receivedBytes: number; totalBytes: number };

async function fetchRelease(
  directory: string,
  source: ReleaseSource,
  githubVersion?: string,
  timeout = 7000,
  signal?: AbortSignal,
): Promise<Release | null> {
  if (signal?.aborted) return null;
  let metadata: Release;
  try {
    const url =
      source === 'openai'
        ? openaiReleases + '/channels/latest'
        : githubReleases + (githubVersion ? '/tags/rust-v' + githubVersion : '/latest');
    const timeoutSignal = AbortSignal.timeout(timeout);
    const response = await fetch(url, {
      headers: { accept: source === 'openai' ? 'application/json' : 'application/vnd.github+json' },
      redirect: 'error',
      signal: signal ? AbortSignal.any([signal, timeoutSignal]) : timeoutSignal,
    });
    if (!response.ok) return null;
    const release = releaseSchema.parse(await response.json());
    const version = release.tag_name.startsWith('rust-v') ? release.tag_name.slice(6) : '';
    if (source === 'github' && (release.draft !== false || release.prerelease !== false))
      return null;
    const asset = assetSchema.parse(release.assets.find((entry) => entry.name === artifact));
    if (
      !stableVersion.test(version) ||
      (githubVersion && version !== githubVersion) ||
      asset.browser_download_url !== releaseUrl(source, version)
    )
      return null;
    metadata = cachedReleaseSchema.parse({
      source,
      version,
      size: asset.size,
      sha256: asset.digest.slice('sha256:'.length),
    });
  } catch {
    return null;
  }
  if (signal?.aborted) return null;
  // Failure to refresh the optional cache does not invalidate a verified response.
  await writePrivateTextFile(releaseCache(directory), JSON.stringify(metadata) + '\n').catch(
    () => undefined,
  );
  return metadata;
}

async function cachedRelease(directory: string, file = releaseCache(directory)) {
  try {
    const contents = await readLocalConfigText(file, {
      optional: true,
      maxBytes: 1024,
    });
    if (contents === undefined) return null;
    return cachedReleaseSchema.parse(JSON.parse(contents));
  } catch {
    return null;
  }
}

export async function releaseForStatus(directory: string, signal?: AbortSignal) {
  const latest =
    (await fetchRelease(directory, 'openai', undefined, 7000, signal)) ??
    (await fetchRelease(directory, 'github', undefined, 7000, signal));
  if (signal?.aborted)
    return { release: null, recommendedVersion: null, latestVersionIsCached: false };
  if (latest)
    return { release: latest, recommendedVersion: latest.version, latestVersionIsCached: false };
  // Pre-Universal metadata can still display a version, but cannot authorize a download.
  const release =
    (await cachedRelease(directory)) ??
    (targetScoped
      ? await cachedRelease(directory, join(directory, 'codex-cli-release.json'))
      : null);
  if (release)
    return { release: null, recommendedVersion: release.version, latestVersionIsCached: true };
  // Older versions cached only the displayed version, so it cannot authorize a download.
  const cache = join(directory, 'codex-cli-recommended-version');
  const cached = await readLocalConfigText(cache, { optional: true, maxBytes: 64 })
    .then((text) => text?.trim())
    .catch(() => undefined);
  const recommendedVersion = cached && stableVersion.test(cached) ? cached : null;
  return { release: null, recommendedVersion, latestVersionIsCached: recommendedVersion !== null };
}

async function codexHelperFailures(command: string, timeout = probeTimeout) {
  if (!command || !isAbsolute(command)) return helpers;
  let executable = await resolveLocalExecutableFile(command);
  if (!executable) return helpers;
  // The npm shim and the macOS application launcher delegate to the packaged binary.
  if (basename(executable) === 'codex.js' && basename(dirname(executable)) === 'bin') {
    const packageName =
      '@openai/codex-' + (windows ? 'win32' : process.platform) + '-' + process.arch;
    let vendor = join(dirname(dirname(executable)), 'vendor');
    try {
      const manifest = createRequire(executable).resolve(packageName + '/package.json');
      vendor = join(dirname(manifest), 'vendor');
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'MODULE_NOT_FOUND') throw error;
    }
    executable = join(vendor, packageTarget, 'bin', binaryName);
    if (!(await isLocalExecutableFile(executable))) return helpers;
  }
  const sibling = dirname(executable);
  const bundle = 'CodexCLI.app/Contents/MacOS/codex';
  const outer = executable.endsWith('/' + bundle)
    ? dirname(dirname(dirname(sibling)))
    : dirname(sibling);
  const packageBin = join(outer, 'bin');
  const packaged = await isLocalRegularFile(join(outer, 'codex-package.json'));
  // Even a help command can initialize Codex's PATH aliases. Keep the probe isolated.
  return withPrivateTempDirectory(async (home) => {
    const results = await Promise.all(
      helpers.map(async (name) => {
        const resource = join(outer, 'codex-resources', name);
        const binary =
          packaged && name === 'codex-code-mode-host' && (await isLocalRegularFile(resource))
            ? resource
            : join(packaged ? packageBin : sibling, executableName(name));
        if (!(await isLocalExecutableFile(binary))) return name;
        try {
          await exec(binary, ['--help'], {
            windowsHide: true,
            env: { ...installEnvironment(home), CODEX_HOME: home },
            timeout,
            maxBuffer: 65_536,
          });
          return null;
        } catch {
          return name;
        }
      }),
    );
    return results.filter((name) => name !== null);
  });
}

async function codexVersion(path: string, timeout = probeTimeout) {
  if (!path) return null;
  if (!isAbsolute(path)) throw new Error('desktop_codex_version_invalid');
  const result = await withPrivateTempDirectory((home) =>
    exec(path, ['--version'], {
      windowsHide: true,
      env: { ...installEnvironment(home), CODEX_HOME: home },
      timeout,
      maxBuffer: 32_768,
    }).catch((error: NodeJS.ErrnoException) => {
      if (error.code === 'ENOENT' || error.code === 'ENOTDIR') return null;
      throw new Error('desktop_codex_version_unavailable', { cause: error });
    }),
  );
  if (!result) return null;
  const line = result.stdout.split(/\r?\n/).find((value) => value.startsWith('codex-cli '));
  const version = line?.slice('codex-cli '.length).trim();
  if (!version || !versionPattern.test(version)) throw new Error('desktop_codex_version_invalid');
  return version;
}

async function canStartAppServer(
  command: string,
  timeout = probeTimeout,
  commandArgs: string[] = [],
) {
  return withPrivateTempDirectory((home) =>
    exec(command, [...commandArgs, 'app-server', '--help'], {
      windowsHide: true,
      env: { ...installEnvironment(home), CODEX_HOME: home },
      timeout,
      maxBuffer: 65_536,
    }).then(
      () => true,
      () => false,
    ),
  );
}

export function needsUpdate(version: string | null | undefined, recommendedVersion: string) {
  if (version == null) return true;
  const current = versionPattern.exec(version)!;
  const recommended = recommendedVersion.split('.').map(Number);
  for (const [index, part] of recommended.entries()) {
    const installed = Number(current[index + 1]);
    if (installed !== part) return installed < part;
  }
  return Boolean(current[4]);
}

// A saved selection may point into either the legacy or target-scoped managed tree.
async function matchesManagedTarget(command: string) {
  if (!targetScoped || !isAbsolute(command) || basename(command) !== binaryName) return true;
  const root = dirname(dirname(command));
  if (basename(dirname(command)) !== 'bin' || !stableVersion.test(basename(root))) return true;
  const parent = dirname(root);
  if (basename(dirname(parent)) === 'codex-cli') return basename(parent) === packageTarget;
  if (basename(parent) !== 'codex-cli') return true;
  const manifest = await readLocalConfigText(join(root, 'codex-package.json'), {
    optional: true,
    maxBytes: 4096,
  });
  if (manifest !== undefined) {
    try {
      return codexPackageSchema.safeParse(JSON.parse(manifest)).success;
    } catch (error) {
      if (error instanceof SyntaxError) return false;
      throw error;
    }
  }
  // Older installs can lack a manifest. Inspect Mach-O slices before a Rosetta probe
  // can make an Intel executable look usable to the arm64 runtime. Script launchers
  // have no Mach-O slices and continue through the existing executable probes.
  const kind = await exec('/usr/bin/file', ['-Lb', command], { timeout: probeTimeout }).then(
    (result) => result.stdout,
    () => '',
  );
  return (
    kind.length > 0 &&
    (!kind.includes('Mach-O') || kind.includes(process.arch === 'arm64' ? 'arm64' : 'x86_64'))
  );
}

export async function versionForStatus(path: string, timeout = probeTimeout) {
  try {
    if (!(await matchesManagedTarget(path))) return null;
    return await codexVersion(path, timeout);
  } catch (error) {
    if (
      error instanceof Error &&
      ['desktop_codex_version_invalid', 'desktop_codex_version_unavailable'].includes(error.message)
    )
      return undefined;
    throw error;
  }
}

/** Discover a CLI independently of the helper checks reported in Settings. */
export async function findWindowsCodex(configured: string, searchPath?: string) {
  const candidates = (searchPath ?? process.env.PATH ?? '')
    .split(';')
    .map((part) => part.trim().replace(/^"(.*)"$/, '$1'))
    .filter((dir) => /^[a-z]:[\\/]/i.test(dir))
    .map((dir) => join(dir, 'codex.exe'));
  for (const path of new Set([configured, ...candidates])) {
    if (!isAbsolute(path) || !path.toLowerCase().endsWith('.exe')) continue;
    if ((await isLocalExecutableFile(path)) && typeof (await versionForStatus(path)) === 'string')
      return path;
  }
  // Explicit search paths also serve callers that validate a single selected executable.
  if (!windows || searchPath !== undefined) return '';
  let locations: string;
  try {
    const { stdout } = await exec(
      join(process.env.SystemRoot!, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe'),
      [
        '-NoProfile',
        '-NonInteractive',
        '-Command',
        '(Get-AppxPackage -Name OpenAI.Codex -ErrorAction Stop).InstallLocation',
      ],
      { timeout: probeTimeout, windowsHide: true },
    );
    locations = stdout;
  } catch {
    // AppX package discovery is optional on Windows systems without a working AppX provider.
    return '';
  }
  for (const directory of locations.split(/\r?\n/).map((line) => line.trim())) {
    if (!isAbsolute(directory)) continue;
    const path = join(directory, 'app', 'resources', 'codex.exe');
    if ((await isLocalExecutableFile(path)) && typeof (await versionForStatus(path)) === 'string')
      return path;
  }
  return '';
}

export async function isUsableCodex(
  path: string,
  expectedVersion?: string,
  timeout = probeTimeout,
) {
  return (await usableCodexVersion(path, expectedVersion, timeout)) !== undefined;
}

export async function usableCodexVersion(
  path: string,
  expectedVersion?: string,
  timeout = probeTimeout,
) {
  const version = await versionForStatus(path, timeout);
  if (!version || (expectedVersion !== undefined && version !== expectedVersion)) return;
  const [failures, starts] = await Promise.all([
    codexHelperFailures(path, timeout),
    canStartAppServer(path, timeout),
  ]);
  if (!failures.length && starts) return version;
}

export async function managedCodexEntries(directory: string, resources?: string) {
  const entries: { version: string; command: string }[] = [];
  for (const root of new Set([
    installRoot(directory),
    join(directory, 'codex-cli'),
    join(directory, 'HH Helper', 'codex-cli'),
  ])) {
    for (const version of await listDirectories(root)) {
      if (stableVersion.test(version))
        entries.push({ version, command: join(root, version, 'bin', binaryName) });
    }
  }
  if (resources) {
    const root = join(resources, 'codex-cli');
    const version = await packagedCodexVersion(root);
    if (version) entries.push({ version, command: join(root, 'bin', binaryName) });
  }
  return entries.sort((a, b) => b.version.localeCompare(a.version, 'en', { numeric: true }));
}

async function localCodexForRepair(
  directory: string,
  codexPath: string,
  candidates: string[],
  timeout = probeTimeout,
) {
  const managed = (await managedCodexEntries(directory)).map((entry) => entry.command);
  for (const path of new Set([codexPath, ...managed, ...candidates])) {
    if (isAbsolute(path) && (await isUsableCodex(path, undefined, timeout))) return path;
  }
}

const distributionURL = z
  .string()
  .url()
  .refine((value) => {
    const url = new URL(value);
    return url.protocol === 'https:' && !url.username && !url.password && !url.hash;
  });

const distributionSchema = z.strictObject({
  distribution: z.string().regex(/^[a-z][a-z0-9-]{0,63}$/),
  mode: z.enum(['bundled', 'download']),
  version: z.string().regex(stableVersion).optional(),
  target: z.literal(packageTarget),
  downloadURL: distributionURL.optional(),
  fallbackURLs: z.array(distributionURL).optional(),
  shaURL: distributionURL.optional(),
  sha256: z
    .string()
    .regex(/^[a-f0-9]{64}$/)
    .optional(),
});

const codexPackageSchema = z.object({
  version: z.string().regex(stableVersion),
  target: z.literal(packageTarget),
});

export async function packagedCodexVersion(root: string) {
  for (const binary of ['codex', ...helpers]) {
    if (!(await isLocalExecutableFile(join(root, 'bin', executableName(binary))))) return undefined;
  }
  const manifest = await readLocalConfigText(join(root, 'codex-package.json'), {
    optional: true,
    maxBytes: 4096,
  });
  if (!manifest) return undefined;
  try {
    return codexPackageSchema.safeParse(JSON.parse(manifest)).data?.version;
  } catch (error) {
    if (error instanceof SyntaxError) return undefined;
    throw error;
  }
}

async function distributionChecksum(url: string, required: boolean) {
  try {
    const response = await fetch(url, { signal: AbortSignal.timeout(15_000) });
    if (!response.ok) throw new Error('checksum_unavailable');
    const text = await response.text();
    const value = text.length <= 4096 ? /^\s*([a-f0-9]{64})(?:\s|$)/i.exec(text)?.[1] : undefined;
    if (!value) throw new Error('checksum_invalid');
    return value.toLowerCase();
  } catch (cause) {
    if (required) throw new CodexReleaseInstallError('desktop_codex_update_integrity', { cause });
    return undefined;
  }
}

async function downloadSize(release: Release, url: string) {
  if (release.size !== undefined) return release.size;
  // The OpenAI channel manifest provides the digest but omits the archive length.
  try {
    const response = await fetch(url, {
      method: 'HEAD',
      redirect: 'error',
      signal: AbortSignal.timeout(7_000),
    });
    if (!response.ok) throw new Error('Codex archive HEAD request failed: ' + response.status);
    return releaseSize.parse(Number(response.headers.get('content-length')));
  } catch (error) {
    throw new CodexReleaseInstallError('desktop_codex_download_failed', { cause: error });
  }
}

export function validateCodexUpdate(expectedVersion: string | null) {
  if (!supported) throw new Error('desktop_codex_update_unsupported');
  if (expectedVersion !== null && !stableVersion.test(expectedVersion))
    throw new Error('desktop_codex_version_invalid');
}

export async function selectCodexRelease(
  directory: string,
  expectedVersion: string | null,
  onProgress?: (progress: CodexUpdateProgress) => void,
  installed?: { codexPath: string; localCandidates: string[] },
) {
  onProgress?.({ phase: 'checking' });
  let command: string | undefined;
  let foundRelease = false;
  let failure: Error = new Error('desktop_codex_release_unavailable');
  for (const source of [...sources, 'cache'] as const) {
    // An already selected update can still use its verified metadata if both lookups fail.
    if (source === 'cache' && (foundRelease || expectedVersion === null)) break;
    const release =
      source === 'cache'
        ? await cachedRelease(directory)
        : await fetchRelease(
            directory,
            source,
            foundRelease ? (expectedVersion ?? undefined) : undefined,
            30000,
          );
    if (!release) continue;
    if (expectedVersion !== null && release.version !== expectedVersion) {
      if (source === 'cache') continue;
      throw new Error('desktop_codex_release_changed');
    }
    if (expectedVersion !== null && !foundRelease && installed) {
      const { codexPath } = installed;
      const currentVersion = await versionForStatus(codexPath);
      if (typeof currentVersion === 'string' && !needsUpdate(currentVersion, release.version))
        return codexPath;
      if (
        typeof currentVersion !== 'string' ||
        (await codexHelperFailures(codexPath)).length ||
        !(await canStartAppServer(codexPath))
      )
        throw new Error('desktop_codex_repair_required');
    }
    foundRelease = true;
    try {
      command = await installRelease(directory, release, onProgress);
      break;
    } catch (error) {
      if (!(error instanceof CodexReleaseInstallError)) throw error;
      failure = error;
      onProgress?.({ phase: 'checking' });
    }
  }
  if (!command && expectedVersion === null && installed)
    command = await localCodexForRepair(directory, installed.codexPath, installed.localCandidates);
  if (!command) throw failure;
  return command;
}

async function transferArchive(
  url: string,
  archive: string,
  totalBytes: number,
  onProgress?: (progress: CodexUpdateProgress) => void,
) {
  onProgress?.({ phase: 'downloading', receivedBytes: 0, totalBytes });
  const output = await createPrivateFile(archive);
  // The Runtime owns the archive writer. An orphaned curl cannot keep writing after it exits.
  try {
    const child = spawn(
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
        '--max-time',
        '600',
        '--max-filesize',
        String(totalBytes),
        url,
      ],
      {
        env: installEnvironment(dirname(archive)),
        timeout: 605_000,
        windowsHide: true,
        stdio: ['ignore', 'pipe', 'ignore'],
      },
    );
    const exited = once(child, 'close').then(([code]) => {
      if (code !== 0) throw new Error('curl exited with ' + code);
    });
    const write = async () => {
      let receivedBytes = 0;
      let lastReport = performance.now();
      for await (const chunk of child.stdout) {
        await output.writeFile(chunk);
        receivedBytes += chunk.length;
        if (receivedBytes < totalBytes && performance.now() - lastReport >= 250) {
          onProgress?.({ phase: 'downloading', receivedBytes, totalBytes });
          lastReport = performance.now();
        }
      }
    };
    try {
      await Promise.all([write(), exited]);
    } finally {
      child.kill();
    }
  } catch (cause) {
    throw new CodexReleaseInstallError('desktop_codex_download_failed', { cause });
  } finally {
    await output.close();
  }
}

async function installRelease(
  directory: string,
  release: Release,
  onProgress?: (progress: CodexUpdateProgress) => void,
  archiveURL?: string,
  verifiedArchive?: string,
) {
  const target = codexDirectory(directory, release.version);
  const command = join(target, 'bin', binaryName);
  if (!(await isUsableCodex(command, release.version, installProbeTimeout))) {
    const url = archiveURL ?? releaseUrl(release.source, release.version);
    const totalBytes = await downloadSize(release, url);
    const publish = (archive: string) =>
      installPrivateDirectory(target, async (stage, scratch) => {
        if ((await localFileSize(archive)) !== totalBytes)
          throw new CodexReleaseInstallError('desktop_codex_update_integrity');
        onProgress?.({ phase: 'downloading', receivedBytes: totalBytes, totalBytes });
        onProgress?.({ phase: 'verifying' });
        if ((await hashLocalFile(archive, 'sha256', 'hex')) !== release.sha256)
          throw new CodexReleaseInstallError('desktop_codex_update_integrity');
        onProgress?.({ phase: 'installing' });
        await exec(systemTool('tar'), ['-xzf', archive, '-C', stage], {
          env: installEnvironment(scratch),
          timeout: windows ? 120_000 : 30_000,
          windowsHide: true,
        });
        if (targetScoped && (await packagedCodexVersion(stage)) !== release.version)
          throw new CodexReleaseInstallError('desktop_codex_update_target_mismatch');
        const staged = join(stage, 'bin', binaryName);
        if ((await versionForStatus(staged, installProbeTimeout)) !== release.version)
          throw new CodexReleaseInstallError('desktop_codex_update_version_mismatch');
        const [appServerReady, failedHelpers] = await Promise.all([
          canStartAppServer(staged, installProbeTimeout),
          codexHelperFailures(staged, installProbeTimeout),
        ]);
        if (!appServerReady)
          throw new CodexReleaseInstallError('desktop_codex_app_server_unavailable');
        if (failedHelpers.length)
          throw new CodexReleaseInstallError('desktop_codex_update_helpers_missing');
      });
    if (verifiedArchive) await publish(verifiedArchive);
    else
      await withInstallDownloadDirectory(installRoot(directory), async (scratch) => {
        const archive = join(scratch, 'codex.tar.gz');
        await transferArchive(url, archive, totalBytes, onProgress);
        await publish(archive);
      });
    // Moving the Intel payload can trigger another cold launch in Rosetta. Finish the
    // install at its published path before Settings switches back to short status probes.
    if (intelMacRuntime && !(await isUsableCodex(command, release.version, installProbeTimeout)))
      throw new Error('desktop_codex_install_probe_failed');
  }
  return command;
}

export async function distributionPolicy(resources: string) {
  const text = await readLocalConfigText(join(resources, 'codex-distribution.json'), {
    optional: true,
    maxBytes: 4096,
  });
  return text === undefined ? undefined : distributionSchema.parse(JSON.parse(text));
}

export async function cleanupCodexDownloads(directory: string) {
  const root = await resolveContainedLocalPath(directory, installRoot(directory));
  await cleanupInterruptedArchiveInstalls(root, 'codex.tar.gz');
}

export async function provisionBundledCodex(directory: string, resources: string) {
  const policy = await distributionPolicy(resources);
  if (policy?.mode !== 'bundled') return;
  const source = join(resources, 'codex-cli');
  const version = await packagedCodexVersion(source);
  if (!version || (policy.version && version !== policy.version))
    throw new Error('codex_bundle_version_mismatch');
  const target = codexDirectory(directory, version);
  for (const installed of await managedCodexEntries(directory)) {
    if (needsUpdate(installed.version, version)) break;
    if (await isUsableCodex(installed.command, installed.version)) return;
  }
  await installPrivateDirectory(target, async (stage) => {
    await copyInstallPayload(source, stage);
    if (!(await isUsableCodex(join(stage, 'bin', binaryName), version, installProbeTimeout)))
      throw new Error('codex_bundle_probe_failed');
  });
}

/** The executing Runtime has already checked local and preinstalled entries. */
export async function distributionCodex(
  directory: string,
  resources: string,
  onProgress?: (progress: CodexUpdateProgress) => void,
) {
  const distribution = await distributionPolicy(resources);
  if (distribution?.mode !== 'download') return null;
  let command: string | undefined;
  if (!supported) throw new Error('desktop_codex_update_unsupported');
  let failure: Error = new Error('desktop_codex_release_unavailable');
  const urls = distribution.downloadURL
    ? [distribution.downloadURL, ...(distribution.fallbackURLs ?? [])]
    : [];
  for (const url of urls) {
    onProgress?.({ phase: 'checking' });
    try {
      const sha256 =
        distribution.sha256 ??
        (await distributionChecksum(
          distribution.shaURL ?? url + '.sha',
          Boolean(distribution.shaURL),
        ));
      command = await withInstallDownloadDirectory(installRoot(directory), async (scratch) => {
        const archive = join(scratch, 'codex.tar.gz');
        const total = await downloadSize(
          { source: 'openai', version: distribution.version ?? '0.0.0', sha256: sha256 ?? '' },
          url,
        );
        await transferArchive(url, archive, total, onProgress);
        onProgress?.({ phase: 'verifying' });
        if ((await localFileSize(archive)) !== total)
          throw new CodexReleaseInstallError('desktop_codex_update_integrity');
        const digest = await hashLocalFile(archive, 'sha256', 'hex');
        if (sha256 && sha256 !== digest)
          throw new CodexReleaseInstallError('desktop_codex_update_integrity');
        const manifest = z
          .object({
            version: z.string().regex(stableVersion),
            target: z.literal(packageTarget),
          })
          .parse(
            JSON.parse(
              (
                await exec(systemTool('tar'), ['-xOf', archive, 'codex-package.json'], {
                  env: installEnvironment(scratch),
                  timeout: 30_000,
                  windowsHide: true,
                })
              ).stdout,
            ),
          );
        if (distribution.version && manifest.version !== distribution.version)
          throw new CodexReleaseInstallError('desktop_codex_update_version_mismatch');
        return installRelease(
          directory,
          { source: 'openai', version: manifest.version, size: total, sha256: digest },
          onProgress,
          url,
          archive,
        );
      });
      break;
    } catch (error) {
      if (!(error instanceof CodexReleaseInstallError)) throw error;
      if (error.message !== 'desktop_codex_download_failed' && url === urls.at(-1)) throw error;
      failure = error;
    }
  }
  if (!command)
    for (const source of sources) {
      onProgress?.({ phase: 'checking' });
      const release = await fetchRelease(directory, source, distribution.version);
      if (!release) continue;
      try {
        command = await installRelease(directory, release, onProgress);
        break;
      } catch (error) {
        if (!(error instanceof CodexReleaseInstallError)) throw error;
        failure = error;
      }
    }
  if (!command) throw failure;
  return command;
}

const loginMethods = [
  ['Logged in using ChatGPT', 'chatgpt'],
  ['Logged in using access token', 'accessToken'],
  ['Logged in using personal access token', 'personalAccessToken'],
  ['Logged in using workload identity', 'workloadIdentity'],
  ['Logged in using Amazon Bedrock API key', 'bedrockApiKey'],
  ['Logged in using Amazon Bedrock AWS access keys', 'bedrockAwsKeys'],
] as const;
export async function codexLoginStatus(
  path: string,
  home?: string,
  commandArgs: string[] = [],
): Promise<CodexLoginStatus> {
  if (!isAbsolute(path)) return 'unknown';
  return new Promise((resolve) => {
    execFile(
      path,
      [...commandArgs, 'login', 'status'],
      {
        windowsHide: true,
        env: { ...process.env, ...(home ? { CODEX_HOME: home } : {}) },
        timeout: probeTimeout,
        maxBuffer: 32_768,
      },
      (error, stdout, stderr) => {
        // 只返回识别到的状态，原始输出可能包含部分密钥。
        const lines = (stdout + '\n' + stderr).split(/\r?\n/).map((line) => line.trim());
        if (error) {
          resolve(error.code === 1 && lines.includes('Not logged in') ? 'signedOut' : 'unknown');
          return;
        }
        for (const [message, method] of loginMethods) {
          if (lines.includes(message)) return resolve(method);
        }
        const apiKey = lines.some((line) =>
          /^(?:API key configured|Logged in using an API key)(?: - |$)/i.test(line),
        );
        resolve(apiKey ? 'apiKey' : 'unknown');
      },
    );
  });
}
