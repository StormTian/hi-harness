import { FeedbackToast } from '../../ui/result-toast.js';
import { ScrollLoader } from '../../ui/scroll-loader.js';
import { OverlayPresence } from '../../ui/overlay-presence.js';
import { BackgroundBudgetNotice } from '../models/background-budget.js';
import { desktopLanguage, t } from '../../i18n/locale.js';
import { LoadingLabel } from '../../ui/loading.js';
import { UiEmptyState } from '../../ui/ui-empty-state.js';
import { useEffect, useRef, useState } from 'react';
import { Tabs } from '@heroui/react/tabs';
import type { Schedule } from '@hi-harness/contracts';
import cronstrue from 'cronstrue';
import 'cronstrue/locales/zh_CN.js';
import { client } from '../../host/chat-client.js';
import { Drawer, Icon } from '../../ui/components.js';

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

function frequency(rule: Schedule['rule']) {
  if (rule.kind === 'once') return t('settings.schedules.oneTime');
  if (rule.kind === 'cron') {
    // cron-parser also supports these aliases; cRonstrue does not.
    const aliases: Record<string, string> = {
      '@minutely': t('settings.schedules.everyMinute'),
      '@secondly': t('settings.schedules.everySecond'),
      '@weekdays': t('settings.schedules.weekdaysAtMidnight'),
      '@weekends': t('settings.schedules.weekendsAtMidnight'),
    };
    if (aliases[rule.expression]) return aliases[rule.expression];
    const expression = rule.expression.trim().replace(/\s+/g, ' ').replace(/\?/g, '*');
    try {
      // Six fields always include seconds in our scheduler, never a year field.
      return cronstrue.toString(
        expression.split(' ').length === 6 ? expression + ' *' : expression,
        {
          locale: desktopLanguage() === 'en' ? 'en' : 'zh_CN',
          use24HourTimeFormat: true,
          verbose: true,
        },
      );
    } catch {
      // Valid scheduler extensions such as H have no cRonstrue description.
      return t('settings.schedules.customSchedule', { expression: rule.expression });
    }
  }
  for (const [seconds, unit] of [
    [86400, t('settings.schedules.days')],
    [3600, t('settings.schedules.hours')],
    [60, t('settings.schedules.minutes')],
  ] as const) {
    if (rule.seconds % seconds === 0)
      return t('settings.schedules.every', { value: rule.seconds / seconds, unit: unit });
  }
  return t('settings.schedules.everySeconds', { seconds: rule.seconds });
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

function ScheduleItem({
  schedule,
  onOpen,
}: {
  schedule: Schedule;
  onOpen(scheduleId: string, button: HTMLButtonElement): void;
}) {
  const title = schedule.instruction
    .trim()
    .split('\n')[0]!
    .replace(/^#{1,6}\s+/, '');
  const next = schedule.state === 'active' ? schedule.nextFireAt : null;
  const pause =
    schedule.backgroundPause ??
    (schedule.pauseReason ? { reason: schedule.pauseReason } : undefined);
  return (
    <div className="schedule-item">
      <button
        className="tab-card"
        type="button"
        aria-haspopup="dialog"
        onClick={(event) => onOpen(schedule.scheduleId, event.currentTarget)}
      >
        <span className="schedule-item-text">
          <strong>{title}</strong>
          <span className="schedule-item-meta">
            <span>{frequency(schedule.rule)}</span>
            {next && (
              <time dateTime={next}>
                {t('settings.schedules.next')} {scheduleTime(next, schedule.timezone)}
              </time>
            )}
            {schedule.state === 'completed' && schedule.lastFiredAt && (
              <time dateTime={schedule.lastFiredAt}>
                {scheduleTime(schedule.lastFiredAt, schedule.timezone)}
              </time>
            )}
            {schedule.state === 'cancelled' && <span>{t('settings.schedules.canceled')}</span>}
          </span>
        </span>
      </button>
      {pause && <BackgroundBudgetNotice pause={pause} />}
    </div>
  );
}

function ScheduleDetails({ schedule, onClose }: { schedule: Schedule; onClose(): void }) {
  const pause =
    schedule.backgroundPause ??
    (schedule.pauseReason ? { reason: schedule.pauseReason } : undefined);
  const [title, ...instruction] = schedule.instruction.trim().split('\n');
  return (
    <Drawer
      title={t('settings.schedules.scheduleDetails')}
      className="prd-dialog schedule-detail-dialog"
      onClose={onClose}
    >
      <div className="schedule-detail">
        <div className="schedule-detail-heading">
          <h3>{title?.replace(/^#{1,6}\s+/, '')}</h3>
          <span className={'schedule-state ' + schedule.state}>{stateLabels[schedule.state]}</span>
        </div>
        <div className="schedule-timing">
          <span>
            <span className="schedule-timing-label">{t('settings.refinement.frequency')}</span>
            {frequency(schedule.rule)}
          </span>
          {schedule.state === 'active' && schedule.nextFireAt && (
            <span className="schedule-next">
              <span className="schedule-timing-label">{t('settings.refinement.nextRun')}</span>
              <time dateTime={schedule.nextFireAt}>
                {scheduleTime(schedule.nextFireAt, schedule.timezone)}
              </time>
            </span>
          )}
        </div>
        {instruction.join('\n').trim() && (
          <section className="schedule-detail-section schedule-instructions">
            <h4>{t('settings.refinement.instructions')}</h4>
            <div>{instruction.join('\n').trim()}</div>
          </section>
        )}
        {pause && <BackgroundBudgetNotice pause={pause} onOpen={onClose} />}
        <section className="schedule-detail-section">
          <h4>{t('settings.refinement.scheduleRule')}</h4>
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
                  <code>{schedule.rule.expression}</code>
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
        </section>
      </div>
    </Drawer>
  );
}

export function SchedulesPanel({
  goalId,
  conversationId,
}: {
  goalId?: string | undefined;
  conversationId?: string | undefined;
}) {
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
    if (lostOpener) requestAnimationFrame(() => list.current?.focus());
  }
  useEffect(() => {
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
  }, [refresh, filterGoalId, pages]);

  const schedules = showAll
    ? loaded
    : loaded?.filter((schedule) =>
        goalId
          ? schedule.source.goalId === goalId
          : schedule.source.conversationId === conversationId ||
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
      {schedules && !groups.some((group) => group.items.length) && (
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
            <h3>{group.label}</h3>
            {group.items.map((schedule) => (
              <ScheduleItem key={schedule.scheduleId} schedule={schedule} onOpen={openDetails} />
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
            <ScheduleItem key={schedule.scheduleId} schedule={schedule} onOpen={openDetails} />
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
  return (
    <div
      ref={list}
      className="schedules-list"
      aria-label={t('settings.schedules.schedules')}
      tabIndex={-1}
      onKeyDown={(event) => {
        if (selected && event.key === 'Escape') event.stopPropagation();
      }}
    >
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
      <OverlayPresence>
        {selected && <ScheduleDetails schedule={selected} onClose={closeDetails} />}
      </OverlayPresence>
    </div>
  );
}
