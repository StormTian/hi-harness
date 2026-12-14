import { t } from '../../../i18n/locale.js';
import { UserMessage as AttachmentMessage } from './message-markdown.js';
import { Fragment } from 'react';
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
  const segments = referenceSegments(text, references);
  const inline = segments.some((part) => typeof part !== 'string');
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
      {text && (
        <UserMessageText text={text}>
          {segments.map((part, index) => (
            <Fragment key={index}>
              {typeof part === 'string' ? (
                <AttachmentMessage text={part} />
              ) : (
                <ReferenceChip reference={part} inline onPreview={onPreview} />
              )}
            </Fragment>
          ))}
        </UserMessageText>
      )}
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
