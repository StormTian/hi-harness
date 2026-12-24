import { isAbsolute, join } from 'node:path';
import { ApplicationError, stripSidechatSystemText } from '@hi-harness/contracts';
import type { createRuntimeConversationService } from '@hi-harness/conversations';
import { readWorkspaceBytes, sniffSafeImageMimeType, WorkspaceReadError } from '@hi-harness/fs';
import type { GatewayServices } from '@hi-harness/gateway';
import {
  INLINE_IMAGE_MAX_BYTES,
  resolveAuthorizedPathPair,
  chatFileLinkAt,
  scanChatInlineImages,
} from '@hi-harness/notifications';
import {
  previewArtifactFile,
  resolveGeneratedImagePath,
  type GeneratedImages,
} from '../artifacts.js';

type ImageSource = ReturnType<typeof createRuntimeConversationService>['chatImageSource'];
type Source = NonNullable<Awaited<ReturnType<ImageSource>>>;

const unavailable = () => new ApplicationError('not_found', 'Chat image unavailable');

export function createChatInlineImages(
  sourceFor: ImageSource,
  authorize: (
    context: Parameters<ImageSource>[0],
    source: Source,
  ) => Promise<{ root?: string; workspace?: string; generated?: GeneratedImages }>,
): NonNullable<GatewayServices['chatInlineImages']> &
  Required<Pick<GatewayServices, 'previewMessageFile'>> {
  return {
    async previewMessageFile(context, conversationId, messageId, offset) {
      const unavailable = {
        kind: 'unavailable',
        reasonCode: 'missing_or_unauthorized',
        reason: 'File unavailable',
      } as const;
      const source = await sourceFor(context, conversationId, messageId);
      if (!source) return unavailable;
      const history = source.conversation.purpose === 'history';
      if (history && (!source.root || !isAbsolute(source.root))) return unavailable;
      // A resumed Main or Goal transcript keeps its original authorization scope,
      // but the offset belongs to the sidechat's displayed text.
      const text =
        history || messageId.startsWith('native:')
          ? stripSidechatSystemText(source.text)
          : source.text;
      const candidate = chatFileLinkAt(text, offset);
      if (!candidate || /(?:^|[\\/])(?:\.hh-attachments|generated_images)[\\/]/i.test(candidate))
        return unavailable;
      const { root } = await authorize(context, source);
      const file = root && (await resolveAuthorizedPathPair(root, candidate));
      if (!file) return unavailable;
      return previewArtifactFile(file.root, join(file.root, file.relative));
    },
    async read(context, conversationId, messageId, index) {
      if (!Number.isSafeInteger(index) || index < 0)
        throw new ApplicationError('invalid_request', 'Invalid inline image index');
      const source = await sourceFor(context, conversationId, messageId);
      if (!source) throw unavailable();
      const node = scanChatInlineImages(source.text).localImages[index];
      if (!node) throw unavailable();
      const { root, workspace, generated } = await authorize(context, source);
      for (const candidate of node.candidates) {
        try {
          // A generated image belongs to the message's original native thread, even when
          // the profile's working directory happens to contain the whole Codex home.
          const inGeneratedImages = /(?:^|[\\/])generated_images[\\/]/i.test(candidate);
          const path = inGeneratedImages
            ? generated && (await resolveGeneratedImagePath(candidate, generated))
            : (root && (await resolveAuthorizedPathPair(root, candidate))) ||
              (workspace &&
                isAbsolute(candidate) &&
                (await resolveAuthorizedPathPair(workspace, candidate)));
          if (!path || /(?:^|[\\/])\.hh-attachments[\\/]/i.test(path.relative)) continue;
          const bytes = await readWorkspaceBytes(path.root, path.relative, INLINE_IMAGE_MAX_BYTES);
          const mimeType = sniffSafeImageMimeType(bytes);
          if (!mimeType) throw unavailable();
          return { mimeType, bytes };
        } catch (error) {
          if (error instanceof WorkspaceReadError && error.code === 'not_found') continue;
          if (
            error instanceof WorkspaceReadError ||
            ['EACCES', 'EPERM'].includes((error as NodeJS.ErrnoException).code ?? '')
          )
            throw unavailable();
          throw error;
        }
      }
      throw unavailable();
    },
  };
}
