import { FeedbackToast } from '../../ui/result-toast.js';
import { OverlayPresence } from '../../ui/overlay-presence.js';
import { desktopIdentity } from '../../host/account-client.js';
import { companionContextBridge } from '../../host/desktop-bridge.js';
import { desktopLanguage, t } from '../../i18n/locale.js';
import type { MessageKey } from '../../i18n/locale-messages.js';
import { LoadingLabel } from '../../ui/loading.js';
import { useMemo, useCallback, useEffect, useId, useRef, useState, type ReactNode } from 'react';
import type { GoalSummary, Task } from '@hi-harness/contracts';
import { Checkbox } from '@heroui/react/checkbox';
import { ToggleButton } from '@heroui/react/toggle-button';
import { ToggleButtonGroup } from '@heroui/react/toggle-button-group';
import { useGoalPages } from './goal-pages.js';
import { client } from '../../host/chat-client.js';
import { Drawer, Icon } from '../../ui/components.js';
import { MessageMarkdown } from '../chat/messages/message-markdown.js';
import {
  assigneeLabel,
  itemTaskGroups,
  itemTaskGroup,
  matchesTaskFilter,
  taskStatusLabel,
  taskFilters,
  type TaskFilter,
} from './task-status.js';
import { TaskStatusChip } from './task-status-chip.js';
import { TaskConfirmationPanel } from '../chat/cards/task-confirmation.js';
import './items-page.css';

function TodoGroup({
  label,
  count,
  openGoal,
  children,
}: {
  label: string;
  count: number | string;
  openGoal: (() => void) | undefined;
  children: ReactNode;
}) {
  const [expanded, setExpanded] = useState(true);
  const listId = useId();
  return (
    <div className="todo-group">
      <div className="todo-group-title">
        <button
          type="button"
          className="todo-group-toggle"
          aria-label={t('desktop.items.group', {
            action: t(expanded ? 'desktop.items.collapse' : 'desktop.items.expand'),
            group: label,
          })}
          aria-expanded={expanded}
          aria-controls={listId}
          onClick={() => setExpanded((current) => !current)}
        >
          <Icon name="chevron" />
        </button>
        <h3 className="todo-group-label">
          {openGoal ? (
            <button type="button" aria-haspopup="dialog" onClick={openGoal}>
              {label}
            </button>
          ) : (
            label
          )}
        </h3>
        <span className="todo-count">{count}</span>
      </div>
      <div id={listId} hidden={!expanded}>
        {children}
      </div>
    </div>
  );
}

function useItemGroup(
  group: 'open' | 'done' | 'closed',
  filter: TaskFilter,
  version: string | undefined,
  active: boolean,
) {
  const read = useCallback(
    (cursor?: string) => client.allTasks(cursor, 20, filter, group),
    [filter, group],
  );
  return useGoalPages(read, version, active);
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
  active: boolean;
}) {
  const [selectedId, setSelectedId] = useState<string>();
  const [filter, setFilter] = useState<TaskFilter>('needs_me');
  const [checkedIds, setCheckedIds] = useState(() => new Set<string>());
  const [expanded, setExpanded] = useState<Record<(typeof itemTaskGroups)[number], boolean>>({
    open: true,
    done: false,
    closed: false,
  });
  const [notice, setNotice] = useState<{ key: MessageKey; count?: number }>();
  const [savingIds, setSavingIds] = useState<readonly string[]>([]);
  const save = useRef({ active: false });
  const itemsBody = useRef<HTMLDivElement>(null);
  const activeFilterButton = useRef<HTMLButtonElement>(null);
  const reading = active && savingIds.length === 0;
  const open = useItemGroup('open', filter, versions?.tasksVersion, reading && expanded.open);
  const done = useItemGroup(
    'done',
    filter,
    versions?.tasksVersion,
    reading && expanded.done && filter !== 'needs_me',
  );
  const closed = useItemGroup(
    'closed',
    filter,
    versions?.tasksVersion,
    reading && expanded.closed && filter !== 'needs_me',
  );
  const pages = { open, done, closed };
  const allItems = useMemo(
    () => [...open.items, ...done.items, ...closed.items],
    [open.items, done.items, closed.items],
  );
  const readCounts = useCallback(() => client.taskCounts(), [scopeKey]);
  const totals = useGoalPages(readCounts, versions?.tasksVersion, active);
  const counts = totals.loading || totals.failed ? undefined : totals.items;
  const [titles, setTitles] = useState<Record<string, string>>({});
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
      ids.map(async (id) => [id, (await client.goal(id)).title] as const),
    ).then((results) => {
      if (live)
        setTitles(
          Object.fromEntries(results.flatMap((r) => (r.status === 'fulfilled' ? [r.value] : []))),
        );
    });
    return () => {
      live = false;
    };
  }, [allItems, goals, versions?.goalsVersion, active]);
  const filteredItems = allItems.filter((item) => matchesTaskFilter(item, filter));

  useEffect(() => {
    setSelectedId(undefined);
    setCheckedIds(new Set());
    setNotice(undefined);
  }, [scopeKey, active]);

  const actionable = filteredItems.filter(
    (item) => item.worker === 'human' && (item.state === 'open' || item.state === 'in_progress'),
  );
  const checked = actionable.filter((item) => checkedIds.has(item.taskId));
  const [selectedDetail, setSelectedDetail] = useState<Task>();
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
  const selectedDeadline = selected?.dueAt ?? selected?.checkAt;
  const visibleTask = active && !goalDetailOpen ? selected?.taskId : undefined;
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
    Object.values(pages).forEach((page) => page.reload());
    totals.reload();
  }
  async function changeState(
    entries: readonly Task[],
    state: Exclude<Task['state'], 'awaiting_confirmation'>,
  ) {
    if (!entries.length || save.current.active) return;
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
  function compose(item: Task) {
    onCompose(
      [
        '请协助处理下面这条任务，仍由我负责完成。',
        '任务：' + item.title,
        '任务编号：' + item.taskId,
        ...(item.goalId ? ['目标编号：' + item.goalId] : []),
        item.description,
        ...item.doneWhen.map((condition) => '- ' + condition),
      ].join('\n'),
      item.goalId,
    );
  }
  function groups(entries: readonly (Task & { groupCount?: number })[], partial: boolean) {
    const byGoal = new Map<string | null, (Task & { groupCount?: number })[]>();
    for (const item of entries) {
      const group = byGoal.get(item.goalId);
      if (group) group.push(item);
      else byGoal.set(item.goalId, [item]);
    }
    return Array.from(byGoal, ([goalId, group]) => {
      const goal = goals.find((entry) => entry.goalId === goalId);
      return (
        <TodoGroup
          key={goalId ?? 'standalone'}
          label={
            goal?.title ??
            (goalId ? titles[goalId] : undefined) ??
            (goalId === null ? t('desktop.items.standalone') : t('desktop.task.linkedGoal'))
          }
          count={group[0]?.groupCount ?? (partial ? group.length + '+' : group.length)}
          openGoal={goalId ? () => onOpenGoal(goalId) : undefined}
        >
          <ul className="item-list card-tab-grid" role="list">
            {group.map((item) => {
              const canComplete =
                item.worker === 'human' && (item.state === 'open' || item.state === 'in_progress');
              return (
                <li className="item-row tab-card" key={item.taskId}>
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
                    className="item-open tab-card-hit"
                    aria-haspopup="dialog"
                    aria-label={item.title}
                    aria-describedby={[
                      `item-status-${item.taskId}`,
                      `item-assignee-${item.taskId}`,
                      item.description.trim() && `item-preview-${item.taskId}`,
                    ]
                      .filter(Boolean)
                      .join(' ')}
                    onClick={(event) => {
                      event.currentTarget.focus({ preventScroll: true });
                      setSelectedId(item.taskId);
                    }}
                  >
                    <span className="item-copy tab-card-body">
                      <span className="item-card-heading">
                        <span className="item-card-status" id={`item-status-${item.taskId}`}>
                          <TaskStatusChip state={item.state} />
                        </span>
                        <span className="item-title">{item.title}</span>
                      </span>
                      <span className="item-card-description">
                        <span className="item-assignee" id={`item-assignee-${item.taskId}`}>
                          <Icon name="person" />
                          <span className="item-assignee-label">
                            {assigneeLabel(item.worker, agentName)}
                          </span>
                        </span>
                        {item.description.trim() && (
                          <>
                            <span className="item-card-divider" aria-hidden="true" />
                            <span className="item-preview" id={`item-preview-${item.taskId}`}>
                              {item.description}
                            </span>
                          </>
                        )}
                      </span>
                    </span>
                  </button>
                </li>
              );
            })}
          </ul>
        </TodoGroup>
      );
    });
  }
  function loadAtBoundary(pane: HTMLElement) {
    const viewport = pane.getBoundingClientRect();
    for (const state of itemTaskGroups) {
      const page = pages[state];
      if (!page.cursor || page.failed || !expanded[state]) continue;
      const section = pane.querySelector<HTMLDetailsElement>(`details.task-state-${state}[open]`);
      if (!section?.querySelector('.todo-group-toggle[aria-expanded="true"]')) continue;
      const bottom = section.getBoundingClientRect().bottom;
      if (bottom > viewport.top && bottom <= viewport.bottom + 1) void page.more();
    }
  }
  if (!active) return <section className="page card-tab items-page" hidden />;
  return (
    <>
      <section
        className="page card-tab items-page"
        aria-labelledby="items-title"
        onScroll={(event) => {
          if (event.currentTarget.scrollTop > 0) loadAtBoundary(event.currentTarget);
        }}
        onWheel={(event) => {
          const pane = event.currentTarget;
          if (event.deltaY > 0 && pane.scrollHeight <= pane.clientHeight) loadAtBoundary(pane);
        }}
        onKeyDown={(event) => {
          const pane = event.currentTarget;
          if (
            event.target === itemsBody.current &&
            ['End', 'PageDown', 'ArrowDown'].includes(event.key) &&
            pane.scrollHeight <= pane.clientHeight
          )
            loadAtBoundary(pane);
        }}
      >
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
                        onClick={() => void changeState(checked, 'done')}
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
          <div ref={itemsBody} tabIndex={0}>
            {notice && (
              <FeedbackToast
                event={notice}
                onDismiss={() => setNotice((current) => (current === notice ? undefined : current))}
              >
                {t(notice.key, notice.count === undefined ? undefined : { count: notice.count })}
              </FeedbackToast>
            )}
            {itemTaskGroups
              .filter((state) => filter !== 'needs_me' || state === 'open')
              .map((state) => {
                const tasks = pages[state];
                const entries = tasks.items
                  .filter((item) => matchesTaskFilter(item, filter))
                  .filter((item) => itemTaskGroup(item.state) === state)
                  .sort(
                    (a, b) =>
                      Number(b.state === 'awaiting_confirmation') -
                      Number(a.state === 'awaiting_confirmation'),
                  );
                return (
                  <details
                    className={`items-group task-state-group task-state-${state}`}
                    key={state}
                    open={expanded[state]}
                    onToggle={(event) => {
                      const open = event.currentTarget.open;
                      setExpanded((current) => ({ ...current, [state]: open }));
                    }}
                  >
                    <summary>
                      <Icon name="chevron" />
                      {taskStatusLabel(state)}
                      {counts && (
                        <span className="task-group-count">
                          {counts
                            .filter(
                              (row) =>
                                matchesTaskFilter(row, filter) &&
                                itemTaskGroup(row.state) === state,
                            )
                            .reduce((n, row) => n + row.count, 0)}
                        </span>
                      )}
                    </summary>
                    {expanded[state] && (
                      <div className="task-state-content">
                        {tasks.loading && (
                          <p className="items-empty" role="status">
                            <LoadingLabel>{t('desktop.action.loading')}</LoadingLabel>
                          </p>
                        )}
                        {tasks.failed && (
                          <FeedbackToast
                            tone="danger"
                            timeout={0}
                            action={{
                              children: t('desktop.items.reload'),
                              onPress: () => tasks.reload(),
                            }}
                          >
                            {t('desktop.items.loadError')}
                          </FeedbackToast>
                        )}
                        {entries.length > 0
                          ? groups(entries, !!tasks.cursor)
                          : !tasks.loading &&
                            !tasks.failed && (
                              <p className="items-empty">{t('desktop.task.empty')}</p>
                            )}
                      </div>
                    )}
                  </details>
                );
              })}
          </div>
        </div>
      </section>
      <OverlayPresence>
        {active && selected && (
          <Drawer
            title={selected.title}
            className="prd-dialog item-dialog"
            focusTitleOnOpen
            onClose={() => setSelectedId(undefined)}
          >
            <dl className="item-detail-fields">
              <div className="item-detail-field">
                <dt>{t('desktop.items.status')}</dt>
                <dd className="item-detail-status">
                  <TaskStatusChip state={selected.state} />
                  {selected.blockedBy.length > 0 && (
                    <span>{t('desktop.items.waitingDependencies')}</span>
                  )}
                </dd>
              </div>
              <div className="item-detail-field">
                <dt>{t('desktop.items.assignee')}</dt>
                <dd>{assigneeLabel(selected.worker, agentName)}</dd>
              </div>
              {selected.description.trim() && (
                <div className="item-detail-field">
                  <dt>{t('desktop.items.description')}</dt>
                  <dd>
                    <MessageMarkdown text={selected.description} />
                  </dd>
                </div>
              )}
              {linkedGoalId && (
                <div className="item-detail-field">
                  <dt>{t('desktop.items.belongsTo')}</dt>
                  <dd>
                    <button
                      type="button"
                      className="item-link"
                      onClick={(event) => {
                        event.currentTarget.focus({ preventScroll: true });
                        onOpenGoal(linkedGoalId);
                      }}
                    >
                      {goals.find((goal) => goal.goalId === linkedGoalId)?.title ??
                        titles[linkedGoalId] ??
                        t('desktop.task.linkedGoal')}
                    </button>
                    {goalDetailError && (
                      <FeedbackToast tone="danger">{goalDetailError}</FeedbackToast>
                    )}
                  </dd>
                </div>
              )}
              {selectedDeadline && (
                <div className="item-detail-field">
                  <dt>{t(selected.dueAt ? 'desktop.items.due' : 'desktop.items.reminder')}</dt>
                  <dd>
                    <time dateTime={selectedDeadline}>
                      {new Date(selectedDeadline).toLocaleString(desktopLanguage(), {
                        month: '2-digit',
                        day: '2-digit',
                        hour: '2-digit',
                        minute: '2-digit',
                        hour12: false,
                      })}
                    </time>
                  </dd>
                </div>
              )}
              {selected.doneWhen.length > 0 && (
                <div className="item-detail-field">
                  <dt>{t('desktop.task.criteria')}</dt>
                  <dd>
                    <ul className="item-conditions">
                      {selected.doneWhen.map((condition, index) => (
                        <li key={index}>{condition}</li>
                      ))}
                    </ul>
                  </dd>
                </div>
              )}
            </dl>
            {selected.state === 'awaiting_confirmation' && (
              <TaskConfirmationPanel
                key={selected.confirmation?.confirmationId}
                task={selected}
                onResolved={(key) => {
                  setNotice({ key });
                  setSelectedId(undefined);
                  reload();
                }}
              />
            )}
            {(selected.state === 'open' || selected.state === 'in_progress') && (
              <div className="detail-actions item-actions">
                <button
                  type="button"
                  className="pill danger item-close-task"
                  disabled={disableChanges}
                  onClick={() => void changeState([selected], 'closed')}
                >
                  {t('desktop.items.closeTask')}
                </button>
                {selected.worker === 'human' && (
                  <>
                    <button type="button" className="pill" onClick={() => compose(selected)}>
                      {t('desktop.items.askForHelp', { name: agentName })}
                    </button>
                    <button
                      type="button"
                      className="pill primary"
                      disabled={disableChanges}
                      onClick={() => void changeState([selected], 'done')}
                    >
                      {t('desktop.items.complete')}
                    </button>
                  </>
                )}
              </div>
            )}
            {selected.state === 'closed' && (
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
          </Drawer>
        )}
      </OverlayPresence>
    </>
  );
}
