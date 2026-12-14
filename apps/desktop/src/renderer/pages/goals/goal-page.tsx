import { FeedbackToast } from '../../ui/result-toast.js';
import { t } from '../../i18n/locale.js';
import { LoadingLabel } from '../../ui/loading.js';
import { useEffect, useId, useLayoutEffect, useRef, useState, type ReactNode } from 'react';
import type { GoalSummary } from '@hi-harness/contracts';
import { Button } from '@heroui/react/button';
import { Input } from '@heroui/react/input';
import { TextArea } from '@heroui/react/textarea';
import { Drawer, Icon, IconButton } from '../../ui/components.js';
import { useResizableColumn } from '../../app/session-column.js';
import { TopicIcon } from '../../ui/topic-icon.js';
import { UiEmptyState } from '../../ui/ui-empty-state.js';
import './goal-page.css';

const goalSidebarResizeQuery = '(width > 680px)';

export function GoalActions({
  goal,
  busy,
  onOpenChat,
  onEdit,
  onManage,
  onToggle,
  onEnd,
}: {
  goal: GoalSummary;
  busy: boolean;
  onOpenChat?: () => void;
  onEdit(): void;
  onManage?: () => void;
  onToggle(): void;
  onEnd(): void;
}) {
  const [open, setOpen] = useState(false);
  const actionsId = useId();
  const actions = useRef<HTMLDivElement>(null);
  const trigger = useRef<HTMLButtonElement>(null);
  const canEdit = goal.state === 'active' || goal.state === 'paused';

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
        {onManage && (
          <button type="button" onClick={() => runAction(onManage)}>
            {t('desktop.goal.details')}
          </button>
        )}
        {canEdit && (
          <>
            <button type="button" onClick={() => runAction(onEdit)}>
              {t('desktop.goal.edit')}
            </button>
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

export function GoalPage({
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
  const [wide, setWide] = useState(() => matchMedia(goalSidebarResizeQuery).matches);
  const { column, handle, width } = useResizableColumn<HTMLElement>({
    enabled: wide,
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
    main.style.setProperty('--goal-page-sidebar-width', `${width}px`);
    return () => {
      main.style.removeProperty('--goal-page-sidebar-width');
    };
  }, [column, width]);

  const active = goals.filter((goal) => goal.state === 'active');
  const paused = goals.filter((goal) => goal.state === 'paused');
  const ended = goals.filter((goal) => goal.state === 'achieved' || goal.state === 'cancelled');
  const groups = [
    { label: 'desktop.task.inProgress', items: active, initiallyOpen: true },
    { label: 'desktop.task.paused', items: paused, initiallyOpen: true },
    { label: 'desktop.goal.ended', items: ended, initiallyOpen: false },
  ] as const;
  function list(items: readonly GoalSummary[]) {
    return (
      <ul className="goal-page-list" role="list">
        {items.map((goal) => (
          <li className="goal-page-item tab-card" key={goal.goalId}>
            <button
              type="button"
              className="goal-page-row tab-card-hit"
              aria-haspopup="dialog"
              onClick={() => onOpen(goal.goalId)}
            >
              <span className="goal-page-body tab-card-body">
                <TopicIcon kind="goal" size="compact" />
                <span className="goal-page-copy">
                  <strong className="goal-page-title">{goal.title}</strong>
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
    <section className="page goal-page card-tab">
      <div className="goal-page-scroll">
        <aside
          ref={column}
          id="goal-page-sidebar"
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
            {loaded && !active.length && !paused.length && (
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
      </div>
      {handle}
    </section>
  );
}

export function CreateGoalDialog({
  onClose,
  preparing,
  error,
  onCompose,
}: {
  onClose(): void;
  preparing: boolean;
  error: string;
  onCompose(title: string, description: string): void;
}) {
  const [title, setTitle] = useState('');
  const [description, setDescription] = useState('');
  return (
    <Drawer
      title={t('desktop.goal.create')}
      className="prd-dialog goal-form-dialog"
      focusTitleOnOpen
      onClose={onClose}
    >
      <form
        className="goal-create-form"
        onSubmit={(event) => {
          event.preventDefault();
          if (title.trim() && description.trim()) onCompose(title.trim(), description.trim());
        }}
      >
        <label>
          {t('desktop.goal.outcome')}
          <Input
            variant="secondary"
            fullWidth
            value={title}
            onChange={(event) => setTitle(event.target.value)}
            maxLength={100}
            required
          />
        </label>
        <label>
          {t('desktop.goal.assistance')}
          <TextArea
            variant="secondary"
            fullWidth
            value={description}
            onChange={(event) => setDescription(event.target.value)}
            maxLength={1600}
            required
            rows={4}
          />
        </label>
        {error && <FeedbackToast tone="danger">{error}</FeedbackToast>}
        <footer>
          <button
            type="submit"
            className="pill primary"
            disabled={preparing || !title.trim() || !description.trim()}
          >
            {t('desktop.goal.reviewInMainChat')}
          </button>
        </footer>
      </form>
    </Drawer>
  );
}
