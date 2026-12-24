import { FeedbackToast } from '../../../ui/result-toast.js';
import { desktopBridge, windowsHost } from '../../../host/desktop-bridge.js';
import { t } from '../../../i18n/locale.js';
import { LoadingLabel } from '../../../ui/loading.js';
import { attachmentRequest } from '../attachments.js';
import { useEffect, useState } from 'react';
import type { ArtifactPreview, ChatMessage, ConversationArtifact } from '@hi-harness/contracts';
import { ArtifactMenu } from './artifact-menu.js';
import { IconButton, Drawer, Icon } from '../../../ui/components.js';
import type { FileScope, ChatFileSource } from '../../../host/native-channels.js';
import { FileReference, MessageMarkdown, type MessageLink } from '../messages/message-markdown.js';

/** Prefer the Run's last reply; until one arrives, keep deliverables with its query. */
export function artifactsByMessage(
  messages: readonly ChatMessage[],
  artifacts: readonly ConversationArtifact[],
) {
  const last = new Map<string, string>();
  for (const message of messages) {
    const runId =
      message.runId ?? (message.source?.kind === 'speak' ? message.source.runId : undefined);
    if (runId && (message.role === 'assistant' || !last.has(runId))) last.set(runId, message.id);
  }
  const grouped = new Map<string, ConversationArtifact[]>();
  for (const artifact of artifacts) {
    const id = artifact.runId && last.get(artifact.runId);
    if (id) grouped.set(id, [...(grouped.get(id) ?? []), artifact]);
  }
  return grouped;
}

export function ArtifactCards({
  artifacts,
  conversationId,
  onOpen,
  onQuote,
  onAddFile,
}: {
  artifacts: readonly ConversationArtifact[];
  conversationId: string;
  onOpen(artifact: ConversationArtifact): void;
  onQuote?: (() => void) | undefined;
  onAddFile?: ((path: string, source: ChatFileSource) => void) | undefined;
}) {
  const [error, setError] = useState('');
  return (
    <div className="artifact-cards" aria-label={t('desktop.artifacts.currentRun')}>
      {artifacts.map((artifact) => (
        <ArtifactMenu
          key={artifact.id}
          artifact={artifact}
          conversationId={conversationId}
          onPreview={() => onOpen(artifact)}
          onQuote={onQuote}
          onAddFile={onAddFile}
          onError={(message) => setError(message ? `${artifact.title}：${message}` : '')}
        >
          <button
            type="button"
            className="artifact-card-main"
            onClick={() => onOpen(artifact)}
            aria-label={t('desktop.artifacts.previewTitle', { name: String(artifact.title) })}
          >
            <span className="artifact-card-icon">
              <Icon name="file" />
            </span>
            <span className="artifact-card-copy">
              <strong>{artifact.title}</strong>
              <span>{artifact.summary || t('desktop.artifacts.clickToPreview')}</span>
              <small>{(artifact.subtype || artifact.type).toUpperCase()}</small>
            </span>
          </button>
        </ArtifactMenu>
      ))}
      {error && <FeedbackToast tone="danger">{error}</FeedbackToast>}
    </div>
  );
}

export function ArtifactPreviewContent({
  preview,
  title,
  fileScope,
  onOpenImage,
}: {
  preview: ArtifactPreview;
  title: string;
  fileScope?: FileScope | undefined;
  onOpenImage?: () => void;
}) {
  if (preview.kind === 'markdown') return <MessageMarkdown text={preview.content} {...fileScope} />;
  if (preview.kind === 'text') return <pre className="artifact-text">{preview.content}</pre>;
  if (preview.kind === 'html')
    return (
      <iframe
        className="artifact-frame"
        title={title}
        sandbox=""
        referrerPolicy="no-referrer"
        srcDoc={`<!doctype html><meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; img-src data: blob:; font-src data:; connect-src 'none'; form-action 'none'; base-uri 'none'">${preview.content}`}
      />
    );
  if (preview.kind === 'audio')
    return (
      <audio
        aria-label={title}
        controls
        preload="metadata"
        src={'data:audio/wav;base64,' + preview.base64}
      />
    );
  if (preview.kind === 'image') {
    const image = (
      <img
        className="artifact-image"
        alt={title}
        src={`data:${preview.mimeType};base64,${preview.base64}`}
      />
    );
    return onOpenImage ? (
      <button
        type="button"
        className="artifact-image-open"
        aria-label={t('desktop.artifacts.imagePreviewTitle', { name: String(title) })}
        onClick={onOpenImage}
      >
        {image}
      </button>
    ) : (
      image
    );
  }
  if (preview.kind === 'link')
    return (
      <div className="artifact-external">
        <p>{t('desktop.artifacts.external')}</p>
        <a href={preview.url} target="_blank" rel="noreferrer">
          {t('desktop.artifacts.openOriginalLink')}
        </a>
      </div>
    );
  const localizedUnavailable = (() => {
    switch (preview.reasonCode) {
      case 'unsupported_type':
        return t('desktop.artifacts.unavailableUnsupportedType');
      case 'not_found':
        return t('desktop.artifacts.unavailableNotFound');
      case 'too_large':
        return t('desktop.artifacts.unavailableTooLarge');
      case 'invalid_path':
        return t('desktop.artifacts.unavailableInvalidPath');
      case 'invalid_utf8':
        return t('desktop.artifacts.unavailableInvalidUtf8');
      case 'missing_or_unauthorized':
        return t('desktop.artifacts.unavailableMissingOrUnauthorized');
      case 'preview_service_unavailable':
        return t('desktop.artifacts.unavailableServiceUnavailable');
      case 'invalid_url':
        return t('desktop.artifacts.unavailableInvalidUrl');
      case 'unsupported_protocol':
        return t('desktop.artifacts.unavailableUnsupportedProtocol');
      case 'no_local_preview':
        return t('desktop.artifacts.unavailableNoLocalPreview');
      default:
        return preview.reason;
    }
  })();
  return <p role="status">{localizedUnavailable}</p>;
}

export type ChatPreview = ConversationArtifact | MessageLink;

export function chatPreviewKey(item: ChatPreview) {
  if ('id' in item) return item.id;
  if ('webUrl' in item) return item.webUrl;
  return item.messageId + ':' + item.offset;
}

export function ArtifactPreviewPanel({
  conversationId,
  artifact,
}: {
  conversationId: string;
  artifact: ChatPreview;
}) {
  const path = 'path' in artifact ? artifact.path : undefined;
  const web = 'webUrl' in artifact;
  const fileScope = web
    ? undefined
    : 'id' in artifact
      ? { conversationId, artifactId: artifact.id }
      : { conversationId, messageId: artifact.messageId };
  const [preview, setPreview] = useState<ArtifactPreview>();
  const [error, setError] = useState('');
  const [expandedImage, setExpandedImage] = useState(false);
  const [openError, setOpenError] = useState('');
  const [revision, setRevision] = useState(0);
  useEffect(() => {
    let active = true;
    setExpandedImage(false);
    setPreview(undefined);
    setError('');
    setOpenError('');
    if (web) return;
    void import('../../../host/chat-client.js')
      .then(({ client }) =>
        'id' in artifact
          ? client.previewArtifact(conversationId, artifact.id)
          : client.previewMessageFile(conversationId, artifact.messageId, artifact.offset),
      )
      .then(
        (value) => {
          if (active) setPreview(value);
        },
        () => {
          if (active) setError(t('desktop.artifacts.readFailed'));
        },
      );
    return () => {
      active = false;
    };
  }, [conversationId, artifact, revision]);
  const openImage =
    preview?.kind === 'image' && (desktopBridge() || windowsHost())
      ? () => {
          if (windowsHost()) {
            setExpandedImage(true);
            return;
          }
          setOpenError('');
          void attachmentRequest('previewArtifactImage', {
            name: path?.split('/').pop() || t('desktop.artifacts.image'),
            base64: preview.base64,
            mimeType: preview.mimeType,
          }).catch(() => setOpenError(t('desktop.artifacts.imagePreviewFailed')));
        }
      : undefined;
  return (
    <section className="artifact-preview" aria-label={t('desktop.artifacts.preview')}>
      <header>
        <span>
          {'id' in artifact
            ? (artifact.subtype || artifact.type).toUpperCase()
            : web
              ? new URL(artifact.webUrl).hostname
              : artifact.title.split('.').pop()?.toUpperCase()}
        </span>
        {web && (
          <a href={artifact.webUrl} rel="noreferrer" data-ui-tooltip={artifact.webUrl}>
            {t('desktop.artifacts.openOriginalLink')}
          </a>
        )}
        <IconButton
          icon="refresh"
          label={t('desktop.artifacts.refreshPreview')}
          onClick={() => setRevision((value) => value + 1)}
        />
      </header>
      {web ? (
        <div className="message-web-preview">
          <iframe
            key={revision}
            title={artifact.title}
            src={artifact.webUrl}
            sandbox=""
            referrerPolicy="no-referrer"
          />
          <p>{t('desktop.artifacts.webPreviewHint')}</p>
        </div>
      ) : (
        <div className="artifact-preview-body">
          {'summary' in artifact && artifact.summary && (
            <p className="artifact-summary">{artifact.summary}</p>
          )}
          {path && (
            <div className="artifact-location message-markdown">
              {path.startsWith('/') || /^[a-z]:\//i.test(path) ? (
                <FileReference path={path} fileScope={fileScope}>
                  {t('desktop.artifacts.originalFile')}
                </FileReference>
              ) : (
                <code>{path}</code>
              )}
            </div>
          )}
          {'appCode' in artifact && artifact.appCode && (
            <p className="artifact-location">
              {t('desktop.artifacts.appId', { code: artifact.appCode })}
            </p>
          )}
          {expandedImage && preview?.kind === 'image' && (
            <Drawer title={artifact.title} onClose={() => setExpandedImage(false)}>
              <ArtifactPreviewContent preview={preview} title={artifact.title} />
            </Drawer>
          )}
          {openError && <FeedbackToast tone="danger">{openError}</FeedbackToast>}
          {error ? (
            <FeedbackToast tone="danger">{error}</FeedbackToast>
          ) : preview ? (
            <ArtifactPreviewContent
              preview={preview}
              fileScope={fileScope}
              title={artifact.title}
              {...(openImage ? { onOpenImage: openImage } : {})}
            />
          ) : (
            <p role="status">
              <LoadingLabel>{t('desktop.artifacts.loading')}</LoadingLabel>
            </p>
          )}
        </div>
      )}
    </section>
  );
}
