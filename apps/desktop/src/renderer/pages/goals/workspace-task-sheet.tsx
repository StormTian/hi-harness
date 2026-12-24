import { TaskReview } from './task-review.js';
import { useDismissUnchangedEdit } from './use-dismiss-unchanged-edit.js';
import { taskTimeChanges } from './task-time.js';
import { useId, useEffect, useRef, useState, type ReactNode } from 'react';
import { MessageMarkdown } from '../chat/messages/message-markdown.js';
import { TextArea } from '@heroui/react/textarea';
import type { Task } from '@hi-harness/contracts';
import { t } from '../../i18n/locale.js';
import { Icon, IconButton } from '../../ui/components.js';
import { FeedbackToast } from '../../ui/result-toast.js';
import { UiSelect } from '../../ui/ui-select.js';
import { PetAvatar } from '../pets/pet-avatar.js';
import { taskFields, taskInput, taskEditFailure, type TaskFields } from './task-fields.js';
import type { TaskActions, TaskSaveResult } from './goal-task-editor.js';
import { TaskDependencies } from './task-dependencies.js';
import { taskStatusLabel, orderedGoalTasks } from './task-status.js';
import { WorkspaceTime } from './workspace-time.js';
import { CompleteItems } from './complete-items.js';
import { TaskDetailActions } from './task-detail-actions.js';
import './workspace-task-sheet.css';

type Draft = { base: Task | undefined; fields: TaskFields; criteria: string[] };
export type WorkspaceDrafts = Map<string, Draft>;

function initial(task: Task | undefined): Draft {
  return {
    base: task,
    fields: { ...taskFields(task), worker: task?.worker ?? 'human' },
    criteria: [...(task?.doneWhen ?? [])],
  };
}

export function WorkspaceTaskSheet({
  task,
  tasks,
  actions,
  onBack,
  onSelect,
  agentName,
  onSaved,
  drafts,
  onComplete,
  onCompose,
  confirmation,
  history,
  readOnly,
  renderLayout,
  startEditing = false,
  onCancel,
}: {
  task: Task | undefined;
  tasks: readonly Task[];
  actions: TaskActions;
  onBack(): void;
  onSelect?(task: Task): void;
  agentName: string;
  onSaved(result: TaskSaveResult): void;
  drafts: WorkspaceDrafts;
  onComplete?(task: Task): void;
  onCompose?(text: string, goalId: Task['goalId']): void;
  confirmation?: ((footer: HTMLElement | null) => ReactNode) | undefined;
  history?: ReactNode;
  readOnly: boolean;
  startEditing?: boolean;
  onCancel?(): void;
  renderLayout?: (sheet: ReactNode, controls: ReactNode, editing: boolean) => ReactNode;
}) {
  const formId = useId();
  const [decisionBar, setDecisionBar] = useState<HTMLDivElement | null>(null);
  const needsInput = !!task?.confirmation?.inputPrompt;
  const id = task?.taskId ?? 'new';
  const [draft, setDraft] = useState(
    () => drafts.get(id) ?? (startEditing || !task ? initial(task) : undefined),
  );
  const current = draft ?? initial(task);
  const { base, fields, criteria } = current;
  const { title, worker, state, description, checkAt, dueAt, dependsOn } = fields;
  const [busy, setBusy] = useState(false);
  const dependencyError = useRef(false);
  const [error, setError] = useState('');
  const [confirm, setConfirm] = useState<'delete' | 'complete'>();
  const heading = useRef<HTMLTextAreaElement>(null);
  const body = useRef<HTMLTextAreaElement>(null);
  const form = useRef<HTMLFormElement>(null);
  const list = renderLayout ? [] : orderedGoalTasks(tasks);
  const index = list.findIndex((item) => item.taskId === id);
  const previous = list[index - 1],
    next = list[index + 1];
  const editable = !readOnly && !confirmation && task?.state !== 'awaiting_confirmation';
  const disabled = busy || !editable;
  const normalized = criteria.map((line) => line.trim()).filter(Boolean);
  const criteriaChanged =
    normalized.length !== base?.doneWhen.length ||
    normalized.some((text, i) => text !== base.doneWhen[i]);
  const changed =
    !base ||
    criteriaChanged ||
    title.trim() !== base.title ||
    description.trim() !== base.description ||
    worker !== base.worker ||
    state !== base.state ||
    dependsOn.length !== base.dependsOn.length ||
    dependsOn.some((item) => !base.dependsOn.includes(item)) ||
    Object.keys(taskTimeChanges(base, fields)).length > 0;
  const unchanged =
    !!draft &&
    !!base &&
    !changed &&
    title === base.title &&
    description === base.description &&
    criteria.length === base.doneWhen.length &&
    criteria.every((line, i) => line === base.doneWhen[i]);
  useDismissUnchangedEdit(form, unchanged && !busy && !error && !confirm, cancel);
  const valid = changed && title.trim() && description.trim() && !error && !disabled;
  function change(patch: Partial<TaskFields>, lines = criteria) {
    if (patch.dependsOn && dependencyError.current) {
      setError('');
      dependencyError.current = false;
    }
    const value = { base, fields: { ...fields, ...patch }, criteria: lines };
    setDraft(value);
    drafts.set(id, value);
  }
  function cancel() {
    drafts.delete(id);
    setDraft(undefined);
    setError('');
    setConfirm(undefined);
    if (onCancel) onCancel();
    else if (!task) onBack();
  }
  useEffect(() => {
    form.current?.closest('.goal-side')?.scrollTo(0, 0);
  }, [id]);
  async function submit(remove = false) {
    if (busy || disabled || error || (!remove && !valid)) return;
    setBusy(true);
    try {
      const input = taskInput(base, fields);
      let result: TaskSaveResult;
      if (base && remove) result = await actions.remove(base);
      else if (!base) result = await actions.create({ ...input, doneWhen: normalized });
      else {
        result = await actions.update(base, {
          ...input,
          state,
          ...(criteriaChanged ? { doneWhen: { set: normalized } } : {}),
        });
      }
      drafts.delete(id);
      setDraft(undefined);
      onSaved(result);
      if (!form.current?.isConnected) return;
      if (remove) onBack();
      else if (!task && 'taskId' in result) onSelect?.(result);
    } catch (cause) {
      if (confirm === 'complete') throw cause;
      dependencyError.current = cause instanceof Error && cause.message === 'invalid_dependency';
      setError(taskEditFailure(cause));
    } finally {
      setBusy(false);
      if (confirm === 'delete') setConfirm(undefined);
    }
  }
  const options: Task['state'][] =
    state === 'awaiting_confirmation'
      ? [state]
      : [base?.state === 'in_progress' ? 'in_progress' : 'open', 'done', 'closed'];
  function focusCriterion(i: number) {
    requestAnimationFrame(() =>
      form.current
        ?.querySelectorAll<HTMLTextAreaElement>('.task-criteria-line textarea')
        [i]?.focus(),
    );
  }
  function editDescription() {
    if (!editable || busy) return;
    change({});
    requestAnimationFrame(() => body.current?.focus());
  }
  const controls = editable && (
    <div className="sheet-actions">
      {draft ? (
        <>
          {task && (
            <button
              type="button"
              form={formId}
              className="sheet-delete"
              disabled={busy || !!error}
              onClick={() => (confirm === 'delete' ? void submit(true) : setConfirm('delete'))}
            >
              {t(confirm === 'delete' ? 'desktop.task.confirmDelete' : 'desktop.action.delete')}
            </button>
          )}
          <button type="button" form={formId} disabled={busy} onClick={cancel}>
            {t('desktop.action.cancel')}
          </button>
          <button type="submit" form={formId} className="sheet-save" disabled={!valid}>
            {t(task ? 'desktop.action.save' : 'desktop.task.add')}
          </button>
        </>
      ) : (
        task && (
          <>
            <button
              type="button"
              aria-label={t('desktop.task.edit')}
              onClick={() => {
                change({});
                heading.current?.focus();
              }}
            >
              <Icon name="edit" />
              {t('desktop.action.edit')}
            </button>
            {!renderLayout && onComplete && onCompose && (
              <TaskDetailActions
                task={task}
                agentName={agentName}
                disabled={disabled}
                onCompose={onCompose}
                onComplete={onComplete}
              />
            )}
          </>
        )
      )}
    </div>
  );
  const sheet = (
    <form
      id={formId}
      ref={form}
      className="workspace-sheet"
      data-task-detail-id={task?.taskId}
      onSubmit={(event) => {
        event.preventDefault();
        if (!valid) return;
        if (base && base.state !== 'done' && state === 'done') setConfirm('complete');
        else void submit();
      }}
      onKeyDown={(event) => {
        if (
          event.nativeEvent.isComposing ||
          busy ||
          event.defaultPrevented ||
          document.querySelector(
            '.task-revision-popover,.sheet-time-picker,.task-prerequisite-picker,[role="listbox"],dialog[open]:not(.item-dialog,.goal-detail-dialog,.goal-form-dialog)',
          )
        )
          return;
        if (event.key === 'Escape') {
          event.preventDefault();
          event.stopPropagation();
          if (confirm) setConfirm(undefined);
          else if (draft) cancel();
          else onBack();
        }
        if (
          event.altKey &&
          event.key === 'ArrowLeft' &&
          !(event.target instanceof HTMLTextAreaElement)
        ) {
          event.preventDefault();
          onBack();
        }
        if (event.key === 'Enter' && (event.ctrlKey || event.metaKey)) {
          event.preventDefault();
          form.current?.requestSubmit();
        }
      }}
    >
      {!renderLayout && (
        <header className="sheet-nav">
          <button
            type="button"
            className="workspace-return"
            disabled={busy}
            onClick={onBack}
            autoFocus={!!task}
          >
            <Icon name="close" />
            <span>{t('desktop.chat.close')}</span>
          </button>
          {index >= 0 && list.length > 1 && (
            <div className="sheet-pager">
              <IconButton
                icon="back"
                label={t('desktop.task.previousItem')}
                title={previous?.title ?? ''}
                disabled={busy || !previous}
                onClick={() => previous && onSelect?.(previous)}
              />
              <span>
                {index + 1} / {list.length}
              </span>
              <IconButton
                icon="back"
                label={t('desktop.task.nextItem')}
                title={next?.title ?? ''}
                disabled={busy || !next}
                onClick={() => next && onSelect?.(next)}
              />
            </div>
          )}
          {confirmation && !needsInput ? (
            <div className="review-actions" ref={setDecisionBar} />
          ) : (
            controls
          )}
        </header>
      )}
      {task && confirmation ? (
        <TaskReview
          task={task}
          tasks={tasks}
          agentName={agentName}
          confirmation={confirmation(decisionBar)}
        />
      ) : (
        <>
          {confirm === 'delete' && (
            <p className="goal-rule-error">{t('desktop.task.deletionEffect')}</p>
          )}
          {confirm === 'complete' && base && (
            <CompleteItems
              agentName={agentName}
              items={[base]}
              onClose={() => setConfirm(undefined)}
              onConfirm={() => submit()}
            />
          )}
          {error && <FeedbackToast tone="danger">{error}</FeedbackToast>}
          <TextArea
            className="sheet-title"
            ref={heading}
            aria-label={t('desktop.task.sheetName')}
            placeholder={t('desktop.task.sheetName')}
            autoFocus={!task}
            readOnly={!editable}
            disabled={busy}
            rows={1}
            value={title}
            onChange={(e) => change({ title: e.target.value })}
            onKeyDown={(e) => {
              if (e.key === 'Enter' && !e.nativeEvent.isComposing && !e.ctrlKey && !e.metaKey) {
                e.preventDefault();
                if (!body.current) editDescription();
                else body.current?.focus();
              }
            }}
          />
          <div className="sheet-properties">
            {task && (
              <div>
                <span>{t('desktop.task.status')}</span>
                <UiSelect
                  label={t('desktop.task.status')}
                  appearance="inline"
                  className={'sheet-status is-' + state}
                  disabled={disabled}
                  value={state}
                  options={options.map((value) => ({ value, label: taskStatusLabel(value) }))}
                  onChange={(value) => change({ state: value as Task['state'] })}
                />
              </div>
            )}
            <div className={!task ? 'sheet-full' : ''}>
              <span>{t('desktop.task.owner')}</span>
              <UiSelect
                label={t('desktop.task.owner')}
                appearance="inline"
                triggerIcon={worker === 'agent' ? <PetAvatar still /> : undefined}
                disabled={disabled}
                value={worker}
                options={[
                  { value: 'human', label: t('settings.activity.me') },
                  { value: 'agent', label: agentName },
                ]}
                onChange={(value) => change({ worker: value as Task['worker'] })}
              />
            </div>
            <WorkspaceTime
              label={t('desktop.task.deadlineLabel')}
              value={dueAt}
              disabled={disabled}
              onChange={(dueAt) => change({ dueAt })}
            />
            <WorkspaceTime
              label={t('desktop.task.reminderLabel')}
              value={checkAt}
              disabled={disabled}
              onChange={(checkAt) => change({ checkAt })}
            />
            <TaskDependencies
              compact
              task={base}
              tasks={tasks}
              selected={dependsOn}
              disabled={disabled}
              onChange={(dependsOn) => change({ dependsOn })}
            />
          </div>
          <section className="sheet-writing">
            {!renderLayout && <h4>{t('desktop.task.sheetDescription')}</h4>}
            {!draft && description ? (
              <div
                className="item-description"
                role="button"
                tabIndex={0}
                aria-label={t('desktop.task.sheetDescription')}
                onClick={(event) => {
                  if (
                    (event.target as Element).closest('a,button') ||
                    window.getSelection()?.toString()
                  )
                    return;
                  editDescription();
                }}
                onKeyDown={(event) => {
                  if (event.target !== event.currentTarget || !['Enter', ' '].includes(event.key))
                    return;
                  event.preventDefault();
                  editDescription();
                }}
              >
                <MessageMarkdown text={description} />
              </div>
            ) : (
              <TextArea
                ref={body}
                aria-label={t('desktop.task.sheetDescription')}
                placeholder={t('desktop.task.sheetPrompt')}
                value={description}
                rows={1}
                readOnly={!editable}
                disabled={busy}
                onChange={(e) => change({ description: e.target.value })}
              />
            )}
            <h4>{t('desktop.task.criteria')}</h4>
            {criteria.map((text, i) => (
              <div className="task-criteria-line" key={i}>
                <span>{String(i + 1).padStart(2, '0')}</span>
                <TextArea
                  aria-label={t('desktop.task.criteria') + ' ' + (i + 1)}
                  value={text}
                  readOnly={!editable}
                  disabled={busy}
                  rows={1}
                  onChange={(e) =>
                    change(
                      {},
                      criteria.map((line, j) => (i === j ? e.target.value : line)),
                    )
                  }
                  onKeyDown={(event) => {
                    if (
                      event.key === 'Enter' &&
                      !event.nativeEvent.isComposing &&
                      !event.shiftKey &&
                      !event.metaKey &&
                      !event.ctrlKey
                    ) {
                      event.preventDefault();
                      if (!editable) return;
                      change({}, [...criteria.slice(0, i + 1), '', ...criteria.slice(i + 1)]);
                      focusCriterion(i + 1);
                    }
                  }}
                />
                {editable && (
                  <IconButton
                    icon={draft ? 'close' : 'edit'}
                    label={
                      t(draft ? 'desktop.task.removeCriterion' : 'desktop.action.edit') +
                      ' ' +
                      (i + 1)
                    }
                    disabled={busy}
                    onClick={() => {
                      if (draft)
                        change(
                          {},
                          criteria.filter((_, j) => j !== i),
                        );
                      else {
                        change({});
                        focusCriterion(i);
                      }
                    }}
                  />
                )}
              </div>
            ))}
            {editable && (
              <button
                type="button"
                disabled={busy}
                className="goal-add-task"
                onClick={() => {
                  change({}, [...criteria, '']);
                  focusCriterion(criteria.length);
                }}
              >
                <Icon name="plus" />
                {t('desktop.task.addCondition')}
              </button>
            )}
          </section>
        </>
      )}
      {history}
    </form>
  );
  if (confirmation && needsInput)
    return (
      <>
        {sheet}
        <div className="item-footer review-input" ref={setDecisionBar} />
      </>
    );
  return renderLayout ? renderLayout(sheet, controls, !!draft) : sheet;
}
