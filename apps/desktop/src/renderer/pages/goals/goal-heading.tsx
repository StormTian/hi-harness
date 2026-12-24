import { canEditGoal } from './task-status.js';
import { useDismissUnchangedEdit } from './use-dismiss-unchanged-edit.js';
import {
  createContext,
  useContext,
  useLayoutEffect,
  useRef,
  useState,
  type ReactNode,
} from 'react';
import { goalTitleLimit, type Goal } from '@hi-harness/contracts';
import type { GoalEditResult } from '@hi-harness/client-sdk';
import { TextArea } from '@heroui/react/textarea';
import { t } from '../../i18n/locale.js';
import { Drawer, Icon, IconButton } from '../../ui/components.js';
import { FeedbackToast } from '../../ui/result-toast.js';
import { GoalStatusChip } from './goal-status-chip.js';
import { formatDayDividerLabel, formatUpdateClock } from './goal-updates.js';

function GoalDescription({ text, edit }: { text: string; edit: (() => void) | undefined }) {
  const paragraph = useRef<HTMLParagraphElement>(null);
  const [clipped, setClipped] = useState(false);
  const [open, setOpen] = useState(false);
  useLayoutEffect(() => {
    const node = paragraph.current;
    if (!node) return;
    const measure = () => setClipped(node.scrollHeight > node.clientHeight + 1);
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(node);
    return () => observer.disconnect();
  }, [text]);
  if (!text) return null;
  return (
    <div className="goal-brief">
      <p
        ref={paragraph}
        role={edit ? 'button' : undefined}
        tabIndex={edit ? 0 : undefined}
        onClick={edit}
        onKeyDown={(event) => {
          if (edit && (event.key === 'Enter' || event.key === ' ')) {
            event.preventDefault();
            edit();
          }
        }}
      >
        {text}
      </p>
      {clipped && (
        <button type="button" onClick={() => setOpen(true)}>
          {t('desktop.goal.fullDescription')}
        </button>
      )}
      {open && (
        <Drawer
          title={t('desktop.goal.descriptionTitle')}
          className="prd-dialog goal-form-dialog"
          onClose={() => setOpen(false)}
        >
          <p className="goal-description-text">{text}</p>
        </Drawer>
      )}
    </div>
  );
}

export const WideGoalLayout = createContext(false);

export interface GoalHeadingProps {
  goal: Goal;
  fromItems?: boolean;
  onBack(): void;
  actions: ReactNode;
  save: typeof import('../../host/chat-client.js').client.editGoal;
  onSaved(goal: GoalEditResult<Goal>): void;
}

export function GoalHeading({ goal, actions, onBack, fromItems, save, onSaved }: GoalHeadingProps) {
  const wide = useContext(WideGoalLayout);
  const editor = useRef<HTMLElement>(null);
  const heading = useRef<HTMLHeadingElement>(null);
  const descriptionField = useRef<HTMLTextAreaElement>(null);
  const [editing, setDraft] = useState<{
    base: Goal;
    title: string;
    description: string;
    focus: 'title' | 'description';
  }>();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const editable = canEditGoal(goal.state);
  const draft = editable ? editing : undefined;
  const dirty =
    draft && (draft.title !== draft.base.title || draft.description !== draft.base.description);
  const valid =
    dirty &&
    draft.title.trim() &&
    draft.title.trim().length <= goalTitleLimit &&
    draft.description.trim();
  useDismissUnchangedEdit(editor, !!draft && !dirty && !busy && !error, () => setDraft(undefined));
  useLayoutEffect(() => {
    heading.current?.focus({ preventScroll: true });
  }, []);
  function start(focus: 'title' | 'description') {
    setDraft({ base: goal, title: goal.title, description: goal.description, focus });
  }
  function cancel() {
    setError('');
    setDraft(undefined);
    heading.current?.focus({ preventScroll: true });
  }
  async function submit() {
    if (!draft || !valid || busy || error) return;
    setBusy(true);
    const { base, title, description } = draft;
    try {
      const updated = await save(
        base.goalId,
        { title, description, rules: [...base.rules] },
        base.revision,
      );
      onSaved(updated);
      cancel();
    } catch (cause) {
      const code = cause instanceof Error ? cause.message : '';
      setError(
        t(
          code === 'conflict' || code === 'invalid_transition'
            ? 'desktop.goal.editConflict'
            : 'desktop.goal.editUnconfirmed',
        ),
      );
    } finally {
      setBusy(false);
    }
  }
  return (
    <header
      ref={editor}
      className="goal-page-detail-head"
      onKeyDown={(event) => {
        if (!draft || event.nativeEvent.isComposing || busy) return;
        if (event.key === 'Escape') {
          event.preventDefault();
          event.stopPropagation();
          cancel();
        }
        if (event.key === 'Enter' && (event.ctrlKey || event.metaKey)) {
          event.preventDefault();
          void submit();
        }
      }}
    >
      <div className="goal-heading-meta">
        {fromItems ? (
          <button type="button" className="workspace-return" onClick={onBack}>
            <Icon name="back" />
            {t('desktop.goal.backToItems')}
          </button>
        ) : (
          !wide && (
            <IconButton
              className="goal-heading-back"
              icon="back"
              label={t('settings.detail.back')}
              onClick={onBack}
            />
          )
        )}
        <GoalStatusChip state={goal.state} />
        <time dateTime={goal.updatedAt}>
          {t('desktop.goal.updatedTime', {
            time:
              formatDayDividerLabel(new Date(goal.updatedAt)) +
              ' ' +
              formatUpdateClock(goal.updatedAt),
          })}
        </time>
        {draft ? (
          <div className="sheet-actions">
            <button type="button" disabled={busy} onClick={cancel}>
              {t('desktop.action.cancel')}
            </button>
            <button
              type="button"
              className="sheet-save"
              disabled={!valid || busy || !!error}
              onClick={() => void submit()}
            >
              {t('desktop.action.save')}
            </button>
          </div>
        ) : (
          actions
        )}
      </div>
      <h2 ref={heading} tabIndex={-1}>
        {draft ? (
          <TextArea
            rows={1}
            autoFocus={draft.focus === 'title'}
            disabled={busy}
            aria-label={t('desktop.goal.name')}
            maxLength={goalTitleLimit}
            value={draft.title}
            onKeyDown={(event) => {
              if (
                event.key === 'Enter' &&
                !event.nativeEvent.isComposing &&
                !event.ctrlKey &&
                !event.metaKey
              ) {
                event.preventDefault();
                descriptionField.current?.focus();
              }
            }}
            onChange={(event) => setDraft({ ...draft, title: event.target.value })}
          />
        ) : editable ? (
          <button
            type="button"
            aria-label={t('desktop.goal.editName')}
            onClick={() => start('title')}
          >
            <span>{goal.title}</span>
            <Icon name="edit" />
          </button>
        ) : (
          goal.title
        )}
      </h2>
      {draft ? (
        <TextArea
          ref={descriptionField}
          rows={2}
          autoFocus={draft.focus === 'description'}
          disabled={busy}
          aria-label={t('desktop.goal.description')}
          value={draft.description}
          onChange={(event) => setDraft({ ...draft, description: event.target.value })}
        />
      ) : (
        <GoalDescription
          text={goal.description}
          edit={editable ? () => start('description') : undefined}
        />
      )}
      {error && <FeedbackToast tone="danger">{error}</FeedbackToast>}
    </header>
  );
}
