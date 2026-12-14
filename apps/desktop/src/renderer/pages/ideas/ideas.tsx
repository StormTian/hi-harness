import { FeedbackToast } from '../../ui/result-toast.js';
import { OverlayPresence } from '../../ui/overlay-presence.js';
import { t, desktopLanguage } from '../../i18n/locale.js';
import { LoadingLabel } from '../../ui/loading.js';
import { useEffect, useRef, useState, type ReactNode } from 'react';
import type { IdeaGroup, IdeaView, JsonValue } from '@hi-harness/contracts';
import { CreateGoalDialog } from '../goals/goal-page.js';
import { client } from '../../host/chat-client.js';
import { Drawer, Icon, IconButton, type IconName } from '../../ui/components.js';
import { TopicIcon, isTopicIconKind } from '../../ui/topic-icon.js';
import '../chat/followups.css';

// 优化既有点子图标的展示语义，沿用已发布的插件图标字段。
const ideaIcons: Readonly<Partial<Record<string, IconName>>> = {
  'approvals:shield': 'file-check',
  'todos:check': 'checklist',
  'inspection:clock': 'binoculars',
};

export const ideaGroupOrder = [
  'suggested',
  'getting-started',
  'projects',
  'daily',
  'more',
] as const;
export type IdeaGroupSection = (typeof ideaGroupOrder)[number];

const ideaGroupTitleKeys: Record<IdeaGroupSection, Parameters<typeof t>[0]> = {
  suggested: 'desktop.ideas.groupSuggested',
  'getting-started': 'desktop.ideas.groupGettingStarted',
  projects: 'desktop.ideas.groupProjects',
  daily: 'desktop.ideas.groupDaily',
  more: 'desktop.ideas.groupMore',
};

export function ideaGroupFor(idea: Pick<IdeaView, 'group'>): IdeaGroupSection {
  const group: IdeaGroup | undefined = idea.group;
  return group ?? 'more';
}

export function ideaGroupTitle(group: IdeaGroupSection): string {
  return t(ideaGroupTitleKeys[group]);
}

export function ideaOpensDialog(
  idea: Pick<IdeaView, 'pluginId' | 'form' | 'action' | 'copy'>,
): boolean {
  if (idea.form === 'goal') return true;
  if (idea.action) return false;
  return idea.pluginId !== 'hh-ideas' && Boolean(idea.copy.includes?.length || idea.copy.how);
}

function interpolateAgent(value: string, agentName?: string): string {
  return agentName ? value.replaceAll('{agent}', agentName) : value;
}

function localizedIdea(idea: IdeaView, agentName?: string) {
  const locale = desktopLanguage();
  const translation = locale !== idea.defaultLocale ? idea.translations?.[locale] : undefined;
  const includes =
    translation?.includes?.length &&
    translation.includes.every(([title, description]) => title.trim() && description.trim())
      ? translation.includes
      : (idea.copy.includes ?? []);
  return {
    title: interpolateAgent(translation?.title?.trim() || idea.copy.title, agentName),
    description: interpolateAgent(
      translation?.description?.trim() || idea.copy.description,
      agentName,
    ),
    starterTitle:
      translation?.starterTitle?.trim() || idea.copy.starterTitle
        ? interpolateAgent(
            (translation?.starterTitle?.trim() || idea.copy.starterTitle)!,
            agentName,
          )
        : undefined,
    includes: includes.map(
      ([title, description]) =>
        [interpolateAgent(title, agentName), interpolateAgent(description, agentName)] as [
          string,
          string,
        ],
    ),
    how:
      translation?.how?.trim() || idea.copy.how
        ? interpolateAgent((translation?.how?.trim() || idea.copy.how)!, agentName)
        : undefined,
  };
}

export function IdeaChoice({
  idea,
  placement,
  agentName,
  busy = false,
  onChoose,
}: {
  idea: IdeaView;
  placement: 'ideas' | 'inspiration' | 'starters';
  agentName?: string;
  busy?: boolean;
  onChoose(): void;
}) {
  const copy = localizedIdea(idea, agentName);
  const starter = placement === 'starters';
  const inspiration = placement === 'inspiration';
  const isNavigate = idea.action?.kind === 'navigate';
  const topic = idea.pluginId === 'hh-ideas' && isTopicIconKind(idea.id) ? idea.id : undefined;
  return (
    <button
      type="button"
      className={inspiration ? 'idea-row' : 'idea-row tab-card'}
      aria-haspopup={ideaOpensDialog(idea) ? 'dialog' : undefined}
      aria-busy={busy || undefined}
      data-busy={busy ? 'true' : undefined}
      disabled={busy}
      onClick={onChoose}
    >
      {topic ? (
        <TopicIcon kind={topic} size={inspiration ? 'menu' : 'card'} />
      ) : (
        <span className="idea-icon" aria-hidden="true">
          <span className="topic-icon-visual">
            <Icon name={ideaIcons[`${idea.id}:${idea.icon}`] ?? idea.icon} />
          </span>
        </span>
      )}
      <span className="idea-copy">
        <strong>{starter ? (copy.starterTitle ?? copy.title) : copy.title}</strong>
        <span>{copy.description}</span>
      </span>
      {placement === 'ideas' && (
        <span
          className={isNavigate ? 'idea-choice-action is-navigate' : 'idea-choice-action'}
          aria-hidden="true"
        >
          <Icon name={isNavigate ? 'arrow' : 'plus'} />
        </span>
      )}
    </button>
  );
}

export function IdeaDialog({
  idea,
  agentName,
  onClose,
  onCompose,
}: {
  idea: IdeaView;
  agentName?: string;
  onClose(): void;
  onCompose(text: string): void;
}) {
  const [preparing, setPreparing] = useState(false);
  const [failed, setFailed] = useState(false);
  const error = failed ? t('desktop.ideas.draftUnavailable') : '';
  const preparation = useRef(0);
  useEffect(
    () => () => {
      preparation.current++;
    },
    [],
  );
  const requestId = useRef(crypto.randomUUID());
  async function start(selection: JsonValue = {}) {
    if (preparing) return;
    const request = ++preparation.current;
    setPreparing(true);
    setFailed(false);
    try {
      const result = await client.startIdea(idea, requestId.current, selection, desktopLanguage());
      if (!('draft' in result)) throw new Error('Expected editable draft');
      if (request !== preparation.current) return;
      onCompose(result.draft);
    } catch {
      if (request === preparation.current) setFailed(true);
    } finally {
      if (request === preparation.current) setPreparing(false);
    }
  }
  const { title, description, includes, how } = localizedIdea(idea, agentName);
  if (idea.form === 'goal')
    return (
      <CreateGoalDialog
        onClose={onClose}
        preparing={preparing}
        error={error}
        onCompose={(goalTitle, goalDescription) =>
          void start({ title: goalTitle, description: goalDescription })
        }
      />
    );
  return (
    <Drawer
      title={title}
      className="prd-dialog idea-detail-dialog"
      onClose={onClose}
      focusTitleOnOpen
    >
      <p className="idea-detail-intro">{description}</p>
      {includes.length > 0 && <h3>{t('desktop.ideas.includes')}</h3>}
      <ul className="idea-detail-includes">
        {includes.map(([itemTitle, itemDescription], index) => (
          <li key={itemTitle}>
            <span className="idea-detail-icon">
              <Icon name={index === 0 ? 'file' : 'clock'} />
            </span>
            <div>
              <strong>{itemTitle}</strong>
              <p>{itemDescription}</p>
            </div>
          </li>
        ))}
      </ul>
      {how && <h3>{t('desktop.ideas.how')}</h3>}
      <p className="idea-detail-how">{how}</p>
      {error && <FeedbackToast tone="danger">{error}</FeedbackToast>}
      <footer className="idea-detail-actions">
        <button
          type="button"
          className="pill primary"
          disabled={preparing}
          onClick={() => void start()}
        >
          {preparing ? (
            <LoadingLabel>{t('desktop.ideas.preparingDraft')}</LoadingLabel>
          ) : (
            t('desktop.goal.reviewInMainChat')
          )}
        </button>
      </footer>
    </Drawer>
  );
}

export type IdeaGroupSectionView = {
  id: IdeaGroupSection;
  count: number;
  content: ReactNode;
};

export function IdeasPanel({
  agentName,
  groups,
  extra,
  error,
}: {
  agentName: string;
  groups: readonly IdeaGroupSectionView[];
  extra?: ReactNode;
  error?: string;
}) {
  const visibleGroups = groups.filter((group) => group.count > 0);
  const showGroupHeaders = visibleGroups.length > 1;

  return (
    <section className="page card-tab ideas-page">
      <div className="card-tab-surface">
        <header className="card-tab-header">
          <h1>{t('desktop.ideas.title')}</h1>
          <p>{t('desktop.ideas.guidance', { agent: agentName })}</p>
        </header>
        {error && (
          <div className="ideas-feedback">
            <FeedbackToast tone="danger">{error}</FeedbackToast>
          </div>
        )}
        <div className="idea-groups">
          {extra && <div className="card-tab-grid idea-card-grid ideas-extra-grid">{extra}</div>}
          {visibleGroups.map((group) => (
            <section key={group.id} className="idea-group" aria-label={ideaGroupTitle(group.id)}>
              {showGroupHeaders && (
                <header className="idea-group-header">
                  <h2 className="idea-group-title">{ideaGroupTitle(group.id)}</h2>
                  <span className="idea-group-count" aria-hidden="true">
                    {group.count}
                  </span>
                </header>
              )}
              <div className="card-tab-grid idea-card-grid">{group.content}</div>
            </section>
          ))}
        </div>
      </div>
    </section>
  );
}

export function InspirationMenu({ choices }: { choices: (close: () => void) => ReactNode }) {
  const [open, setOpen] = useState(false);
  const menu = useRef<HTMLDivElement>(null);
  const trigger = useRef<HTMLButtonElement>(null);

  useEffect(() => {
    if (!open) return;
    function dismissOutside(event: PointerEvent) {
      if (event.target instanceof Node && !menu.current?.contains(event.target)) setOpen(false);
    }
    document.addEventListener('pointerdown', dismissOutside, true);
    return () => document.removeEventListener('pointerdown', dismissOutside, true);
  }, [open]);

  return (
    <div
      ref={menu}
      className="composer-inspiration"
      onBlur={(event) => {
        if (event.relatedTarget && !event.currentTarget.contains(event.relatedTarget))
          setOpen(false);
      }}
      onKeyDown={(event) => {
        if (event.key !== 'Escape' || !open) return;
        event.preventDefault();
        event.stopPropagation();
        setOpen(false);
        trigger.current?.focus();
      }}
    >
      <IconButton
        ref={trigger}
        className="inspiration-trigger"
        icon="plus"
        label={t('desktop.ideas.inspiration')}
        aria-expanded={open}
        aria-controls="main-chat-inspiration"
        onClick={() => setOpen(!open)}
      />
      <OverlayPresence>
        {open && (
          <div className="inspiration-popover" id="main-chat-inspiration" data-overlay-surface>
            <div className="idea-list">
              {choices(() => {
                setOpen(false);
                trigger.current?.focus();
              })}
            </div>
          </div>
        )}
      </OverlayPresence>
    </div>
  );
}
