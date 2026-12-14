import { useCallback, useEffect, useId, useRef, useState } from 'react';
import type { GoalUpdateV2FeedItem, Task } from '@hi-harness/contracts';
import { client } from '../../host/chat-client.js';
import { desktopLanguage, t, useDesktopLanguage } from '../../i18n/locale.js';
import { Icon } from '../../ui/components.js';
import { LoadingLabel } from '../../ui/loading.js';
import { FeedbackToast } from '../../ui/result-toast.js';
import { UiEmptyState } from '../../ui/ui-empty-state.js';
import { TaskConfirmationPanel } from '../chat/cards/task-confirmation.js';
import {
  TaskConditions,
  TaskEditor,
  type TaskActions,
  type TaskSaveResult,
} from './goal-task-editor.js';
import { mergeUpdates } from './goal-updates-state.js';
import {
  findScrollParent,
  GoalSourceIcon,
  groupUpdatesByLocalDay,
  isForbiddenError,
  isNotFoundError,
  ProgressUpdateCard,
  useProgressOverlays,
  type ProgressFeedDelta,
} from './goal-updates.js';
import { TaskStatusChip } from './task-status-chip.js';
import { taskUrgency } from './task-time.js';
import './task-progress-timeline.css';

const PAGE_LIMIT = 20;

function isEditableElement(target: EventTarget | null): boolean {
  if (!(target instanceof HTMLElement)) return false;
  if (target.isContentEditable) return true;
  const tag = target.tagName;
  return tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT';
}

export function TaskProgressTimeline({
  taskId,
  goalId,
  latestDelta,
}: {
  taskId: string;
  goalId?: string | undefined;
  latestDelta?: ProgressFeedDelta | undefined;
}) {
  useDesktopLanguage();
  const [items, setItems] = useState<GoalUpdateV2FeedItem[]>([]);
  const [cursor, setCursor] = useState<string>();
  const [loading, setLoading] = useState(true);
  const [loadingMore, setLoadingMore] = useState(false);
  const [error, setError] = useState<{ message: string; retryable: boolean } | null>(null);
  const [moreError, setMoreError] = useState('');
  const [hasLoadedOlder, setHasLoadedOlder] = useState(false);
  const [reloadTick, setReloadTick] = useState(0);

  const rootRef = useRef<HTMLDivElement>(null);
  const morePendingRef = useRef(false);
  const requestSeqRef = useRef(0);
  const lastRequestedCursorRef = useRef<string | undefined>(undefined);
  const prevScrollTopRef = useRef(0);
  const lastAppliedDeltaSeqRef = useRef(0);
  const timeId = useId();

  const { openUpdate, openAttachmentFromCard, overlays } = useProgressOverlays({});

  // Load this Task's published progress on demand (no eager prefetch across tasks, no extra polling).
  useEffect(() => {
    const seq = ++requestSeqRef.current;
    let active = true;
    morePendingRef.current = false;
    lastRequestedCursorRef.current = undefined;
    lastAppliedDeltaSeqRef.current = latestDelta?.seq ?? 0;
    setItems([]);
    setCursor(undefined);
    setLoading(true);
    setLoadingMore(false);
    setError(null);
    setMoreError('');
    setHasLoadedOlder(false);

    void client.taskProgress(taskId, undefined, PAGE_LIMIT, goalId).then(
      (page) => {
        if (!active || requestSeqRef.current !== seq) return;
        setItems((current) => mergeUpdates(current, page.items));
        setCursor(page.nextCursor);
        setLoading(false);
      },
      (err) => {
        if (!active || requestSeqRef.current !== seq) return;
        if (isNotFoundError(err)) {
          setError({ message: t('desktop.task.timelineUnsupported'), retryable: false });
        } else if (isForbiddenError(err)) {
          setError({ message: t('desktop.task.timelineForbidden'), retryable: false });
        } else {
          setError({ message: t('desktop.task.timelineLoadFailed'), retryable: true });
        }
        setLoading(false);
      },
    );

    return () => {
      active = false;
    };
  }, [taskId, goalId, reloadTick]);

  // Incrementally merge newly published items for this Task without resetting loaded pages or scroll.
  useEffect(() => {
    if (!latestDelta || latestDelta.seq <= lastAppliedDeltaSeqRef.current) return;
    lastAppliedDeltaSeqRef.current = latestDelta.seq;
    if (error) return;
    const matching = latestDelta.items.filter(
      (item) => item.taskId === taskId && (!goalId || item.goalId === goalId),
    );
    if (matching.length === 0) return;
    setItems((current) => mergeUpdates(current, matching));
  }, [latestDelta, taskId, goalId, error]);

  const loadMore = useCallback(async () => {
    if (morePendingRef.current || !cursor) return;
    const seq = requestSeqRef.current;
    morePendingRef.current = true;
    setLoadingMore(true);
    setMoreError('');
    try {
      const page = await client.taskProgress(taskId, cursor, PAGE_LIMIT, goalId);
      if (requestSeqRef.current !== seq) return;
      setHasLoadedOlder(true);
      setItems((current) => mergeUpdates(current, page.items));
      setCursor(page.nextCursor);
      setMoreError('');
    } catch {
      if (requestSeqRef.current !== seq) return;
      setMoreError(t('desktop.goal.olderUpdatesFailed'));
    } finally {
      if (requestSeqRef.current === seq) {
        morePendingRef.current = false;
        setLoadingMore(false);
      }
    }
  }, [cursor, taskId, goalId]);

  useEffect(() => {
    const scroller = findScrollParent(rootRef.current);
    const readScroll = () => {
      if (scroller === window) {
        return {
          scrollTop: window.scrollY,
          clientHeight: window.innerHeight,
          scrollHeight: document.documentElement.scrollHeight,
        };
      }
      const el = scroller as HTMLElement;
      return {
        scrollTop: el.scrollTop,
        clientHeight: el.clientHeight,
        scrollHeight: el.scrollHeight,
      };
    };
    prevScrollTopRef.current = readScroll().scrollTop;
    const onScroll = () => {
      const { scrollTop, clientHeight, scrollHeight } = readScroll();
      const scrollingDown = scrollTop > prevScrollTopRef.current;
      prevScrollTopRef.current = scrollTop;
      if (!cursor || loading || loadingMore || moreError) return;
      if (!scrollingDown || scrollTop <= 40) return;
      if (scrollHeight <= clientHeight + 48) return;
      if (scrollHeight - (scrollTop + clientHeight) > 160) return;
      if (lastRequestedCursorRef.current === cursor) return;
      lastRequestedCursorRef.current = cursor;
      setHasLoadedOlder(true);
      void loadMore();
    };
    scroller.addEventListener('scroll', onScroll, { passive: true });
    return () => scroller.removeEventListener('scroll', onScroll);
  }, [cursor, loading, loadingMore, moreError, loadMore]);

  const handleLoadMoreClick = () => {
    if (!cursor || loadingMore) return;
    lastRequestedCursorRef.current = undefined;
    setHasLoadedOlder(true);
    void loadMore();
  };

  const dayGroups = groupUpdatesByLocalDay(items);

  return (
    <div ref={rootRef} className="task-timeline-body" data-task-timeline-id={taskId}>
      {loading ? (
        <p role="status" className="task-timeline-status">
          <LoadingLabel>{t('desktop.goal.updatesLoading')}</LoadingLabel>
        </p>
      ) : error && items.length === 0 ? (
        <div className="task-timeline-error-state" role={error.retryable ? 'alert' : 'status'}>
          <p className={error.retryable ? 'update-feed-error' : 'goal-legacy-note'}>
            {error.message}
          </p>
          {error.retryable && (
            <button
              type="button"
              className="update-load-more-btn"
              onClick={() => setReloadTick((n) => n + 1)}
            >
              {t('desktop.task.timelineRetry')}
            </button>
          )}
        </div>
      ) : items.length === 0 && !cursor ? (
        <UiEmptyState
          className="task-timeline-empty"
          title={t('desktop.task.timelineEmpty')}
          description={t('desktop.task.timelineEmptyDesc')}
          media={<Icon name="progress-feed" />}
        />
      ) : (
        <>
          <div className="task-timeline-days">
            {dayGroups.map((group) => (
              <section
                className="task-timeline-day"
                key={group.dayKey}
                data-day-key={group.dayKey}
                aria-label={group.label}
              >
                <div className="update-day-divider task-timeline-day-divider">
                  <span>{group.label}</span>
                </div>
                <ol className="task-timeline-list">
                  {group.items.map((item) => (
                    <li
                      key={item.updateId}
                      className={`task-timeline-entry is-${item.kind}`}
                      data-update-id={item.updateId}
                    >
                      <span className="task-timeline-rail-col" aria-hidden="true">
                        <span className={`task-timeline-node is-${item.kind}`} />
                      </span>
                      <ProgressUpdateCard
                        item={item}
                        timeId={timeId}
                        variant="task"
                        onOpenUpdate={openUpdate}
                        onOpenAttachment={openAttachmentFromCard}
                      />
                    </li>
                  ))}
                </ol>
              </section>
            ))}
          </div>

          {cursor ? (
            <div className="update-feed-footer">
              {moreError && (
                <p className="update-feed-error" role="alert">
                  {moreError}
                </p>
              )}
              <button
                type="button"
                className="update-load-more-btn"
                disabled={loadingMore}
                onClick={handleLoadMoreClick}
              >
                {loadingMore ? (
                  <LoadingLabel>{t('desktop.action.loading')}</LoadingLabel>
                ) : moreError ? (
                  t('desktop.goal.retryOlder')
                ) : (
                  t('desktop.goal.loadOlder')
                )}
              </button>
            </div>
          ) : hasLoadedOlder ? (
            <div className="update-feed-footer">
              <span className="update-feed-end">{t('desktop.goal.allUpdatesShown')}</span>
            </div>
          ) : null}
        </>
      )}
      {overlays}
    </div>
  );
}

export function GoalTaskDetailPanel({
  task,
  tasks,
  goalTitle,
  actions,
  latestDelta,
  refreshError,
  onRetryRefresh,
  onChanged,
  onBack,
}: {
  task: Task;
  tasks: readonly Task[];
  goalTitle: string;
  actions: TaskActions;
  latestDelta?: ProgressFeedDelta | undefined;
  refreshError?: string | undefined;
  onRetryRefresh?: (() => void) | undefined;
  onChanged(result?: TaskSaveResult): void;
  onBack(): void;
}) {
  useDesktopLanguage();
  // A draft must keep the revision it was opened against, even when polling replaces the task.
  const [editing, setEditing] = useState<Task>();
  const [feedback, setFeedback] = useState('');

  useEffect(() => {
    setEditing(undefined);
    setFeedback('');
  }, [task.taskId]);

  // Keyboard navigation inside Layer 2:
  // - Escape while editing (when no dropdown/nested dialog is open) cancels inline editor instead of jumping to Layer 1.
  // - Alt+ArrowLeft returns to Goal Layer 1 only when focus is NOT in an editable input/textarea/select.
  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      const openDialogs = document.querySelectorAll('dialog[open]');
      if (openDialogs.length > 1) return;
      if (editing) {
        if (event.key === 'Escape') {
          if (
            document.querySelector(
              '[role="listbox"], [data-slot="popover"][data-open="true"], [data-slot="menu"]',
            )
          ) {
            return;
          }
          event.preventDefault();
          event.stopPropagation();
          setEditing(undefined);
        }
        return;
      }
      if (event.altKey && !event.metaKey && !event.ctrlKey && event.key === 'ArrowLeft') {
        if (isEditableElement(event.target)) return;
        event.preventDefault();
        onBack();
      }
    };
    window.addEventListener('keydown', onKeyDown, true);
    return () => window.removeEventListener('keydown', onKeyDown, true);
  }, [editing, onBack]);

  const waiting = task.state === 'open' && task.blockedBy.length > 0;
  const urgency = taskUrgency(task);
  const createdMeta = task.createdAt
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

  function handleSaved(result?: TaskSaveResult) {
    setFeedback(t('desktop.goal.taskUpdated'));
    onChanged(result);
    if (result && 'status' in result && result.status === 'deleted') {
      onBack();
    }
  }

  return (
    <div className="goal-task-inline-detail" data-task-detail-id={task.taskId}>
      <div className="goal-task-inline-meta">
        <div className="goal-task-inline-badges">
          <TaskStatusChip state={task.state} waiting={waiting} />
          {urgency.label && (
            <span className="goal-task-inline-urgency">
              <span className={`task-urgency task-urgency-${urgency.tone}`} aria-hidden="true" />
              {urgency.label}
            </span>
          )}
          <span className="goal-task-inline-goal">
            <GoalSourceIcon />
            <span>{goalTitle}</span>
          </span>
        </div>
        <button
          type="button"
          className="pill"
          disabled={!!editing}
          onClick={() => {
            setEditing(task);
            setFeedback('');
          }}
        >
          {t('desktop.task.edit')}
        </button>
      </div>

      {createdMeta && (
        <time className="goal-task-inline-created" dateTime={task.createdAt}>
          {createdMeta}
        </time>
      )}

      {editing && (
        <TaskEditor
          key={editing.taskId}
          task={editing}
          tasks={tasks}
          actions={actions}
          onCancel={() => setEditing(undefined)}
          onSaved={(result) => {
            setEditing(undefined);
            handleSaved(result);
          }}
        />
      )}

      <FeedbackToast>{feedback}</FeedbackToast>
      {refreshError && (
        <div className="task-timeline-error-state" role="alert">
          <p className="update-feed-error">{refreshError}</p>
          {onRetryRefresh && (
            <button type="button" className="update-load-more-btn" onClick={onRetryRefresh}>
              {t('desktop.task.timelineRetry')}
            </button>
          )}
        </div>
      )}

      <section className="goal-task-definition" aria-label={t('desktop.task.description')}>
        {task.state === 'awaiting_confirmation' && (
          <TaskConfirmationPanel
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
        <TaskConditions task={task} actions={actions} onSaved={handleSaved} />
        <h4>{t('desktop.task.dependencies')}</h4>
        {task.dependsOn.length ? (
          <ul>
            {task.dependsOn.map((id) => (
              <li key={id}>
                {tasks.find((item) => item.taskId === id)?.title ?? t('desktop.task.dependencies')}
                {task.blockedBy.includes(id)
                  ? t('desktop.goal.dependencyIncomplete')
                  : t('desktop.goal.dependencyCompleted')}
              </li>
            ))}
          </ul>
        ) : (
          <p>{t('desktop.goal.noDependencies')}</p>
        )}
      </section>

      <section className="goal-task-history-section" aria-label={t('desktop.task.relatedUpdates')}>
        <div className="goal-section-heading">
          <h3>{t('desktop.task.relatedUpdates')}</h3>
        </div>
        <TaskProgressTimeline
          key={task.taskId}
          taskId={task.taskId}
          goalId={task.goalId ?? undefined}
          latestDelta={latestDelta}
        />
      </section>
    </div>
  );
}
