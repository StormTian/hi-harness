import { createHash } from 'node:crypto';
import { prepareProgressArtifact } from '@hi-harness/conversations';
import path from 'node:path';
import {
  ApplicationError,
  type ArtifactPreview,
  type ConversationArtifactInput,
  type JsonValue,
  type ProgressAttachmentMeta,
  type ProgressCoverMeta,
  type ProgressMetaV1,
  type RequestContext,
  type ToolOrigin,
} from '@hi-harness/contracts';
import type { ConversationService } from '@hi-harness/conversations';
import {
  canonicalWorkspaceRoot,
  readWorkspaceBytes,
  readWorkspaceFileWithMeta,
  sniffSafeImageMimeType,
  fingerprintWorkspaceFile,
  toAuthorizedRelativePath,
  WorkspaceReadError,
} from '@hi-harness/fs';
import type {
  PresentArtifactsInput,
  ProgressAttachmentInput,
  ProgressCoverInput,
} from '@hi-harness/tools';

const extensions: Record<string, ConversationArtifactInput['type']> = {
  md: 'doc',
  txt: 'doc',
  pdf: 'doc',
  docx: 'doc',
  csv: 'sheet',
  tsv: 'sheet',
  xlsx: 'sheet',
  xls: 'sheet',
  html: 'webpage',
  htm: 'webpage',
  js: 'code',
  ts: 'code',
  tsx: 'code',
  jsx: 'code',
  py: 'code',
  sql: 'code',
  sh: 'code',
  wav: 'audio',
  png: 'image',
  jpg: 'image',
  jpeg: 'image',
  webp: 'image',
  gif: 'image',
  svg: 'image',
};

export function artifactItems(input: PresentArtifactsInput): ConversationArtifactInput[] {
  return input.artifacts.map(({ ref, type, title, description }) => {
    const base = { type, title, summary: description };
    if (type === 'app') return { ...base, appCode: ref, subtype: 'miniapp' };
    let url: URL | undefined;
    if (!path.isAbsolute(ref)) {
      try {
        url = new URL(ref);
      } catch {
        throw new ApplicationError('invalid_request', 'ref 必须是绝对文件路径或 HTTP(S) 链接');
      }
      if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password)
        throw new ApplicationError('invalid_request', '仅支持不带凭据的 HTTP(S) 链接');
    } else if (ref.startsWith('//') || /[\u0000-\u001f\u007f]/.test(ref)) {
      throw new ApplicationError('invalid_request', '无效的文件路径');
    }
    const subtype = path
      .extname(url?.pathname ?? ref)
      .slice(1)
      .toLowerCase();
    return {
      ...base,
      type: extensions[subtype] ?? type,
      subtype,
      ...(url ? { url: url.href } : { path: path.resolve(ref) }),
    };
  });
}

const images: Record<string, string> = {
  png: 'image/png',
  jpg: 'image/jpeg',
  jpeg: 'image/jpeg',
  gif: 'image/gif',
  webp: 'image/webp',
  svg: 'image/svg+xml',
};
const textExtensions = new Set([
  'txt',
  'csv',
  'tsv',
  'json',
  'yaml',
  'yml',
  'xml',
  'log',
  'sql',
  'py',
  'js',
  'ts',
  'jsx',
  'tsx',
  'sh',
  'css',
  'go',
  'rs',
  'java',
  'c',
  'h',
  'cpp',
]);

export type GeneratedImages = { codexHome: string; historyHome?: string; threadId: string };
export async function resolveGeneratedImagePath(
  filename: string,
  generatedImages: GeneratedImages,
) {
  if (!path.isAbsolute(filename) || !/^[a-f0-9-]{36}$/i.test(generatedImages.threadId)) return null;
  const folder = path.join('generated_images', generatedImages.threadId);
  for (const origin of new Set([generatedImages.codexHome, generatedImages.historyHome])) {
    if (!origin) continue;
    // Only a direct child of this native thread's output folder is eligible.
    const canonical = await canonicalWorkspaceRoot(origin).catch((e: unknown) => {
      if (e instanceof WorkspaceReadError && e.code === 'not_found') return undefined;
      throw e;
    });
    if (!canonical) continue;
    if (
      [origin, canonical].some(
        (home) => path.relative(path.join(home, folder), filename) === path.basename(filename),
      )
    ) {
      return { root: canonical, relative: path.join(folder, path.basename(filename)) };
    }
  }
  return null;
}

export async function previewArtifactFile(
  root: string,
  filename: string,
  generatedImages?: GeneratedImages,
): Promise<ArtifactPreview> {
  const subtype = path.extname(filename).slice(1).toLowerCase();
  const kind =
    subtype === 'wav'
      ? 'audio'
      : images[subtype]
        ? 'image'
        : ['md', 'markdown'].includes(subtype)
          ? 'markdown'
          : ['html', 'htm'].includes(subtype)
            ? 'html'
            : textExtensions.has(subtype)
              ? 'text'
              : undefined;
  if (!kind)
    return {
      kind: 'unavailable',
      reasonCode: 'unsupported_type',
      reason: 'Preview is not available for this file format.',
    };
  try {
    let relative = path.relative(root, filename);
    if (relative.startsWith('..' + path.sep) || relative === '..') {
      const canonicalRoot = await canonicalWorkspaceRoot(root).catch((e: unknown) => {
        if (e instanceof WorkspaceReadError && e.code === 'not_found') return undefined;
        throw e;
      });
      if (canonicalRoot) {
        const canonicalRel = path.relative(canonicalRoot, filename);
        if (!canonicalRel.startsWith('..' + path.sep) && canonicalRel !== '..') {
          root = canonicalRoot;
          relative = canonicalRel;
        }
      }
    }
    if (kind === 'image' && relative.startsWith('..' + path.sep) && generatedImages) {
      const resolved = await resolveGeneratedImagePath(filename, generatedImages);
      if (resolved) ({ root, relative } = resolved);
    }
    const bytes = await readWorkspaceBytes(
      root,
      relative,
      kind === 'audio' || kind === 'image' ? 16 * 1024 * 1024 : 1024 * 1024,
    );
    if (kind === 'audio')
      return { kind, mimeType: 'audio/wav', base64: Buffer.from(bytes).toString('base64') };
    if (kind === 'image')
      return {
        kind,
        mimeType: images[subtype]!,
        base64: Buffer.from(bytes).toString('base64'),
      };
    let content: string;
    try {
      content = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
    } catch {
      return {
        kind: 'unavailable',
        reasonCode: 'invalid_utf8',
        reason: 'This file is not valid UTF-8 text.',
      };
    }
    return { kind, content };
  } catch (error) {
    if (!(error instanceof WorkspaceReadError)) throw error;
    const reasons: Record<
      WorkspaceReadError['code'],
      { reasonCode: 'not_found' | 'too_large' | 'invalid_path' | 'invalid_utf8'; reason: string }
    > = {
      not_found: { reasonCode: 'not_found', reason: 'The source file no longer exists.' },
      too_large: {
        reasonCode: 'too_large',
        reason: 'This file exceeds the inline preview size limit.',
      },
      invalid_path: {
        reasonCode: 'invalid_path',
        reason: 'The file is outside the authorized workspace or is not a regular file.',
      },
      invalid_utf8: { reasonCode: 'invalid_utf8', reason: 'This file is not valid UTF-8 text.' },
    };
    return { kind: 'unavailable', ...reasons[error.code] };
  }
}

const mediaTypesByExt: Record<string, string> = {
  md: 'text/markdown',
  markdown: 'text/markdown',
  txt: 'text/plain',
  csv: 'text/csv',
  tsv: 'text/tab-separated-values',
  html: 'text/html',
  htm: 'text/html',
  json: 'application/json',
  png: 'image/png',
  jpg: 'image/jpeg',
  jpeg: 'image/jpeg',
  gif: 'image/gif',
  webp: 'image/webp',
  pdf: 'application/pdf',
};

/**
 * Authorize progress attachments & cover strictly bound to `origin`, preparing isolated
 * progress artifact references to be committed atomically inside the progress write transaction.
 * Rejects the entire request if any item is missing, unauthorized, or invalid.
 */
export async function resolveProgressMediaForOrigin(
  context: RequestContext,
  origin: ToolOrigin,
  callId: string,
  input: {
    attachments?: readonly ProgressAttachmentInput[];
    cover?: ProgressCoverInput;
  },
  deps: {
    conversations: Pick<ConversationService, 'get' | 'getArtifactSource'>;
  },
): Promise<{
  attachments?: readonly ProgressAttachmentMeta[];
  cover?: ProgressCoverMeta;
  pendingArtifacts?: readonly { id: string; record: JsonValue }[];
}> {
  // Confirm the trusted source conversation exists and is owned by this context.
  const conversation = await deps.conversations.get(context, origin.conversationId);

  type ResolvedSlot =
    | {
        kind: 'existing';
        role: 'attachment' | 'cover';
        sha256?: string;
        artifactId: string;
        name: string;
        mediaType?: string;
        sizeBytes?: number;
        alt?: string;
      }
    | {
        kind: 'register';
        role: 'attachment' | 'cover';
        sha256?: string;
        artifactInput: ConversationArtifactInput;
        name: string;
        mediaType?: string;
        sizeBytes: number;
        alt?: string;
      };

  const slots: ResolvedSlot[] = [];

  async function validateExisting(
    artifactId: string,
    role: 'attachment' | 'cover',
    alt?: string,
  ): Promise<ResolvedSlot> {
    const row = await deps.conversations.getArtifactSource(
      context,
      origin.conversationId,
      artifactId,
    );
    if (!row) {
      throw new ApplicationError(
        'invalid_request',
        `Referenced artifact not found in this run conversation: ${artifactId}`,
      );
    }
    let sizeBytes: number | undefined;
    let sha256: string | undefined;
    const ext = (row.subtype || (row.path ? path.extname(row.path).slice(1) : '')).toLowerCase();
    let mediaType = mediaTypesByExt[ext];
    if (role === 'cover') {
      if (!row.path || !row.fileRoot) {
        throw new ApplicationError(
          'invalid_request',
          'Cover image must be a local authorized file',
        );
      }
      const rel = toAuthorizedRelativePath(row.fileRoot, row.path);
      if (!rel) throw new ApplicationError('invalid_request', 'Cover image path is not authorized');
      try {
        const bytes = await readWorkspaceBytes(row.fileRoot, rel, 10 * 1024 * 1024);
        const sniffed = sniffSafeImageMimeType(bytes);
        if (!sniffed) {
          throw new ApplicationError(
            'invalid_request',
            'Cover image must be a valid PNG, JPEG, GIF, or WebP image',
          );
        }
        mediaType = sniffed;
        sizeBytes = bytes.byteLength;
        sha256 = createHash('sha256').update(bytes).digest('hex');
      } catch (error) {
        if (error instanceof WorkspaceReadError) {
          throw new ApplicationError('invalid_request', `Cover image unavailable: ${error.code}`);
        }
        throw error;
      }
    } else if (row.path && row.fileRoot) {
      const rel = toAuthorizedRelativePath(row.fileRoot, row.path);
      if (!rel) throw new ApplicationError('invalid_request', 'Attachment path is not authorized');
      try {
        const st = await fingerprintWorkspaceFile(row.fileRoot, rel);
        sizeBytes = st.sizeBytes;
        sha256 = st.sha256;
      } catch (error) {
        if (error instanceof WorkspaceReadError) {
          throw new ApplicationError('invalid_request', `Attachment unavailable: ${error.code}`);
        }
        throw error;
      }
    }
    const name = row.title?.trim() || (row.path ? path.basename(row.path) : artifactId);
    return {
      kind: 'existing',
      ...(sha256 && { sha256 }),
      role,
      artifactId,
      name,
      ...(mediaType ? { mediaType } : {}),
      ...(sizeBytes !== undefined ? { sizeBytes } : {}),
      ...(alt ? { alt } : {}),
    };
  }

  let cachedCanonicalRoot: string | undefined;
  async function getCanonicalOriginRoot(): Promise<string> {
    if (cachedCanonicalRoot !== undefined) return cachedCanonicalRoot;
    const root = origin.artifactRoot;
    if (!root) {
      throw new ApplicationError(
        'invalid_request',
        'No authorized workspace root available on this run origin',
      );
    }
    try {
      cachedCanonicalRoot = await canonicalWorkspaceRoot(root);
      return cachedCanonicalRoot;
    } catch {
      throw new ApplicationError('invalid_request', 'Authorized workspace root is unavailable');
    }
  }

  async function validateWorkspacePath(
    rawPath: string,
    role: 'attachment' | 'cover',
    title?: string,
    alt?: string,
  ): Promise<ResolvedSlot> {
    const canonicalRoot = await getCanonicalOriginRoot();
    const root = origin.artifactRoot!;
    const rel =
      toAuthorizedRelativePath(canonicalRoot, rawPath) ??
      (canonicalRoot !== root ? toAuthorizedRelativePath(root, rawPath) : null);
    if (!rel) {
      throw new ApplicationError(
        'invalid_request',
        'File path is outside the authorized workspace root',
      );
    }
    let resolvedPath: string;
    let sizeBytes: number;
    let sha256: string;
    let mediaType: string | undefined;
    try {
      if (role === 'cover') {
        const { bytes, resolvedPath: targetPath } = await readWorkspaceFileWithMeta(
          canonicalRoot,
          rel,
          10 * 1024 * 1024,
        );
        const sniffed = sniffSafeImageMimeType(bytes);
        if (!sniffed) {
          throw new ApplicationError(
            'invalid_request',
            'Cover image must be a valid PNG, JPEG, GIF, or WebP image',
          );
        }
        resolvedPath = targetPath;
        sizeBytes = bytes.byteLength;
        sha256 = createHash('sha256').update(bytes).digest('hex');
        mediaType = sniffed;
      } else {
        const st = await fingerprintWorkspaceFile(canonicalRoot, rel);
        resolvedPath = st.resolvedPath;
        sizeBytes = st.sizeBytes;
        sha256 = st.sha256;
      }
    } catch (error) {
      if (error instanceof WorkspaceReadError) {
        throw new ApplicationError('invalid_request', `Workspace file unavailable: ${error.code}`);
      }
      throw error;
    }
    const basename = path.basename(resolvedPath);
    const subtype = path.extname(basename).slice(1).toLowerCase();
    const displayName = title?.trim() || basename;
    if (!mediaType) mediaType = mediaTypesByExt[subtype];
    const artifactType = extensions[subtype] ?? (role === 'cover' ? 'image' : 'doc');
    return {
      kind: 'register',
      sha256,
      role,
      name: displayName,
      ...(mediaType ? { mediaType } : {}),
      sizeBytes,
      ...(alt ? { alt } : {}),
      artifactInput: {
        type: artifactType,
        ...(subtype ? { subtype } : {}),
        title: displayName,
        path: resolvedPath,
      },
    };
  }

  for (const item of input.attachments ?? []) {
    if ('artifactId' in item) {
      slots.push(await validateExisting(item.artifactId, 'attachment'));
    } else {
      slots.push(await validateWorkspacePath(item.path, 'attachment', item.title));
    }
  }

  if (input.cover) {
    if ('artifactId' in input.cover) {
      slots.push(await validateExisting(input.cover.artifactId, 'cover', input.cover.alt));
    } else {
      slots.push(
        await validateWorkspacePath(input.cover.path, 'cover', undefined, input.cover.alt),
      );
    }
  }

  const timestamp = Date.now();
  const pendingArtifacts: { id: string; record: JsonValue }[] = [];
  const resolvedAttachments: ProgressAttachmentMeta[] = [];
  let resolvedCover: ProgressCoverMeta | undefined;

  for (const slot of slots) {
    let artifactId: string;
    if (slot.kind === 'existing') {
      artifactId = slot.artifactId;
    } else {
      const pending = prepareProgressArtifact(
        slot.artifactInput,
        conversation,
        context.principalId,
        timestamp,
        pendingArtifacts.length,
        {
          origin: cachedCanonicalRoot ? { ...origin, artifactRoot: cachedCanonicalRoot } : origin,
          callId,
        },
      );
      artifactId = pending.id;
      pendingArtifacts.push(pending);
    }
    const source = { conversationId: origin.conversationId, artifactId };
    if (slot.role === 'cover') {
      resolvedCover = {
        source,
        ...(slot.sha256 && { sha256: slot.sha256 }),
        ...(slot.alt ? { alt: slot.alt } : {}),
      };
    } else {
      resolvedAttachments.push({
        ref: `att-${resolvedAttachments.length}`,
        name: slot.name,
        ...(slot.sha256 && { sha256: slot.sha256 }),
        ...(slot.mediaType ? { mediaType: slot.mediaType } : {}),
        ...(slot.sizeBytes !== undefined ? { sizeBytes: slot.sizeBytes } : {}),
        source,
      });
    }
  }

  return {
    ...(resolvedAttachments.length > 0 ? { attachments: resolvedAttachments } : {}),
    ...(resolvedCover ? { cover: resolvedCover } : {}),
    ...(pendingArtifacts.length > 0 ? { pendingArtifacts } : {}),
  };
}

/** Reopen only host-registered sources. Neither the path nor the digest comes from the completion request. */
export async function verifyProgressMedia(
  context: RequestContext,
  meta: ProgressMetaV1,
  conversations: Pick<ConversationService, 'getArtifactSource'>,
) {
  const unavailable = () =>
    new ApplicationError(
      'invalid_request',
      'A reported file is missing, changed, or unverifiable. Restore it or publish a new update with the verified files.',
    );
  for (const item of [...(meta.attachments ?? []), ...(meta.cover ? [meta.cover] : [])]) {
    const { conversationId, artifactId } = item.source;
    const row = await conversations.getArtifactSource(context, conversationId, artifactId);
    if (!row) throw unavailable();
    // URLs and application references have no local contents. Never fetch a link.
    if (!row.path && !item.sha256) continue;
    if (!row.path || !row.fileRoot || !item.sha256) throw unavailable();
    const relative = toAuthorizedRelativePath(row.fileRoot, row.path);
    if (!relative) throw unavailable();
    try {
      const current = await fingerprintWorkspaceFile(row.fileRoot, relative);
      if (current.sha256 !== item.sha256) throw unavailable();
    } catch (error) {
      if (error instanceof WorkspaceReadError) throw unavailable();
      throw error;
    }
  }
}
