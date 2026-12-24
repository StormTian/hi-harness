import {
  appendFile,
  realpath,
  chmod,
  lstat,
  mkdir,
  open,
  readdir,
  readFile,
  rename,
  rm,
  rmdir,
  unlink,
  writeFile,
} from 'node:fs/promises';
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { randomUUID } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import lockfile from 'proper-lockfile';
import { readLocalFileChunks } from './private-stream.js';
import { openRegular } from './open-regular.js';
import { constants } from 'node:fs';
import {
  fileRevision,
  localFileRevision,
  isInvalidConfigContentError,
  readLocalConfigText,
  resolveCanonicalPath,
} from './local.js';
import { identifyPrivatePath } from './private-cleanup.js';
import { renameAfterUnlock } from './rename.js';

type MeasureWrite = <T>(stage: string, work: () => Promise<T>) => Promise<T>;
const directWrite: MeasureWrite = (_stage, work) => work();

// Private OS endpoints and user-approved data files must not follow a directory link.
export async function ensurePrivateDirectory(directory: string): Promise<void> {
  if (!isAbsolute(directory)) throw Error('Expected an absolute directory');
  await mkdir(directory, { recursive: true, mode: 0o700 });
  const stat = await lstat(directory);
  if (
    !stat.isDirectory() ||
    (process.platform !== 'win32' && (stat.uid !== process.getuid?.() || (stat.mode & 0o077) !== 0))
  )
    throw Error('unsafe_private_directory');
}
export async function writeReadOnlySnapshot(directory: string, text: string) {
  await ensurePrivateDirectory(directory);
  const path = join(directory, randomUUID() + '.txt');
  const file = await open(path, 'wx', 0o400);
  try {
    await file.writeFile(text);
    if (process.platform === 'win32') await file.chmod(0o400);
  } finally {
    await file.close();
  }
  return path;
}

export async function writePrivateExecutable(path: string, contents: string): Promise<void> {
  await writePrivateTextFile(path, contents);
  if (process.platform !== 'win32') await chmod(path, 0o700);
}

/** Application-owned files only; callers choose a dedicated data directory. */
export async function preparePrivateFile(path: string): Promise<void> {
  await mkdir(dirname(path), { recursive: true, mode: 0o700 });
  const file = await open(path, 'a', 0o600);
  await file.close();
  await chmod(path, 0o600);
}

export async function writePrivateTextFile(path: string, text: string): Promise<void> {
  await replacePrivateFile(path, text, false);
}

/** Atomically publish a private copy of a trusted regular file with bounded memory. */
export async function copyPrivateFile(source: string, destination: string) {
  await replacePrivateFile(destination, readLocalFileChunks(source), false);
}
async function replacePrivateFile(
  path: string,
  content: string | Uint8Array | Iterable<Uint8Array> | AsyncIterable<Uint8Array>,
  trackRevision: boolean,
  measure: MeasureWrite = directWrite,
) {
  await mkdir(dirname(path), { recursive: true, mode: 0o700 });
  const temporary = `${path}.${randomUUID()}.tmp`;
  try {
    const file = await open(temporary, 'wx', 0o600);
    try {
      await measure('full.write', () => file.writeFile(content));
      await measure('full.fsync', () => file.sync());
      await renameAfterUnlock(temporary, path);
      // Windows 的普通目录句柄无法执行 fsync；文件内容已在同目录替换前同步。
      if (process.platform !== 'win32') {
        const directory = await open(dirname(path), 'r');
        try {
          await measure('full.directory_fsync', () => directory.sync());
        } finally {
          await directory.close();
        }
      }
      return trackRevision ? fileRevision(await file.stat({ bigint: true })) : undefined;
    } finally {
      await file.close();
    }
  } finally {
    await rm(temporary, { force: true });
  }
}

/** Extend a verified regular file with one append, or publish a replacement snapshot. */
export async function publishPrivateTextSnapshot(
  path: string,
  full: () => string | Iterable<Uint8Array>,
  append?: { revision: string; suffix: () => string | Iterable<Uint8Array> },
  measure: MeasureWrite = directWrite,
): Promise<string> {
  await mkdir(dirname(path), { recursive: true, mode: 0o700 });
  const target = join(await realpath(dirname(path)), basename(path));
  const release = await measure('lock', () =>
    lockfile.lock(target, {
      realpath: false,
      retries: { retries: 30, minTimeout: 20, maxTimeout: 100 },
    }),
  );
  try {
    if (append && (await localFileRevision(target)) === append.revision) {
      const file = await open(
        target,
        constants.O_WRONLY |
          (process.platform === 'win32' ? 0 : constants.O_APPEND) |
          constants.O_NOFOLLOW |
          constants.O_NONBLOCK,
      ).catch((error: NodeJS.ErrnoException) => {
        if (error.code === 'ENOENT' || error.code === 'ELOOP') return undefined;
        throw error;
      });
      if (file) {
        try {
          const before = await file.stat({ bigint: true });
          if (before.isFile() && fileRevision(before) === append.revision) {
            try {
              await measure('append.write', async () => {
                const suffix = append.suffix();
                // Windows append-only handles cannot truncate on rollback. The lock protects this offset.
                let position = Number(before.size);
                for (const bytes of typeof suffix === 'string' ? [Buffer.from(suffix)] : suffix) {
                  const { bytesWritten } = await file.write(bytes, 0, bytes.length, position);
                  if (bytesWritten !== bytes.length)
                    throw new Error('Incomplete transcript append');
                  position += bytesWritten;
                }
              });
              await measure('append.fsync', () => file.sync());
            } catch (error) {
              await file.truncate(Number(before.size));
              await measure('rollback.fsync', () => file.sync());
              throw error;
            }
            const revision = fileRevision(await file.stat({ bigint: true }));
            if ((await localFileRevision(target)) === revision) return revision;
          }
        } finally {
          await file.close();
        }
      }
    }
    return (await replacePrivateFile(target, full(), true, measure))!;
  } finally {
    await release();
  }
}

/** Serialize a private read/modify/write across processes, then atomically replace the file. */
export async function updatePrivateTextFile(
  path: string,
  update: (current: string | undefined) => string | Promise<string>,
  options: number | { maxBytes?: number; resetInvalidContent?: boolean } = {},
): Promise<void> {
  const { maxBytes, resetInvalidContent } =
    typeof options === 'number' ? { maxBytes: options } : options;
  await withPrivateFileLock(path, async () => {
    const current = await readLocalConfigText(path, {
      optional: true,
      ...(maxBytes === undefined ? {} : { maxBytes }),
    }).catch((error: unknown) => {
      // An explicit reset can replace invalid UTF-8 or an oversized regular file under this lock.
      if (resetInvalidContent && isInvalidConfigContentError(error)) return undefined;
      throw error;
    });
    const next = await update(current);
    if (next !== current) await writePrivateTextFile(path, next);
  });
}

/** Read a bounded regular file published atomically by updatePrivateBytesFile. */
export async function readPrivateBytesFile(
  path: string,
  maxBytes: number,
): Promise<{ bytes: Uint8Array; revision: string } | undefined> {
  const file = await open(
    path,
    constants.O_RDONLY | constants.O_NONBLOCK | constants.O_NOFOLLOW,
  ).catch((error: NodeJS.ErrnoException) => {
    if (error.code === 'ENOENT') return undefined;
    throw error;
  });
  if (!file) return undefined;
  try {
    const stat = await file.stat({ bigint: true });
    if (!stat.isFile() || stat.size > maxBytes) throw new Error('Invalid private binary file size');
    const bytes = Buffer.allocUnsafe(Number(stat.size) + 1);
    let size = 0;
    while (size < bytes.length) {
      const { bytesRead } = await file.read(bytes, size, bytes.length - size, size);
      if (!bytesRead) break;
      size += bytesRead;
    }
    const end = await file.stat({ bigint: true });
    if (size !== Number(stat.size) || end.size !== stat.size || end.mtimeNs !== stat.mtimeNs)
      throw new Error('Private binary file changed during read');
    return { bytes: bytes.subarray(0, size), revision: fileRevision(stat) };
  } finally {
    await file.close();
  }
}

/** Serialize a binary update. Returning undefined skips the write. */
export async function updatePrivateBytesFile(
  path: string,
  maxBytes: number,
  update: (
    current: Awaited<ReturnType<typeof readPrivateBytesFile>>,
  ) => Promise<Uint8Array | undefined>,
): Promise<string | undefined> {
  return withPrivateFileLock(path, async () => {
    const next = await update(await readPrivateBytesFile(path, maxBytes));
    if (next === undefined) return undefined;
    if (next.byteLength > maxBytes) throw new Error('Invalid private binary file size');
    return replacePrivateFile(path, next, true);
  });
}

async function withPrivateFileLock<T>(path: string, work: () => Promise<T>): Promise<T> {
  await mkdir(dirname(path), { recursive: true, mode: 0o700 });
  await chmod(dirname(path), 0o700);
  const release = await lockfile.lock(path, {
    realpath: false,
    retries: { retries: 30, minTimeout: 20, maxTimeout: 100 },
  });
  try {
    const existing = await lstat(path).catch((error: NodeJS.ErrnoException) => {
      if (error.code === 'ENOENT') return undefined;
      throw error;
    });
    if (existing && (!existing.isFile() || existing.isSymbolicLink()))
      throw new Error('Private update requires a regular file');
    return await work();
  } finally {
    await release();
  }
}

/** Exclusive creation requires an existing parent and refuses any existing directory, file or link. */
export async function createPrivateDirectory(
  directory: string,
  options: { exclusive?: boolean } = {},
): Promise<void> {
  if (!isAbsolute(directory)) throw new Error('Private directory path must be absolute');
  await mkdir(directory, { recursive: !options.exclusive, mode: 0o700 });
}

export const DIRECTORY_MIGRATION_LOCK_PREFIX = '.migrate-lock-';
export const DIRECTORY_SWAP_JOURNAL_PREFIX = '.swap-';
export const STORAGE_PROCESS_LOCK_FILENAME = '.storage.lock';

export interface StorageProcessLockRecord {
  readonly pid: number;
  readonly token: string;
  readonly acquiredAt: string;
}

export interface AcquireStorageProcessLockOptions {
  /** Override lock filename inside `dataRoot` (defaults to `.storage.lock`). Must be a plain filename without path separators. */
  readonly lockFileName?: string;
}

export interface DirectoryMigrationLockRecord {
  readonly pid: number;
  readonly targetDir: string;
  readonly stagingDir: string;
  readonly startedAt: string;
}

export interface DirectorySwapJournal {
  readonly version: 1;
  readonly targetDir: string;
  readonly stagingDir: string;
  readonly backupDir: string;
  readonly phase: 'swapping';
  readonly previousTargetFileKey?: string;
  readonly stagingFileKey?: string;
}

export interface RecoverInterruptedDirectorySwapOptions {
  /** Pass `true` only when the caller already holds the exclusive directory migration lock for `targetDir`. */
  readonly lockHeld?: boolean;
}

export interface DirectorySwapRecoveryResult {
  readonly recovered: boolean;
  readonly busy?: boolean;
  readonly action?: 'cleaned_backup' | 'completed_swap' | 'rolled_back' | 'cleared_stale';
  readonly previousTargetFileKey?: string;
  readonly stagingFileKey?: string;
  readonly currentTargetFileKey?: string;
}

export interface PublishStagedPrivateDirectoryOptions {
  /**
   * When true (`initialize` mode), requires `destination` to be absent or an empty directory
   * at publish time and refuses to overwrite any file or non-empty directory.
   */
  readonly requireEmptyTarget?: boolean;
}

export class DirectoryMigrationLockBusyError extends Error {
  readonly code = 'EEXIST';
  constructor(targetDir: string) {
    super(`storage_migration_lock_busy: ${targetDir}`);
    this.name = 'DirectoryMigrationLockBusyError';
  }
}

export class DirectoryTargetNotEmptyError extends Error {
  readonly code = 'ENOTEMPTY';
  constructor(targetDir: string) {
    super(`storage_migration_target_not_empty: ${targetDir}`);
    this.name = 'DirectoryTargetNotEmptyError';
  }
}

async function fsyncDirectoryIfSupported(dirPath: string): Promise<void> {
  if (process.platform === 'win32') return;
  const dirHandle = await open(dirPath, 'r');
  try {
    await dirHandle.sync();
  } finally {
    await dirHandle.close();
  }
}

/** Durable `fsync` of a single regular file (handling read-only files cleanly). */
export async function syncPrivateFile(filePath: string): Promise<void> {
  if (!isAbsolute(filePath)) throw new Error('Private file path must be absolute');
  let handle;
  try {
    handle = await open(filePath, 'r+');
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === 'EACCES' || code === 'EPERM' || code === 'EROFS') {
      handle = await open(filePath, 'r');
    } else {
      throw error;
    }
  }
  try {
    await handle.sync();
  } finally {
    await handle.close();
  }
}

/**
 * Recursively fsyncs every regular file and every subdirectory bottom-up (leaf directories
 * through `dirPath`). Symbolic links are skipped so traversal never escapes the tree.
 */
export async function syncPrivateDirectoryTree(dirPath: string): Promise<void> {
  if (!isAbsolute(dirPath)) throw new Error('Private directory path must be absolute');
  const entries = await readdir(dirPath, { withFileTypes: true });
  for (const entry of entries) {
    if (entry.isSymbolicLink()) continue;
    const entryPath = join(dirPath, entry.name);
    if (entry.isDirectory()) {
      await syncPrivateDirectoryTree(entryPath);
    } else if (entry.isFile()) {
      await syncPrivateFile(entryPath);
    }
  }
  await fsyncDirectoryIfSupported(dirPath);
}

async function pathLstatOptional(targetPath: string) {
  try {
    return await lstat(targetPath);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
    throw error;
  }
}

function isProcessAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'EPERM';
  }
}

/** Returns true iff `targetPath` does not exist OR is an existing empty directory (not a symlink or file). */
export async function isLocalDirectoryEmptyOrMissing(targetPath: string): Promise<boolean> {
  if (!isAbsolute(targetPath)) throw new Error('Target directory path must be absolute');
  const existing = await pathLstatOptional(targetPath);
  if (!existing) return true;
  if (!existing.isDirectory() || existing.isSymbolicLink()) return false;
  return (await readdir(targetPath)).length === 0;
}

/** Returns `<parent>/.migrate-lock-<basename>.json` for an absolute target directory path. */
export function directoryMigrationLockPath(targetDir: string): string {
  if (!isAbsolute(targetDir)) throw new Error('Target directory path must be absolute');
  const normalized = resolve(targetDir);
  return join(
    dirname(normalized),
    `${DIRECTORY_MIGRATION_LOCK_PREFIX}${basename(normalized)}.json`,
  );
}

/** Returns `<parent>/.swap-<basename>.json` for an absolute target directory path. */
export function directorySwapJournalPath(targetDir: string): string {
  if (!isAbsolute(targetDir)) throw new Error('Target directory path must be absolute');
  const normalized = resolve(targetDir);
  return join(dirname(normalized), `${DIRECTORY_SWAP_JOURNAL_PREFIX}${basename(normalized)}.json`);
}

const heldKernelLockPaths = new Set<string>();

function isSqliteLockBusyError(error: unknown): boolean {
  if (!error || typeof error !== 'object') return false;
  const errcode = Number((error as { errcode?: unknown }).errcode);
  return errcode === 5 || errcode === 6;
}

function kernelLockSqlitePath(lockPath: string): string {
  return `${lockPath}.sqlite`;
}

/**
 * Acquires an OS-kernel-released exclusive byte-range lock on `<lockPath>.sqlite` via SQLite's
 * `PRAGMA locking_mode = EXCLUSIVE; PRAGMA busy_timeout = 0; BEGIN EXCLUSIVE;`.
 *
 * Also tracks canonical lock paths in an in-process `Set` so:
 * 1. Two callers in the same Node process still get immediate mutual exclusion, and
 * 2. We never open+close the same inode twice in the same process (which on POSIX would release
 *    fcntl locks held by another handle in the same process).
 */
async function acquireKernelExclusiveLock(
  lockPath: string,
  createBusyError: (cause?: unknown) => Error,
): Promise<() => void> {
  if (heldKernelLockPaths.has(lockPath)) {
    throw createBusyError();
  }
  heldKernelLockPaths.add(lockPath);

  let db: DatabaseSync | null = null;
  try {
    // Native plugins also import this package in hosts without node:sqlite.
    const { DatabaseSync } = await import('node:sqlite');
    const existingJsonStat = await pathLstatOptional(lockPath);
    if (existingJsonStat && (existingJsonStat.isSymbolicLink() || !existingJsonStat.isFile())) {
      throw createBusyError();
    }

    const dbPath = kernelLockSqlitePath(lockPath);
    const existingDbStat = await pathLstatOptional(dbPath);
    if (existingDbStat && (existingDbStat.isSymbolicLink() || !existingDbStat.isFile())) {
      throw createBusyError();
    }

    if (!existingDbStat) {
      const fh = await open(dbPath, 'a', 0o600);
      await fh.close();
      await chmod(dbPath, 0o600).catch(() => undefined);
    }

    db = new DatabaseSync(dbPath);
    try {
      db.exec('PRAGMA locking_mode = EXCLUSIVE; PRAGMA busy_timeout = 0; BEGIN EXCLUSIVE;');
    } catch (error) {
      if (isSqliteLockBusyError(error)) {
        throw createBusyError(error);
      }
      throw error;
    }

    const lockedDb = db;
    db = null;
    let released = false;
    return () => {
      if (released) return;
      released = true;
      try {
        lockedDb.exec('ROLLBACK;');
      } catch {
        // Ignore rollback failure if connection is already closed.
      }
      try {
        lockedDb.close();
      } catch {
        // Best-effort close.
      }
      heldKernelLockPaths.delete(lockPath);
    };
  } catch (error) {
    if (db) {
      try {
        db.close();
      } catch {
        // Best-effort close.
      }
    }
    heldKernelLockPaths.delete(lockPath);
    throw error;
  }
}

/**
 * Probes whether another live process currently holds the kernel lock for `lockPath`.
 * Caller MUST verify `!heldKernelLockPaths.has(lockPath)` before calling so we never open+close
 * an inode locked by our own process on POSIX.
 */
async function isKernelLockHeldByOtherProcess(lockPath: string): Promise<boolean | null> {
  const { DatabaseSync } = await import('node:sqlite');
  const dbPath = kernelLockSqlitePath(lockPath);
  const stat = await pathLstatOptional(dbPath);
  if (!stat) return null;
  if (stat.isSymbolicLink() || !stat.isFile()) return true;

  let db: DatabaseSync | null = null;
  try {
    db = new DatabaseSync(dbPath);
    db.exec('PRAGMA locking_mode = EXCLUSIVE; PRAGMA busy_timeout = 0; BEGIN EXCLUSIVE;');
    try {
      db.exec('ROLLBACK;');
    } catch {
      // Ignore rollback failure.
    }
    return false;
  } catch (error) {
    if (isSqliteLockBusyError(error)) {
      return true;
    }
    return true;
  } finally {
    if (db) {
      try {
        db.close();
      } catch {
        // Best-effort close.
      }
    }
  }
}

function assertSafeLockFileName(lockFileName: string): string {
  if (
    typeof lockFileName !== 'string' ||
    lockFileName.length === 0 ||
    lockFileName === '.' ||
    lockFileName === '..' ||
    lockFileName.includes('/') ||
    lockFileName.includes('\\')
  ) {
    throw new Error('Invalid storage lock filename');
  }
  return lockFileName;
}

/**
 * Returns the file-scoped exclusive lock path (`<dirname(filePath)>/..<basename>.storage.lock`)
 * for an absolute storage file path.
 */
export function storageFileLockPath(filePath: string): string {
  if (!isAbsolute(filePath)) throw new Error('Storage file path must be absolute');
  const normalized = resolve(filePath);
  return join(dirname(normalized), `.${basename(normalized)}.storage.lock`);
}

async function acquireExclusiveLockFile(
  lockDir: string,
  lockFileName: string,
): Promise<() => Promise<void>> {
  const safeFileName = assertSafeLockFileName(lockFileName);
  const canonicalDir = await resolveCanonicalPath(lockDir);
  await mkdir(canonicalDir, { recursive: true, mode: 0o700 });

  const lockPath = join(canonicalDir, safeFileName);
  const releaseKernelLock = await acquireKernelExclusiveLock(
    lockPath,
    (cause) => new Error('storage_in_use', cause ? { cause } : undefined),
  );

  const token = randomUUID();
  const record: StorageProcessLockRecord = {
    pid: process.pid,
    token,
    acquiredAt: new Date().toISOString(),
  };
  const payload = `${JSON.stringify(record, null, 2)}\n`;

  try {
    await writePrivateTextFile(lockPath, payload);
  } catch (error) {
    releaseKernelLock();
    throw error;
  }

  let released = false;
  return async () => {
    if (released) return;
    released = true;
    try {
      await unlink(lockPath).catch((err: NodeJS.ErrnoException) => {
        if (err.code !== 'ENOENT') throw err;
      });
      await fsyncDirectoryIfSupported(canonicalDir).catch(() => undefined);
    } finally {
      releaseKernelLock();
    }
  };
}

/**
 * Acquires a per-`dataRoot` exclusive process lock (`<dataRoot>/.storage.lock` by default)
 * backed by an OS-kernel-released SQLite exclusive lock (`<lockPath>.sqlite`) and an atomic
 * diagnostic JSON metadata file (`<lockPath>`). Because the kernel releases the lock immediately
 * on process death / SIGKILL / reboot, leftover 0-byte JSON files or reused PIDs can never wedge
 * startup.
 */
export async function acquireStorageProcessLock(
  dataRoot: string,
  options: AcquireStorageProcessLockOptions = {},
): Promise<() => Promise<void>> {
  if (!isAbsolute(dataRoot)) throw new Error('dataRoot must be an absolute directory');
  return acquireExclusiveLockFile(dataRoot, options.lockFileName ?? STORAGE_PROCESS_LOCK_FILENAME);
}

/**
 * Acquires a canonical-file-scoped exclusive process lock beside `filePath`
 * (`<dirname(canonicalFile)>/..<basename(canonicalFile)>.storage.lock`) backed by the same
 * kernel-released exclusive lock protocol as `acquireStorageProcessLock`. Protects explicit
 * shared database files even when opened from different `dataRoot` directories.
 */
export async function acquireStorageFileLock(filePath: string): Promise<() => Promise<void>> {
  if (!isAbsolute(filePath)) throw new Error('Storage file path must be absolute');
  const canonicalFile = await resolveCanonicalPath(filePath);
  return acquireExclusiveLockFile(
    dirname(canonicalFile),
    `.${basename(canonicalFile)}.storage.lock`,
  );
}

async function readMigrationLockRecord(
  lockPath: string,
): Promise<DirectoryMigrationLockRecord | 'missing' | 'unreadable'> {
  let raw: string;
  try {
    raw = await readFile(lockPath, 'utf8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return 'missing';
    return 'unreadable';
  }
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return 'unreadable';
    const obj = parsed as Record<string, unknown>;
    const pid = obj['pid'];
    const targetDir = obj['targetDir'];
    const stagingDir = obj['stagingDir'];
    const startedAt = obj['startedAt'];
    if (
      typeof pid !== 'number' ||
      !Number.isInteger(pid) ||
      pid <= 0 ||
      typeof targetDir !== 'string' ||
      typeof stagingDir !== 'string' ||
      typeof startedAt !== 'string'
    ) {
      return 'unreadable';
    }
    return { pid, targetDir, stagingDir, startedAt };
  } catch {
    return 'unreadable';
  }
}

/**
 * Acquires an exclusive migration lock (`<parent>/.migrate-lock-<targetBasename>.json`)
 * backed by an OS-kernel-released SQLite exclusive lock (`<lockPath>.sqlite`) and an atomic
 * diagnostic JSON metadata file. Automatically reclaims stale/0-byte/reused-PID JSON files once
 * the kernel lock is acquired.
 */
export async function acquireDirectoryMigrationLock(
  targetDir: string,
  stagingDir = '',
): Promise<() => Promise<void>> {
  if (!isAbsolute(targetDir)) throw new Error('Target directory path must be absolute');
  const canonicalTarget = await resolveCanonicalPath(targetDir);
  const parentDir = dirname(canonicalTarget);
  await mkdir(parentDir, { recursive: true, mode: 0o700 });

  const lockPath = directoryMigrationLockPath(canonicalTarget);
  const releaseKernelLock = await acquireKernelExclusiveLock(
    lockPath,
    () => new DirectoryMigrationLockBusyError(canonicalTarget),
  );

  const record: DirectoryMigrationLockRecord = {
    pid: process.pid,
    targetDir: canonicalTarget,
    stagingDir: stagingDir ? await resolveCanonicalPath(stagingDir) : '',
    startedAt: new Date().toISOString(),
  };
  const payload = `${JSON.stringify(record, null, 2)}\n`;

  try {
    await writePrivateTextFile(lockPath, payload);
  } catch (error) {
    releaseKernelLock();
    throw error;
  }

  let released = false;
  return async () => {
    if (released) return;
    released = true;
    try {
      await rm(lockPath, { force: true });
      await fsyncDirectoryIfSupported(parentDir).catch(() => undefined);
    } finally {
      releaseKernelLock();
    }
  };
}

/**
 * Lists all active directory migration locks directly inside `parentDir`.
 * Uses in-process tracking and non-blocking kernel lock probes (`<lockPath>.sqlite`) when
 * present, falling back to PID liveness for legacy `.migrate-lock-*.json` files.
 */
export async function listActiveDirectoryMigrationLocks(
  parentDir: string,
): Promise<readonly DirectoryMigrationLockRecord[]> {
  if (!isAbsolute(parentDir)) throw new Error('Parent directory path must be absolute');
  const canonicalParent = await resolveCanonicalPath(parentDir);
  let entries;
  try {
    entries = await readdir(canonicalParent, { withFileTypes: true });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return [];
    throw error;
  }

  const active: DirectoryMigrationLockRecord[] = [];
  for (const entry of entries) {
    if (!entry.isFile()) continue;
    if (!entry.name.startsWith(DIRECTORY_MIGRATION_LOCK_PREFIX) || !entry.name.endsWith('.json')) {
      continue;
    }
    const lockPath = join(canonicalParent, entry.name);
    const targetBasename = entry.name.slice(
      DIRECTORY_MIGRATION_LOCK_PREFIX.length,
      -'.json'.length,
    );
    const fallbackRecord = (): DirectoryMigrationLockRecord => ({
      pid: -1,
      targetDir: join(canonicalParent, targetBasename),
      stagingDir: '',
      startedAt: '',
    });

    if (heldKernelLockPaths.has(lockPath)) {
      const record = await readMigrationLockRecord(lockPath);
      if (record === 'missing') continue;
      active.push(record === 'unreadable' ? fallbackRecord() : record);
      continue;
    }

    const kernelHeld = await isKernelLockHeldByOtherProcess(lockPath);
    if (kernelHeld === false) {
      // Kernel lock exists and is NOT held by any live process -> stale leftover.
      continue;
    }
    if (kernelHeld === true) {
      const record = await readMigrationLockRecord(lockPath);
      active.push(record === 'missing' || record === 'unreadable' ? fallbackRecord() : record);
      continue;
    }

    // Legacy lock file without sibling `.sqlite` kernel lock: fall back to JSON/PID check.
    const record = await readMigrationLockRecord(lockPath);
    if (record === 'missing') continue;
    if (record === 'unreadable') {
      active.push(fallbackRecord());
      continue;
    }
    if (isProcessAlive(record.pid)) {
      active.push(record);
    }
  }
  return active;
}

async function executeDirectorySwapRecoveryUnderLock(
  canonicalTarget: string,
  parentDir: string,
  journalPath: string,
): Promise<DirectorySwapRecoveryResult> {
  let raw: string;
  try {
    raw = await readFile(journalPath, 'utf8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
      return { recovered: false };
    }
    throw error;
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new Error(`Unreadable directory swap journal: ${journalPath}`);
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error(`Malformed directory swap journal: ${journalPath}`);
  }
  const obj = parsed as Record<string, unknown>;
  if (
    obj['version'] !== 1 ||
    typeof obj['targetDir'] !== 'string' ||
    typeof obj['stagingDir'] !== 'string' ||
    typeof obj['backupDir'] !== 'string' ||
    !isAbsolute(obj['targetDir']) ||
    !isAbsolute(obj['stagingDir']) ||
    !isAbsolute(obj['backupDir'])
  ) {
    throw new Error(`Invalid directory swap journal fields: ${journalPath}`);
  }

  const previousTargetFileKey =
    typeof obj['previousTargetFileKey'] === 'string' && obj['previousTargetFileKey'].length > 0
      ? obj['previousTargetFileKey']
      : undefined;
  const stagingFileKey =
    typeof obj['stagingFileKey'] === 'string' && obj['stagingFileKey'].length > 0
      ? obj['stagingFileKey']
      : undefined;

  const journalTarget = await resolveCanonicalPath(obj['targetDir']);
  const journalStaging = await resolveCanonicalPath(obj['stagingDir']);
  const journalBackup = await resolveCanonicalPath(obj['backupDir']);
  if (
    journalTarget !== canonicalTarget ||
    dirname(journalStaging) !== parentDir ||
    dirname(journalBackup) !== parentDir ||
    journalStaging === canonicalTarget ||
    journalBackup === canonicalTarget
  ) {
    throw new Error(`Directory swap journal path mismatch: ${journalPath}`);
  }

  const readCurrentTargetFileKey = async (): Promise<string | undefined> => {
    const identity = await identifyPrivatePath(canonicalTarget).catch(() => undefined);
    return identity?.kind === 'directory'
      ? (identity.cleanupFileKey ?? identity.fileKey)
      : undefined;
  };

  const identityFields = (
    currentTargetFileKey: string | undefined,
  ): Pick<
    DirectorySwapRecoveryResult,
    'previousTargetFileKey' | 'stagingFileKey' | 'currentTargetFileKey'
  > => ({
    ...(previousTargetFileKey ? { previousTargetFileKey } : {}),
    ...(stagingFileKey ? { stagingFileKey } : {}),
    ...(currentTargetFileKey ? { currentTargetFileKey } : {}),
  });

  const targetExists = (await pathLstatOptional(canonicalTarget)) !== undefined;
  const stagingExists = (await pathLstatOptional(journalStaging)) !== undefined;
  const backupExists = (await pathLstatOptional(journalBackup)) !== undefined;

  if (targetExists) {
    if (backupExists) {
      await rm(journalBackup, { recursive: true, force: true });
    }
    await rm(journalPath, { force: true });
    await fsyncDirectoryIfSupported(parentDir);
    return {
      recovered: true,
      action: 'cleaned_backup',
      ...identityFields(await readCurrentTargetFileKey()),
    };
  }

  if (stagingExists) {
    await renameAfterUnlock(journalStaging, canonicalTarget);
    await fsyncDirectoryIfSupported(parentDir);
    if (backupExists) {
      await rm(journalBackup, { recursive: true, force: true });
    }
    await rm(journalPath, { force: true });
    await fsyncDirectoryIfSupported(parentDir);
    return {
      recovered: true,
      action: 'completed_swap',
      ...identityFields(await readCurrentTargetFileKey()),
    };
  }

  if (backupExists) {
    await renameAfterUnlock(journalBackup, canonicalTarget);
    await rm(journalPath, { force: true });
    await fsyncDirectoryIfSupported(parentDir);
    return {
      recovered: true,
      action: 'rolled_back',
      ...identityFields(await readCurrentTargetFileKey()),
    };
  }

  await rm(journalPath, { force: true });
  await fsyncDirectoryIfSupported(parentDir);
  return {
    recovered: true,
    action: 'cleared_stale',
    ...identityFields(undefined),
  };
}

/**
 * Recovers an interrupted crash-safe directory swap recorded in `<parent>/.swap-<basename>.json`:
 * - Fast-path: when `options.lockHeld !== true`, performs a lockless `lstat` on the journal first
 *   so ordinary opens without a pending swap never touch or create `.migrate-lock-*.sqlite` files.
 * - When a journal is present and `options.lockHeld !== true`, acquires the exclusive target
 *   migration lock before re-reading and recovering (returning `{ recovered: false, busy: true }`
 *   if another migration currently holds the lock).
 * - If `targetDir` exists: the new directory won (or swap had not moved target) -> remove `backupDir` and journal.
 * - If `targetDir` is missing AND `stagingDir` exists: finish `rename(stagingDir -> targetDir)`, remove `backupDir` and journal.
 * - If `targetDir` is missing AND `stagingDir` is missing AND `backupDir` exists: roll back `rename(backupDir -> targetDir)` and remove journal.
 */
export async function recoverInterruptedDirectorySwap(
  targetDir: string,
  options: RecoverInterruptedDirectorySwapOptions = {},
): Promise<DirectorySwapRecoveryResult> {
  if (!isAbsolute(targetDir)) throw new Error('Target directory path must be absolute');
  const canonicalTarget = await resolveCanonicalPath(targetDir);
  const parentDir = dirname(canonicalTarget);
  const journalPath = directorySwapJournalPath(canonicalTarget);

  if (options.lockHeld === true) {
    return executeDirectorySwapRecoveryUnderLock(canonicalTarget, parentDir, journalPath);
  }

  // Lockless fast-path: avoid creating `.migrate-lock-*.sqlite` files when no swap journal exists.
  const journalStat = await pathLstatOptional(journalPath);
  if (!journalStat) {
    return { recovered: false };
  }

  let releaseLock: (() => Promise<void>) | undefined;
  try {
    releaseLock = await acquireDirectoryMigrationLock(canonicalTarget, '');
  } catch (error) {
    if (error instanceof DirectoryMigrationLockBusyError) {
      return { recovered: false, busy: true };
    }
    throw error;
  }

  try {
    return await executeDirectorySwapRecoveryUnderLock(canonicalTarget, parentDir, journalPath);
  } finally {
    await releaseLock().catch(() => undefined);
  }
}

/**
 * Atomically publish an already-prepared staging directory to `destination`.
 * - With `requireEmptyTarget: true`: verifies `destination` is absent or an empty directory
 *   and refuses to overwrite any file or non-empty directory.
 * - Otherwise (`replace` mode): persists a durable swap journal `<parent>/.swap-<basename>.json`
 *   before moving `destination -> backupDir` so a crash mid-swap can always be recovered by
 *   `recoverInterruptedDirectorySwap(destination)`.
 */
export async function publishStagedPrivateDirectory(
  stagingDirectory: string,
  destination: string,
  options: PublishStagedPrivateDirectoryOptions = {},
): Promise<void> {
  if (!isAbsolute(stagingDirectory) || !isAbsolute(destination)) {
    throw new Error('Staging and destination paths must be absolute');
  }
  const normalizedStaging = await resolveCanonicalPath(stagingDirectory);
  const normalizedDestination = await resolveCanonicalPath(destination);
  if (normalizedStaging === normalizedDestination) {
    throw new Error('Staging directory must be distinct from destination');
  }

  const parentDir = dirname(normalizedDestination);
  await mkdir(parentDir, { recursive: true, mode: 0o700 });

  if (options.requireEmptyTarget) {
    const existing = await pathLstatOptional(normalizedDestination);
    if (existing) {
      if (!existing.isDirectory() || existing.isSymbolicLink()) {
        throw new DirectoryTargetNotEmptyError(normalizedDestination);
      }
      if ((await readdir(normalizedDestination)).length > 0) {
        throw new DirectoryTargetNotEmptyError(normalizedDestination);
      }
      // On Windows rename cannot replace an existing empty directory; rmdir fails atomically if non-empty.
      if (process.platform === 'win32') {
        try {
          await rmdir(normalizedDestination);
        } catch (error) {
          const code = (error as NodeJS.ErrnoException).code;
          if (code === 'ENOTEMPTY' || code === 'EEXIST' || code === 'ENOTDIR') {
            throw new DirectoryTargetNotEmptyError(normalizedDestination);
          }
          if (code !== 'ENOENT') throw error;
        }
      }
    }

    try {
      await renameAfterUnlock(normalizedStaging, normalizedDestination);
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code === 'ENOTEMPTY' || code === 'EEXIST' || code === 'ENOTDIR') {
        throw new DirectoryTargetNotEmptyError(normalizedDestination);
      }
      throw error;
    }

    await fsyncDirectoryIfSupported(parentDir);
    return;
  }

  const retired = join(parentDir, '.old-' + basename(normalizedDestination) + '-' + randomUUID());
  const journalPath = directorySwapJournalPath(normalizedDestination);
  const previousTargetIdentity = await identifyPrivatePath(normalizedDestination).catch(
    () => undefined,
  );
  const stagingIdentity = await identifyPrivatePath(normalizedStaging).catch(() => undefined);
  const previousTargetFileKey =
    previousTargetIdentity?.kind === 'directory'
      ? (previousTargetIdentity.cleanupFileKey ?? previousTargetIdentity.fileKey)
      : undefined;
  const stagingFileKey =
    stagingIdentity?.kind === 'directory'
      ? (stagingIdentity.cleanupFileKey ?? stagingIdentity.fileKey)
      : undefined;
  const journal: DirectorySwapJournal = {
    version: 1,
    targetDir: normalizedDestination,
    stagingDir: normalizedStaging,
    backupDir: retired,
    phase: 'swapping',
    ...(previousTargetFileKey ? { previousTargetFileKey } : {}),
    ...(stagingFileKey ? { stagingFileKey } : {}),
  };
  await writePrivateTextFile(journalPath, `${JSON.stringify(journal, null, 2)}\n`);

  let replaced = false;
  try {
    await renameAfterUnlock(normalizedDestination, retired);
    replaced = true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
      await rm(journalPath, { force: true }).catch(() => undefined);
      await fsyncDirectoryIfSupported(parentDir).catch(() => undefined);
      throw error;
    }
  }

  try {
    await renameAfterUnlock(normalizedStaging, normalizedDestination);
  } catch (error) {
    if (replaced) {
      await renameAfterUnlock(retired, normalizedDestination);
    }
    await rm(journalPath, { force: true }).catch(() => undefined);
    await fsyncDirectoryIfSupported(parentDir).catch(() => undefined);
    throw error;
  }

  if (replaced) {
    await rm(retired, { recursive: true, force: true });
  }
  await rm(journalPath, { force: true });
  await fsyncDirectoryIfSupported(parentDir);
}

/** Stage a private directory and publish it by rename, restoring the previous copy on failure. */
export async function replacePrivateDirectory(
  destination: string,
  files: ReadonlyMap<string, Uint8Array>,
  beforeReplace?: () => Promise<void>,
): Promise<void> {
  if (!isAbsolute(destination)) throw new Error('Destination must be absolute');
  const staging = join(
    dirname(destination),
    '.staging-' + basename(destination) + '-' + randomUUID(),
  );
  const retired = join(dirname(destination), '.old-' + basename(destination) + '-' + randomUUID());
  try {
    for (const [name, bytes] of files) {
      const target = resolve(staging, name);
      const entry = relative(staging, target);
      if (!entry || entry === '..' || entry.startsWith('..' + sep) || isAbsolute(entry))
        throw new Error('Invalid directory entry');
      await mkdir(dirname(target), { recursive: true, mode: 0o700 });
      await writeFile(target, bytes, { mode: 0o600 });
    }
    await beforeReplace?.();
    let replaced = false;
    try {
      await rename(destination, retired);
      replaced = true;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    }
    try {
      await rename(staging, destination);
    } catch (error) {
      if (replaced) await rename(retired, destination);
      throw error;
    }
    if (replaced) await rm(retired, { recursive: true, force: true });
  } finally {
    await rm(staging, { recursive: true, force: true });
  }
}

/** Caller holds its resource locks. Preserve retired ownership evidence without overwriting it. */
export async function archivePrivateFiles(
  destination: string,
  files: ReadonlyArray<readonly [string, string]>,
): Promise<void> {
  if (!isAbsolute(destination)) throw new Error('Archive path must be absolute');
  for (const [source, name] of files) {
    if (!isAbsolute(source) || !/^[a-zA-Z0-9_.-]+$/.test(name) || name === '.' || name === '..')
      throw new Error('Invalid archive entry');
    await assertExistingPrivateFile(source);
  }
  await mkdir(destination, { mode: 0o700 });
  for (const [source, name] of files) await rename(source, join(destination, name));
}

/** Existing ownership ledgers must never be implicitly created during recovery. */
export async function assertExistingPrivateFile(path: string): Promise<void> {
  if (!isAbsolute(path)) throw new Error('Private file path must be absolute');
  const value = await lstat(path);
  if (
    !value.isFile() ||
    value.isSymbolicLink() ||
    value.nlink !== 1 ||
    (process.platform !== 'win32' && (value.uid !== process.getuid?.() || value.mode & 0o077))
  )
    throw new Error('Expected an existing private regular file');
}

/** Delete a private file; a missing file is already in the intended state. */
export async function removePrivateFile(path: string): Promise<void> {
  await rm(path, { force: true });
}

/** Append UTF-8 text to an application-owned private file (creating parent directories as 0700). */
export async function appendPrivateTextFile(path: string, text: string): Promise<void> {
  if (!isAbsolute(path)) throw new Error('Private file path must be absolute');
  await mkdir(dirname(path), { recursive: true, mode: 0o700 });
  await appendFile(path, text, { encoding: 'utf8', mode: 0o600 });
}

/** Read a bounded UTF-8 byte slice `[offset, offset + length)` from an application-owned private file. */
export async function readPrivateTextRange(
  path: string,
  offset: number,
  length: number,
): Promise<string> {
  if (!isAbsolute(path)) throw new Error('Private file path must be absolute');
  if (!Number.isSafeInteger(offset) || offset < 0) {
    throw new RangeError(`Invalid private file read offset: ${offset}`);
  }
  if (!Number.isSafeInteger(length) || length < 0) {
    throw new RangeError(`Invalid private file read length: ${length}`);
  }
  if (length === 0) return '';
  const file = await open(path, 'r');
  try {
    const buffer = Buffer.allocUnsafe(length);
    let totalRead = 0;
    while (totalRead < length) {
      const { bytesRead } = await file.read(
        buffer,
        totalRead,
        length - totalRead,
        offset + totalRead,
      );
      if (bytesRead === 0) break;
      totalRead += bytesRead;
    }
    return buffer.toString('utf8', 0, totalRead);
  } finally {
    await file.close();
  }
}

// Automatic snapshots have an immutable body and a last-use time. Share the same lock with expiry.
export async function retainPrivateSnapshot(path: string, content: string): Promise<void> {
  await withPrivateFileLock(path, async () => {
    const current = await readLocalConfigText(path, { optional: true, maxBytes: 1_500_000 });
    if (current === undefined) {
      await writePrivateTextFile(path, content);
      return;
    }
    if (current !== content) throw Error('snapshot_content_conflict');
    const handle = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW);
    try {
      const now = new Date();
      await handle.utimes(now, now);
    } finally {
      await handle.close();
    }
  });
}
export async function expirePrivateSnapshot(
  path: string,
  cutoff: number,
  owned: (prefix: string) => boolean | undefined,
): Promise<void> {
  await withPrivateFileLock(path, async () => {
    const file = await openRegular(path).catch((e: NodeJS.ErrnoException) => {
      if (e.code === 'ENOENT') return undefined;
      throw e;
    });
    if (!file) return;
    try {
      const stat = await file.stat();
      if (!stat.isFile() || stat.size > 1_500_000 || Math.max(stat.atimeMs, stat.mtimeMs) >= cutoff)
        return;
      // Read the full snapshot only if its ownership header extends past the first KiB.
      for (const size of [Math.min(stat.size, 1024), stat.size]) {
        const bytes = Buffer.allocUnsafe(size);
        let length = 0;
        while (length < size) {
          const { bytesRead } = await file.read(bytes, length, size - length, length);
          if (!bytesRead) return;
          length += bytesRead;
        }
        const complete = length === stat.size;
        const prefix = new TextDecoder('utf-8', { fatal: true }).decode(bytes, {
          stream: !complete,
        });
        const result = owned(prefix);
        if (result) break;
        if (result === false || complete) return;
      }
    } finally {
      await file.close();
    }
    await removePrivateFile(path);
  });
}
