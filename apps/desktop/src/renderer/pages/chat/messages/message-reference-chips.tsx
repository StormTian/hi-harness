import type { ImageSource } from '../../../host/chat-client.js';
import { t } from '../../../i18n/locale.js';
import { FileReference } from './message-markdown.js';
import { attachmentImage, ChatImage } from '../chat-image.js';
import {
  attachmentIdFromPath,
  extractAttachmentLinks,
  type ParsedAttachmentLink,
} from '@hi-harness/contracts/chat-attachment';
import type { ChatMessage, MessageReference, SessionReferenceSource } from '@hi-harness/contracts';
import { messageReferences, referenceDisplayTitle } from './message-references.js';
import { referenceSegments } from '../references/reference-draft.js';
import { UserMessageText } from './user-message-text.js';

function ReferenceChip({
  reference,
  inline = false,
  onPreview,
}: {
  reference: MessageReference;
  inline?: boolean;
  onPreview: (reference: MessageReference) => void;
}) {
  const title = referenceDisplayTitle(reference.title);
  return (
    <button
      type="button"
      className={'chat-reference-chip' + (inline ? ' message-inline-reference' : '')}
      data-ui-tooltip={`${reference.sourceLabel} · ${title}`}
      aria-label={t('desktop.referenceChips.viewReference', { title })}
      data-reference-copy={reference.sourceUrl ?? `@${reference.sourceLabel} · ${title}`}
      onClick={() => onPreview(reference)}
    >
      {reference.iconUrl && (
        <img className="chat-reference-icon" src={reference.iconUrl} alt="" aria-hidden="true" />
      )}
      <span className="chat-reference-source">{reference.sourceLabel}</span>
      <span className="chat-reference-title">{title}</span>
    </button>
  );
}

// Reconcile the desktop attachment lines and the structured device view by ID.
// Keep literal prose, references and file links in their original positions.
function userParts(
  text: string,
  references: MessageReference[],
  attachments: ChatMessage['attachments'],
) {
  const segments = referenceSegments(text, references);
  if (!attachments?.length && !text.includes('/.hh-attachments/')) return segments;

  type ImagePart = { name: string; image: ImageSource };
  const pending = new Map<string, ImagePart>();
  for (const file of attachments ?? []) {
    if (file.kind !== 'image') continue;
    const image = attachmentImage(file);
    if (image) pending.set(image.route, { image, name: file.name });
  }
  const parts: (string | MessageReference | ParsedAttachmentLink | ImagePart)[] = [];
  for (const part of segments) {
    if (typeof part !== 'string' || !part.includes('/.hh-attachments/')) {
      parts.push(part);
      continue;
    }
    for (const line of part.split(/(\n)/)) {
      const file =
        line.includes('/.hh-attachments/') && extractAttachmentLinks(line).attachments[0];
      if (
        !file ||
        file.path.startsWith('//') ||
        /[\x00-\x1f\x7f]|(?:^|\/)\.\.?(?:\/|$)/.test(file.path)
      ) {
        parts.push(line);
      } else if (file.kind === 'file') {
        parts.push(file);
      } else {
        const image = attachmentImage(file);
        if (image) pending.delete(image.route);
        parts.push(image ? { image, name: file.name } : file.name);
      }
    }
  }
  return parts.concat([...pending.values()]);
}

export function UserMessage({
  message,
  sources,
  onPreview,
}: {
  message: ChatMessage;
  sources: readonly SessionReferenceSource[];
  onPreview: (reference: MessageReference) => void;
}) {
  const { text, references } = messageReferences(message, sources);
  const segments = userParts(text, references, message.attachments);
  const inline = segments.some((part) => typeof part !== 'string' && 'sourceId' in part);
  return (
    <div
      onCopy={(event) => {
        const selection = window.getSelection();
        if (!selection?.rangeCount || selection.isCollapsed) return;
        const content = selection.getRangeAt(0).cloneContents();
        const chips = content.querySelectorAll<HTMLElement>('[data-reference-copy]');
        if (!chips.length) return;
        for (const chip of chips) chip.replaceWith(chip.dataset.referenceCopy!);
        event.clipboardData.setData('text/plain', content.textContent ?? '');
        event.preventDefault();
      }}
    >
      {text || message.attachments?.length ? (
        <UserMessageText text={text}>
          {segments.map((part, index) => {
            if (typeof part === 'string') return part;
            if ('sourceId' in part)
              return <ReferenceChip key={index} reference={part} inline onPreview={onPreview} />;
            if ('image' in part)
              return <ChatImage key={index} image={part.image} name={part.name} />;
            const attachmentId = attachmentIdFromPath(part.path);
            if (!attachmentId) return part.name;
            return (
              <div className="message-markdown" key={index}>
                <FileReference path={part.path} fileScope={{ attachmentId }}>
                  {part.name}
                </FileReference>
              </div>
            );
          })}
        </UserMessageText>
      ) : null}
      {!inline && references.length > 0 && (
        <div
          className="message-reference-chips"
          aria-label={t('desktop.referenceChips.referencedChats')}
        >
          {references.map((reference) => (
            <ReferenceChip key={reference.id} reference={reference} onPreview={onPreview} />
          ))}
        </div>
      )}
    </div>
  );
}
