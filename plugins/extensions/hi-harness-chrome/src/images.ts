import { createHmac, timingSafeEqual } from 'node:crypto';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { z } from 'zod';
import { fromMarkdown } from 'mdast-util-from-markdown';
import {
  ApplicationError,
  type ArtifactPreview,
  type ConversationArtifact,
  type ConversationView,
} from '@hi-harness/contracts';
import { attachmentMarkdown } from '@hi-harness/contracts/chat-attachment';
import {
  canonicalWorkspaceRoot,
  ensurePrivateDirectory,
  prepareAgentWorkspace,
  readPrivateBytesFile,
  updatePrivateBytesFile,
} from '@hi-harness/fs';
import { resolveBrowserFile } from './files.js';
import type { Binding } from './operations.js';

const limit = 20 * 1024 * 1024;
export const browserImage = z.object({
  name: z.string().min(1).max(255),
  src: z.string().min(1).max(8192),
  token: z.string().regex(/^[0-9a-f]{64}$/),
});
type Image = z.infer<typeof browserImage>;
type MarkdownNode = {
  type: string;
  url?: string | undefined;
  identifier?: string | undefined;
  alt?: string | null | undefined;
  children?: readonly MarkdownNode[] | undefined;
};
const invalid = () => new ApplicationError('invalid_request', 'invalid_request');
function token(b: Binding, scope: string, src: string, name: string) {
  return createHmac('sha256', b.bearer)
    .update(
      JSON.stringify([
        'browser-image',
        b.tenant,
        b.account,
        b.agent,
        b.principal,
        scope,
        src,
        name,
      ]),
    )
    .digest('hex');
}
function matches(b: Binding, scope: string, image: Image) {
  return timingSafeEqual(
    Buffer.from(image.token, 'hex'),
    Buffer.from(token(b, scope, image.src, image.name), 'hex'),
  );
}
function mime(bytes: Buffer) {
  if (bytes.subarray(0, 8).equals(Buffer.from('89504e470d0a1a0a', 'hex'))) return 'image/png';
  if (bytes[0] === 255 && bytes[1] === 216 && bytes[2] === 255) return 'image/jpeg';
  if (['GIF87a', 'GIF89a'].includes(bytes.toString('ascii', 0, 6))) return 'image/gif';
  if (bytes.toString('ascii', 0, 4) === 'RIFF' && bytes.toString('ascii', 8, 12) === 'WEBP')
    return 'image/webp';
  throw invalid();
}
export async function uploadImage(workspace: string, b: Binding, data: unknown) {
  const v = z
    .object({
      id: z.string().uuid(),
      name: z.string().min(1).max(180),
      base64: z
        .string()
        .min(4)
        .max(Math.ceil(limit / 3) * 4),
    })
    .parse(data);
  if (
    /[\\/:<>|"?*\x00-\x1f\x7f]/u.test(v.name) ||
    /[. ]$/.test(v.name) ||
    /^(?:con|prn|aux|nul|com\d|lpt\d)(?:\.|$)/i.test(v.name) ||
    Buffer.byteLength(v.name) > 240
  )
    throw invalid();
  const encoded = v.base64;
  const padding = encoded.endsWith('==') ? 2 : encoded.endsWith('=') ? 1 : 0;
  const size = (encoded.length / 4) * 3 - padding;
  if (
    encoded.length % 4 ||
    size > limit ||
    /[^A-Za-z0-9+/=]/.test(encoded) ||
    encoded.indexOf('=') !== (padding ? encoded.length - padding : -1)
  )
    throw invalid();
  const bytes = Buffer.from(encoded, 'base64');
  // Node also accepts nonzero padding bits. Only the final quartet needs a round trip.
  if (padding && bytes.subarray(-(3 - padding)).toString('base64') !== encoded.slice(-4))
    throw invalid();
  const type = mime(bytes);
  const ext = type === 'image/jpeg' ? 'jpg' : type.slice(6);
  const name =
    path.extname(v.name).toLowerCase() === '.' + ext || (ext === 'jpg' && /\.jpeg$/i.test(v.name))
      ? v.name
      : v.name + '.' + ext;
  await prepareAgentWorkspace(workspace);
  const root = await canonicalWorkspaceRoot(workspace),
    attachments = path.join(root, '.hh-attachments');
  await ensurePrivateDirectory(attachments);
  const dir = path.join(attachments, v.id);
  await ensurePrivateDirectory(dir);
  const file = path.join(dir, name);
  await updatePrivateBytesFile(file, limit, async (current) => {
    if (!current) return bytes;
    if (!bytes.equals(current.bytes)) throw new ApplicationError('conflict', 'conflict');
    return undefined;
  });
  const src = file.split(path.sep).join('/');
  return { src, name, token: token(b, 'upload', src, name) };
}
export function attachmentLines(b: Binding, images: Image[]) {
  return images
    .map((image) => {
      if (!matches(b, 'upload', image)) throw new ApplicationError('forbidden', 'forbidden');
      return attachmentMarkdown({ name: image.name, path: image.src, kind: 'image' });
    })
    .join('\n');
}
function localImagePath(url: string) {
  try {
    const src = url.startsWith('file:///')
      ? fileURLToPath(url)
      : decodeURIComponent(url.replace(/^sandbox:(?=\/)/, ''));
    if (/^(?:[a-z][\w+.-]*:|\/\/)/i.test(src) && !/^[a-z]:\//i.test(src)) return;
    if (/[\x00-\x1f]/u.test(src) || !/\.(png|jpe?g|gif|webp)$/i.test(src)) return;
    return src;
  } catch {
    return;
  }
}
// A model may finish an angle-delimited image path but omit the link's last parenthesis.
export function completeImageLinks(text: string) {
  return text.replace(
    /^([ \t]{0,3}!\[(?:\\.|[^\]\\\r\n])*\]\(<[^<>\r\n]+\.(?:png|jpe?g|gif|webp)>)[ \t]*$/gim,
    '$1)',
  );
}
export function messageImages(
  b: Binding,
  conversationId: string,
  text: string,
  role: string,
): Image[] {
  if (!text.includes('[') || !/\.(?:png|jpe?g|gif|webp)(?:[\s>)\]]|$)/i.test(text)) return [];
  const root = fromMarkdown(text),
    defs = new Map<string, string>(),
    refs: MarkdownNode[] = [];
  function visit(n: MarkdownNode) {
    if (n.type === 'definition' && n.identifier && n.url) defs.set(n.identifier, n.url);
    if (['image', 'imageReference', 'link', 'linkReference'].includes(n.type)) refs.push(n);
    n.children?.forEach(visit);
  }
  visit(root);
  const images = new Map<string, Image>();
  for (const ref of refs) {
    const src = localImagePath(ref.url ?? defs.get(ref.identifier ?? '') ?? '');
    if (
      !src ||
      images.has(src) ||
      (role === 'user' && (!ref.type.startsWith('image') || !src.includes('/.hh-attachments/')))
    )
      continue;
    const name = (ref.alt || path.basename(src)).slice(0, 255);
    images.set(src, { src, name, token: token(b, 'chat/' + conversationId, src, name) });
    if (images.size === 8) break;
  }
  return [...images.values()];
}
export function artifactImages(
  b: Binding,
  conversationId: string,
  artifacts: ConversationArtifact[],
  images: Image[],
) {
  const paths = new Set(images.map((i) => i.src));
  for (const entry of artifacts) {
    if (!entry.path || !/\.(png|jpe?g|gif|webp)$/i.test(entry.path) || paths.has(entry.path))
      continue;
    paths.add(entry.path);
    const src = entry.path,
      name = path.basename(src);
    images.push({ name, src, token: token(b, 'chat/' + conversationId, src, name) });
  }
  return images;
}
export async function authorizeImage(
  b: Binding,
  image: Image,
  conversation: () => Promise<ConversationView | undefined>,
) {
  if (matches(b, 'upload', image)) return undefined;
  const view = await conversation();
  if (!view || !matches(b, 'chat/' + view.conversationId, image))
    throw new ApplicationError('forbidden', 'forbidden');
  return view;
}
export async function readImage(
  roots: readonly string[],
  image: Image,
  notify: (v: unknown) => Promise<void>,
  preview: () => Promise<ArtifactPreview>,
) {
  let bytes: Buffer | undefined;
  const file = await resolveBrowserFile(roots, image.src);
  if (file) {
    const data = await readPrivateBytesFile(file, limit);
    if (data) bytes = Buffer.from(data.bytes.buffer, data.bytes.byteOffset, data.bytes.byteLength);
  }
  if (!bytes) {
    const artifact = await preview();
    if (artifact.kind === 'image') bytes = Buffer.from(artifact.base64, 'base64');
  }
  if (!bytes || bytes.byteLength > limit) throw new ApplicationError('not_found', 'not_found');
  const type = mime(bytes),
    chunkSize = 384 * 1024;
  for (let start = 0; start < bytes.length; start += chunkSize)
    await notify({ base64: bytes.subarray(start, start + chunkSize).toString('base64') });
  return { mime: type, size: bytes.length };
}
