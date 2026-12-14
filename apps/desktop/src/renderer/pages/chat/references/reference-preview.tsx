import { FeedbackToast } from '../../../ui/result-toast.js';
import { referenceDisplayTitle } from '../messages/message-references.js';
import { desktopBridge } from '../../../host/desktop-bridge.js';
import { t } from '../../../i18n/locale.js';
import { LoadingLabel } from '../../../ui/loading.js';
import { useEffect, useState } from 'react';
import type { MessageReference } from '@hi-harness/contracts';
import { client } from '../../../host/chat-client.js';
import { desktopIdentity } from '../../../host/account-client.js';
import { Drawer } from '../../../ui/components.js';

export function ReferencePreview({
  reference,
  onClose,
}: {
  reference: MessageReference;
  onClose: () => void;
}) {
  const [content, setContent] = useState<string>();
  const [failed, setFailed] = useState(false);
  const [copyState, setCopyState] = useState(t('desktop.referencePreview.copyOriginal'));
  async function copyLink() {
    if (!reference.sourceUrl) return;
    try {
      const native = desktopBridge();
      if (native)
        await native.postMessage({
          method: 'copyReferenceLink',
          identity: desktopIdentity(),
          url: reference.sourceUrl,
        });
      else await navigator.clipboard.writeText(reference.sourceUrl);
      setCopyState(t('desktop.referencePreview.copied'));
    } catch {
      setCopyState(t('desktop.referencePreview.copyFailed'));
    }
  }
  useEffect(() => {
    let active = true;
    void client.previewReference(reference.id).then(
      (value) => {
        if (active) setContent(value.content);
      },
      () => {
        if (active) setFailed(true);
      },
    );
    return () => {
      active = false;
    };
  }, [reference.id]);
  return (
    <Drawer
      title={referenceDisplayTitle(reference.title)}
      onClose={onClose}
      className="reference-preview"
    >
      <div className="reference-preview-source">
        {reference.iconUrl && (
          <img className="chat-reference-icon" src={reference.iconUrl} alt="" />
        )}
        {reference.sourceLabel}
        {reference.sourceUrl && (
          <button type="button" className="reference-preview-copy" onClick={() => void copyLink()}>
            {copyState}
          </button>
        )}
      </div>
      <div className="reference-preview-body">
        {reference.sourceUrl && (
          <details className="reference-preview-link ui-disclosure">
            <summary>{t('desktop.referencePreview.originalLink')}</summary>
            <div>{reference.sourceUrl}</div>
          </details>
        )}
        {failed ? (
          <FeedbackToast tone="danger">{t('desktop.referencePreview.unavailable')}</FeedbackToast>
        ) : content === undefined ? (
          <p role="status">
            <LoadingLabel>{t('desktop.referencePreview.loading')}</LoadingLabel>
          </p>
        ) : (
          <div className="reference-preview-content">{content}</div>
        )}
      </div>
    </Drawer>
  );
}
