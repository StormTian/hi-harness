import { TaskDetailActions } from './task-detail-actions.js';
import type { ProgressFeedDelta } from './goal-updates.js';
import { useVisibleReceipts } from '../../host/use-visible-receipts.js';
import { FeedbackToast } from '../../ui/result-toast.js';
import { OverlayPresence } from '../../ui/overlay-presence.js';
import { desktopIdentity } from '../../host/account-client.js';
import { companionContextBridge } from '../../host/desktop-bridge.js';
import { t } from '../../i18n/locale.js';
import { TaskDeadline } from './task-review.js';
import type { MessageKey } from '../../i18n/locale-messages.js';
import { LoadingLabel } from '../../ui/loading.js';
import { ScrollLoader } from '../../ui/scroll-loader.js';
import {
  type ReactNode,
  useMemo,
  useLayoutEffect,
  useCallback,
  useEffect,
  useRef,
  useState,
} from 'react';
import type { GoalSummary, Task } from '@hi-harness/contracts';
import { Checkbox } from '@heroui/react/checkbox';
import { ToggleButton } from '@heroui/react/toggle-button';
import { ToggleButtonGroup } from '@heroui/react/toggle-button-group';
import { useGoalPages } from './goal-pages.js';
import { client } from '../../host/chat-client.js';
import { Icon } from '../../ui/components.js';
import type { WorkspaceDrafts } from './workspace-task-sheet.js';
import { InboxTaskDetail } from './inbox-task-detail.js';
import {
  assigneeLabel,
  canEditGoal,
  itemSections,
  matchesTaskFilter,
  taskStatusLabel,
  taskFilters,
  type TaskFilter,
} from './task-status.js';
import { TaskConfirmationPanel, type ReplyState } from '../chat/cards/task-confirmation.js';
import { CompleteItems } from './complete-items.js';
import './items-page.css';

function useStatusPage(
  state: Task['state'],
  filter: TaskFilter,
  version: string | undefined,
  enabled: boolean,
) {
  const read = useCallback(
    (cursor?: string) => client.allTasks(cursor, 20, filter, { state }),
    [filter, state],
  );
  return useGoalPages(read, version, enabled);
}

function statusHeading(state: Task['state']) {
  return state === 'awaiting_confirmation' ? t('desktop.items.awaiting') : taskStatusLabel(state);
}

export function ItemsPage({
  agentName,
  versions,
  goals,
  scopeKey,
  onOpenGoal,
  goalDetailOpen,
  goalDetailError,
  onCompose,
  latestDelta,
  active,
}: {
  agentName: string;
  goals: readonly GoalSummary[];
  versions?: { goalsVersion: string; tasksVersion: string } | undefined;
  scopeKey: string;
  onOpenGoal(goalId: string): void;
  goalDetailOpen: boolean;
  goalDetailError: string;
  onCompose(text: string, goalId: Task['goalId']): void;
  latestDelta?: ProgressFeedDelta | undefined;
  active: boolean;
}) {
  const [replies, setReplies] = useState<Record<string, ReplyState>>({});
  const [footer, setFooter] = useState<HTMLDivElement | null>(null);
  const [compact, setCompact] = useState(() => window.matchMedia('(max-width: 850px)').matches);
  useEffect(() => {
    const media = window.matchMedia('(max-width: 850px)');
    const update = () => setCompact(media.matches);
    media.addEventListener('change', update);
    return () => media.removeEventListener('change', update);
  }, []);
  const opener = useRef<HTMLButtonElement>(null);
  const savedScroll = useRef<number | undefined>(undefined);
  const returnPosition = useRef<
    { scroll: number; taskId: string; detail: boolean; detailScroll: number } | undefined
  >(undefined);
  // Only read the cache on mount. Editing a field need not re-render the whole list.
  const [drafts] = useState<WorkspaceDrafts>(() => new Map());
  const [selectedId, setSelectedId] = useState<string>();
  const [completing, setCompleting] = useState<readonly Task[]>();
  const [filter, setFilter] = useState<TaskFilter>('needs_me');
  const [checkedIds, setCheckedIds] = useState(() => new Set<string>());
  const [currentGroup, setCurrentGroup] = useState<Task['state']>();
  const [notice, setNotice] = useState<{ key: MessageKey; count?: number }>();
  const [savingIds, setSavingIds] = useState<readonly string[]>([]);
  const save = useRef({ active: false });
  const itemsBody = useRef<HTMLDivElement>(null);
  const activeFilterButton = useRef<HTMLButtonElement>(null);
  const visible = active && !goalDetailOpen;
  const reading = visible && savingIds.length === 0;
  const readTask = useVisibleReceipts(scopeKey, reading, { kind: 'todo' });
  const readCounts = useCallback(() => client.taskCounts(), [scopeKey]);
  const totals = useGoalPages(readCounts, versions?.tasksVersion, active);
  const choices = itemSections(filter, totals.failed ? undefined : totals.items);
  function enabled(state: Task['state']) {
    return (
      reading && !totals.loading && choices.some((item) => item.state === state && item.count !== 0)
    );
  }
  const version = versions?.tasksVersion;
  const pages = {
    awaiting_confirmation: useStatusPage(
      'awaiting_confirmation',
      filter,
      version,
      enabled('awaiting_confirmation'),
    ),
    open: useStatusPage('open', filter, version, enabled('open')),
    in_progress: useStatusPage('in_progress', filter, version, enabled('in_progress')),
    done: useStatusPage('done', filter, version, enabled('done')),
    closed: useStatusPage('closed', filter, version, enabled('closed')),
  };
  const { awaiting_confirmation: pending, open, in_progress: running, done, closed } = pages;
  const allItems = useMemo(() => {
    const states = itemSections(filter, totals.failed ? undefined : totals.items);
    const rows = {
      awaiting_confirmation: pending.items,
      open: open.items,
      in_progress: running.items,
      done: done.items,
      closed: closed.items,
    };
    return states.flatMap(({ state, count }) =>
      count === 0
        ? []
        : rows[state].filter((item) => item.state === state && matchesTaskFilter(item, filter)),
    );
  }, [
    filter,
    totals.items,
    totals.failed,
    pending.items,
    open.items,
    running.items,
    done.items,
    closed.items,
  ]);
  const section = choices.find((item) => item.state === currentGroup)?.state ?? choices[0]!.state;

  function jumpTo(state: Task['state']) {
    const pane = itemsBody.current;
    const target = pane?.querySelector<HTMLElement>('[data-group="' + state + '"]');
    if (!target || !pane) return;
    pane.scrollTop += target.getBoundingClientRect().top - pane.getBoundingClientRect().top;
    setCurrentGroup(state);
    target.focus({ preventScroll: true });
  }
  function followScroll(pane: HTMLElement) {
    const top = pane.getBoundingClientRect().top;
    const groups = pane.querySelectorAll<HTMLElement>('[data-group]');
    let current = groups[0];
    for (const group of groups) {
      if (group.getBoundingClientRect().top > top + 6) break;
      current = group;
    }
    if (pane.scrollTop > 1 && pane.scrollHeight - pane.scrollTop - pane.clientHeight < 2)
      current = groups[groups.length - 1];
    const state = current?.dataset.group as Task['state'] | undefined;
    if (section !== state) setCurrentGroup(state);
  }
  useLayoutEffect(() => {
    const activeLink = itemsBody.current?.parentElement?.querySelector<HTMLElement>(
      '.items-states [aria-current]',
    );
    activeLink?.scrollIntoView({ block: 'nearest', inline: 'nearest' });
  }, [section]);
  function resetSelection() {
    savedScroll.current = undefined;
    setSelectedId(undefined);
    setCheckedIds(new Set());
    itemsBody.current?.scrollTo(0, 0);
    setCurrentGroup(undefined);
  }
  const [linkedGoals, setLinkedGoals] = useState<
    Record<string, Pick<GoalSummary, 'title' | 'state'>>
  >({});
  function linkedGoal(id: string) {
    return goals.find((goal) => goal.goalId === id) ?? linkedGoals[id];
  }
  function canEdit(item: Task) {
    if (!item.goalId) return true;
    const state = linkedGoal(item.goalId)?.state;
    return canEditGoal(state);
  }
  function canMarkDone(item: Task) {
    return (
      item.worker === 'human' &&
      (item.state === 'open' || item.state === 'in_progress') &&
      canEdit(item)
    );
  }
  useEffect(() => {
    let live = true;
    if (!active) return;
    const ids = [
      ...new Set(
        allItems
          .map((t) => t.goalId)
          .filter((id): id is string => !!id && !goals.some((g) => g.goalId === id)),
      ),
    ];
    void Promise.allSettled(
      ids.map(async (id) => {
        const { title, state } = await client.goal(id);
        return [id, { title, state }] as const;
      }),
    ).then((results) => {
      if (live)
        setLinkedGoals(
          Object.fromEntries(results.flatMap((r) => (r.status === 'fulfilled' ? [r.value] : []))),
        );
    });
    return () => {
      live = false;
    };
  }, [allItems, goals, versions?.goalsVersion, active]);
  useEffect(() => {
    setSelectedId(undefined);
    setCheckedIds(new Set());
    setCurrentGroup(undefined);
    setNotice(undefined);
  }, [scopeKey]);

  const actionable = allItems.filter(canMarkDone);
  const checked = actionable.filter((item) => checkedIds.has(item.taskId));
  const [selectedDetail, setSelectedDetail] = useState<Task>();
  const currentSelection = useRef(selectedId);
  useLayoutEffect(() => {
    currentSelection.current = selectedId;
  }, [selectedId]);
  useEffect(() => {
    if (!active || !selectedId) return;
    let live = true;
    void client
      .task(selectedId)
      .then((task) => {
        if (live) {
          setSelectedDetail((current) =>
            current?.taskId === task.taskId && current.revision > task.revision ? current : task,
          );
        }
      })
      .catch((error) => {
        if (live && /not_found|404/.test(String(error))) setSelectedId(undefined);
      });
    return () => {
      live = false;
    };
  }, [selectedId, active, versions?.tasksVersion]);
  const row = allItems.find((item) => item.taskId === selectedId);
  const selected =
    selectedDetail &&
    selectedDetail.taskId === selectedId &&
    (!row || selectedDetail.revision >= row.revision)
      ? selectedDetail
      : row;
  const linkedGoalId = selected?.goalId;
  useLayoutEffect(() => {
    const pane = itemsBody.current;
    if (selectedId && !compact) {
      document.getElementById('item-title')?.focus({ preventScroll: true });
      opener.current?.scrollIntoView({ block: 'nearest' });
    } else if (!selectedId && pane && savedScroll.current !== undefined) {
      pane.scrollTop = savedScroll.current;
      savedScroll.current = undefined;
    }
  }, [selectedId, compact]);
  const restoringPages =
    totals.loading ||
    choices.some(({ state, count }) => count !== 0 && pages[state].loading && !pages[state].failed);
  useLayoutEffect(() => {
    const position = returnPosition.current;
    const pane = itemsBody.current;
    if (!visible || !position || !pane || restoringPages) return;
    returnPosition.current = undefined;
    pane.scrollTop = position.scroll;
    const row = pane.querySelector<HTMLElement>(
      '[data-item-id="' + CSS.escape(position.taskId) + '"]',
    );
    if (selectedId) {
      opener.current = pane.querySelector<HTMLButtonElement>(
        '.item-row[data-selected="true"] .item-open',
      );
    }
    const detail = document.querySelector<HTMLElement>('.item-detail-scroll');
    if (detail) detail.scrollTop = position.detailScroll;
    const trigger = position.detail
      ? detail?.closest('.item-detail-pane, .item-dialog')?.querySelector<HTMLElement>('.item-link')
      : row?.querySelector<HTMLElement>('.item-link');
    (trigger ?? opener.current ?? activeFilterButton.current)?.focus({ preventScroll: true });
  }, [visible, restoringPages, selectedId, allItems]);

  function goalLink(item: Task, detail = false) {
    const goalId = item.goalId;
    if (!goalId) return detail ? null : t('desktop.items.standalone');
    const label = linkedGoal(goalId)?.title ?? t('desktop.task.linkedGoal');
    return (
      <button
        className="item-link"
        type="button"
        title={label}
        onClick={() => {
          returnPosition.current = {
            scroll: itemsBody.current?.scrollTop ?? 0,
            taskId: item.taskId,
            detail,
            detailScroll: document.querySelector('.item-detail-scroll')?.scrollTop ?? 0,
          };
          onOpenGoal(goalId);
        }}
      >
        <Icon name="goals" />
        <span>{label}</span>
        {detail && <Icon name="chevron" />}
      </button>
    );
  }
  function openDetail(item: Task, button: HTMLButtonElement) {
    if (!selectedId) savedScroll.current = itemsBody.current?.scrollTop;
    opener.current = button;
    setSelectedId(item.taskId);
  }
  function closeDetail() {
    setSelectedId(undefined);
    const target = opener.current;
    (target?.isConnected ? target : activeFilterButton.current)?.focus({ preventScroll: true });
  }
  const visibleTask = visible ? selected?.taskId : undefined;
  useEffect(() => {
    if (!visibleTask) return;
    const native = companionContextBridge();
    const identity = desktopIdentity();
    const report = (taskId: string | null) =>
      void native
        ?.postMessage({ method: 'companionTaskContext', identity, taskId })
        .catch(() => {});
    report(visibleTask);
    return () => report(null);
  }, [visibleTask, scopeKey]);
  const disableChanges = savingIds.length > 0;
  function reload() {
    for (const page of Object.values(pages)) page.reload();
    totals.reload();
  }
  async function changeState(
    entries: readonly Task[],
    state: Exclude<Task['state'], 'awaiting_confirmation'>,
  ) {
    if (!entries.length || save.current.active || !entries.every(canEdit)) return;
    save.current = { active: true };
    setSavingIds(entries.map((item) => item.taskId));
    setNotice(undefined);
    const updated = new Map<string, Task>();
    let failed = 0;
    let notificationPending = false;
    for (const item of entries) {
      try {
        const result = await client.setTaskState(item.taskId, state, item.revision);
        updated.set(item.taskId, result);
        if (result.notificationUnconfirmed?.length || result.notificationWarnings?.length)
          notificationPending = true;
      } catch {
        failed += 1;
      }
    }
    for (const page of Object.values(pages))
      page.setItems((current) => current.map((item) => updated.get(item.taskId) ?? item));
    setSelectedDetail((current) => (current && updated.get(current.taskId)) ?? current);
    setCheckedIds((current) => new Set([...current].filter((id) => !updated.has(id))));
    if (failed) setNotice({ key: 'desktop.items.statusUnconfirmed', count: failed });
    else if (notificationPending) setNotice({ key: 'desktop.items.notifyFailed' });
    save.current = { active: false };
    setSavingIds([]);
    reload();
  }
  function confirmation(item: Task, source?: ReactNode) {
    const id = item.confirmation && item.confirmation.confirmationId + ':' + item.revision;
    if (!id || item.state !== 'awaiting_confirmation') return null;
    return (
      <TaskConfirmationPanel
        key={id}
        task={item}
        draft={{
          state: replies[id] ?? { feedback: '' },
          change: (next) => setReplies((previous) => ({ ...previous, [id]: next })),
        }}
        readOnly={!canEdit(item)}
        revisionPopover
        onRequestRevision={
          source
            ? (button) =>
                openDetail(
                  item,
                  button.closest('.item-row')?.querySelector<HTMLButtonElement>('.item-open') ??
                    button,
                )
            : undefined
        }
        summaryShown={!!source}
        actionsInDetail={source ? item.taskId === selectedId : !footer}
        source={source}
        footer={source ? null : footer}
        onExpired={() => {
          setNotice({ key: 'desktop.task.replyExpired' });
          setSelectedId((current) => (current === item.taskId ? undefined : current));
          reload();
        }}
        onResolved={(key) => {
          setNotice({ key });
          setSelectedId((current) => (current === item.taskId ? undefined : current));
          reload();
        }}
      />
    );
  }
  function list(entries: readonly Task[]) {
    return (
      <ul className="item-list card-tab-grid" role="list">
        {entries.map((item) => {
          const request = item.state === 'awaiting_confirmation' ? item.confirmation : undefined;
          const current = item.taskId === selectedId;
          const source = (
            <div className="item-meta">
              {goalLink(item)}
              <TaskDeadline task={item} />
            </div>
          );
          const preview = request?.context ?? item.description;
          const canComplete = canMarkDone(item);
          return (
            <li
              className="item-row"
              key={item.taskId}
              data-item-id={item.taskId}
              data-selected={current}
              onClick={(event) => {
                const target = event.target as HTMLElement;
                if (
                  target.closest(
                    'button, input, textarea, label, a, [role="checkbox"], .item-actions',
                  ) ||
                  !window.getSelection()?.isCollapsed
                )
                  return;
                event.currentTarget.querySelector<HTMLButtonElement>('.item-open')?.click();
              }}
              data-task-id={item.taskId}
              ref={canComplete ? readTask : undefined}
            >
              {canComplete && (
                <Checkbox
                  className="item-selection-control tab-card-body"
                  aria-label={t('desktop.items.select') + item.title}
                  isSelected={checkedIds.has(item.taskId)}
                  isDisabled={disableChanges}
                  onChange={(checked) => {
                    setCheckedIds((current) => {
                      const next = new Set(current);
                      if (checked) next.add(item.taskId);
                      else next.delete(item.taskId);
                      return next;
                    });
                  }}
                >
                  <Checkbox.Content className="item-checkbox-content">
                    <Checkbox.Control>
                      <Checkbox.Indicator />
                    </Checkbox.Control>
                  </Checkbox.Content>
                </Checkbox>
              )}
              <button
                type="button"
                className="item-open"
                aria-haspopup={compact ? 'dialog' : undefined}
                aria-expanded={current}
                aria-controls={current && !compact ? 'item-detail' : undefined}
                aria-label={request?.question ?? item.title}
                aria-describedby={[
                  `item-status-${item.taskId}`,
                  `item-assignee-${item.taskId}`,
                  preview.trim() && `item-preview-${item.taskId}`,
                ]
                  .filter(Boolean)
                  .join(' ')}
                onClick={(event) => {
                  event.currentTarget.focus({ preventScroll: true });
                  if (current) closeDetail();
                  else openDetail(item, event.currentTarget);
                }}
              >
                <span className="item-copy tab-card-body">
                  <span className="item-card-heading">
                    <span className="item-card-status" id={`item-status-${item.taskId}`}>
                      <span className="sr-only">{taskStatusLabel(item.state)}</span>
                      {!canComplete && (
                        <Icon
                          name={
                            request
                              ? 'clock'
                              : item.state === 'done'
                                ? 'check'
                                : item.state === 'closed'
                                  ? 'close'
                                  : 'person'
                          }
                        />
                      )}
                    </span>
                    <span className="item-title">{request?.question ?? item.title}</span>
                    <Icon name="chevron" />
                  </span>
                  <span className="item-card-description">
                    <span
                      className={filter === 'all' ? 'item-assignee' : 'sr-only'}
                      id={`item-assignee-${item.taskId}`}
                    >
                      <Icon name="person" />
                      <span className="item-assignee-label">
                        {assigneeLabel(item.worker, agentName)}
                      </span>
                    </span>
                    {preview.trim() && (
                      <>
                        {filter === 'all' && (
                          <span className="item-card-divider" aria-hidden="true" />
                        )}
                        <span className="item-preview" id={`item-preview-${item.taskId}`}>
                          {preview}
                        </span>
                      </>
                    )}
                  </span>
                </span>
              </button>
              {request ? confirmation(item, source) : source}
            </li>
          );
        })}
      </ul>
    );
  }
  if (!active) return <section className="page card-tab items-page" hidden />;
  const detail = selected && (
    <InboxTaskDetail
      key={selected.taskId}
      task={selected}
      readOnly={!canEdit(selected)}
      compact={compact}
      latestDelta={latestDelta}
      onCompose={onCompose}
      agentName={agentName}
      tasks={allItems.filter((row) => row.goalId === linkedGoalId)}
      drafts={drafts}
      origin={goalLink(selected, true)}
      confirmation={confirmation(selected)}
      onClose={() => {
        if (currentSelection.current === selected.taskId) closeDetail();
      }}
      onSelect={(task) => setSelectedId(task.taskId)}
      onComplete={(task) => setCompleting([task])}
      onSaved={(result) => {
        if ('revision' in result && currentSelection.current === result.taskId)
          setSelectedDetail(result);
        setNotice({
          key:
            result.notificationWarnings?.length || result.notificationUnconfirmed?.length
              ? 'desktop.items.notifyFailed'
              : 'desktop.goal.taskUpdated',
        });
        reload();
      }}
      footerRef={setFooter}
      footer={
        <>
          {canEdit(selected) && (selected.state === 'open' || selected.state === 'in_progress') && (
            <div className="detail-actions item-actions">
              {!selected.goalId && (
                <button
                  type="button"
                  className="pill danger item-close-task"
                  disabled={disableChanges}
                  onClick={() => void changeState([selected], 'closed')}
                >
                  {t('desktop.items.closeTask')}
                </button>
              )}
              <TaskDetailActions
                task={selected}
                agentName={agentName}
                disabled={disableChanges}
                onCompose={onCompose}
                onComplete={(task) => setCompleting([task])}
              />
            </div>
          )}
          {!selected.goalId && selected.state === 'closed' && (
            <div className="detail-actions item-actions">
              <button
                className="pill"
                disabled={disableChanges}
                onClick={() => void changeState([selected], 'open')}
              >
                {t('desktop.items.reopen')}
              </button>
            </div>
          )}
        </>
      }
    />
  );
  return (
    <div className={selected && !compact ? 'items-workspace is-open' : 'items-workspace'}>
      <section className="page card-tab items-page" aria-labelledby="items-title">
        <div className="card-tab-surface">
          <header className="card-tab-header items-task-header">
            <h1 id="items-title">{t('settings.App.tasks')}</h1>
            <div className="items-toolbar">
              {(checked.length > 0 || disableChanges) && (
                <div className="items-selection">
                  <span className="todo-count" role="status">
                    {disableChanges ? (
                      <LoadingLabel>{t('desktop.items.updating')}</LoadingLabel>
                    ) : (
                      t('desktop.items.selected', { count: String(checked.length) })
                    )}
                  </span>
                  {checked.length > 0 && (
                    <>
                      <button
                        type="button"
                        className="pill"
                        disabled={disableChanges}
                        onClick={() => {
                          setCheckedIds(new Set());
                          activeFilterButton.current?.focus({ preventScroll: true });
                        }}
                      >
                        {t('desktop.action.cancel')}
                      </button>
                      <button
                        type="button"
                        className="pill primary"
                        disabled={disableChanges}
                        onClick={() => setCompleting(checked)}
                      >
                        {t('desktop.items.completeSelected')}
                      </button>
                    </>
                  )}
                </div>
              )}
              <ToggleButtonGroup
                className="items-switch"
                aria-label={t('desktop.items.quickFilters')}
                size="sm"
                isDetached
                selectionMode="single"
                disallowEmptySelection
                selectedKeys={[filter]}
                onSelectionChange={(keys) => {
                  const option = taskFilters.find(({ id }) => keys.has(id));
                  if (!option) return;
                  if (filter !== option.id) resetSelection();
                  setFilter(option.id);
                  setCheckedIds(new Set());
                }}
              >
                {taskFilters.map((option) => (
                  <ToggleButton
                    id={option.id}
                    key={option.id}
                    ref={filter === option.id ? activeFilterButton : undefined}
                    onFocus={({ currentTarget }) => {
                      if (currentTarget.matches(':focus-visible'))
                        currentTarget.scrollIntoView({ block: 'nearest', inline: 'center' });
                    }}
                    onPress={() => {
                      if (filter === option.id) setCheckedIds(new Set());
                    }}
                  >
                    {t(option.labelKey, { name: agentName })}
                  </ToggleButton>
                ))}
              </ToggleButtonGroup>
            </div>
          </header>
          <div className="items-browser">
            <nav className="items-states" aria-label={t('desktop.task.status')}>
              {choices.map(({ state, count }) => (
                <button
                  key={state}
                  type="button"
                  aria-current={state === section ? 'location' : undefined}
                  aria-controls={'items-group-' + state}
                  onClick={() => jumpTo(state)}
                >
                  {state === 'open' ? (
                    <span className="items-square" aria-hidden="true" />
                  ) : (
                    <Icon
                      name={
                        state === 'done'
                          ? 'check'
                          : state === 'closed'
                            ? 'close'
                            : state === 'in_progress'
                              ? 'history'
                              : 'clock'
                      }
                    />
                  )}
                  <span>{statusHeading(state)}</span>
                  {!totals.loading && count !== undefined && (
                    <span className="todo-count">{count}</span>
                  )}
                </button>
              ))}
            </nav>
            <div
              className="items-results"
              ref={itemsBody}
              tabIndex={0}
              onScroll={(event) => followScroll(event.currentTarget)}
            >
              {goalDetailError && <FeedbackToast tone="danger">{goalDetailError}</FeedbackToast>}
              {notice && (
                <FeedbackToast
                  event={notice}
                  onDismiss={() =>
                    setNotice((current) => (current === notice ? undefined : current))
                  }
                >
                  {t(notice.key, notice.count === undefined ? undefined : { count: notice.count })}
                </FeedbackToast>
              )}
              {totals.loading ? (
                <p className="items-empty" role="status">
                  <LoadingLabel>{t('desktop.action.loading')}</LoadingLabel>
                </p>
              ) : (
                choices.map(({ state, count }) => {
                  const page = pages[state];
                  const rows = allItems.filter((row) => row.state === state);
                  return (
                    <section
                      key={state}
                      id={'items-group-' + state}
                      className="items-group"
                      data-group={state}
                      tabIndex={-1}
                      aria-labelledby={'items-heading-' + state}
                    >
                      <h2 id={'items-heading-' + state}>
                        {statusHeading(state)}
                        {count !== undefined && <span className="todo-count">{count}</span>}
                      </h2>
                      {count !== 0 && page.failed && (
                        <FeedbackToast
                          tone="danger"
                          timeout={0}
                          action={{ children: t('desktop.items.reload'), onPress: page.reload }}
                        >
                          {t('desktop.items.loadError')}
                        </FeedbackToast>
                      )}
                      {rows.length ? (
                        list(rows)
                      ) : count !== 0 && page.loading ? (
                        <p className="items-empty" role="status">
                          <LoadingLabel>{t('desktop.action.loading')}</LoadingLabel>
                        </p>
                      ) : (
                        (!page.failed || count === 0) && (
                          <p className="items-empty">{t('desktop.task.empty')}</p>
                        )
                      )}
                      {count !== 0 && page.cursor && (
                        <ScrollLoader
                          busy={page.loading}
                          automatic={!page.failed}
                          onLoad={page.more}
                        />
                      )}
                    </section>
                  );
                })
              )}
            </div>
          </div>
        </div>
      </section>
      {completing && completing.every(canEdit) && (
        <CompleteItems
          agentName={agentName}
          items={completing}
          onClose={() => setCompleting(undefined)}
          onConfirm={() => changeState(completing, 'done')}
        />
      )}
      {compact ? (
        <OverlayPresence>{detail}</OverlayPresence>
      ) : (
        <aside
          id="item-detail"
          className="item-detail-pane"
          aria-labelledby="item-title"
          aria-hidden={!selected}
        >
          {detail}
        </aside>
      )}
    </div>
  );
}
