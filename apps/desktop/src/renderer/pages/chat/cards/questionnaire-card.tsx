import { FeedbackToast } from '../../../ui/result-toast.js';
import { RankingChoices } from './ranking-choices.js';
import { CardChoice } from './card-choice.js';
import { advanceCardTextField } from './card-keyboard.js';
import { t } from '../../../i18n/locale.js';
import { LoadingLabel } from '../../../ui/loading.js';
import { useRef, useState } from 'react';
import { Button } from '@heroui/react/button';
import { Input } from '@heroui/react/input';
import { RadioGroup } from '@heroui/react/radio-group';
import { z } from 'zod';
import type { CardResponse, ChatCard, JsonValue } from '@hi-harness/contracts';

const questionSchema = z.object({
  key: z.string().optional(),
  title: z.string().min(1),
  description: z.string().optional(),
  type: z.enum(['single_choice', 'multiple_choice', 'ranking']),
  options: z.array(z.string().min(1)).min(2),
  allowOther: z.boolean().optional(),
  otherPlaceholder: z.string().optional(),
  instruction: z.string().optional(),
  skippable: z.boolean().optional(),
});
export const questionnaireSchema = z.object({
  title: z.string(),
  questions: z.array(questionSchema).min(1),
});
type Questionnaire = z.infer<typeof questionnaireSchema>;
type Draft = { selected: number[]; other: string | undefined; skipped: boolean };
export function initialQuestionnaireDrafts(value: Questionnaire): Draft[] {
  return value.questions.map((q) => ({
    selected: q.type === 'ranking' ? q.options.map((_, i) => i) : [],
    other: undefined,
    skipped: false,
  }));
}
export function questionnaireReady(value: Questionnaire, drafts: Draft[]): boolean {
  return value.questions.every((q, i) => {
    const d = drafts[i]!;
    return (
      (q.skippable && d.skipped) ||
      q.type === 'ranking' ||
      (q.allowOther && d.other !== undefined ? !!d.other.trim() : d.selected.length > 0)
    );
  });
}
/** Preserve the questionnaire/v1 callback fields consumed by the existing card response API. */
export function questionnaireReply(
  card: ChatCard,
  value: Questionnaire,
  drafts: Draft[],
  action: 'submit' | 'skip',
  submissionId: string,
): CardResponse {
  const ids = new Set<string>();
  const answers = value.questions.map((q, i) => {
    const base = q.key || `question-${i + 1}`;
    let id = base,
      suffix = 2;
    while (ids.has(id)) id = `${base}-${suffix++}`;
    ids.add(id);
    const common = { questionId: id, questionTitle: q.title, type: q.type };
    const d = drafts[i]!;
    if (action === 'skip' || (q.skippable && d.skipped)) return { ...common, status: 'skipped' };
    const selected = d.selected.map((index) => ({
      optionId: `${id}-option-${index + 1}`,
      optionLabel: q.options[index]!,
    }));
    return {
      ...common,
      status: 'answered',
      ...(q.type === 'ranking'
        ? { rankedOptions: selected }
        : q.type === 'multiple_choice'
          ? { selectedOptions: selected }
          : selected[0]
            ? { selectedOption: selected[0] }
            : {}),
      ...(q.type !== 'ranking' && q.allowOther && d.other?.trim()
        ? { customAnswer: d.other.trim() }
        : {}),
    };
  });
  return {
    runId: card.runId,
    callId: card.callId,
    cardId: card.payload.cardId,
    action,
    data: {
      questionnaire: value,
      questionnaireState: {
        kind: 'questionnaire_state',
        protocol: 'questionnaire/v1',
        questionnaireId: card.payload.cardId,
        definitionRevision: 1,
        revision: 1,
        status: 'active',
        currentQuestionId: answers[0]!.questionId,
        drafts: value.questions.map((q, i) => {
          const d = drafts[i]!,
            questionId = answers[i]!.questionId;
          const selected = d.selected.map((index) => `${questionId}-option-${index + 1}`);
          return {
            questionId,
            type: q.type,
            ...(action === 'skip' || d.skipped ? { skipped: true } : {}),
            ...(q.type === 'ranking'
              ? { orderedOptionIds: selected, confirmed: action === 'submit' && !d.skipped }
              : q.type === 'multiple_choice'
                ? { selectedOptionIds: selected }
                : selected[0]
                  ? { selectedOptionId: selected[0] }
                  : {}),
            ...(q.type !== 'ranking' && q.allowOther && d.other?.trim()
              ? { customValue: d.other.trim() }
              : {}),
          };
        }),
      },
      questionnaireResult: {
        kind: 'questionnaire_result',
        protocol: 'questionnaire/v1',
        questionnaireId: card.payload.cardId,
        definitionRevision: 1,
        submissionId,
        answers,
      },
    } as Record<string, JsonValue>,
  };
}

/** The built-in questionnaire uses DOM controls, never the template engine's runtime code compiler. */
export function QuestionnaireCard({
  card,
  submit,
  refresh,
}: {
  card: ChatCard;
  submit(reply: CardResponse): Promise<unknown>;
  refresh(): void;
}) {
  const parsed = questionnaireSchema.safeParse(card.payload.initData['questionnaire']);
  if (!parsed.success)
    return (
      <section className="questionnaire-card" role="alert">
        {t('desktop.questionnaire.invalid')}
      </section>
    );
  return (
    <QuestionnaireForm
      key={card.payload.cardId}
      card={card}
      value={parsed.data}
      submit={submit}
      refresh={refresh}
    />
  );
}
function QuestionnaireForm({
  card,
  value,
  submit,
  refresh,
}: {
  card: ChatCard;
  value: Questionnaire;
  submit(reply: CardResponse): Promise<unknown>;
  refresh(): void;
}) {
  const [drafts, setDrafts] = useState(() => initialQuestionnaireDrafts(value));
  const [submitted, setSubmitted] = useState<CardResponse>();
  const [busy, setBusy] = useState(false),
    [error, setError] = useState('');
  const sending = useRef(false);
  const pending = useRef<CardResponse | undefined>(undefined);
  const response = card.response ?? submitted;
  const update = (index: number, patch: Partial<Draft>) => {
    pending.current = undefined;
    setDrafts((current) => current.map((d, i) => (i === index ? { ...d, ...patch } : d)));
  };
  async function send(action: 'submit' | 'skip') {
    if (
      sending.current ||
      response ||
      (action === 'submit' && !questionnaireReady(value, drafts)) ||
      (action === 'skip' && card.payload.interactionLock?.disallowSkip)
    )
      return;
    sending.current = true;
    setBusy(true);
    setError('');
    const reply =
      pending.current ??
      questionnaireReply(card, value, drafts, action, `${card.payload.cardId}:${action}`);
    pending.current = reply;
    try {
      await submit(reply);
      setSubmitted(reply);
      refresh();
    } catch {
      setError(t('desktop.questionnaire.unconfirmed'));
      refresh();
    } finally {
      sending.current = false;
      setBusy(false);
    }
  }
  const result = response?.data['questionnaireResult'] as
    | {
        answers?: Array<{
          questionTitle?: string;
          status?: string;
          selectedOption?: { optionLabel: string };
          selectedOptions?: Array<{ optionLabel: string }>;
          rankedOptions?: Array<{ optionLabel: string }>;
          customAnswer?: string;
        }>;
      }
    | undefined;
  if (response)
    return (
      <section className="questionnaire-card" aria-label={value.title}>
        <h3>{value.title}</h3>
        <p>
          {response.action === 'skip'
            ? t('desktop.questionnaire.skipped')
            : t('desktop.questionnaire.submitted')}
        </p>
        {result?.answers?.map((a, i) => (
          <div key={i}>
            <strong>{a.questionTitle}</strong>
            <p>
              {a.status === 'skipped'
                ? t('desktop.questionnaire.skipped')
                : [
                    a.selectedOption?.optionLabel,
                    ...(a.selectedOptions ?? a.rankedOptions ?? []).map((o) => o.optionLabel),
                    a.customAnswer,
                  ]
                    .filter(Boolean)
                    .join('、')}
            </p>
          </div>
        ))}
      </section>
    );
  return (
    <form
      className="questionnaire-card"
      aria-label={value.title}
      onKeyDown={advanceCardTextField}
      onSubmit={(e) => {
        e.preventDefault();
        void send('submit');
      }}
    >
      <h3>{value.title}</h3>
      {value.questions.map((q, i) => {
        const d = drafts[i]!;
        return (
          <fieldset key={i} disabled={busy}>
            <legend>{q.title}</legend>
            {q.description ? (
              <p>{q.description}</p>
            ) : (
              q.type !== 'ranking' && (
                <p>
                  {t(
                    q.type === 'single_choice'
                      ? 'desktop.cards.chooseOne'
                      : 'desktop.cards.chooseMany',
                  )}
                </p>
              )
            )}
            {q.type === 'ranking' ? (
              <>
                {q.instruction && <p>{q.instruction}</p>}
                <p>{t('desktop.questionnaire.reorder')}</p>
                <RankingChoices
                  options={q.options}
                  order={d.selected}
                  disabled={busy}
                  onChange={(selected) => update(i, { selected })}
                />
              </>
            ) : (
              <>
                {q.type === 'single_choice' ? (
                  <RadioGroup
                    className="card-choices"
                    name={`${card.payload.cardId}-${i}`}
                    aria-label={q.title}
                    isDisabled={busy || d.skipped}
                    value={d.other !== undefined ? 'other' : String(d.selected[0] ?? -1)}
                    onChange={(selected) =>
                      update(
                        i,
                        selected === 'other'
                          ? { selected: [], other: '' }
                          : { selected: [Number(selected)], other: undefined },
                      )
                    }
                  >
                    {q.options.map((option, index) => (
                      <CardChoice key={index} label={option} value={String(index)} />
                    ))}
                    {q.allowOther && (
                      <CardChoice label={t('desktop.questionnaire.other')} value="other" />
                    )}
                  </RadioGroup>
                ) : (
                  <div className="card-choices">
                    {q.options.map((option, index) => (
                      <CardChoice
                        key={index}
                        name={`${card.payload.cardId}-${i}`}
                        label={option}
                        selected={d.selected.includes(index)}
                        disabled={busy || d.skipped}
                        onChange={(checked) =>
                          update(i, {
                            selected: checked
                              ? [...d.selected, index]
                              : d.selected.filter((selected) => selected !== index),
                          })
                        }
                      />
                    ))}
                    {q.allowOther && (
                      <CardChoice
                        name={`${card.payload.cardId}-${i}`}
                        label={t('desktop.questionnaire.other')}
                        selected={d.other !== undefined}
                        disabled={busy || d.skipped}
                        onChange={(checked) => update(i, { other: checked ? '' : undefined })}
                      />
                    )}
                  </div>
                )}
                {q.allowOther && d.other !== undefined && (
                  <Input
                    className="card-other-answer"
                    variant="secondary"
                    fullWidth
                    type="text"
                    aria-label={t('desktop.questionnaire.otherAnswer', { question: q.title })}
                    placeholder={q.otherPlaceholder || t('desktop.questionnaire.otherIdea')}
                    disabled={d.skipped}
                    value={d.other}
                    onChange={(e) => update(i, { other: e.target.value })}
                  />
                )}
              </>
            )}
            {q.type !== 'ranking' && q.skippable && (
              <CardChoice
                label={t('desktop.questionnaire.skipQuestion')}
                selected={d.skipped}
                disabled={busy}
                onChange={(skipped) => update(i, { skipped })}
              />
            )}
          </fieldset>
        );
      })}
      <footer>
        {!card.payload.interactionLock?.disallowSkip && (
          <Button
            type="button"
            variant="secondary"
            className="pill"
            isDisabled={busy}
            onPress={() => void send('skip')}
          >
            {t('desktop.questionnaire.decideLater')}
          </Button>
        )}
        <Button
          type="submit"
          variant="primary"
          className="pill primary"
          isDisabled={busy || !questionnaireReady(value, drafts)}
        >
          {busy ? (
            <LoadingLabel>{t('desktop.questionnaire.submitting')}</LoadingLabel>
          ) : (
            t('desktop.questionnaire.confirmSelection')
          )}
        </Button>
      </footer>
      {error && <FeedbackToast tone="danger">{error}</FeedbackToast>}
    </form>
  );
}
