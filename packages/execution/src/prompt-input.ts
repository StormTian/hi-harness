import { extname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { pathToFileURL } from 'node:url';
import { extractAttachmentLinks } from '@hi-harness/contracts/chat-attachment';
import { canonicalWorkspaceRoot, readWorkspaceBytes, resolveWorkspaceFile } from '@hi-harness/fs';
import type { HarnessInfo, PromptInputBlock } from '@hi-harness/harness-adapter';

const maxImageBytes = 20 * 1024 * 1024;
const mimeTypes: Record<string, string> = {
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.gif': 'image/gif',
  '.md': 'text/markdown',
  '.txt': 'text/plain',
  '.json': 'application/json',
  '.pdf': 'application/pdf',
  '.csv': 'text/csv',
  '.ts': 'text/typescript',
  '.tsx': 'text/typescript',
  '.js': 'text/javascript',
  '.jsx': 'text/javascript',
};

function guessMimeType(name: string): string | undefined {
  return mimeTypes[extname(name).toLowerCase()];
}

async function resolveAttachmentLocation(
  workspace: string | undefined,
  candidatePath: string,
  maxReadableBytes?: number,
): Promise<{ root: string; relativePath: string; resolved: string } | undefined> {
  if (!workspace || !isAbsolute(candidatePath)) return undefined;
  try {
    const root = await canonicalWorkspaceRoot(workspace);
    const normalized = resolve(candidatePath).replaceAll('\\', '/');
    const marker = '/.hh-attachments/';
    const pos = normalized.indexOf(marker);
    const relativeCandidate =
      pos >= 0
        ? normalized.slice(pos + marker.length)
        : relative(join(root, '.hh-attachments'), normalized);
    if (!relativeCandidate || relativeCandidate.startsWith('..') || isAbsolute(relativeCandidate))
      return undefined;
    const relativePath = '.hh-attachments' + sep + relativeCandidate.replaceAll('/', sep);
    const resolved = await resolveWorkspaceFile(root, relativePath, maxReadableBytes);
    return { root, relativePath, resolved };
  } catch {
    return undefined;
  }
}

export type PreparedPromptInput =
  | { kind: 'plain' }
  | { kind: 'blocks'; blocks: PromptInputBlock[] }
  | { kind: 'rejected'; failureReason: 'image_input_unsupported' };

export async function preparePromptInput(
  instruction: string,
  attachmentWorkspace: string | undefined,
  { capabilities }: HarnessInfo,
): Promise<PreparedPromptInput> {
  if (!capabilities.resourceLinks && !capabilities.imageInput) return { kind: 'plain' };
  const extracted = extractAttachmentLinks(instruction);
  if (!extracted.attachments.length) return { kind: 'plain' };
  const blocks: PromptInputBlock[] = [];
  // Drivers with imageResourceLinks (e.g. via a native image-reading tool) can open a file link without inline pixels.
  const linkImages =
    Boolean(capabilities.imageResourceLinks) &&
    Boolean(capabilities.resourceLinks) &&
    !capabilities.imageInput;
  if (extracted.text) blocks.push({ type: 'text', text: extracted.text });
  for (const attachment of extracted.attachments) {
    const isImage = attachment.kind === 'image';
    const mimeType = guessMimeType(attachment.name);
    const location = await resolveAttachmentLocation(
      attachmentWorkspace,
      attachment.path,
      isImage && linkImages ? maxImageBytes : undefined,
    );
    if (isImage) {
      if (!location || !mimeType?.startsWith('image/')) {
        return { kind: 'rejected', failureReason: 'image_input_unsupported' };
      }
      if (capabilities.imageInput) {
        try {
          const bytes = await readWorkspaceBytes(
            location.root,
            location.relativePath,
            maxImageBytes,
          );
          blocks.push({
            type: 'image',
            data: Buffer.from(bytes).toString('base64'),
            mimeType,
            uri: pathToFileURL(location.resolved).href,
          });
        } catch {
          return { kind: 'rejected', failureReason: 'image_input_unsupported' };
        }
        continue;
      }
      if (!linkImages) return { kind: 'rejected', failureReason: 'image_input_unsupported' };
    }
    const target =
      location?.resolved ?? (isAbsolute(attachment.path) ? attachment.path : undefined);
    if (!target) continue;
    blocks.push({
      type: 'resource_link',
      uri: pathToFileURL(target).href,
      name: attachment.name,
      ...(mimeType ? { mimeType } : {}),
    });
  }
  return blocks.length ? { kind: 'blocks', blocks } : { kind: 'plain' };
}
