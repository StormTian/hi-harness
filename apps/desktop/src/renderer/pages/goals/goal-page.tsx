import { canEditGoal } from './task-status.js';
import { FeedbackToast } from '../../ui/result-toast.js';
import { desktopAgentName, t } from '../../i18n/locale.js';
import { GoalRuleFields, type RuleRow } from './goal-rule-fields.js';
import { LoadingLabel } from '../../ui/loading.js';
import {
  useEffect,
  useId,
  useContext,
  useLayoutEffect,
  useRef,
  useState,
  type ComponentProps,
  type ReactNode,
} from 'react';
import { goalTitleLimit, type GoalSummary } from '@hi-harness/contracts';
import { Button } from '@heroui/react/button';
import { Input } from '@heroui/react/input';
import { TextArea } from '@heroui/react/textarea';
import { Drawer, Icon, IconButton } from '../../ui/components.js';
import { useResizableColumn } from '../../app/session-column.js';
import { TopicIcon } from '../../ui/topic-icon.js';
import { UiEmptyState } from '../../ui/ui-empty-state.js';
import './goal-page.css';

import { WideGoalLayout } from './goal-heading.js';

const goalSidebarResizeQuery = '(width > 680px)';

export function GoalActions({
  goal,
  busy,
  onOpenChat,
  onEdit,
  onManage,
  onHistory,
  historyOpen,
  onToggle,
  onEnd,
}: {
  goal: GoalSummary;
  busy: boolean;
  onOpenChat?: () => void;
  onEdit(): void;
  onManage?: () => void;
  onHistory?: () => void;
  historyOpen?: boolean;
  onToggle(): void;
  onEnd(): void;
}) {
  const [open, setOpen] = useState(false);
  const actionsId = useId();
  const actions = useRef<HTMLDivElement>(null);
  const trigger = useRef<HTMLButtonElement>(null);
  const canEdit = canEditGoal(goal.state);
  const inDetail = Boolean(onManage || onHistory);
  const wasReadingHistory = useRef(false);
  useLayoutEffect(() => {
    if (wasReadingHistory.current && !historyOpen && document.activeElement === document.body)
      trigger.current?.focus({ preventScroll: true });
    wasReadingHistory.current = Boolean(historyOpen);
  }, [historyOpen]);

  useEffect(() => {
    if (!open) return;
    function dismissOutside(event: PointerEvent) {
      if (event.target instanceof Node && !actions.current?.contains(event.target)) setOpen(false);
    }
    document.addEventListener('pointerdown', dismissOutside, true);
    return () => document.removeEventListener('pointerdown', dismissOutside, true);
  }, [open]);

  function closeAndRestoreFocus() {
    setOpen(false);
    trigger.current?.focus({ preventScroll: true });
  }

  function runAction(action: () => void) {
    closeAndRestoreFocus();
    action();
  }

  return (
    <div
      ref={actions}
      className="goal-actions tab-card-body"
      data-detail-actions={inDetail ? '' : undefined}
      onBlur={(event) => {
        if (event.relatedTarget && !event.currentTarget.contains(event.relatedTarget))
          setOpen(false);
      }}
      onKeyDown={(event) => {
        if (event.key !== 'Escape' || !open) return;
        event.preventDefault();
        event.stopPropagation();
        closeAndRestoreFocus();
      }}
    >
      {onManage && canEdit && (
        <button type="button" className="goal-inline-edit" onClick={onEdit}>
          <Icon name="edit" />
          {t('desktop.goal.edit')}
        </button>
      )}
      <IconButton
        ref={trigger}
        className="goal-more"
        icon="more"
        label={t('desktop.goal.options', { goal: String(goal.title) })}
        title=""
        aria-expanded={open}
        aria-controls={actionsId}
        onClick={(event) => {
          event.currentTarget.focus({ preventScroll: true });
          setOpen((current) => !current);
        }}
      />
      <div
        className="goal-action-list"
        id={actionsId}
        hidden={!open}
        // 保持触发按钮焦点，避免 WebKit 在菜单项 click 之前因失焦关闭菜单。
        onMouseDown={(event) => event.preventDefault()}
      >
        {onOpenChat && (
          <button type="button" onClick={() => runAction(onOpenChat)}>
            {t('desktop.goal.openConversation')}
          </button>
        )}
        {onHistory && (
          <button type="button" disabled={historyOpen} onClick={() => runAction(onHistory)}>
            {t('desktop.chat.runHistory')}
          </button>
        )}
        {onManage && (
          <button type="button" onClick={() => runAction(onManage)}>
            {t('desktop.goal.details')}
          </button>
        )}
        {canEdit && (
          <>
            {!inDetail && (
              <button type="button" onClick={() => runAction(onEdit)}>
                {t('desktop.goal.edit')}
              </button>
            )}
            <button type="button" disabled={busy} onClick={() => runAction(onToggle)}>
              {goal.state === 'paused' ? t('desktop.goal.resume') : t('desktop.goal.pause')}
            </button>
            <button
              type="button"
              className="goal-danger"
              disabled={busy}
              onClick={() => runAction(onEnd)}
            >
              {t('desktop.goal.end')}
            </button>
          </>
        )}
      </div>
    </div>
  );
}

export function GoalDetailFrame({
  inline,
  fromItems,
  ...props
}: ComponentProps<typeof Drawer> & { inline: boolean; fromItems?: boolean }) {
  const wide = useContext(WideGoalLayout);
  const back = useRef<HTMLButtonElement>(null);
  useLayoutEffect(() => {
    if (inline && props.onBack) back.current?.focus();
  }, [inline, Boolean(props.onBack)]);
  if (!inline) return <Drawer {...props} />;
  return (
    <section
      className="goal-page-main goal-page-detail goal-detail-dialog"
      aria-label={props.title}
      onKeyDown={(event) => {
        if (
          event.key !== 'Escape' ||
          event.defaultPrevented ||
          !(event.target instanceof HTMLElement) ||
          !event.currentTarget.contains(event.target) ||
          event.target.closest(
            'input,textarea,[contenteditable=true],dialog,[role=dialog],[role=menu],[aria-expanded=true]',
          )
        )
          return;
        if (props.onBack) props.onBack();
        else if (!wide || fromItems) props.onClose();
        else return;
        event.preventDefault();
      }}
    >
      {props.onBack && (
        <header className="goal-task-navigation">
          <button ref={back} type="button" className="workspace-return" onClick={props.onBack}>
            <Icon name="back" />
            {props.backLabel ?? t('settings.detail.back')}
          </button>
          <h2>{props.title}</h2>
        </header>
      )}
      {props.children}
    </section>
  );
}

export function GoalPage({
  selectedId,
  unreadIds = [],
  listCollapsed = false,
  onListResize,
  detail,
  goals,
  loaded,
  error,
  onCreate,
  onOpen,
  actions,
  onIdeas,
  starters,
  onMore,
}: {
  selectedId?: string;
  unreadIds?: readonly string[];
  listCollapsed?: boolean;
  onListResize?: (wide: boolean) => void;
  detail?: ReactNode;
  goals: readonly GoalSummary[];
  loaded: boolean;
  error: string;
  onCreate?: (() => void) | undefined;
  onOpen(goalId: string): void;
  actions(goal: GoalSummary): ReactNode;
  onIdeas?: () => void;
  starters?: ReactNode;
  onMore?: (() => void) | undefined;
}) {
  const trigger = useRef<HTMLButtonElement>(null);
  const hasDetail = Boolean(detail);
  useLayoutEffect(() => {
    if (hasDetail) return;
    trigger.current?.focus({ preventScroll: true });
    trigger.current = null;
  }, [hasDetail]);
  const [wide, setWide] = useState(() => matchMedia(goalSidebarResizeQuery).matches);
  useLayoutEffect(() => {
    onListResize?.(wide);
  }, [wide, onListResize]);
  const collapsed = wide && hasDetail && listCollapsed;
  const { column, handle, width } = useResizableColumn<HTMLElement>({
    enabled: wide && !collapsed,
    storageKey: 'hh.goalListWidth',
    defaultWidth: (available) => Math.min(272, Math.max(208, available * 0.24)),
    controlsId: 'goal-page-sidebar',
  });
  useEffect(() => {
    const media = matchMedia(goalSidebarResizeQuery);
    const update = () => setWide(media.matches);
    media.addEventListener('change', update);
    return () => media.removeEventListener('change', update);
  }, []);
  useLayoutEffect(() => {
    // 背景画板位于滚动区外，与目标列表和手柄读取同一宽度。
    const main = column.current?.closest<HTMLElement>('.app-main');
    if (!main) return;
    main.style.setProperty('--goal-page-sidebar-width', collapsed ? '0px' : `${width}px`);
    return () => {
      main.style.removeProperty('--goal-page-sidebar-width');
    };
  }, [column, collapsed, width]);

  const active = goals.filter((goal) => goal.state === 'active');
  const paused = goals.filter((goal) => goal.state === 'paused');
  const ended = goals.filter((goal) => goal.state === 'achieved' || goal.state === 'cancelled');
  const groups = [
    { label: 'desktop.task.inProgress', items: active, initiallyOpen: true },
    { label: 'desktop.task.paused', items: paused, initiallyOpen: true },
    {
      label: 'desktop.goal.ended',
      items: ended,
      initiallyOpen: ended.some((goal) => goal.goalId === selectedId),
    },
  ] as const;
  const firstId = groups.find((group) => group.items.length)?.items[0]?.goalId;
  // Open once on entry. A deliberate Back must still expose the list on narrow screens.
  const opened = useRef(false);
  useLayoutEffect(() => {
    if (selectedId) opened.current = true;
    else if (!firstId) opened.current = false;
    else if (loaded && (!opened.current || wide)) {
      opened.current = true;
      trigger.current = column.current?.querySelector<HTMLButtonElement>('.goal-page-row') ?? null;
      onOpen(firstId);
    }
  }, [loaded, firstId, selectedId, onOpen, column, wide]);
  const empty = loaded && !error && !goals.length && !selectedId;
  function list(items: readonly GoalSummary[]) {
    return (
      <ul className="goal-page-list" role="list">
        {items.map((goal) => (
          <li className="goal-page-item tab-card" key={goal.goalId}>
            <button
              type="button"
              className="goal-page-row tab-card-hit"
              aria-current={goal.goalId === selectedId ? true : undefined}
              title={goal.title}
              onClick={(event) => {
                trigger.current = event.currentTarget;
                onOpen(goal.goalId);
              }}
            >
              <span className="goal-page-body tab-card-body">
                <TopicIcon kind="goal" size="compact" />
                <span className="goal-page-copy">
                  <strong className="goal-page-title">
                    {unreadIds.includes(goal.goalId) && (
                      <span
                        className="unread-dot"
                        role="img"
                        aria-label={t('settings.App.unreadMessages2')}
                      />
                    )}
                    {goal.title}
                  </strong>
                  {goal.description && (
                    <span className="goal-page-description">{goal.description}</span>
                  )}
                </span>
              </span>
            </button>
            {actions(goal)}
          </li>
        ))}
      </ul>
    );
  }
  return (
    <section className="page goal-page card-tab" data-detail={detail ? '' : undefined}>
      <div className="goal-page-scroll">
        <aside
          ref={column}
          id="goal-page-sidebar"
          inert={collapsed}
          aria-hidden={collapsed || undefined}
          className="goal-page-sidebar"
          aria-labelledby="goal-page-title"
        >
          <header className="card-tab-header">
            <h1 id="goal-page-title">{t('desktop.goal.title')}</h1>
            <Button
              type="button"
              variant="primary"
              className="pill primary"
              fullWidth
              isDisabled={!onCreate}
              onPress={() => onCreate?.()}
            >
              {t('desktop.goal.new')}
            </Button>
          </header>
          <div className="goal-page-content">
            {error && <FeedbackToast tone="danger">{error}</FeedbackToast>}
            {!loaded && !error && (
              <p role="status">
                <LoadingLabel>{t('desktop.goal.loading')}</LoadingLabel>
              </p>
            )}
            {empty && (
              <UiEmptyState size="sm" title={t('desktop.goal.empty')} media={<Icon name="goals" />}>
                <Button
                  type="button"
                  variant="secondary"
                  className="ui-empty-action"
                  isDisabled={!onIdeas && !onCreate}
                  onPress={() => (onIdeas ?? onCreate)?.()}
                >
                  {t(onIdeas ? 'desktop.goal.browseIdeas' : 'desktop.goal.create')}
                </Button>
              </UiEmptyState>
            )}
            {groups.map(
              ({ label, items, initiallyOpen }) =>
                items.length > 0 && (
                  <details className="goal-page-group" key={label} open={initiallyOpen}>
                    <summary>
                      {t(label)}
                      <span>
                        {items.length}
                        {onMore ? '+' : ''}
                      </span>
                      <Icon name="chevron" />
                    </summary>
                    {list(items)}
                  </details>
                ),
            )}
            {onMore && (
              <button type="button" className="pill goal-page-more" onClick={onMore}>
                {t('settings.refinement.loadMore')}
              </button>
            )}
          </div>
        </aside>
        <WideGoalLayout.Provider value={wide}>
          {detail ||
            (empty && (
              <section className="goal-page-main" aria-labelledby="goal-starters-title">
                <div className="goal-starters">
                  <header className="goal-starters-heading">
                    <TopicIcon kind="goal" />
                    <h2 id="goal-starters-title">{t('desktop.goal.create')}</h2>
                    <p>{t('desktop.goal.createDescription')}</p>
                  </header>
                  {starters && <div className="card-tab-grid idea-card-grid">{starters}</div>}
                </div>
              </section>
            ))}
        </WideGoalLayout.Provider>
      </div>
      {!collapsed && handle}
    </section>
  );
}

export function CreateGoalDialog({
  onClose,
  preparing,
  error,
  direct,
  agentName = desktopAgentName(),
  onCompose,
}: {
  onClose(): void;
  preparing: boolean;
  error: string;
  direct: boolean;
  agentName?: string | undefined;
  onCompose(title: string, description: string, rules: string[]): void;
}) {
  const [title, setTitle] = useState('');
  const [description, setDescription] = useState('');
  const [rules, setRules] = useState<RuleRow[]>([]);
  const nameField = useRef<HTMLInputElement>(null);
  useLayoutEffect(() => {
    nameField.current?.focus();
  }, []);
  const valid = !preparing && !!title.trim() && !!description.trim();
  return (
    <Drawer
      title={t('desktop.goal.new')}
      className="prd-dialog goal-edit-dialog goal-new-dialog"
      focusTitleOnOpen={false}
      placement="center"
      onClose={onClose}
    >
      <form
        className="goal-create-form"
        onSubmit={(event) => {
          event.preventDefault();
          if (valid)
            onCompose(
              title.trim(),
              description.trim(),
              rules.map((row) => row.value.trim()).filter(Boolean),
            );
        }}
      >
        <div className="goal-edit-fields">
          <label>
            {t('desktop.goal.name')}
            <Input
              ref={nameField}
              variant="secondary"
              fullWidth
              value={title}
              placeholder={t('desktop.goal.outcome')}
              onChange={(event) => setTitle(event.target.value)}
              maxLength={goalTitleLimit}
              disabled={preparing}
              required
            />
          </label>
          <label>
            {t('desktop.goal.description')}
            <TextArea
              variant="secondary"
              fullWidth
              value={description}
              placeholder={t('desktop.goal.assistance', { agent: agentName })}
              onChange={(event) => setDescription(event.target.value)}
              maxLength={1600}
              disabled={preparing}
              required
              rows={3}
            />
          </label>
          {direct && <GoalRuleFields rows={rules} change={setRules} disabled={preparing} />}
          {error && <FeedbackToast tone="danger">{error}</FeedbackToast>}
        </div>
        <footer>
          <Button type="button" variant="ghost" onPress={onClose} isDisabled={preparing && !error}>
            {t('desktop.action.cancel')}
          </Button>
          <Button type="submit" className="pill primary" variant="primary" isDisabled={!valid}>
            {t(direct ? 'desktop.goal.create' : 'desktop.goal.reviewInMainChat')}
          </Button>
        </footer>
      </form>
    </Drawer>
  );
}
