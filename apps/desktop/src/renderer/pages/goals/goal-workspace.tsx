import { useId, useLayoutEffect, useRef, useState, type ReactNode } from 'react';
import { t } from '../../i18n/locale.js';
import { SchedulesPanel } from '../schedules/schedules.js';
import { GoalHeading, type GoalHeadingProps } from './goal-heading.js';
import type { WorkspaceDrafts } from './workspace-task-sheet.js';
import './goal-workspace.css';

export interface GoalConversation {
  heading: Pick<GoalHeadingProps, 'actions' | 'onBack' | 'fromItems' | 'onSaved'>;
  drafts: WorkspaceDrafts;
  active: boolean;
  unread: boolean;
  onChange(active: boolean): void;
  onCompose(text: string): void;
  view(): ReactNode;
}

export function GoalWorkspace({
  conversation,
  heading,
  tasks,
  taskDetail,
  readOnly,
  rules,
  taskCount,
  ruleCount,
  activity,
  activityCount,
}: {
  conversation: GoalConversation;
  heading: GoalHeadingProps;
  tasks: ReactNode;
  taskDetail: ReactNode;
  readOnly: boolean;
  rules: ReactNode;
  taskCount: string;
  ruleCount: number;
  activity: (showTasks: () => void, visible: boolean) => ReactNode;
  activityCount: string;
}) {
  const root = useRef<HTMLDivElement>(null);
  const [width, setWidth] = useState<'small' | 'medium' | 'wide'>('wide');
  const narrow = width !== 'wide';
  const [collapsed, setCollapsed] = useState(false);
  const [section, setSection] = useState<'tasks' | 'rules' | 'schedules' | 'activity'>('tasks');
  const tab = conversation.active ? 'conversation' : section;
  const single = narrow || collapsed || tab === 'activity';
  const prefix = useId();
  const tabs = [
    'tasks',
    'conversation',
    'rules',
    'schedules',
    ...(single ? (['activity'] as const) : []),
  ] as const;
  const names = {
    tasks: (
      <>
        {t('settings.App.tasks')}
        {taskCount && (
          <small>
            {taskCount}
            <span className="goal-tab-suffix"> {t('desktop.task.completed')}</span>
          </small>
        )}
      </>
    ),
    conversation: (
      <>
        <span className="goal-tab-full">{t('desktop.goal.conversation')}</span>
        <span className="goal-tab-short">{t('desktop.goal.shortConversation')}</span>
        {conversation.unread && (
          <span className="unread-dot" role="img" aria-label={t('settings.App.unreadMessages2')} />
        )}
      </>
    ),
    schedules: t('settings.App.schedules'),
    rules: (
      <>
        <span className="goal-tab-full">{t('desktop.goal.trackingRules')}</span>
        <span className="goal-tab-short">{t('desktop.goal.rules')}</span>
        {ruleCount > 0 && <small>{ruleCount}</small>}
      </>
    ),
    activity: (
      <>
        {t('settings.App.progress')}
        {activityCount && <small>{activityCount}</small>}
      </>
    ),
  };
  function select(id: (typeof tabs)[number]) {
    setSection(id === 'conversation' ? 'tasks' : id);
    conversation.onChange(id === 'conversation');
  }
  useLayoutEffect(() => {
    if (tab === 'activity' && !narrow) setCollapsed(true);
  }, [tab, narrow]);
  useLayoutEffect(() => {
    const element = root.current;
    if (!element) return;
    const measure = (width: number) =>
      setWidth(width < 680 ? 'small' : width <= 820 ? 'medium' : 'wide');
    measure(element.getBoundingClientRect().width);
    const observer = new ResizeObserver(([entry]) => {
      if (entry) measure(entry.contentRect.width);
    });
    observer.observe(element);
    return () => observer.disconnect();
  }, []);
  const chat = conversation.view();
  function layout(schedules: ReactNode, scheduleDetail: ReactNode) {
    const hasDetail =
      (tab === 'tasks' && !!taskDetail) || (tab === 'schedules' && !!scheduleDetail);
    const compactDetail = width === 'small' && hasDetail;
    const timeline = (
      <section className="goal-activity" aria-label={t('settings.App.progress')}>
        {activity(() => select('tasks'), single ? tab === 'activity' : !hasDetail)}
      </section>
    );
    return (
      <div
        className="goal-workspace"
        ref={root}
        data-split={!single || (hasDetail && !compactDetail) || undefined}
        data-detail={hasDetail || undefined}
        data-progress-tab={single || undefined}
      >
        <div className="goal-tab-line">
          <div role="tablist" aria-label={t('desktop.goal.title')} className="goal-tabs">
            {tabs.map((id, index) => (
              <button
                key={id}
                id={prefix + id}
                type="button"
                role="tab"
                aria-label={
                  id === 'tasks' && taskCount
                    ? `${t('settings.App.tasks')} ${taskCount} ${t('desktop.task.completed')}`
                    : undefined
                }
                aria-selected={tab === id}
                aria-controls={prefix + id + (compactDetail && id === tab ? '-detail' : '-panel')}
                tabIndex={tab === id ? 0 : -1}
                onClick={() => select(id)}
                onKeyDown={(event) => {
                  const delta = event.key === 'ArrowRight' ? 1 : event.key === 'ArrowLeft' ? -1 : 0;
                  if (!delta && event.key !== 'Home' && event.key !== 'End') return;
                  event.preventDefault();
                  const target =
                    tabs[
                      event.key === 'Home'
                        ? 0
                        : event.key === 'End'
                          ? tabs.length - 1
                          : (index + delta + tabs.length) % tabs.length
                    ]!;
                  select(target);
                  document.getElementById(prefix + target)?.focus();
                }}
              >
                {names[id]}
              </button>
            ))}
          </div>
        </div>
        <div className="goal-work">
          <div
            role="tabpanel"
            tabIndex={0}
            id={prefix + 'tasks-panel'}
            aria-labelledby={prefix + 'tasks'}
            className="goal-task-panel"
            hidden={tab !== 'tasks' || compactDetail}
          >
            {tasks}
          </div>
          <div
            role="tabpanel"
            tabIndex={0}
            id={prefix + 'schedules-panel'}
            aria-labelledby={prefix + 'schedules'}
            className="goal-task-panel"
            hidden={tab !== 'schedules' || compactDetail}
          >
            {schedules}
          </div>
          <div
            role="tabpanel"
            tabIndex={0}
            id={prefix + 'rules-panel'}
            aria-labelledby={prefix + 'rules'}
            className="goal-task-panel"
            hidden={tab !== 'rules'}
          >
            {rules}
          </div>
          {single && (
            <div
              role="tabpanel"
              tabIndex={0}
              id={prefix + 'activity-panel'}
              aria-labelledby={prefix + 'activity'}
              className="goal-task-panel"
              hidden={tab !== 'activity'}
            >
              {timeline}
            </div>
          )}
          <div
            id={prefix + 'conversation-panel'}
            role={conversation.active ? 'tabpanel' : undefined}
            aria-labelledby={conversation.active ? prefix + 'conversation' : undefined}
            className="goal-conversation"
            data-docked={!conversation.active || undefined}
          >
            {chat}
          </div>
        </div>
        {taskDetail && (
          <aside
            className="goal-side"
            id={prefix + 'tasks-detail'}
            role={compactDetail ? 'tabpanel' : undefined}
            aria-label={t('desktop.items.details')}
            hidden={tab !== 'tasks'}
          >
            {taskDetail}
          </aside>
        )}
        {scheduleDetail && (
          <aside
            className="goal-side"
            id={prefix + 'schedules-detail'}
            role={compactDetail ? 'tabpanel' : undefined}
            aria-label={t('settings.schedules.scheduleDetails')}
            hidden={tab !== 'schedules'}
          >
            {scheduleDetail}
          </aside>
        )}
        {!narrow && (
          <>
            <button
              type="button"
              hidden={hasDetail}
              className="icon-button goal-toggle-activity"
              aria-label={t(collapsed ? 'desktop.goal.showActivity' : 'desktop.goal.hideActivity')}
              data-ui-tooltip={t(
                collapsed ? 'desktop.goal.showActivity' : 'desktop.goal.hideActivity',
              )}
              aria-expanded={!collapsed}
              onClick={() => {
                if (tab === 'activity') setSection('tasks');
                setCollapsed(!collapsed);
              }}
            >
              <svg
                width="17"
                height="17"
                viewBox="0 0 20 20"
                aria-hidden="true"
                fill="none"
                stroke="currentColor"
                strokeWidth="1.35"
                strokeLinecap="round"
                strokeLinejoin="round"
              >
                <rect x="2" y="3" width="16" height="14" rx="3" />
                <path d="M12.5 3.5v13" />
                <path d={collapsed ? 'M8.5 8l-2 2 2 2' : 'M6.5 8l2 2-2 2'} />
              </svg>
            </button>
            {!single && (
              <div className="goal-progress-pane" hidden={hasDetail}>
                {timeline}
              </div>
            )}
          </>
        )}
      </div>
    );
  }
  return (
    <>
      <GoalHeading {...heading} />
      <SchedulesPanel
        active={tab === 'schedules'}
        readOnly={readOnly}
        goalId={heading.goal.goalId}
        renderWorkspace={layout}
      />
    </>
  );
}
