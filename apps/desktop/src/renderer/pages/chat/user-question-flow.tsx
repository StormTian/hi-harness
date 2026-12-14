import { t } from '../../i18n/locale.js';
import { useRef, useState } from 'react';
import type { RuntimeUserInputAnswers, RuntimeUserInputRequest } from '@hi-harness/contracts';
import { client } from '../../host/chat-client.js';
import { UserQuestionCard, type UserAnswer } from './user-question.js';

/** One mounted request per conversation. All question answers go back together. */
export function UserQuestionFlow({
  conversationId,
  request,
  refresh,
}: {
  conversationId: string;
  request: RuntimeUserInputRequest & { runId: string };
  refresh: () => void;
}) {
  const [open, setOpen] = useState(true);
  const [step, setStep] = useState(0);
  const [answers, setAnswers] = useState<RuntimeUserInputAnswers>({});
  const [busy, setBusy] = useState(false);
  const sending = useRef(false);
  const [error, setError] = useState('');
  const question = request.questions[step]!;
  async function answer(value: UserAnswer) {
    if (sending.current) return;
    const next = {
      ...answers,
      [question.id]: { answers: value.kind === 'skip' ? [] : [value.text] },
    };
    setAnswers(next);
    if (step < request.questions.length - 1) {
      setStep(step + 1);
      return;
    }
    sending.current = true;
    setBusy(true);
    setError('');
    try {
      await client.respondUserInput(conversationId, request.runId, request.id, next);
      refresh();
    } catch {
      // Re-read custody before offering another action. No automatic retransmission.
      setError(t('desktop.userQuestion.deliveryUnconfirmed'));
      refresh();
    } finally {
      sending.current = false;
      setBusy(false);
    }
  }
  return (
    <>
      <UserQuestionCard
        key={question.id}
        open={open}
        question={{ ...question, options: question.options ?? [] }}
        busy={busy}
        error={error}
        heading={
          request.questions.length > 1
            ? t('desktop.userQuestion.progress', {
                current: String(step + 1),
                total: String(request.questions.length),
              })
            : t('desktop.userQuestion.needsInput')
        }
        actionLabel={
          step < request.questions.length - 1
            ? t('desktop.userQuestion.next')
            : t('desktop.userQuestion.send')
        }
        onAnswer={(value) => void answer(value)}
        onDismiss={() => setOpen(false)}
      />
      {!open && (
        <button type="button" className="question-reopen" onClick={() => setOpen(true)}>
          {t('desktop.userQuestion.open')}
        </button>
      )}
    </>
  );
}
