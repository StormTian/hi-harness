import { FeedbackToast } from '../../ui/result-toast.js';
import { t } from '../../i18n/locale.js';
import { LoadingLabel } from '../../ui/loading.js';
import { useState } from 'react';
import type { Task, TaskTimeInput } from '@hi-harness/contracts';
import type { GoalEditResult, TaskPatchInput } from '@hi-harness/client-sdk';
import { Checkbox } from '@heroui/react/checkbox';
import { Input } from '@heroui/react/input';
import { TextArea } from '@heroui/react/textarea';
import { Label } from '@heroui/react/label';
import { UiSelect } from '../../ui/ui-select.js';
import { DateInput, TimeInput } from '../../ui/date-input.js';

export type TaskSaveResult = GoalEditResult<Task> | GoalEditResult<{ status: 'deleted' }>;
export interface TaskActions {
  create(input: {
    worker: Task['worker'];
    title: string;
    description: string;
    doneWhen: readonly string[];
    dependsOn: readonly string[];
    checkAt?: TaskTimeInput | null;
    dueAt?: TaskTimeInput | null;
  }): Promise<GoalEditResult<Task>>;
  update(task: Task, patch: TaskPatchInput): Promise<GoalEditResult<Task>>;
  remove(task: Task): Promise<GoalEditResult<{ status: 'deleted' }>>;
}
function taskTimeParts(iso: string | null): { date: string; time: string } {
  if (!iso) return { date: '', time: '' };
  const value = new Date(iso);
  const pad = (part: number) => String(part).padStart(2, '0');
  return {
    date: `${value.getFullYear()}-${pad(value.getMonth() + 1)}-${pad(value.getDate())}`,
    time: `${pad(value.getHours())}:${pad(value.getMinutes())}`,
  };
}
function failure(error: unknown) {
  const code = error instanceof Error ? error.message : '';
  if (code === 'conflict') return t('desktop.task.changed');
  if (code === 'invalid_dependency') return t('desktop.task.dependencyCycle');
  return t('desktop.task.updateUnconfirmed');
}
export function TaskEditor({
  task,
  tasks,
  actions,
  onSaved,
  onCancel,
}: {
  task: Task | undefined;
  tasks: readonly Task[];
  actions: TaskActions;
  onSaved(result: TaskSaveResult): void;
  onCancel(): void;
}) {
  const [title, setTitle] = useState(task?.title ?? '');
  const [description, setDescription] = useState(task?.description ?? '');
  const [criteria, setCriteria] = useState('');
  const [state, setState] = useState(task?.state ?? 'open');
  const [worker, setWorker] = useState<Task['worker'] | ''>(task?.worker ?? '');
  const [dependsOn, setDependsOn] = useState<string[]>([...(task?.dependsOn ?? [])]);
  const [checkAt, setCheckAt] = useState(taskTimeParts(task?.checkAt ?? null));
  const [dueAt, setDueAt] = useState(taskTimeParts(task?.dueAt ?? null));
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [deleting, setDeleting] = useState(false);
  async function submit(remove = false) {
    if (busy || error || !worker) return;
    setBusy(true);
    try {
      const result =
        remove && task
          ? await actions.remove(task)
          : task
            ? await actions.update(task, {
                worker,
                title: title.trim(),
                description: description.trim(),
                state,
                dependsOn,
                checkAt: checkAt.date
                  ? {
                      date: checkAt.date,
                      timezone: Intl.DateTimeFormat().resolvedOptions().timeZone,
                      ...(checkAt.time ? { time: checkAt.time } : {}),
                    }
                  : null,
                dueAt: dueAt.date
                  ? {
                      date: dueAt.date,
                      timezone: Intl.DateTimeFormat().resolvedOptions().timeZone,
                      ...(dueAt.time ? { time: dueAt.time } : {}),
                    }
                  : null,
              })
            : await actions.create({
                worker,
                title: title.trim(),
                description: description.trim(),
                dependsOn,
                doneWhen: criteria
                  .split('\n')
                  .map((x) => x.trim())
                  .filter(Boolean),
                checkAt: checkAt.date
                  ? {
                      date: checkAt.date,
                      timezone: Intl.DateTimeFormat().resolvedOptions().timeZone,
                      ...(checkAt.time ? { time: checkAt.time } : {}),
                    }
                  : null,
                dueAt: dueAt.date
                  ? {
                      date: dueAt.date,
                      timezone: Intl.DateTimeFormat().resolvedOptions().timeZone,
                      ...(dueAt.time ? { time: dueAt.time } : {}),
                    }
                  : null,
              });
      onSaved(result);
    } catch (cause) {
      setError(failure(cause));
    } finally {
      setBusy(false);
    }
  }
  return (
    <form
      className="goal-task-editor"
      onSubmit={(event) => {
        event.preventDefault();
        void submit();
      }}
    >
      <h4>{task ? t('desktop.task.edit') : t('desktop.task.add')}</h4>
      <label>
        {t('desktop.task.name')}
        <Input
          variant="secondary"
          fullWidth
          autoFocus
          value={title}
          disabled={busy}
          onChange={(event) => setTitle(event.target.value)}
        />
      </label>
      <UiSelect
        label={t('desktop.task.assignee')}
        placeholder={t('desktop.task.chooseAssignee')}
        required
        value={worker}
        options={[
          { value: 'human', label: t('desktop.task.assigneeHuman') },
          { value: 'agent', label: t('desktop.task.assigneeAgent') },
        ]}
        disabled={busy}
        onChange={(value) => setWorker(value as Task['worker'])}
      />
      <label>
        {t('desktop.task.description')}
        <TextArea
          variant="secondary"
          fullWidth
          rows={3}
          value={description}
          disabled={busy}
          onChange={(e) => setDescription(e.target.value)}
        />
      </label>
      <label>
        {t('desktop.task.reminderOptional')}
        <span className="goal-task-time">
          <DateInput
            value={checkAt.date}
            disabled={busy}
            onValueChange={(date) => setCheckAt({ ...checkAt, date })}
          />
          <TimeInput
            value={checkAt.time}
            disabled={busy}
            onValueChange={(time) => setCheckAt({ ...checkAt, time })}
          />
        </span>
      </label>
      <label>
        {t('desktop.task.dueOptional')}
        <span className="goal-task-time">
          <DateInput
            value={dueAt.date}
            disabled={busy}
            onValueChange={(date) => setDueAt({ ...dueAt, date })}
          />
          <TimeInput
            value={dueAt.time}
            disabled={busy}
            onValueChange={(time) => setDueAt({ ...dueAt, time })}
          />
        </span>
      </label>
      {!task && (
        <label>
          {t('desktop.task.criteriaOptional')}
          <TextArea
            variant="secondary"
            fullWidth
            rows={3}
            value={criteria}
            disabled={busy}
            onChange={(e) => setCriteria(e.target.value)}
          />
        </label>
      )}
      {task && (
        <UiSelect
          label={t('desktop.task.status')}
          value={state}
          disabled={busy || task.state === 'awaiting_confirmation'}
          options={[
            ...(task.state === 'awaiting_confirmation'
              ? [{ value: 'awaiting_confirmation', label: t('desktop.task.confirmUsingPanel') }]
              : []),
            {
              value: task.state === 'in_progress' ? 'in_progress' : 'open',
              label: t('desktop.task.todo'),
            },
            { value: 'done', label: t('desktop.task.completed') },
            { value: 'closed', label: t('desktop.task.closed') },
          ]}
          onChange={(value) => setState(value as Task['state'])}
        />
      )}
      <fieldset disabled={busy}>
        <legend>{t('desktop.task.dependencies')}</legend>
        {dependsOn
          .filter((id) => !tasks.some((candidate) => candidate.taskId === id))
          .map((id) => (
            <Checkbox
              key={id}
              isSelected
              isDisabled={busy}
              onChange={() => setDependsOn((current) => current.filter((value) => value !== id))}
            >
              <Checkbox.Content className="goal-task-dependency-choice">
                <Checkbox.Control>
                  <Checkbox.Indicator />
                </Checkbox.Control>
                <Label>{id}</Label>
              </Checkbox.Content>
            </Checkbox>
          ))}
        {tasks
          .filter((t) => t.taskId !== task?.taskId)
          .map((candidate) => (
            <Checkbox
              key={candidate.taskId}
              isSelected={dependsOn.includes(candidate.taskId)}
              isDisabled={busy}
              onChange={(selected) =>
                setDependsOn((current) =>
                  selected
                    ? [...current, candidate.taskId]
                    : current.filter((id) => id !== candidate.taskId),
                )
              }
            >
              <Checkbox.Content className="goal-task-dependency-choice">
                <Checkbox.Control>
                  <Checkbox.Indicator />
                </Checkbox.Control>
                <Label>{candidate.title}</Label>
              </Checkbox.Content>
            </Checkbox>
          ))}
      </fieldset>
      {error && <FeedbackToast tone="danger">{error}</FeedbackToast>}
      {deleting && <p className="goal-rule-error">{t('desktop.task.deletionEffect')}</p>}
      <div className="goal-rule-actions">
        {task && (
          <button
            type="button"
            className="pill goal-rule-delete"
            disabled={busy || !!error}
            onClick={() => (deleting ? void submit(true) : setDeleting(true))}
          >
            {deleting ? t('desktop.task.confirmDelete') : t('desktop.task.delete')}
          </button>
        )}
        <button type="button" className="pill" disabled={busy} onClick={onCancel}>
          {t('desktop.action.cancel')}
        </button>
        <button
          type="submit"
          className="pill primary"
          disabled={busy || !!error || !worker || !title.trim() || !description.trim()}
        >
          {busy ? (
            <LoadingLabel>{t('desktop.action.processing')}</LoadingLabel>
          ) : (
            t('desktop.action.save')
          )}
        </button>
      </div>
    </form>
  );
}

/** Each criteria edit uses the existing one-operation, revision-bound list contract. */
export function TaskConditions({
  task,
  actions,
  onSaved,
}: {
  task: Task;
  actions: TaskActions;
  onSaved(result: TaskSaveResult): void;
}) {
  const [edit, setEdit] = useState<{ number: number; text: string; task: Task }>();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [confirmDelete, setConfirmDelete] = useState(false);
  async function submit(remove = false) {
    if (!edit || busy || error) return;
    setBusy(true);
    try {
      const doneWhen = remove
        ? { remove: [edit.number] }
        : edit.number === 0
          ? { append: [edit.text.trim()] }
          : { replace: [{ number: edit.number, text: edit.text.trim() }] };
      onSaved(await actions.update(edit.task, { doneWhen }));
      setEdit(undefined);
    } catch (cause) {
      setError(failure(cause));
    } finally {
      setBusy(false);
    }
  }
  return (
    <>
      {task.doneWhen.length ? (
        <ul>
          {task.doneWhen.map((text, i) => (
            <li key={i}>
              <button
                type="button"
                className="goal-criterion"
                disabled={!!edit}
                onClick={() => {
                  setEdit({ number: i + 1, text, task });
                  setError('');
                  setConfirmDelete(false);
                }}
              >
                {text}
                <span>{t('desktop.action.edit')}</span>
              </button>
            </li>
          ))}
        </ul>
      ) : (
        <p>{t('desktop.task.unset')}</p>
      )}
      {!edit && (
        <button
          type="button"
          className="account-link"
          onClick={() => {
            setEdit({ number: 0, text: '', task });
            setError('');
            setConfirmDelete(false);
          }}
        >
          {t('desktop.task.addCriterion')}
        </button>
      )}
      {edit && (
        <form
          className="goal-task-editor"
          onSubmit={(e) => {
            e.preventDefault();
            void submit();
          }}
        >
          <label>
            {t('desktop.task.criteria')}
            <TextArea
              variant="secondary"
              fullWidth
              autoFocus
              rows={2}
              value={edit.text}
              disabled={busy}
              onChange={(e) => setEdit({ ...edit, text: e.target.value })}
            />
          </label>
          {error && <FeedbackToast tone="danger">{error}</FeedbackToast>}
          <div className="goal-rule-actions">
            {!!edit.number && (
              <button
                type="button"
                className="pill goal-rule-delete"
                disabled={busy || !!error}
                onClick={() => (confirmDelete ? void submit(true) : setConfirmDelete(true))}
              >
                {confirmDelete ? t('desktop.task.confirmDeletion') : t('desktop.action.delete')}
              </button>
            )}
            <button
              type="button"
              className="pill"
              disabled={busy}
              onClick={() => setEdit(undefined)}
            >
              {t('desktop.action.cancel')}
            </button>
            <button
              type="submit"
              className="pill primary"
              disabled={busy || !!error || !edit.text.trim()}
            >
              {t('desktop.action.save')}
            </button>
          </div>
        </form>
      )}
    </>
  );
}
