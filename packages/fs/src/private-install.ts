import { execFile } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { cp, lstat, mkdir, mkdtemp, open, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, isAbsolute, join } from 'node:path';
import { promisify } from 'node:util';
import { renameAfterUnlock } from './rename.js';

export class PrivateTempDirectoryError extends Error {
  readonly code = 'temp_dir_unavailable';

  constructor(cause: unknown) {
    const detail = cause instanceof Error ? cause.message : String(cause);
    super(`temp_dir_unavailable: ${detail}`, { cause });
    this.name = 'PrivateTempDirectoryError';
  }
}

export function isPrivateTempDirectoryError(error: unknown): error is PrivateTempDirectoryError {
  return error instanceof PrivateTempDirectoryError;
}

/** Create a temporary directory whose children inherit private permissions on Windows. */
export async function createPrivateTempDirectory(prefix: string): Promise<string> {
  if (!/^[\w-]+$/.test(prefix)) throw new Error('Invalid temporary directory prefix');
  if (process.platform !== 'win32') {
    try {
      return await mkdtemp(join(tmpdir(), prefix));
    } catch (error) {
      throw new PrivateTempDirectoryError(error);
    }
  }
  try {
    const base = tmpdir();
    const info = await lstat(base);
    if (!info.isDirectory() || info.isSymbolicLink())
      throw new Error('Temporary directory is unavailable');
    const systemRoot = process.env.SystemRoot;
    if (!systemRoot) throw new Error('SystemRoot is unavailable');
    const directory = join(base, prefix + randomUUID());
    const powershell = join(systemRoot, 'System32/WindowsPowerShell/v1.0/powershell.exe');
    await promisify(execFile)(
      powershell,
      [
        '-NoProfile',
        '-NonInteractive',
        '-Command',
        [
          "$ErrorActionPreference = 'Stop'",
          '$parent = [System.IO.Path]::GetDirectoryName($env:HH_PRIVATE_TEMP_PATH)',
          "if (-not [System.IO.Directory]::Exists($parent)) { throw 'Temporary directory does not exist' }",
          "if (([System.IO.File]::GetAttributes($parent) -band [System.IO.FileAttributes]::ReparsePoint) -ne 0) { throw 'Temporary directory is a reparse point' }",
          '$acl = New-Object System.Security.AccessControl.DirectorySecurity',
          '$acl.SetAccessRuleProtection($true, $false)',
          '$owner = [System.Security.Principal.WindowsIdentity]::GetCurrent().User',
          '$acl.SetOwner($owner)',
          "$acl.AddAccessRule([System.Security.AccessControl.FileSystemAccessRule]::new($owner, 'FullControl', 'ContainerInherit,ObjectInherit', 'None', 'Allow'))",
          '[void][System.IO.Directory]::CreateDirectory($env:HH_PRIVATE_TEMP_PATH, $acl)',
        ].join('\n'),
      ],
      {
        windowsHide: true,
        timeout: 30_000,
        env: { ...process.env, HH_PRIVATE_TEMP_PATH: directory },
      },
    );
    return directory;
  } catch (error) {
    throw new PrivateTempDirectoryError(error);
  }
}

/** Isolate temporary state created by a local CLI probe and remove it after completion. */
export async function withPrivateTempDirectory<T>(
  use: (directory: string) => Promise<T>,
): Promise<T> {
  const directory = await createPrivateTempDirectory('hh-cli-probe-');
  try {
    return await use(directory);
  } finally {
    // Windows can keep a just-terminated CLI's native-cache files locked briefly after
    // taskkill exits. Retry the probe cleanup instead of turning a ready CLI into a miss.
    await rm(directory, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
}

/** Stage a trusted installation beside its target and publish only after preparation succeeds. */
export async function installPrivateDirectory(
  target: string,
  prepare: (payload: string, scratch: string) => Promise<void>,
): Promise<void> {
  if (!isAbsolute(target)) throw new Error('Installation target must be absolute');
  const directory = dirname(target);
  await mkdir(directory, { recursive: true, mode: 0o700 });
  const scratch = await mkdtemp(join(directory, '.download-'));
  let cleanup = true;
  try {
    const payload = join(scratch, 'payload');
    await mkdir(payload, { mode: 0o700 });
    await prepare(payload, scratch);
    const previous = join(scratch, 'previous');
    let replaced = false;
    try {
      await renameAfterUnlock(target, previous);
      replaced = true;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    }
    try {
      await renameAfterUnlock(payload, target);
    } catch (error) {
      if (replaced) {
        try {
          await renameAfterUnlock(previous, target);
        } catch (restoreError) {
          cleanup = false;
          throw new AggregateError(
            [error, restoreError],
            'Installation rollback failed; previous installation retained at ' + previous,
          );
        }
      }
      throw error;
    }
  } finally {
    if (cleanup) await rm(scratch, { recursive: true, force: true });
  }
}

/** Copy a trusted package into its private staging directory, preserving relative links. */
export function copyInstallPayload(source: string, staging: string): Promise<void> {
  if (!isAbsolute(source) || !isAbsolute(staging))
    throw new Error('Installation paths must be absolute');
  return cp(source, staging, { recursive: true, verbatimSymlinks: true });
}

export async function hashLocalFile(
  path: string,
  algorithm: 'md5' | 'sha256' | 'sha512',
  encoding: 'hex' | 'base64',
): Promise<string> {
  const hash = createHash(algorithm);
  for await (const chunk of createReadStream(path)) hash.update(chunk);
  return hash.digest(encoding);
}

/** Open an application-owned log for a child process; the caller closes the handle after spawning. */
export function openPrivateAppendFile(
  path: string,
): Promise<{ fd: number; close(): Promise<void> }> {
  return open(path, 'a', 0o600);
}
