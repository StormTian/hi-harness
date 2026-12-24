import { useState, useRef, useCallback } from 'react';
import * as Popover from '@radix-ui/react-popover';
import { Checkbox } from '@heroui/react/checkbox';
import { Label } from '@heroui/react/label';
import type { Task } from '@hi-harness/contracts';
import { Icon } from '../../ui/components.js';
import { client } from '../../host/chat-client.js';
import { t } from '../../i18n/locale.js';
import { useGoalPages } from './goal-pages.js';
import { TaskStatusChip } from './task-status-chip.js';
import './task-dependencies.css';

export function TaskDependencies({
  tasks,
  task,
  selected,
  compact,
  disabled,
  onChange,
}: {
  tasks: readonly Task[];
  task: Task | undefined;
  selected: readonly string[];
  compact?: boolean;
  disabled: boolean;
  onChange(ids: string[]): void;
}) {
  const [draft, setDraft] = useState<string[]>();
  const trigger = useRef<HTMLButtonElement>(null);
  const goalId = task?.goalId ?? tasks[0]?.goalId;
  const read = useCallback((cursor?: string) => client.tasks(goalId!, cursor, 30), [goalId]);
  const page = useGoalPages(read, undefined, Boolean(goalId && draft));
  const candidates = new Map(
    [...tasks, ...page.items]
      .filter((row) => row.taskId !== task?.taskId && row.goalId === goalId)
      .map((row) => [row.taskId, row]),
  );
  const ids = [...new Set([...candidates.keys(), ...selected])];
  return (
    <div className="task-prerequisites">
      <span>{t('desktop.task.dependencies')}</span>
      <Popover.Root
        open={draft !== undefined}
        onOpenChange={(open) => setDraft(open ? [...selected] : undefined)}
      >
        <Popover.Trigger asChild>
          <button
            ref={trigger}
            type="button"
            aria-label={t('desktop.task.dependencies')}
            disabled={disabled}
            className="prerequisite-trigger"
          >
            <span>
              {selected.length
                ? selected.map((id) => {
                    const candidate = candidates.get(id);
                    return (
                      <span key={id} className="prerequisite-row" data-state={candidate?.state}>
                        <span>{candidate?.title ?? t('desktop.task.unavailableDependency')}</span>
                        {candidate && <TaskStatusChip state={candidate.state} />}
                      </span>
                    );
                  })
                : t(compact ? 'desktop.task.selectTasks' : 'desktop.goal.noDependencies')}
            </span>
            <Icon name="chevron" />
          </button>
        </Popover.Trigger>
        <Popover.Portal container={trigger.current?.closest('dialog')}>
          <Popover.Content
            className="task-prerequisite-picker"
            align="start"
            sideOffset={6}
            collisionPadding={12}
            aria-label={t('desktop.task.dependencies')}
          >
            <p>{t('desktop.task.dependencyHint')}</p>
            <div className="prerequisite-options">
              {ids.map((id) => {
                const candidate = candidates.get(id);
                return (
                  <Checkbox
                    key={id}
                    isSelected={draft?.includes(id) ?? false}
                    onChange={(checked) =>
                      setDraft(
                        (current) =>
                          current &&
                          (checked ? [...current, id] : current.filter((value) => value !== id)),
                      )
                    }
                  >
                    <Checkbox.Content className="prerequisite-row" data-state={candidate?.state}>
                      <Checkbox.Control>
                        <Checkbox.Indicator />
                      </Checkbox.Control>
                      <Label>{candidate?.title ?? t('desktop.task.unavailableDependency')}</Label>
                      {candidate && <TaskStatusChip state={candidate.state} />}
                    </Checkbox.Content>
                  </Checkbox>
                );
              })}
              {!ids.length && !page.failed && (
                <p>{t(goalId && page.loading ? 'desktop.action.loading' : 'desktop.task.empty')}</p>
              )}
              {page.failed ? (
                <button type="button" className="pill" onClick={page.reload}>
                  {t('desktop.items.reload')}
                </button>
              ) : (
                page.cursor && (
                  <button type="button" className="pill" onClick={page.more}>
                    {t('settings.refinement.loadMore')}
                  </button>
                )
              )}
            </div>
            <footer>
              <Popover.Close asChild>
                <button type="button" className="pill">
                  {t('desktop.action.cancel')}
                </button>
              </Popover.Close>
              <button
                type="button"
                className="pill primary"
                onClick={() => {
                  if (draft) onChange(draft);
                  setDraft(undefined);
                }}
              >
                {t('desktop.task.applyDependencies')}
              </button>
            </footer>
          </Popover.Content>
        </Popover.Portal>
      </Popover.Root>
    </div>
  );
}
