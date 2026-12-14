import { randomUUID } from 'node:crypto';
import path from 'node:path';
import { ApplicationError } from '@hi-harness/contracts';
import {
  acquireDirectoryMigrationLock,
  createPrivateDirectory,
  DirectoryMigrationLockBusyError,
  directorySwapJournalPath,
  DirectoryTargetNotEmptyError,
  isLocalDirectoryEmptyOrMissing,
  listDirectories,
  publishStagedPrivateDirectory,
  readOptionalTextFile,
  recoverInterruptedDirectorySwap,
  removeDirectory,
  resolveCanonicalPath,
  syncPrivateDirectoryTree,
} from '@hi-harness/fs';
import type { SqliteV2MigrationMode } from './types.js';

export const STAGING_DIR_PREFIX = '.staging-';
const TRAILING_UUID_SUFFIX_RE = /-[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function parseStagingTargetBasename(dirName: string): string | null {
  if (!dirName.startsWith(STAGING_DIR_PREFIX)) return null;
  const rest = dirName.slice(STAGING_DIR_PREFIX.length);
  if (rest.length === 0) return null;

  let targetBasename: string;
  const uuidMatch = TRAILING_UUID_SUFFIX_RE.exec(rest);
  if (uuidMatch && uuidMatch.index > 0) {
    targetBasename = rest.slice(0, uuidMatch.index);
  } else {
    const lastDash = rest.lastIndexOf('-');
    if (lastDash <= 0 || lastDash === rest.length - 1) return null;
    targetBasename = rest.slice(0, lastDash);
  }

  if (
    targetBasename.length === 0 ||
    targetBasename === '.' ||
    targetBasename === '..' ||
    targetBasename.includes('/') ||
    targetBasename.includes('\\')
  ) {
    return null;
  }
  return targetBasename;
}

async function readProtectedSwapJournalStagingPath(
  canonicalTarget: string,
): Promise<{ readonly skipAll: boolean; readonly protectedStagingPath?: string }> {
  const journalPath = directorySwapJournalPath(canonicalTarget);
  const raw = await readOptionalTextFile(journalPath);
  if (raw === null) {
    return { skipAll: false };
  }
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      return { skipAll: true };
    }
    const stagingDir = (parsed as Record<string, unknown>)['stagingDir'];
    if (typeof stagingDir !== 'string' || !path.isAbsolute(stagingDir)) {
      return { skipAll: true };
    }
    return {
      skipAll: false,
      protectedStagingPath: await resolveCanonicalPath(stagingDir),
    };
  } catch {
    return { skipAll: true };
  }
}

export interface ResolvedMigrationPaths {
  readonly canonicalSource: string;
  readonly canonicalTarget: string;
}

function isSameOrNested(parent: string, child: string): boolean {
  const rel = path.relative(parent, child);
  if (rel === '') return true;
  return rel !== '..' && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel);
}

/**
 * Resolves both `sourcePath` and `targetDir` through existing ancestor symlinks and rejects
 * when they point to the same path or either is nested inside the other.
 */
export async function assertSafeMigrationPaths(
  sourcePath: string,
  targetDir: string,
): Promise<ResolvedMigrationPaths> {
  if (!sourcePath || typeof sourcePath !== 'string') {
    throw new ApplicationError('invalid_request', 'storage_migration_invalid_source');
  }
  if (!targetDir || typeof targetDir !== 'string') {
    throw new ApplicationError('invalid_request', 'storage_migration_invalid_target');
  }

  const canonicalSource = await resolveCanonicalPath(sourcePath);
  const canonicalTarget = await resolveCanonicalPath(targetDir);

  if (
    isSameOrNested(canonicalSource, canonicalTarget) ||
    isSameOrNested(canonicalTarget, canonicalSource)
  ) {
    throw new ApplicationError('invalid_request', 'storage_migration_alias');
  }

  return { canonicalSource, canonicalTarget };
}

/**
 * Enforces target existence rules: in `initialize` mode, fails closed if `canonicalTarget`
 * exists as a non-directory or is a directory containing ANY entry (even unrelated files).
 */
export async function assertMigrationTargetAllowed(
  canonicalTarget: string,
  mode: SqliteV2MigrationMode,
): Promise<void> {
  if (mode === 'replace') return;

  if (!(await isLocalDirectoryEmptyOrMissing(canonicalTarget))) {
    throw new ApplicationError('conflict', 'storage_migration_target_not_empty');
  }
}

function stagingPrefixForTarget(canonicalTarget: string): string {
  return `${STAGING_DIR_PREFIX}${path.basename(canonicalTarget)}-`;
}

/**
 * Creates a target-scoped sibling staging directory
 * `<dirname(canonicalTarget)>/.staging-<targetBasename>-<uuid>` with mode 0700.
 */
export async function createStagingDirectory(canonicalTarget: string): Promise<string> {
  const parentDir = path.dirname(canonicalTarget);
  const stagingDir = path.join(
    parentDir,
    `${stagingPrefixForTarget(canonicalTarget)}${randomUUID()}`,
  );
  await createPrivateDirectory(stagingDir);
  return stagingDir;
}

/**
 * Acquires the exclusive target migration lock, recovers any prior interrupted swap, re-validates
 * target rules under the lock, runs `work(stagingDir)` in a target-scoped sibling staging
 * directory, and atomically publishes it to `canonicalTarget` on success.
 */
export async function withMigrationStaging<T>(
  canonicalTarget: string,
  mode: SqliteV2MigrationMode,
  signal: AbortSignal | undefined,
  work: (stagingDir: string) => Promise<T>,
): Promise<T> {
  signal?.throwIfAborted();
  const parentDir = path.dirname(canonicalTarget);
  const stagingDir = path.join(
    parentDir,
    `${stagingPrefixForTarget(canonicalTarget)}${randomUUID()}`,
  );

  let releaseLock: (() => Promise<void>) | undefined;
  try {
    releaseLock = await acquireDirectoryMigrationLock(canonicalTarget, stagingDir);
  } catch (error) {
    if (error instanceof DirectoryMigrationLockBusyError) {
      throw new ApplicationError('conflict', 'storage_migration_lock_busy');
    }
    throw error;
  }

  let stagingCreated = false;
  let published = false;
  try {
    await recoverInterruptedDirectorySwap(canonicalTarget, { lockHeld: true });
    await assertMigrationTargetAllowed(canonicalTarget, mode);
    signal?.throwIfAborted();

    await createPrivateDirectory(stagingDir);
    stagingCreated = true;

    const result = await work(stagingDir);
    signal?.throwIfAborted();

    // Ensure every staged file and subdirectory is durably synced bottom-up before atomic publish.
    await syncPrivateDirectoryTree(stagingDir);
    signal?.throwIfAborted();

    try {
      await publishStagedPrivateDirectory(stagingDir, canonicalTarget, {
        requireEmptyTarget: mode === 'initialize',
      });
    } catch (error) {
      if (error instanceof DirectoryTargetNotEmptyError) {
        throw new ApplicationError('conflict', 'storage_migration_target_not_empty');
      }
      throw error;
    }

    published = true;
    return result;
  } finally {
    if (stagingCreated && !published) {
      await removeDirectory(stagingDir).catch(() => undefined);
    }
    await releaseLock().catch(() => undefined);
  }
}

async function cleanupTargetStagingUnderLock(
  resolvedParent: string,
  canonicalTarget: string,
): Promise<string[]> {
  let releaseLock: (() => Promise<void>) | undefined;
  try {
    releaseLock = await acquireDirectoryMigrationLock(canonicalTarget, '');
  } catch (error) {
    if (error instanceof DirectoryMigrationLockBusyError) {
      return [];
    }
    throw error;
  }
  try {
    const journalGuard = await readProtectedSwapJournalStagingPath(canonicalTarget);
    if (journalGuard.skipAll) {
      return [];
    }
    const targetBasename = path.basename(canonicalTarget);
    const entries = await listDirectories(resolvedParent);
    const removed: string[] = [];
    for (const name of entries) {
      if (parseStagingTargetBasename(name) !== targetBasename) continue;
      const fullPath = path.join(resolvedParent, name);
      if (
        journalGuard.protectedStagingPath &&
        (await resolveCanonicalPath(fullPath)) === journalGuard.protectedStagingPath
      ) {
        continue;
      }
      await removeDirectory(fullPath);
      removed.push(fullPath);
    }
    return removed;
  } finally {
    await releaseLock().catch(() => undefined);
  }
}

/**
 * Removes leftover `.staging-*` directories directly under `parentDir` from prior crashed runs.
 * Always acquires the exclusive per-target migration lock and inspects `.swap-<target>.json`
 * before deleting any staging directory, preventing TOCTOU races with concurrent migrations
 * or unrecovered interrupted swaps.
 */
export async function cleanupAbandonedStagingDirectories(
  parentDir: string,
  targetDir?: string,
): Promise<readonly string[]> {
  const resolvedParent = await resolveCanonicalPath(parentDir);

  if (targetDir !== undefined) {
    const canonicalTarget = await resolveCanonicalPath(targetDir);
    return cleanupTargetStagingUnderLock(resolvedParent, canonicalTarget);
  }

  const entries = await listDirectories(resolvedParent);
  const candidateTargetBasenames = new Set<string>();
  for (const name of entries) {
    const targetBasename = parseStagingTargetBasename(name);
    if (targetBasename !== null) {
      candidateTargetBasenames.add(targetBasename);
    }
  }

  const removed: string[] = [];
  for (const targetBasename of candidateTargetBasenames) {
    const canonicalTarget = path.join(resolvedParent, targetBasename);
    const targetRemoved = await cleanupTargetStagingUnderLock(resolvedParent, canonicalTarget);
    removed.push(...targetRemoved);
  }
  return removed;
}
