import { createHash } from 'node:crypto';
import { dirname, join, posix, resolve } from 'node:path';
import {
  ensurePrivateDirectory,
  isLocalRegularFile,
  listDirectories,
  listRegularFiles,
  readOptionalTextFile,
  readPrivateBytesFile,
  removeDirectory,
  removePrivateFile,
  replacePrivateDirectory,
  updatePrivateBytesFile,
  writePrivateTextFile,
} from '@hi-harness/fs';

const maxExtensionFileBytes = 8 * 1024 * 1024;
const extensionManifest = 'manifest.json';

async function collectExtensionFiles(
  root: string,
  prefix = '',
  files = new Map<string, Uint8Array>(),
): Promise<Map<string, Uint8Array>> {
  const current = prefix ? join(root, prefix) : root;
  for (const name of await listRegularFiles(current)) {
    if (name.startsWith('.')) continue;
    const relativePath = prefix ? posix.join(prefix, name) : name;
    const read = await readPrivateBytesFile(join(current, name), maxExtensionFileBytes);
    if (read) files.set(relativePath, read.bytes);
  }
  for (const name of await listDirectories(current)) {
    if (name.startsWith('.')) continue;
    const relativePath = prefix ? posix.join(prefix, name) : name;
    await collectExtensionFiles(root, relativePath, files);
  }
  return files;
}

function fingerprintExtensionFiles(files: ReadonlyMap<string, Uint8Array>): string {
  const digest = createHash('sha256');
  for (const key of Array.from(files.keys()).sort()) {
    const bytes = files.get(key)!;
    digest.update(key);
    digest.update('\0');
    digest.update(String(bytes.byteLength));
    digest.update('\0');
    digest.update(bytes);
  }
  return digest.digest('hex');
}

function isDirectoryLockError(error: unknown): boolean {
  const code = (error as NodeJS.ErrnoException | undefined)?.code;
  return code === 'EPERM' || code === 'EBUSY' || code === 'EACCES';
}

async function syncDirectoryInPlace(
  destination: string,
  files: ReadonlyMap<string, Uint8Array>,
): Promise<void> {
  await ensurePrivateDirectory(destination);
  for (const [relativePath, bytes] of files) {
    const target = join(destination, ...relativePath.split('/'));
    await ensurePrivateDirectory(dirname(target));
    await updatePrivateBytesFile(target, maxExtensionFileBytes, async () => bytes);
  }
  async function prune(prefix = ''): Promise<boolean> {
    const current = prefix ? join(destination, ...prefix.split('/')) : destination;
    let remaining = 0;
    for (const name of await listRegularFiles(current)) {
      const relativePath = prefix ? posix.join(prefix, name) : name;
      if (files.has(relativePath)) {
        remaining++;
      } else {
        await removePrivateFile(join(current, name));
      }
    }
    for (const name of await listDirectories(current)) {
      const relativePath = prefix ? posix.join(prefix, name) : name;
      const kept = await prune(relativePath);
      if (kept) remaining++;
      else await removeDirectory(join(current, name));
    }
    return remaining > 0;
  }
  await prune();
}

/**
 * Mirrors a bundled unpacked Chrome extension directory into a stable user-local folder.
 * Returns the stable folder path when it holds a valid manifest.json, or undefined if unavailable.
 */
export async function syncBundledExtension(
  sourceDir: string | undefined,
  targetDir: string,
): Promise<string | undefined> {
  const destination = resolve(targetDir);
  const source = sourceDir ? resolve(sourceDir) : undefined;
  const hasSource = source ? await isLocalRegularFile(join(source, extensionManifest)) : false;
  if (!hasSource) {
    return (await isLocalRegularFile(join(destination, extensionManifest)))
      ? destination
      : undefined;
  }
  const files = await collectExtensionFiles(source!);
  if (!files.has(extensionManifest)) return undefined;
  const digest = fingerprintExtensionFiles(files);
  const parent = dirname(destination);
  const stampFile = join(parent, 'extension.stamp');
  const existingStamp = (await readOptionalTextFile(stampFile))?.trim();
  if (
    existingStamp === digest &&
    (await isLocalRegularFile(join(destination, extensionManifest)))
  ) {
    return destination;
  }
  await ensurePrivateDirectory(parent);
  try {
    await replacePrivateDirectory(destination, files);
  } catch (error) {
    if (!isDirectoryLockError(error)) throw error;
    // Windows rejects directory rename while Chrome or Explorer holds a handle to the unpacked folder.
    await syncDirectoryInPlace(destination, files);
  }
  await writePrivateTextFile(stampFile, digest + '\n');
  return destination;
}
