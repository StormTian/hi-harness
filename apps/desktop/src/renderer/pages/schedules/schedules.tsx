import { scheduleForm } from './schedule-form.js';
import { scheduleZone, timing, frequency } from './schedule-calendar.js';
import { ScheduleEditor, type ScheduleDrafts } from './schedule-editor.js';
import { FeedbackToast } from '../../ui/result-toast.js';
import { ScrollLoader } from '../../ui/scroll-loader.js';
import { OverlayPresence } from '../../ui/overlay-presence.js';
import { BackgroundBudgetNotice } from '../models/background-budget.js';
import { desktopLanguage, t } from '../../i18n/locale.js';
import { LoadingLabel } from '../../ui/loading.js';
import { UiEmptyState } from '../../ui/ui-empty-state.js';
import { type ReactNode, useEffect, useRef, useState } from 'react';
import { Tabs } from '@heroui/react/tabs';
import type { Schedule } from '@hi-harness/contracts';
import { client } from '../../host/chat-client.js';
import { Drawer, Icon } from '../../ui/components.js';
import { ScheduleRuns } from './schedule-runs.js';
import { defaultScheduleLabel, scheduleDisplayState } from './schedule-status.js';

const stateLabels = {
  get active() {
    return t('settings.schedules.enabled');
  },
  get paused() {
    return t('settings.schedules.paused');
  },
  get completed() {
    return t('settings.schedules.triggered');
  },
  get missed() {
    return t('settings.schedules.missed');
  },
  get cancelled() {
    return t('settings.schedules.canceled');
  },
};

function scheduleTime(value: string, timeZone: string) {
  return new Date(value).toLocaleString(desktopLanguage(), {
    timeZone,
    year: 'numeric',
    month: 'short',
    day: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
    hour12: false,
  });
}

function deliveryLabel(schedule: Schedule) {
  if (schedule.target?.type === 'decision')
    return t('settings.schedules.eventRoutingDeliveryMayVary');
  if (!schedule.target && !schedule.source.goalId)
    return t('settings.schedules.decisionChoosesWhereToDeliver');
  const target =
    schedule.target?.type === 'main_session'
      ? t('settings.schedules.mainChat')
      : t('settings.schedules.goalSession');
  return `${target} · ${schedule.sessionPolicy === 'fresh' ? t('settings.schedules.separateSession') : t('settings.schedules.reuseSession')}`;
}

function workspaceTiming(schedule: Schedule) {
  const form = scheduleForm(schedule);
  const label =
    form.frequency === 'custom' || form.frequency === 'interval'
      ? frequency(schedule.rule)
      : timing(form);
  return label + ' · ' + scheduleZone(schedule.timezone);
}

function ScheduleItem({
  workspace,
  selected,
  schedule,
  onOpen,
}: {
  workspace?: boolean;
  selected?: boolean;
  schedule: Schedule;
  onOpen(scheduleId: string, button: HTMLButtonElement): void;
}) {
  const label = workspace && defaultScheduleLabel(schedule.instruction);
  const title = label
    ? t(label)
    : schedule.instruction
        .trim()
        .split('\n')[0]!
        .replace(/^#{1,6}\s+/, '');
  const state = scheduleDisplayState(schedule);
  const next = schedule.state === 'active' ? schedule.nextFireAt : null;
  const pause =
    schedule.backgroundPause ??
    (schedule.pauseReason ? { reason: schedule.pauseReason } : undefined);
  return (
    <div className="schedule-item">
      <button
        className="tab-card"
        type="button"
        aria-current={selected || undefined}
        aria-haspopup={workspace ? undefined : 'dialog'}
        onClick={(event) => onOpen(schedule.scheduleId, event.currentTarget)}
      >
        {workspace && <Icon name="calendar" />}
        <span className="schedule-item-text">
          <strong>{title}</strong>
          <span className="schedule-item-meta">
            <span>{workspace ? workspaceTiming(schedule) : frequency(schedule.rule)}</span>
            {next && (!workspace || schedule.rule.kind === 'once') && (
              <time dateTime={next}>
                {t('settings.schedules.next')} {scheduleTime(next, schedule.timezone)}
              </time>
            )}
            {state === 'completed' && schedule.lastFiredAt && (
              <time dateTime={schedule.lastFiredAt}>
                {scheduleTime(schedule.lastFiredAt, schedule.timezone)}
              </time>
            )}
            {!workspace && (state === 'missed' || state === 'cancelled') && (
              <span>{stateLabels[state]}</span>
            )}
          </span>
        </span>
        {workspace && (
          <>
            <span className="schedule-list-state">{stateLabels[state]}</span>
            <Icon name="chevron" />
          </>
        )}
      </button>
      {pause && <BackgroundBudgetNotice pause={pause} />}
    </div>
  );
}

function ScheduleInstruction({ text }: { text: string }) {
  const heading = useRef<HTMLHeadingElement>(null);
  const [expanded, setExpanded] = useState(false);
  const [long, setLong] = useState(false);
  useEffect(() => {
    const node = heading.current;
    if (!node || expanded) return;
    const measure = () => setLong(node.scrollHeight > node.clientHeight + 1);
    const observer = new ResizeObserver(measure);
    observer.observe(node);
    measure();
    return () => observer.disconnect();
  }, [expanded, text]);
  return (
    <>
      <h3 ref={heading} className={expanded ? undefined : 'schedule-summary'}>
        {text}
      </h3>
      {long && (
        <button type="button" aria-expanded={expanded} onClick={() => setExpanded(!expanded)}>
          {t(expanded ? 'settings.App.collapse' : 'desktop.goal.fullDescription')}
        </button>
      )}
    </>
  );
}

function ScheduleDetails({
  drafts,
  readOnly,
  active,
  inline,
  schedule,
  onClose,
  onUpdate,
}: {
  drafts: ScheduleDrafts | undefined;
  active: boolean;
  readOnly: boolean;
  inline: boolean;
  schedule: Schedule;
  onClose(): void;
  onUpdate(schedule: Schedule): void;
}) {
  const [editing, setEditing] = useState(() => drafts?.get(schedule.scheduleId)?.schedule);
  function stopEditing() {
    drafts?.delete(schedule.scheduleId);
    setEditing(undefined);
  }
  const [notice, setNotice] = useState<{ warning: boolean }>();
  const pause =
    schedule.backgroundPause ??
    (schedule.pauseReason ? { reason: schedule.pauseReason } : undefined);
  const state = scheduleDisplayState(schedule);
  const label = inline && defaultScheduleLabel(schedule.instruction);
  const [title, ...instruction] = schedule.instruction.trim().split('\n');
  const hasGoal = schedule.target
    ? schedule.target.type === 'goal_session'
    : !!schedule.source.goalId;
  const canEdit =
    !readOnly && hasGoal && (schedule.state === 'active' || schedule.state === 'paused');
  function startEditing() {
    setEditing(schedule);
    setNotice(undefined);
  }
  const metadata = !inline && (
    <dl>
      <div>
        <dt>{t('settings.schedules.deliveryAndSession')}</dt>
        <dd>{deliveryLabel(schedule)}</dd>
      </div>
      <div>
        <dt>{t('settings.schedules.scheduleTimeZone')}</dt>
        <dd>{schedule.timezone}</dd>
      </div>
      {schedule.rule.kind === 'cron' && (
        <div>
          <dt>{t('settings.schedules.triggerRule')}</dt>
          <dd>
            <code>
              {[schedule.rule.expression, ...(schedule.rule.additionalExpressions ?? [])].join(
                '\n',
              )}
            </code>
          </dd>
        </div>
      )}
      {schedule.rule.kind === 'once' && (
        <div>
          <dt>{t('settings.schedules.scheduledTime')}</dt>
          <dd>{scheduleTime(schedule.rule.at, schedule.timezone)}</dd>
        </div>
      )}
      {schedule.lastFiredAt && (
        <div>
          <dt>{t('settings.schedules.lastTriggered')}</dt>
          <dd>{scheduleTime(schedule.lastFiredAt, schedule.timezone)}</dd>
        </div>
      )}
    </dl>
  );
  const content = (
    <>
      {notice && (
        <FeedbackToast event={notice} onDismiss={() => setNotice(undefined)}>
          {t(
            notice.warning
              ? 'settings.scheduleEdit.deliveryPending'
              : 'settings.scheduleEdit.saved',
          )}
        </FeedbackToast>
      )}
      {editing && canEdit ? (
        <ScheduleEditor
          drafts={drafts}
          inline={inline}
          schedule={editing}
          onCancel={stopEditing}
          onSaved={(next, warning) => {
            stopEditing();
            setNotice({ warning });
            onUpdate(next);
          }}
        />
      ) : (
        <div className="schedule-detail">
          <div className="schedule-detail-heading">
            {inline ? (
              <ScheduleInstruction
                key={schedule.instruction}
                text={label ? t(label) : schedule.instruction.trim().replace(/^#{1,6}\s+/, '')}
              />
            ) : (
              <h3>{title?.replace(/^#{1,6}\s+/, '')}</h3>
            )}
            {!inline && <span className={'schedule-state ' + state}>{stateLabels[state]}</span>}
            {!inline && canEdit && (
              <button type="button" className="pill" onClick={startEditing}>
                {t('settings.scheduleEdit.edit')}
              </button>
            )}
          </div>
          <div className="schedule-timing">
            {inline ? (
              <span className="workspace-timing">
                <Icon name="calendar" />
                {workspaceTiming(schedule)}
                <span className={'workspace-schedule-state ' + state}>{stateLabels[state]}</span>
              </span>
            ) : (
              <span>
                <span className="schedule-timing-label">{t('settings.refinement.frequency')}</span>
                {frequency(schedule.rule)}
              </span>
            )}
            {schedule.state === 'active' && schedule.nextFireAt && (
              <span className="schedule-next">
                <span className="schedule-timing-label">{t('settings.refinement.nextRun')}</span>
                <time dateTime={schedule.nextFireAt}>
                  {scheduleTime(schedule.nextFireAt, schedule.timezone)}
                </time>
              </span>
            )}
          </div>
          {!inline && instruction.join('\n').trim() && (
            <section className="schedule-detail-section schedule-instructions">
              <h4>{t('settings.refinement.instructions')}</h4>
              <div>{instruction.join('\n').trim()}</div>
            </section>
          )}
          {pause && <BackgroundBudgetNotice pause={pause} onOpen={onClose} />}
          {!inline && (
            <section className="schedule-detail-section">
              <h4>{t('settings.refinement.scheduleRule')}</h4>
              {metadata}
            </section>
          )}
          {hasGoal && (
            <ScheduleRuns
              active={active}
              key={
                schedule.scheduleId +
                ':' +
                (schedule.target?.type === 'goal_session'
                  ? schedule.target.id
                  : schedule.source.goalId)
              }
              schedule={schedule}
              formatTime={scheduleTime}
            />
          )}
        </div>
      )}
    </>
  );
  if (!inline)
    return (
      <Drawer
        title={t(editing ? 'settings.scheduleEdit.edit' : 'settings.schedules.scheduleDetails')}
        className="prd-dialog schedule-detail-dialog"
        onClose={onClose}
      >
        {content}
      </Drawer>
    );
  return (
    <section
      className="workspace-schedule"
      aria-label={t('settings.schedules.scheduleDetails')}
      onKeyDown={(event) => {
        if (
          event.key !== 'Escape' ||
          event.defaultPrevented ||
          event.nativeEvent.isComposing ||
          document.querySelector(
            'dialog[open], [role="listbox"], [data-slot="popover"][data-open="true"]',
          )
        )
          return;
        event.stopPropagation();
        event.preventDefault();
        if (editing) stopEditing();
        else onClose();
      }}
    >
      <header className="sheet-nav">
        <button
          type="button"
          autoFocus
          className="workspace-return"
          onClick={editing ? stopEditing : onClose}
        >
          <Icon name={editing ? 'back' : 'close'} />
          {t(editing ? 'settings.schedules.scheduleDetails' : 'desktop.chat.close')}
        </button>
        {!editing && canEdit && (
          <button type="button" className="sheet-actions workspace-return" onClick={startEditing}>
            <Icon name="edit" />
            {t('desktop.action.edit')}
          </button>
        )}
      </header>
      {content}
    </section>
  );
}

export function SchedulesPanel({
  active = true,
  renderWorkspace,
  readOnly = false,
  goalId,
  conversationId,
}: {
  active?: boolean;
  renderWorkspace?: (list: ReactNode, detail: ReactNode) => ReactNode;
  readOnly?: boolean;
  goalId?: string | undefined;
  conversationId?: string | undefined;
}) {
  const goalOnly = !!renderWorkspace;
  const [drafts] = useState<ScheduleDrafts | undefined>(() => (goalOnly ? new Map() : undefined));
  const [showAll, setShowAll] = useState(false);
  const filterGoalId = showAll ? undefined : goalId;
  const previousScope = useRef(filterGoalId);
  const [loaded, setSchedules] = useState<Schedule[]>();
  const [error, setError] = useState(false);
  const [refresh, setRefresh] = useState(0);
  const [pages, setPages] = useState(1);
  const [hasMore, setHasMore] = useState(false);
  const [loading, setLoading] = useState(false);
  const [selectedId, setSelectedId] = useState<string>();
  const list = useRef<HTMLDivElement>(null);
  const opener = useRef<HTMLButtonElement | null>(null);
  function openDetails(scheduleId: string, button: HTMLButtonElement) {
    opener.current = button;
    setSelectedId(scheduleId);
  }
  function closeDetails() {
    const lostOpener = opener.current?.isConnected === false;
    setSelectedId(undefined);
    if (goalOnly) {
      requestAnimationFrame(() => {
        (lostOpener ? list.current : opener.current)?.focus({ preventScroll: true });
      });
    } else if (lostOpener) requestAnimationFrame(() => list.current?.focus());
  }
  useEffect(() => {
    if (!active) return;
    let stopped = false;
    if (previousScope.current !== filterGoalId) {
      previousScope.current = filterGoalId;
      setSchedules(undefined);
      setPages(1);
      setSelectedId(undefined);
    }
    setError(false);
    let timer: ReturnType<typeof setTimeout>;
    async function load() {
      setLoading(true);
      try {
        const items = new Map<string, Schedule>();
        let cursor: string | undefined;
        for (let index = 0; index < pages; index++) {
          const page = await client.schedules(cursor, filterGoalId);
          if (stopped) return;
          for (const item of page.items) {
            if (!items.has(item.scheduleId)) items.set(item.scheduleId, item);
          }
          cursor = page.nextCursor;
          if (!cursor) break;
        }
        setHasMore(Boolean(cursor));
        setSchedules([...items.values()]);
        setError(false);
      } catch {
        if (!stopped) setError(true);
      } finally {
        if (!stopped) {
          setLoading(false);
          timer = setTimeout(() => void load(), 5000);
        }
      }
    }
    void load();
    return () => {
      stopped = true;
      clearTimeout(timer);
    };
  }, [active, refresh, filterGoalId, pages]);

  const schedules =
    showAll || goalId
      ? loaded
      : loaded?.filter(
          (schedule) =>
            schedule.source.conversationId === conversationId ||
            !schedule.target ||
            schedule.target.type === 'decision',
        );
  const groups = [
    {
      label: t('settings.schedules.oneTime'),
      items: schedules?.filter((s) => s.state === 'active' && s.rule.kind === 'once') ?? [],
    },
    {
      label: t('settings.schedules.recurringTask'),
      items: schedules?.filter((s) => s.state === 'active' && s.rule.kind !== 'once') ?? [],
    },
    {
      label: t('settings.schedules.paused'),
      items: schedules?.filter((s) => s.state === 'paused') ?? [],
    },
  ];
  const history =
    schedules?.filter((s) => s.state === 'completed' || s.state === 'cancelled') ?? [];
  const selected = schedules?.find((schedule) => schedule.scheduleId === selectedId);
  const scope = showAll ? 'all' : 'current';
  const currentScopeHint = goalId
    ? t('settings.schedules.showingSchedulesCreatedInThis')
    : t('settings.schedules.showingSchedulesCreatedInMain');
  const scheduleContent = (
    <>
      {error && (
        <FeedbackToast
          tone="danger"
          timeout={0}
          action={{
            children: t('settings.schedules.retry'),
            onPress: () => setRefresh((value) => value + 1),
          }}
        >
          {schedules
            ? t('settings.schedules.couldNotUpdateShowingThe')
            : t('settings.schedules.couldNotLoadSchedules')}
        </FeedbackToast>
      )}
      {!schedules && !error && (
        <p className="schedule-notice" role="status">
          <LoadingLabel>{t('settings.schedules.loadingSchedules')}</LoadingLabel>
        </p>
      )}
      {schedules &&
        !(goalOnly && history.length) &&
        !groups.some((group) => group.items.length) && (
          <UiEmptyState
            size="sm"
            media={<Icon name="clock" />}
            title={
              filterGoalId
                ? t('settings.schedules.noPendingSchedulesForThis')
                : t('settings.schedules.noPendingSchedules')
            }
            description={!filterGoalId && t('settings.schedules.tellHhWhatToDo')}
          />
        )}
      {groups
        .filter((group) => group.items.length)
        .map((group) => (
          <section key={group.label} className="schedule-group" aria-label={group.label}>
            {!goalOnly && <h3>{group.label}</h3>}
            {group.items.map((schedule) => (
              <ScheduleItem
                workspace={goalOnly}
                selected={goalOnly && selectedId === schedule.scheduleId}
                key={schedule.scheduleId}
                schedule={schedule}
                onOpen={openDetails}
              />
            ))}
          </section>
        ))}
      {history.length > 0 && (
        <details className="schedule-history">
          <summary>
            {t('settings.schedules.history')}
            <span>{history.length}</span>
            <Icon name="chevron" />
          </summary>
          {history.map((schedule) => (
            <ScheduleItem
              workspace={goalOnly}
              selected={goalOnly && selectedId === schedule.scheduleId}
              key={schedule.scheduleId}
              schedule={schedule}
              onOpen={openDetails}
            />
          ))}
        </details>
      )}
      {hasMore && (
        <ScrollLoader
          busy={loading}
          automatic={!error}
          onLoad={() => setPages((value) => value + 1)}
        />
      )}
    </>
  );
  const details = selected && (
    <ScheduleDetails
      drafts={drafts}
      readOnly={readOnly}
      active={active}
      inline={goalOnly}
      key={selected.scheduleId}
      schedule={selected}
      onClose={closeDetails}
      onUpdate={(next) => {
        setSchedules((current) =>
          current?.map((item) => (item.scheduleId === next.scheduleId ? next : item)),
        );
        setRefresh((current) => current + 1);
      }}
    />
  );
  const panel = (
    <div
      ref={list}
      className="schedules-list"
      aria-label={t('settings.schedules.schedules')}
      tabIndex={-1}
      onKeyDown={(event) => {
        if (selected && event.key === 'Escape') event.stopPropagation();
      }}
    >
      {goalOnly ? (
        <div className="goal-schedules">{scheduleContent}</div>
      ) : (
        <Tabs
          className="hh-underline-tabs"
          variant="secondary"
          selectedKey={scope}
          onSelectionChange={(key: string | number) => setShowAll(key === 'all')}
        >
          <Tabs.ListContainer>
            <Tabs.List aria-label={t('settings.schedules.schedules')}>
              <Tabs.Tab id="current" data-ui-tooltip={currentScopeHint}>
                <span className="assistant-scope-label">
                  {t('settings.refinement.currentChat')}
                  <Tabs.Indicator />
                </span>
              </Tabs.Tab>
              <Tabs.Tab id="all">
                <span className="assistant-scope-label">
                  {t('settings.refinement.allSchedules')}
                  <Tabs.Indicator />
                </span>
              </Tabs.Tab>
            </Tabs.List>
          </Tabs.ListContainer>
          <Tabs.Panel id={scope}>{scheduleContent}</Tabs.Panel>
        </Tabs>
      )}
      {!goalOnly && <OverlayPresence>{details}</OverlayPresence>}
    </div>
  );
  return renderWorkspace ? renderWorkspace(panel, details) : panel;
}
