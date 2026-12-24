import { findScrollParent } from '../../ui/scroll-loader.js';
import { deliveryWarning } from './goal-detail.js';
import { useCallback, useEffect, useId, useRef, useState } from 'react';
import type { GoalUpdateV2FeedItem, Task } from '@hi-harness/contracts';
import { client } from '../../host/chat-client.js';
import { t, useDesktopLanguage } from '../../i18n/locale.js';
import { Icon } from '../../ui/components.js';
import { LoadingLabel } from '../../ui/loading.js';
import { FeedbackToast } from '../../ui/result-toast.js';
import { UiEmptyState } from '../../ui/ui-empty-state.js';
import { TaskConfirmationPanel } from '../chat/cards/task-confirmation.js';
import type { TaskActions, TaskSaveResult } from './goal-task-editor.js';
import { WorkspaceTaskSheet, type WorkspaceDrafts } from './workspace-task-sheet.js';
import { TaskReview } from './task-review.js';
import { mergeUpdates } from './goal-updates-state.js';
import {
  GoalSourceIcon,
  isForbiddenError,
  isNotFoundError,
  ProgressUpdateCard,
  useProgressOverlays,
  type ProgressFeedDelta,
} from './goal-updates.js';
import './task-progress-timeline.css';

const PAGE_LIMIT = 20;

export function TaskHistory({
  task,
  latestDelta,
}: {
  task: Task;
  latestDelta?: ProgressFeedDelta | undefined;
}) {
  return (
    <section className="item-history">
      <h4>{t('desktop.items.updates')}</h4>
      <TaskProgressTimeline
        key={task.taskId}
        taskId={task.taskId}
        goalId={task.goalId ?? undefined}
        latestDelta={latestDelta}
        compact
      />
    </section>
  );
}

export function TaskProgressTimeline({
  compact = false,
  taskId,
  goalId,
  latestDelta,
}: {
  compact?: boolean;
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
        compact ? (
          <p className="task-timeline-status">{t('desktop.task.timelineEmpty')}</p>
        ) : (
          <UiEmptyState
            className="task-timeline-empty"
            title={t('desktop.task.timelineEmpty')}
            description={t('desktop.task.timelineEmptyDesc')}
            media={<Icon name="progress-feed" />}
          />
        )
      ) : (
        <>
          <ol className="task-timeline-list">
            {items.map((item) => (
              <li
                key={item.updateId}
                className="task-timeline-entry"
                data-update-id={item.updateId}
              >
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
  readOnly,
  task,
  tasks,
  goalTitle,
  agentName,
  actions,
  latestDelta,
  refreshError,
  onRetryRefresh,
  onChanged,
  onBack,
}: {
  readOnly: boolean;
  task: Task;
  tasks: readonly Task[];
  goalTitle: string;
  agentName: string;
  actions: TaskActions;
  latestDelta?: ProgressFeedDelta | undefined;
  refreshError?: string | undefined;
  onRetryRefresh(): void;
  onChanged(result?: TaskSaveResult): void;
  onBack(): void;
}) {
  useDesktopLanguage();
  const drafts = useRef<WorkspaceDrafts>(new Map());
  const [feedback, setFeedback] = useState('');
  const origin = (
    <span className="goal-task-inline-goal">
      <GoalSourceIcon />
      {goalTitle}
    </span>
  );
  return (
    <div className="goal-task-inline-detail workspace-item">
      <FeedbackToast>{feedback}</FeedbackToast>
      {refreshError && (
        <div className="task-timeline-error-state" role="alert">
          <p className="update-feed-error">{refreshError}</p>
          <button type="button" className="update-load-more-btn" onClick={onRetryRefresh}>
            {t('desktop.task.timelineRetry')}
          </button>
        </div>
      )}
      {task.state === 'awaiting_confirmation' ? (
        <TaskReview
          task={task}
          tasks={tasks}
          agentName={agentName}
          origin={origin}
          confirmation={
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
          }
        />
      ) : (
        <WorkspaceTaskSheet
          task={task}
          tasks={tasks}
          actions={actions}
          agentName={agentName}
          readOnly={readOnly}
          onBack={onBack}
          drafts={drafts.current}
          onSaved={(result) => {
            setFeedback(deliveryWarning(result) || t('desktop.goal.taskUpdated'));
            onChanged(result);
          }}
          renderLayout={(sheet, controls) => (
            <>
              <div className="goal-task-inline-meta">
                {origin}
                {controls}
              </div>
              {sheet}
            </>
          )}
        />
      )}
      <TaskHistory task={task} latestDelta={latestDelta} />
    </div>
  );
}
