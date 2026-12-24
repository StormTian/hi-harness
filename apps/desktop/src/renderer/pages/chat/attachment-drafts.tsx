import { t } from '../../i18n/locale.js';
import type { Attachment } from './attachments.js';
import { attachmentImage, ChatImage } from './chat-image.js';

export function AttachmentDrafts({
  attachments,
  attachmentBusy,
  disabled,
  onRemove,
}: {
  attachments: Attachment[];
  attachmentBusy: boolean;
  disabled?: boolean;
  onRemove(path: string): void;
}) {
  return (
    <>
      {attachments.length > 0 && (
        <div className="attachment-drafts">
          {attachments.map((file) => (
            <span className="attachment-draft" key={file.path}>
              {file.kind === 'image' ? (
                <ChatImage image={attachmentImage(file)} name={file.name} />
              ) : (
                <span>{file.name}</span>
              )}
              <button
                type="button"
                disabled={disabled}
                aria-label={t('desktop.chat.remove') + file.name}
                onClick={() => onRemove(file.path)}
              >
                ×
              </button>
            </span>
          ))}
        </div>
      )}
      {attachmentBusy && <p role="status">{t('desktop.chat.attachingFiles')}</p>}
    </>
  );
}
