import { useEffect, type ReactNode } from 'react';
import type { Task } from '@hi-harness/contracts';
import { client } from '../../host/chat-client.js';
import { t } from '../../i18n/locale.js';
import type { ProgressFeedDelta } from './goal-updates.js';
import { Drawer, IconButton } from '../../ui/components.js';
import { TaskReview } from './task-review.js';
import { TaskHistory } from './task-progress-timeline.js';
import { WorkspaceTaskSheet, type WorkspaceDrafts } from './workspace-task-sheet.js';
import type { TaskSaveResult } from './goal-task-editor.js';

export function InboxTaskDetail({
  readOnly,
  task,
  tasks,
  agentName,
  drafts,
  compact,
  origin,
  confirmation,
  footer,
  footerRef,
  onClose,
  onSaved,
  onSelect,
  onComplete,
  onCompose,
  latestDelta,
}: {
  readOnly: boolean;
  task: Task;
  tasks: readonly Task[];
  agentName: string;
  drafts: WorkspaceDrafts;
  compact: boolean;
  origin: ReactNode;
  confirmation: ReactNode;
  footer: ReactNode;
  footerRef(node: HTMLDivElement | null): void;
  onClose(): void;
  onSaved(result: TaskSaveResult): void;
  onSelect(task: Task): void;
  onComplete(task: Task): void;
  onCompose(text: string, goalId: Task['goalId']): void;
  latestDelta?: ProgressFeedDelta | undefined;
}) {
  const goalId = task.goalId;
  const editable = !readOnly && !!goalId && task.state !== 'awaiting_confirmation';

  useEffect(() => {
    if (compact) return;
    function onKey(event: KeyboardEvent) {
      if (
        event.defaultPrevented ||
        event.isComposing ||
        document.querySelector(
          'dialog[open], [role="listbox"], [role="menu"], .task-revision-popover, .sheet-time-picker, .task-prerequisite-picker',
        )
      )
        return;
      const target = event.target instanceof Element ? event.target : null;
      if (event.key === 'Escape' && !target?.closest('.task-revision-editor')) {
        event.preventDefault();
        onClose();
      } else if (
        event.altKey &&
        event.key === 'ArrowLeft' &&
        !target?.closest('textarea,input,[contenteditable]')
      ) {
        event.preventDefault();
        onClose();
      }
    }
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [compact, onClose]);

  function layout(sheet: ReactNode, controls?: ReactNode, editing = false) {
    const content = (
      <>
        <div className="item-detail-scroll">
          {compact && editable && origin}
          {sheet}
          <TaskHistory task={task} latestDelta={latestDelta} />
        </div>
        <div className="item-footer" ref={footerRef}>
          {editing ? controls : footer}
        </div>
      </>
    );
    const label = t('desktop.items.details');
    const edit = !editing && controls;
    if (compact)
      return (
        <Drawer
          title={label}
          actions={edit}
          className="prd-dialog item-dialog"
          focusTitleOnOpen
          onClose={onClose}
        >
          {content}
        </Drawer>
      );
    return (
      <>
        <header>
          <h2 id="item-title" tabIndex={-1} aria-label={label}>
            {editable ? origin : label}
          </h2>
          {edit}
          <IconButton icon="close" label={t('desktop.chat.close')} onClick={onClose} />
        </header>
        {content}
      </>
    );
  }

  if (editable)
    return (
      <WorkspaceTaskSheet
        task={task}
        tasks={tasks}
        drafts={drafts}
        agentName={agentName}
        readOnly={false}
        actions={{
          create: (input) => client.createTask(goalId, input),
          update: (base, patch) => client.updateTask(goalId, base.taskId, patch, base.revision),
          remove: (base) => client.deleteTask(goalId, base.taskId, base.revision),
        }}
        onBack={onClose}
        onSaved={onSaved}
        onSelect={onSelect}
        onComplete={onComplete}
        onCompose={onCompose}
        renderLayout={layout}
      />
    );

  return layout(
    <TaskReview
      task={task}
      tasks={tasks}
      agentName={agentName}
      origin={origin}
      confirmation={confirmation}
    />,
  );
}
