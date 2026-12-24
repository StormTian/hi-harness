import type { ReactNode } from 'react';
import type { Task } from '@hi-harness/contracts';
import { t } from '../../i18n/locale.js';
import { Icon } from '../../ui/components.js';
import { formatDayDividerLabel, formatUpdateClock } from './goal-updates.js';
import { taskStatusLabel } from './task-status.js';
import { MessageMarkdown } from '../chat/messages/message-markdown.js';
import { PetAvatar } from '../pets/pet-avatar.js';

export function TaskDeadline({ task, detail }: { task: Task; detail?: boolean }) {
  const at = task.dueAt ?? task.checkAt;
  if (!at) return null;
  return (
    <time className="item-deadline" dateTime={at}>
      {detail && <Icon name="calendar" />}
      {t(task.dueAt ? 'desktop.items.dueAt' : 'desktop.items.remindAt', {
        time: formatDayDividerLabel(new Date(at)) + ' ' + formatUpdateClock(at),
      })}
    </time>
  );
}

export function TaskReview({
  task,
  tasks,
  agentName,
  origin,
  confirmation,
}: {
  task: Task;
  tasks: readonly Task[];
  agentName: string;
  origin?: ReactNode;
  confirmation: ReactNode;
}) {
  const related = task.dependsOn.map(
    (id) =>
      tasks.find((row) => row.taskId === id)?.title ??
      (task.blockedBy.includes(id)
        ? t('desktop.goal.dependencyIncomplete')
        : t('desktop.goal.dependencyCompleted')),
  );
  return (
    <section className="item-readonly" data-task-detail-id={task.taskId}>
      <h3>{task.title}</h3>
      {origin}
      <div className="item-task-meta" data-state={task.state}>
        <strong>{taskStatusLabel(task.state)}</strong>
        <span>
          {task.worker === 'agent' ? (
            <>
              <PetAvatar still />
              {agentName}
            </>
          ) : (
            <>
              <Icon name="person" />
              {t('settings.activity.me')}
            </>
          )}
        </span>
        {(task.dueAt || task.checkAt) && <TaskDeadline task={task} detail />}
      </div>
      {confirmation}
      {task.description && task.description !== task.confirmation?.context && (
        <>
          <h4>{t('desktop.task.sheetDescription')}</h4>
          <MessageMarkdown text={task.description} />
        </>
      )}
      {task.checkAt && task.dueAt && (
        <p>
          {t('desktop.items.remindAt', {
            time:
              formatDayDividerLabel(new Date(task.checkAt)) + ' ' + formatUpdateClock(task.checkAt),
          })}
        </p>
      )}
      {task.doneWhen.length > 0 && (
        <>
          <h4>{t('desktop.task.criteria')}</h4>
          {task.doneWhen.map((text, index) => (
            <div className="task-criteria-line" key={index}>
              <span>{String(index + 1).padStart(2, '0')}</span>
              <MessageMarkdown text={text} />
            </div>
          ))}
        </>
      )}
      {related.length > 0 && (
        <>
          <h4>{t('desktop.task.dependencies')}</h4>
          {related.map((title, index) => (
            <p key={task.dependsOn[index]}>{title}</p>
          ))}
        </>
      )}
    </section>
  );
}
