import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import type { Goal, IdeaView, JsonValue } from '@hi-harness/contracts';
import { client } from '../../host/chat-client.js';
import { t, useDesktopLanguage } from '../../i18n/locale.js';
import { Drawer, Icon } from '../../ui/components.js';
import { LoadingLabel } from '../../ui/loading.js';
import { FeedbackToast } from '../../ui/result-toast.js';
import { sendIdea } from './idea-submission.js';

export interface IdeaActions {
  onOpen(target: 'chat' | 'connections'): void;
  onCreated(goal: Goal): void;
}

export function IdeaPreview({
  idea,
  title,
  description,
  selection,
  actions,
  onClose,
  onBack,
}: {
  idea: IdeaView;
  title: string;
  description: string;
  selection: JsonValue | undefined;
  actions: IdeaActions;
  onClose(): void;
  onBack: (() => void) | undefined;
}) {
  const locale = useDesktopLanguage();
  const target = idea.action?.target;
  const [preview, setPreview] = useState<{ locale: string; text?: string }>();
  const [attempt, retry] = useState(0);
  const [state, setState] = useState<'ready' | 'sending' | 'busy' | 'unavailable' | 'uncertain'>(
    'ready',
  );
  const locked = useRef(false);
  const active = useRef(true);
  useLayoutEffect(() => {
    active.current = true;
    return () => {
      active.current = false;
    };
  }, []);
  const { pluginId, id, activationId } = idea;
  useEffect(() => {
    if (target) return;
    let current = true;
    setPreview(undefined);
    queueMicrotask(async () => {
      if (!current) return;
      try {
        const { draft } = await client.previewIdea(
          { pluginId, id, activationId },
          crypto.randomUUID(),
          selection ?? {},
          locale,
        );
        if (current) setPreview(draft?.trim() ? { locale, text: draft } : { locale });
      } catch {
        if (current) setPreview({ locale });
      }
    });
    return () => {
      current = false;
    };
  }, [target, pluginId, id, activationId, selection, locale, attempt]);
  const prepared = preview?.locale === locale ? preview : undefined;
  const body = target ? description : prepared?.text;
  const failed = !target && !!prepared && !body;
  const tooLong = !target && (body?.length ?? 0) > 32_000;
  const sending = state === 'sending';
  const uncertain = state === 'uncertain';

  async function submit() {
    if (locked.current || !body || tooLong) return;
    locked.current = true;
    if (target) return actions.onOpen(target);
    setState('sending');
    const result = await sendIdea(client, body, () => active.current);
    if (!active.current || result === 'closed') return;
    if (result === 'sent') {
      if (idea.group === 'suggested') {
        // A failed recommendation acknowledgement must never retry the message.
        void client
          .startIdea(idea, crypto.randomUUID(), selection ?? {}, locale)
          .catch(() => console.warn('Could not mark the suggestion as used'));
      }
      actions.onOpen('chat');
      return;
    }
    locked.current = result === 'uncertain';
    setState(result);
  }

  return (
    <Drawer
      placement="center"
      className="prd-dialog idea-detail-dialog idea-preview"
      title={title}
      onClose={() => {
        if (!sending) onClose();
      }}
      onBack={sending || uncertain ? undefined : onBack}
    >
      <div className={target ? 'idea-preview-body idea-destination' : 'idea-preview-body'}>
        <div className="idea-message">
          {body !== undefined ? (
            target ? (
              body
            ) : (
              body.split(/(?<=。)|(?<=\. )(?=[A-Z])/u).map((part, i) => <p key={i}>{part}</p>)
            )
          ) : failed ? (
            t('desktop.ideas.draftUnavailable')
          ) : (
            <LoadingLabel>{t('desktop.ideas.preparingDraft')}</LoadingLabel>
          )}
        </div>
      </div>
      {state === 'busy' && (
        <FeedbackToast placement="top" tone="danger">
          {t('desktop.ideas.mainBusy')}
        </FeedbackToast>
      )}
      {state === 'unavailable' && (
        <FeedbackToast placement="top" blocking>
          {t('desktop.ideas.mainUnavailable')}
        </FeedbackToast>
      )}
      {uncertain && <p role="alert">{t('desktop.chat.deliveryUnconfirmed')}</p>}
      {tooLong && <p role="alert">{t('desktop.ideas.messageTooLong')}</p>}
      <footer className="idea-detail-actions">
        {uncertain ? (
          <button type="button" className="pill primary" onClick={() => actions.onOpen('chat')}>
            {t('desktop.ideas.checkMain')}
          </button>
        ) : failed ? (
          <button type="button" className="pill" onClick={() => retry((value) => value + 1)}>
            {t('desktop.ideas.retry')}
          </button>
        ) : (
          <button
            type="button"
            className="pill primary"
            disabled={sending || !body || tooLong}
            aria-busy={sending}
            onClick={() => void submit()}
          >
            {target ? t('desktop.ideas.openConnections') : t('desktop.ideas.sendMain')}
            <Icon name="arrow" />
          </button>
        )}
      </footer>
    </Drawer>
  );
}
