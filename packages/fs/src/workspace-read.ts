import { createHash } from 'node:crypto';
import { constants } from 'node:fs';
import { access, lstat, open, realpath } from 'node:fs/promises';
import path from 'node:path';

export class WorkspaceReadError extends Error {
  constructor(readonly code: 'invalid_path' | 'not_found' | 'too_large' | 'invalid_utf8') {
    super(code);
  }
}

/** Resolve the configured workspace directory for comparison with an absolute file reference. */
export async function canonicalWorkspaceRoot(root: string): Promise<string> {
  if (!path.isAbsolute(root)) throw new WorkspaceReadError('invalid_path');
  try {
    return await realpath(root);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === 'ENOENT' || code === 'ENOTDIR') throw new WorkspaceReadError('not_found');
    throw error;
  }
}

/** root is selected by the host after authorization; relativePath is untrusted input. */
export async function readWorkspaceText(root: string, relativePath: string): Promise<string> {
  const bytes = await readWorkspaceBytes(root, relativePath, 1_048_576);
  try {
    return new TextDecoder('utf-8', { fatal: true }).decode(bytes);
  } catch {
    throw new WorkspaceReadError('invalid_utf8');
  }
}

/** Resolve a regular file below an authorized root. A byte limit also requires read access. */
export async function resolveWorkspaceFile(
  root: string,
  relativePath: string,
  maxReadableBytes?: number,
): Promise<string> {
  if (
    !path.isAbsolute(root) ||
    path.isAbsolute(relativePath) ||
    relativePath.split(/[\\/]/).some((part) => !part || part === '.' || part === '..') ||
    /[\u0000-\u001f\u007f]/.test(relativePath)
  )
    throw new WorkspaceReadError('invalid_path');
  try {
    const base = await realpath(root);
    let filePath = base;
    for (const part of relativePath.split(path.sep)) {
      filePath = path.join(filePath, part);
      if ((await lstat(filePath)).isSymbolicLink()) throw new WorkspaceReadError('invalid_path');
    }
    const resolved = await realpath(filePath);
    const relative = path.relative(base, resolved);
    const stat = await lstat(resolved);
    if (
      !relative ||
      relative === '..' ||
      relative.startsWith('..' + path.sep) ||
      path.isAbsolute(relative) ||
      !stat.isFile()
    )
      throw new WorkspaceReadError('invalid_path');
    if (maxReadableBytes !== undefined) {
      if (stat.size > maxReadableBytes) throw new WorkspaceReadError('too_large');
      await access(resolved, constants.R_OK);
    }
    return resolved;
  } catch (error) {
    if (['ENOENT', 'ENOTDIR'].includes((error as NodeJS.ErrnoException).code ?? ''))
      throw new WorkspaceReadError('not_found');
    throw error;
  }
}

/** Verify a regular file below an authorized root and return its canonical path and byte size. */
export async function statWorkspaceFile(
  root: string,
  relativePath: string,
  maxReadableBytes?: number,
): Promise<{ resolvedPath: string; sizeBytes: number }> {
  const resolved = await resolveWorkspaceFile(root, relativePath, maxReadableBytes);
  try {
    const stat = await lstat(resolved);
    if (!stat.isFile()) throw new WorkspaceReadError('invalid_path');
    return { resolvedPath: resolved, sizeBytes: stat.size };
  } catch (error) {
    if (
      (error as NodeJS.ErrnoException).code === 'ENOENT' ||
      (error as NodeJS.ErrnoException).code === 'ENOTDIR'
    )
      throw new WorkspaceReadError('not_found');
    throw error;
  }
}

/** Hash an authorized regular file without buffering the whole artifact. */
export async function fingerprintWorkspaceFile(root: string, relativePath: string) {
  const resolvedPath = await resolveWorkspaceFile(root, relativePath);
  try {
    const file = await open(
      resolvedPath,
      constants.O_RDONLY | constants.O_NONBLOCK | constants.O_NOFOLLOW,
    );
    try {
      const before = await file.stat({ bigint: true });
      if (!before.isFile() || before.size > BigInt(Number.MAX_SAFE_INTEGER))
        throw new WorkspaceReadError('invalid_path');
      const sizeBytes = Number(before.size);
      const hash = createHash('sha256');
      const buffer = Buffer.alloc(Math.min(sizeBytes, 64 * 1024));
      for (let offset = 0; offset < sizeBytes; ) {
        const { bytesRead } = await file.read(
          buffer,
          0,
          Math.min(buffer.length, sizeBytes - offset),
          offset,
        );
        if (!bytesRead) throw new WorkspaceReadError('invalid_path');
        hash.update(buffer.subarray(0, bytesRead));
        offset += bytesRead;
      }
      // Reject replacement, truncation and in-place changes during the read.
      const current = await lstat(await resolveWorkspaceFile(root, relativePath), { bigint: true });
      if (
        before.dev !== current.dev ||
        before.ino !== current.ino ||
        before.mtimeNs !== current.mtimeNs ||
        before.ctimeNs !== current.ctimeNs ||
        before.size !== current.size
      )
        throw new WorkspaceReadError('invalid_path');
      return { resolvedPath, sizeBytes, sha256: hash.digest('hex') };
    } finally {
      await file.close();
    }
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === 'ENOENT' || code === 'ENOTDIR') throw new WorkspaceReadError('not_found');
    if (code === 'ELOOP' || code === 'EACCES' || code === 'EPERM')
      throw new WorkspaceReadError('invalid_path');
    throw error;
  }
}

/** Bounded binary read returning both bytes and canonical resolved path in a single open. */
export async function readWorkspaceFileWithMeta(
  root: string,
  relativePath: string,
  limit: number,
): Promise<{ resolvedPath: string; bytes: Uint8Array }> {
  const resolved = await resolveWorkspaceFile(root, relativePath);
  try {
    const file = await open(
      resolved,
      constants.O_RDONLY | constants.O_NONBLOCK | constants.O_NOFOLLOW,
    );
    try {
      const stat = await file.stat();
      if (!stat.isFile()) throw new WorkspaceReadError('invalid_path');
      if (stat.size > limit) throw new WorkspaceReadError('too_large');
      const bytes = Buffer.alloc(limit + 1);
      let length = 0;
      while (length < bytes.length) {
        const read = await file.read(bytes, length, bytes.length - length, length);
        if (!read.bytesRead) break;
        length += read.bytesRead;
      }
      if (length > limit) throw new WorkspaceReadError('too_large');
      return { resolvedPath: resolved, bytes: bytes.subarray(0, length) };
    } finally {
      await file.close();
    }
  } catch (error) {
    if (
      (error as NodeJS.ErrnoException).code === 'ENOENT' ||
      (error as NodeJS.ErrnoException).code === 'ENOTDIR'
    )
      throw new WorkspaceReadError('not_found');
    throw error;
  }
}

/** Bounded binary read for host-authorized artifact previews. */
export async function readWorkspaceBytes(
  root: string,
  relativePath: string,
  limit: number,
): Promise<Uint8Array> {
  return (await readWorkspaceFileWithMeta(root, relativePath, limit)).bytes;
}

const WINDOWS_DRIVE_RE = /^[A-Za-z]:[\\/]/;

/**
 * Resolve a local path candidate against an authorized workspace root, returning a safe relative path
 * (or null if outside root, UNC, cross-platform absolute mismatch, or traversal).
 */
export function toAuthorizedRelativePath(root: string, candidate: string): string | null {
  if (!root || !candidate || /[\u0000-\u001f\u007f]/.test(candidate)) return null;
  if (candidate.startsWith('\\\\') || candidate.startsWith('//')) return null;

  const isWinRoot = WINDOWS_DRIVE_RE.test(root);
  const isWinCandidate = WINDOWS_DRIVE_RE.test(candidate);
  if (isWinCandidate && !isWinRoot) return null;

  const normalizedRoot = path.resolve(root);
  const normalizedTarget =
    path.isAbsolute(candidate) || isWinCandidate
      ? path.resolve(candidate)
      : path.resolve(normalizedRoot, candidate);
  const rel = path.relative(normalizedRoot, normalizedTarget);

  if (
    !rel ||
    rel === '.' ||
    rel === '..' ||
    rel.startsWith('..' + path.sep) ||
    rel.startsWith('../') ||
    rel.startsWith('..\\') ||
    path.isAbsolute(rel)
  ) {
    return null;
  }
  return rel;
}

const MAX_IMAGE_DIMENSION = 8192;
const MAX_IMAGE_PIXELS = 33_554_432; // 32 megapixels

function validImageDimensions(width: number, height: number): boolean {
  return (
    Number.isInteger(width) &&
    Number.isInteger(height) &&
    width >= 1 &&
    height >= 1 &&
    width <= MAX_IMAGE_DIMENSION &&
    height <= MAX_IMAGE_DIMENSION &&
    width * height <= MAX_IMAGE_PIXELS
  );
}

const readU16BE = (b: Uint8Array, o: number) => (b[o]! << 8) | b[o + 1]!;
const readU16LE = (b: Uint8Array, o: number) => b[o]! | (b[o + 1]! << 8);
const readU32BE = (b: Uint8Array, o: number) =>
  (((b[o]! << 24) >>> 0) | (b[o + 1]! << 16) | (b[o + 2]! << 8) | b[o + 3]!) >>> 0;
const readU32LE = (b: Uint8Array, o: number) =>
  (b[o]! | (b[o + 1]! << 8) | (b[o + 2]! << 16) | ((b[o + 3]! << 24) >>> 0)) >>> 0;

function readPngDimensions(bytes: Uint8Array): { width: number; height: number } | null {
  if (bytes.length < 45) return null;
  if (
    bytes[0] !== 0x89 ||
    bytes[1] !== 0x50 ||
    bytes[2] !== 0x4e ||
    bytes[3] !== 0x47 ||
    bytes[4] !== 0x0d ||
    bytes[5] !== 0x0a ||
    bytes[6] !== 0x1a ||
    bytes[7] !== 0x0a
  )
    return null;
  let offset = 8;
  let dimensions: { width: number; height: number } | null = null;
  let sawIdat = false;
  let sawIend = false;
  while (offset + 12 <= bytes.length) {
    const length = readU32BE(bytes, offset);
    if (length > bytes.length - offset - 12) return null;
    const type = String.fromCharCode(
      bytes[offset + 4]!,
      bytes[offset + 5]!,
      bytes[offset + 6]!,
      bytes[offset + 7]!,
    );
    const dataStart = offset + 8;
    if (!dimensions) {
      if (type !== 'IHDR' || length !== 13) return null;
      const width = readU32BE(bytes, dataStart);
      const height = readU32BE(bytes, dataStart + 4);
      const bitDepth = bytes[dataStart + 8]!;
      const colorType = bytes[dataStart + 9]!;
      if (
        !validImageDimensions(width, height) ||
        ![1, 2, 4, 8, 16].includes(bitDepth) ||
        ![0, 2, 3, 4, 6].includes(colorType)
      )
        return null;
      dimensions = { width, height };
    } else if (type === 'IDAT') {
      sawIdat = true;
    } else if (type === 'IEND') {
      if (length !== 0) return null;
      sawIend = true;
      break;
    }
    offset += 12 + length;
  }
  return dimensions && sawIdat && sawIend ? dimensions : null;
}

function readJpegDimensions(bytes: Uint8Array): { width: number; height: number } | null {
  if (bytes.length < 32 || bytes[0] !== 0xff || bytes[1] !== 0xd8 || bytes[2] !== 0xff) return null;
  let offset = 2;
  let dimensions: { width: number; height: number } | null = null;
  while (offset + 4 <= bytes.length) {
    if (bytes[offset] !== 0xff) return null;
    while (offset < bytes.length && bytes[offset] === 0xff) offset++;
    if (offset >= bytes.length) return null;
    const marker = bytes[offset++]!;
    if (marker === 0xd9) break;
    if (marker === 0x01 || (marker >= 0xd0 && marker <= 0xd8)) continue;
    if (offset + 2 > bytes.length) return null;
    const segLen = readU16BE(bytes, offset);
    if (segLen < 2 || offset + segLen > bytes.length) return null;
    if (
      (marker >= 0xc0 && marker <= 0xc3) ||
      (marker >= 0xc5 && marker <= 0xc7) ||
      (marker >= 0xc9 && marker <= 0xcb) ||
      (marker >= 0xcd && marker <= 0xcf)
    ) {
      if (segLen < 7) return null;
      const width = readU16BE(bytes, offset + 5);
      const height = readU16BE(bytes, offset + 3);
      if (!validImageDimensions(width, height)) return null;
      dimensions = { width, height };
    } else if (marker === 0xda) {
      for (let i = bytes.length - 2; i >= offset + segLen; i--) {
        if (bytes[i] === 0xff && bytes[i + 1] === 0xd9) return dimensions;
      }
      return null;
    }
    offset += segLen;
  }
  return null;
}

function readGifDimensions(bytes: Uint8Array): { width: number; height: number } | null {
  if (bytes.length < 20) return null;
  if (
    bytes[0] !== 0x47 ||
    bytes[1] !== 0x49 ||
    bytes[2] !== 0x46 ||
    bytes[3] !== 0x38 ||
    (bytes[4] !== 0x37 && bytes[4] !== 0x39) ||
    bytes[5] !== 0x61
  )
    return null;
  const width = readU16LE(bytes, 6);
  const height = readU16LE(bytes, 8);
  if (!validImageDimensions(width, height)) return null;
  const paletteSize = (flags: number) => (flags & 0x80 ? 6 << (flags & 7) : 0);
  let pos = 13 + paletteSize(bytes[10]!);
  let sawFrame = false;
  while (pos < bytes.length) {
    const code = bytes[pos++];
    if (code === 0x3b) return sawFrame && pos === bytes.length ? { width, height } : null;
    if (code === 0x21) {
      pos++; // Extension label, followed by data sub-blocks.
    } else if (code === 0x2c) {
      if (
        pos + 9 > bytes.length ||
        !validImageDimensions(readU16LE(bytes, pos + 4), readU16LE(bytes, pos + 6))
      )
        return null;
      pos += 9 + paletteSize(bytes[pos + 8]!);
      const codeSize = bytes[pos++];
      if (codeSize === undefined || codeSize < 2 || codeSize > 8 || !bytes[pos]) return null;
      sawFrame = true;
    } else return null;
    while (pos < bytes.length && bytes[pos]) pos += 1 + bytes[pos]!;
    pos++; // Sub-block terminator.
  }
  return null;
}

function webpFrame(
  bytes: Uint8Array,
  start: number,
  end: number,
  allowAnimation: boolean,
): { width: number; height: number } | null {
  let canvas: { width: number; height: number } | null = null;
  let frameDimensions: { width: number; height: number } | null = null;
  for (let pos = start; pos < end; ) {
    if (pos + 8 > end) return null;
    const tag = String.fromCharCode(...bytes.subarray(pos, pos + 4));
    const size = readU32LE(bytes, pos + 4);
    const data = pos + 8;
    pos = data + size + (size & 1);
    if (pos > end) return null;
    if (tag === 'VP8 ') {
      const width = readU16LE(bytes, data + 6) & 0x3fff;
      const height = readU16LE(bytes, data + 8) & 0x3fff;
      if (
        size <= 10 ||
        bytes[data + 3] !== 0x9d ||
        bytes[data + 4] !== 1 ||
        bytes[data + 5] !== 0x2a ||
        !validImageDimensions(width, height)
      )
        return null;
      frameDimensions = { width, height };
    } else if (tag === 'VP8L') {
      if (size <= 5 || bytes[data] !== 0x2f) return null;
      const bits = readU32LE(bytes, data + 1);
      const width = (bits & 0x3fff) + 1;
      const height = ((bits >>> 14) & 0x3fff) + 1;
      if (!validImageDimensions(width, height)) return null;
      frameDimensions = { width, height };
    } else if (tag === 'VP8X' || tag === 'ANMF') {
      const frame = tag === 'ANMF';
      if (!allowAnimation || (frame ? size <= 16 : size !== 10)) return null;
      const offset = data + (frame ? 6 : 4);
      const dimension = (i: number) => 1 + (readU32LE(bytes, i) & 0xffffff);
      const width = dimension(offset);
      const height = dimension(offset + 3);
      if (!validImageDimensions(width, height)) return null;
      if (frame) {
        if (!webpFrame(bytes, data + 16, data + size, false)) return null;
        frameDimensions = { width, height };
      } else {
        canvas = { width, height };
      }
    }
  }
  return frameDimensions ? (canvas ?? frameDimensions) : null;
}

function readWebpDimensions(bytes: Uint8Array): { width: number; height: number } | null {
  if (
    bytes.length < 26 ||
    String.fromCharCode(...bytes.subarray(0, 4)) !== 'RIFF' ||
    String.fromCharCode(...bytes.subarray(8, 12)) !== 'WEBP'
  )
    return null;
  const end = readU32LE(bytes, 4) + 8;
  return end === bytes.length ? webpFrame(bytes, 12, end, true) : null;
}

export interface SafeImageInfo {
  mime: 'image/png' | 'image/jpeg' | 'image/gif' | 'image/webp';
  width: number;
  height: number;
}

/**
 * Verify real image container structure, dimensions, and pixel budget (<=8192x8192, <=32MP).
 * Allows only structurally valid PNG, JPEG, GIF, or WebP; rejects fragments, SVG, and HTML.
 */
export function inspectSafeImage(bytes: Uint8Array): SafeImageInfo | null {
  const png = readPngDimensions(bytes);
  if (png) return { mime: 'image/png', ...png };
  const jpeg = readJpegDimensions(bytes);
  if (jpeg) return { mime: 'image/jpeg', ...jpeg };
  const gif = readGifDimensions(bytes);
  if (gif) return { mime: 'image/gif', ...gif };
  const webp = readWebpDimensions(bytes);
  if (webp) return { mime: 'image/webp', ...webp };
  return null;
}

/**
 * Verify real image container structure, dimensions, and pixel budget (<=8192x8192, <=32MP).
 * Allows only structurally valid PNG, JPEG, GIF, or WebP; rejects fragments, SVG, and HTML.
 */
export function sniffSafeImageMimeType(
  bytes: Uint8Array,
): 'image/png' | 'image/jpeg' | 'image/gif' | 'image/webp' | null {
  return inspectSafeImage(bytes)?.mime ?? null;
}
