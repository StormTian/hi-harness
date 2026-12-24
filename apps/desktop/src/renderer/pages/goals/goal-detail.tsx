import { findScrollParent } from '../../ui/scroll-loader.js';
import { OverlayPresence } from '../../ui/overlay-presence.js';
import { FeedbackToast } from '../../ui/result-toast.js';
import { desktopLanguage, t } from '../../i18n/locale.js';
import { LoadingLabel } from '../../ui/loading.js';
import {
  canEditGoal,
  assigneeLabel,
  orderedGoalTasks,
  taskProgressPreview,
} from './task-status.js';
import { TaskStatusChip } from './task-status-chip.js';
import { TaskConfirmationPanel } from '../chat/cards/task-confirmation.js';
import { useEffect, useRef, useState } from 'react';
import type { GoalEditResult } from '@hi-harness/client-sdk';
import { TextArea } from '@heroui/react/textarea';
import { TaskEditor, TaskConditions, type TaskActions } from './goal-task-editor.js';
import type { Goal, Task } from '@hi-harness/contracts';
import { taskUrgency } from './task-time.js';
import { Drawer, Icon } from '../../ui/components.js';
import { PetAvatar } from '../pets/pet-avatar.js';
import { formatDayDividerLabel, formatUpdateClock } from './goal-updates.js';

export function deliveryWarning(result: GoalEditResult<unknown>) {
  const destinations = result.notificationUnconfirmed;
  if (destinations?.includes('conversation')) return t('desktop.goal.updateDeliveryUnconfirmed');
  if (destinations?.length) {
    const list = new Intl.ListFormat(desktopLanguage()).format(
      destinations.map((kind) =>
        t(kind === 'main' ? 'desktop.chat.mainChat' : 'desktop.goal.deliveryConversation'),
      ),
    );
    return t('desktop.goal.updateDeliveryDestinations', { destinations: list });
  }
  return result.notificationWarnings?.length ? t('desktop.goal.updateDeliveryUnconfirmed') : '';
}

export function GoalRules({
  goal,
  save,
  remove,
  add,
  onSaved,
}: {
  goal: Goal;
  save(
    goalId: string,
    number: number,
    text: string,
    revision: number,
  ): Promise<GoalEditResult<Goal>>;
  remove(goalId: string, number: number, revision: number): Promise<GoalEditResult<Goal>>;
  add(goalId: string, text: string, revision: number): Promise<GoalEditResult<Goal>>;
  onSaved(goal: Goal): void;
}) {
  const editable = canEditGoal(goal.state);
  const [draft, setEdit] = useState<{
    index: number;
    text: string;
    revision: number;
    original?: string;
  }>();
  const edit = editable ? draft : undefined;
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState('');
  const [saved, setSaved] = useState('');
  const [confirmDelete, setConfirmDelete] = useState(false);
  const input = useRef<HTMLTextAreaElement>(null);
  useEffect(() => {
    if (!edit) return;
    const frame = requestAnimationFrame(() => input.current?.focus());
    return () => cancelAnimationFrame(frame);
  }, [edit?.index]);
  const rows = useRef<HTMLOListElement>(null);
  const addButton = useRef<HTMLButtonElement>(null);
  function finish(index: number) {
    setEdit(undefined);
    setConfirmDelete(false);
    setError('');
    requestAnimationFrame(() => {
      const trigger = rows.current?.children[index]?.querySelector('button');
      (trigger ?? addButton.current)?.focus();
    });
  }
  async function submit(deleting = false) {
    if (!edit || saving || error || (!deleting && !edit.text.trim())) return;
    setSaving(true);
    try {
      const result = deleting
        ? await remove(goal.goalId, edit.index + 1, edit.revision)
        : edit.original === undefined
          ? await add(goal.goalId, edit.text.trim(), edit.revision)
          : await save(goal.goalId, edit.index + 1, edit.text.trim(), edit.revision);
      onSaved(result);
      finish(edit.index);
      setSaved(
        deliveryWarning(result) ||
          t(deleting ? 'desktop.goal.ruleDeleted' : 'desktop.goal.ruleSaved'),
      );
    } catch (cause) {
      setError(
        cause instanceof Error && cause.message === 'conflict'
          ? t('desktop.goal.ruleChanged')
          : t('desktop.goal.ruleSaveUnconfirmed'),
      );
    } finally {
      setSaving(false);
    }
  }
  return (
    <section className="goal-rules" aria-label={t('desktop.goal.rules')}>
      <h3>{t('desktop.goal.trackingRules')}</h3>
      {!edit && !goal.rules.length && (
        <p className="goal-detail-empty">{t('desktop.goal.noRules')}</p>
      )}
      <ol ref={rows} className="goal-rule-list">
        {goal.rules.map((rule, index) => (
          <li key={index}>
            <span className="goal-rule-number" aria-hidden="true">
              {String(index + 1).padStart(2, '0')}
            </span>
            <span className="goal-rule-text">{rule}</span>
            {editable && (
              <button
                type="button"
                className="icon-button goal-rule-edit"
                aria-label={t('desktop.goal.editRule', {
                  number: String(index + 1),
                  rule: String(rule),
                })}
                onClick={() => {
                  setEdit({ index, text: rule, revision: goal.revision, original: rule });
                  setError('');
                  setSaved('');
                  setConfirmDelete(false);
                }}
              >
                <Icon name="edit" />
              </button>
            )}
          </li>
        ))}
      </ol>
      {editable && (
        <button
          type="button"
          className="goal-add-task"
          ref={addButton}
          onClick={() => {
            setEdit({
              index: goal.rules.length,
              text: '',
              revision: goal.revision,
            });
            setError('');
            setSaved('');
            setConfirmDelete(false);
          }}
        >
          <Icon name="plus" />
          {t('desktop.goal.addRule')}
        </button>
      )}
      <OverlayPresence>
        {edit && (
          <Drawer
            placement="center"
            className="prd-dialog goal-rule-dialog"
            title={
              edit.original === undefined
                ? t('desktop.goal.addRule')
                : t('desktop.goal.editRuleTitle', { number: String(edit.index + 1) })
            }
            focusTitleOnOpen={false}
            onClose={() => {
              if (!saving) finish(edit.index);
            }}
          >
            <form
              className="goal-rule-editor"
              onKeyDown={(event) => {
                if (event.key === 'Escape' && !saving && !event.nativeEvent.isComposing) {
                  event.preventDefault();
                  event.stopPropagation();
                  finish(edit.index);
                }
              }}
              onSubmit={(event) => {
                event.preventDefault();
                void submit();
              }}
            >
              <TextArea
                aria-label={t('desktop.goal.rules') + ' ' + (edit.index + 1)}
                placeholder={t('desktop.goal.rulePrompt')}
                variant="secondary"
                fullWidth
                ref={input}
                rows={7}
                value={edit.text}
                disabled={saving}
                onChange={(event) => setEdit({ ...edit, text: event.target.value })}
              />
              {error && <FeedbackToast tone="danger">{error}</FeedbackToast>}
              <div className="goal-rule-actions">
                {edit.original !== undefined && (
                  <button
                    type="button"
                    className="pill goal-rule-delete"
                    disabled={saving || !!error}
                    onClick={() => {
                      if (confirmDelete) void submit(true);
                      else setConfirmDelete(true);
                    }}
                  >
                    {confirmDelete
                      ? t('desktop.goal.confirmRuleDelete')
                      : t('desktop.action.delete')}
                  </button>
                )}
                <button
                  type="button"
                  className="pill"
                  disabled={saving}
                  onClick={() => finish(edit.index)}
                >
                  {t('desktop.action.cancel')}
                </button>
                <button
                  type="submit"
                  className="pill primary"
                  disabled={
                    saving || !!error || !edit.text.trim() || edit.text.trim() === edit.original
                  }
                >
                  {saving ? (
                    <LoadingLabel>{t('desktop.action.saving')}</LoadingLabel>
                  ) : (
                    t('desktop.action.save')
                  )}
                </button>
              </div>
            </form>
          </Drawer>
        )}
      </OverlayPresence>
      <FeedbackToast>{saved}</FeedbackToast>
    </section>
  );
}

export function GoalTaskPreviewList({
  inline = false,
  selectedId,
  onComplete,
  onAdd,
  agentName,
  tasks,
  counts,
  loading,
  failed,
  hasMore,
  onMore,
  onReload,
  onSelectTask,
  restoreTask,
}: {
  inline?: boolean;
  selectedId?: string;
  onAdd?: () => void;
  onComplete?: (task: Task) => void;
  agentName: string;
  tasks: readonly Task[];
  counts?: readonly import('@hi-harness/contracts').TaskGroupCount[] | undefined;
  loading?: boolean | undefined;
  failed?: boolean | undefined;
  hasMore?: boolean | undefined;
  onMore?: (() => void) | undefined;
  onReload?: (() => void) | undefined;
  onSelectTask(task: Task, scrollTop: number): void;
  restoreTask?: { taskId: string; scrollTop: number; seq: number } | undefined;
}) {
  const sectionRef = useRef<HTMLElement>(null);
  const restoredSeqRef = useRef(0);

  useEffect(() => {
    if (!restoreTask || restoreTask.seq <= restoredSeqRef.current) return;
    if (!tasks.some((item) => item.taskId === restoreTask.taskId)) return;
    const frame = requestAnimationFrame(() => {
      const section = sectionRef.current;
      if (!section?.isConnected) return;
      restoredSeqRef.current = restoreTask.seq;
      const scroller = findScrollParent(section);
      if (scroller === window) {
        window.scrollTo({ top: restoreTask.scrollTop, behavior: 'instant' as ScrollBehavior });
      } else {
        (scroller as HTMLElement).scrollTop = restoreTask.scrollTop;
      }
      const selector = `[data-goal-task-row="${CSS.escape(restoreTask.taskId)}"]`;
      section.querySelector<HTMLButtonElement>(selector)?.focus({ preventScroll: true });
    });
    return () => cancelAnimationFrame(frame);
  }, [restoreTask, tasks]);

  const ordered = orderedGoalTasks(tasks);
  const done = counts?.reduce((n, row) => n + (row.state === 'done' ? row.count : 0), 0);
  const total = counts?.reduce((n, row) => n + row.count, 0);

  return (
    <section ref={sectionRef} className="goal-detail-tasks" aria-label={t('desktop.task.title')}>
      {!inline && (
        <div className="goal-section-heading">
          <h3>{t('desktop.task.title')}</h3>
          {counts && total !== undefined && total > 0 && (
            <span>
              {done} / {total} {t('desktop.task.completed')}
            </span>
          )}
        </div>
      )}
      {loading && tasks.length === 0 ? (
        <p role="status">
          <LoadingLabel>{t('settings.App.loading')}</LoadingLabel>
        </p>
      ) : failed && tasks.length === 0 ? (
        <button type="button" className="pill" onClick={onReload}>
          {t('desktop.items.reload')}
        </button>
      ) : !tasks.length ? (
        !inline && !onAdd && <p className="goal-detail-empty">{t('desktop.task.empty')}</p>
      ) : (
        <ul className="goal-detail-task-list">
          {ordered.map((task) => {
            const progressPreview = taskProgressPreview(task);
            const waiting = task.state === 'open' && task.blockedBy.length > 0;
            const urgency = taskUrgency(task);
            return (
              <li key={task.taskId} className="goal-item-line">
                {onComplete && (task.state === 'open' || task.state === 'in_progress') ? (
                  <button
                    type="button"
                    className="goal-complete"
                    aria-label={t('desktop.items.complete') + ' ' + task.title}
                    onClick={() => onComplete(task)}
                  >
                    <span />
                  </button>
                ) : (
                  inline && (
                    <span aria-hidden="true" className="goal-complete is-static">
                      {task.state === 'open' || task.state === 'in_progress' ? (
                        <span />
                      ) : (
                        <Icon
                          name={
                            task.state === 'awaiting_confirmation'
                              ? 'clock'
                              : task.state === 'done'
                                ? 'check'
                                : 'close'
                          }
                        />
                      )}
                    </span>
                  )
                )}
                <button
                  type="button"
                  className="goal-task-row tab-card"
                  aria-current={selectedId === task.taskId || undefined}
                  data-goal-task-row={task.taskId}
                  data-state={task.state}
                  onClick={() => {
                    const scroller = findScrollParent(sectionRef.current);
                    const scrollTop =
                      scroller === window ? window.scrollY : (scroller as HTMLElement).scrollTop;
                    onSelectTask(task, scrollTop);
                  }}
                >
                  <span className="goal-task-row-main">
                    <span className="goal-task-row-top">
                      <TaskStatusChip state={task.state} waiting={waiting} />
                    </span>
                    <span className="goal-task-row-title">
                      {urgency.label && !inline && (
                        <span
                          className={`task-urgency task-urgency-${urgency.tone}`}
                          data-ui-tooltip={urgency.label}
                          aria-label={urgency.label}
                          role="img"
                        />
                      )}
                      {task.title}
                      {inline && task.dueAt && task.state !== 'done' && task.state !== 'closed' && (
                        <time dateTime={task.dueAt} data-ui-tooltip={urgency.label}>
                          {formatDayDividerLabel(new Date(task.dueAt))}{' '}
                          {formatUpdateClock(task.dueAt)}
                        </time>
                      )}
                    </span>
                    {progressPreview && (
                      <span className="goal-task-progress">{progressPreview}</span>
                    )}
                    {waiting && (
                      <span className="goal-task-dependency">
                        {t('desktop.goal.waitingOn')}
                        {task.blockedBy
                          .map(
                            (id) =>
                              tasks.find((item) => item.taskId === id)?.title ??
                              t('desktop.task.dependencies'),
                          )
                          .join('、')}
                      </span>
                    )}
                  </span>
                  <span
                    className="goal-row-assignee"
                    role="img"
                    aria-label={assigneeLabel(task.worker, agentName)}
                    data-ui-tooltip={assigneeLabel(task.worker, agentName)}
                  >
                    {task.worker === 'agent' ? <PetAvatar still /> : t('settings.activity.me')}
                  </span>
                  <span className="goal-task-row-chevron" aria-hidden="true">
                    <Icon name="chevron" />
                  </span>
                </button>
              </li>
            );
          })}
        </ul>
      )}
      {hasMore && onMore && (
        <button type="button" className="pill goal-detail-task-more" onClick={onMore}>
          {t('settings.refinement.loadMore')}
        </button>
      )}
      {onAdd && (
        <button type="button" className="goal-add-task" onClick={onAdd}>
          <Icon name="plus" />
          {t('desktop.task.add')}
        </button>
      )}
    </section>
  );
}

export function GoalTasks({
  readOnly,
  agentName,
  counts,
  tasks,
  actions,
  onChanged,
}: {
  readOnly: boolean;
  tasks: readonly Task[];
  actions: TaskActions;
  agentName: string;
  counts?: readonly import('@hi-harness/contracts').TaskGroupCount[] | undefined;
  onChanged(result?: import('./goal-task-editor.js').TaskSaveResult): void;
}) {
  const [editing, setEditing] = useState<Task | 'new'>();
  const [feedback, setFeedback] = useState('');
  function changed(result: import('./goal-task-editor.js').TaskSaveResult) {
    setFeedback(deliveryWarning(result) || t('desktop.goal.taskUpdated'));
    onChanged(result);
  }
  const ordered = orderedGoalTasks(tasks);
  const done = counts?.reduce((n, row) => n + (row.state === 'done' ? row.count : 0), 0);
  return (
    <section className="goal-detail-section" aria-label={t('desktop.task.title')}>
      <div className="goal-section-heading">
        <h3>{t('desktop.task.title')}</h3>
        <div className="goal-section-actions">
          {counts && (
            <span>
              {done} / {counts.reduce((n, row) => n + row.count, 0)}
              {t('desktop.task.completed')}
            </span>
          )}
          <button
            className="pill"
            type="button"
            disabled={readOnly || !!editing}
            onClick={() => {
              setEditing('new');
              setFeedback('');
            }}
          >
            {t('desktop.task.add')}
          </button>
        </div>
      </div>
      {!readOnly && editing && (
        <TaskEditor
          agentName={agentName}
          key={editing === 'new' ? 'new' : editing.taskId}
          task={editing === 'new' ? undefined : editing}
          tasks={tasks}
          actions={actions}
          onCancel={() => setEditing(undefined)}
          onSaved={(result) => {
            changed(result);
            setEditing(undefined);
          }}
        />
      )}
      <FeedbackToast>{feedback}</FeedbackToast>
      {!tasks.length && <p className="goal-detail-empty">{t('desktop.task.empty')}</p>}
      <ul className="goal-task-list">
        {ordered.map((task) => {
          const progressPreview = taskProgressPreview(task);
          const waiting = task.state === 'open' && task.blockedBy.length > 0;
          const urgency = taskUrgency(task);
          const meta = task.createdAt
            ? t('desktop.goal.createdAt', {
                time: String(
                  new Date(task.createdAt).toLocaleString(desktopLanguage(), {
                    year: 'numeric',
                    month: '2-digit',
                    day: '2-digit',
                    hour: '2-digit',
                    minute: '2-digit',
                    hour12: false,
                  }),
                ),
              })
            : '';
          return (
            <li key={task.taskId} className="goal-task tab-card">
              <details className="tab-card-hit">
                <summary className="goal-task-summary tab-card-hit">
                  <span className="goal-task-summary-content tab-card-body">
                    <span className="goal-task-heading">
                      <TaskStatusChip state={task.state} waiting={waiting} />
                      <Icon name="chevron" />
                    </span>
                    <span className="goal-task-title">
                      {urgency.label && (
                        <span
                          className={`task-urgency task-urgency-${urgency.tone}`}
                          data-ui-tooltip={urgency.label}
                          aria-label={urgency.label}
                          role="img"
                        />
                      )}
                      {task.title}
                    </span>
                    {progressPreview && (
                      <span className="goal-task-progress">{progressPreview}</span>
                    )}
                    {waiting && (
                      <span className="goal-task-dependency">
                        {t('desktop.goal.waitingOn')}
                        {task.blockedBy
                          .map(
                            (id) =>
                              tasks.find((item) => item.taskId === id)?.title ??
                              t('desktop.task.dependencies'),
                          )
                          .join('、')}
                      </span>
                    )}
                    {meta && (
                      <time className="goal-task-created" dateTime={task.createdAt}>
                        {meta}
                      </time>
                    )}
                  </span>
                </summary>
                <div className="goal-task-detail">
                  {task.state === 'awaiting_confirmation' && (
                    <TaskConfirmationPanel
                      readOnly={readOnly}
                      onExpired={() => {
                        setFeedback(t('desktop.task.replyExpired'));
                        onChanged();
                      }}
                      key={task.confirmation?.confirmationId}
                      task={task}
                      onResolved={(key) => {
                        setFeedback(t(key));
                        onChanged();
                      }}
                    />
                  )}
                  <h4>{t('desktop.task.description')}</h4>
                  <p>{task.description || t('desktop.goal.noDescription')}</p>
                  <h4>{t('desktop.task.criteria')}</h4>
                  <TaskConditions
                    readOnly={readOnly}
                    task={task}
                    actions={actions}
                    onSaved={changed}
                  />
                  <h4>{t('desktop.task.dependencies')}</h4>
                  {task.dependsOn.length ? (
                    <ul>
                      {task.dependsOn.map((id) => (
                        <li key={id}>
                          {tasks.find((item) => item.taskId === id)?.title ??
                            t('desktop.task.dependencies')}
                          {task.blockedBy.includes(id)
                            ? t('desktop.goal.dependencyIncomplete')
                            : t('desktop.goal.dependencyCompleted')}
                        </li>
                      ))}
                    </ul>
                  ) : (
                    <p>{t('desktop.goal.noDependencies')}</p>
                  )}
                  <button
                    type="button"
                    className="pill"
                    disabled={readOnly || !!editing || task.state === 'awaiting_confirmation'}
                    onClick={() => {
                      setEditing(task);
                      setFeedback('');
                    }}
                  >
                    {t('desktop.task.edit')}
                  </button>
                </div>
              </details>
            </li>
          );
        })}
      </ul>
    </section>
  );
}
