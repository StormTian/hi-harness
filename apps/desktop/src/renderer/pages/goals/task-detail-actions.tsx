import type { Task } from '@hi-harness/contracts';
import { t } from '../../i18n/locale.js';

export function TaskDetailActions({
  task,
  agentName,
  disabled,
  onCompose,
  onComplete,
}: {
  task: Task;
  agentName: string;
  disabled: boolean;
  onCompose(text: string, goalId: Task['goalId']): void;
  onComplete(task: Task): void;
}) {
  if (task.state !== 'open' && task.state !== 'in_progress') return null;
  return (
    <>
      {task.worker === 'human' && (
        <button
          type="button"
          className="pill"
          disabled={disabled}
          onClick={() =>
            onCompose(
              [t('desktop.items.assistanceDraft'), task.title, task.description, ...task.doneWhen]
                .filter(Boolean)
                .join('\n'),
              task.goalId,
            )
          }
        >
          {t('desktop.items.askForHelp', { name: agentName })}
        </button>
      )}
      <button
        type="button"
        className="pill primary sheet-save"
        disabled={disabled}
        onClick={() => onComplete(task)}
      >
        {t('desktop.items.complete')}
      </button>
    </>
  );
}
