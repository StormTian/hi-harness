import { FeedbackToast } from '../../../ui/result-toast.js';
import { t } from '../../../i18n/locale.js';
import { LoadingLabel } from '../../../ui/loading.js';
import { useRef, useState } from 'react';
import type { Task, TaskConfirmationReply } from '@hi-harness/contracts';
import { TextArea } from '@heroui/react/textarea';
import { client } from '../../../host/chat-client.js';
import { MessageMarkdown } from '../messages/message-markdown.js';

/** One confirmation surface shared by the task detail and the user's attention list. */
export function TaskConfirmationPanel({
  task,
  onResolved,
}: {
  task: Task;
  onResolved(key: 'desktop.task.replySaved' | 'desktop.task.replyQueued'): void;
}) {
  const [feedback, setFeedback] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<{ dismissed?: boolean }>();
  const attempt = useRef<TaskConfirmationReply | undefined>(undefined);
  const request = task.confirmation;
  if (task.state !== 'awaiting_confirmation' || !request) return null;
  async function respond(decision: TaskConfirmationReply['decision']) {
    if (busy || !request) return;
    if (request.inputPrompt && !feedback.trim()) return;
    setBusy(true);
    setError(undefined);
    const reply = attempt.current ?? {
      confirmationId: request.confirmationId,
      expectedRevision: task.revision,
      decision,
      feedback: feedback.trim(),
    };
    attempt.current = reply;
    try {
      const receipt = await client.confirmTask(task.taskId, reply);
      onResolved(
        receipt.delivery === 'delivered' ? 'desktop.task.replySaved' : 'desktop.task.replyQueued',
      );
    } catch {
      setError({});
    } finally {
      setBusy(false);
    }
  }
  return (
    <section className="task-confirmation" aria-label={t('desktop.task.awaiting')}>
      <h3>{request.question}</h3>
      <MessageMarkdown text={request.context} />
      <h4>{t('desktop.task.proposal')}</h4>
      <MessageMarkdown text={request.recommendation} />
      <h4>{t('desktop.task.afterConfirm')}</h4>
      <MessageMarkdown text={request.nextAction} />
      <label>
        {request.inputPrompt
          ? t('desktop.task.required', { field: String(request.inputPrompt) })
          : t('desktop.task.feedback')}
        <TextArea
          variant="secondary"
          fullWidth
          rows={3}
          required={!!request.inputPrompt}
          value={feedback}
          disabled={busy || !!attempt.current}
          onChange={(event) => setFeedback(event.target.value)}
        />
      </label>
      {error && !error.dismissed && (
        <FeedbackToast
          event={error}
          tone="danger"
          onDismiss={() =>
            setError((current) => (current === error ? { dismissed: true } : current))
          }
        >
          {t('desktop.task.replyUnconfirmed')}
        </FeedbackToast>
      )}
      <div className="detail-actions item-actions">
        {attempt.current && error ? (
          <button
            className="pill"
            disabled={busy}
            onClick={() => void respond(attempt.current!.decision)}
          >
            {t('desktop.task.retryReply')}
          </button>
        ) : (
          <>
            <button
              className="pill"
              disabled={busy || !feedback.trim()}
              onClick={() => void respond('revise')}
            >
              {t('desktop.task.requestChanges')}
            </button>
            <button
              className="pill primary"
              disabled={busy || (!!request.inputPrompt && !feedback.trim())}
              onClick={() => void respond('approve')}
            >
              {busy ? (
                <LoadingLabel>{t('desktop.task.submitting')}</LoadingLabel>
              ) : (
                t('desktop.task.confirm')
              )}
            </button>
          </>
        )}
      </div>
    </section>
  );
}
